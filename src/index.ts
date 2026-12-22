import express from "express";
import { initLogger } from "./utils/logger.js";
import cors from "cors";
import { resolveCorsConfig } from "./utils/cors.js";
import helmet from "helmet";
import { ZodError } from "zod";
import { env, defaults } from "./config.js";
import { makeLimiter } from "./middleware/rate-limit.js";
import { escrowRouter } from "./routes/escrow.js";
import { agreementRouter } from "./routes/agreement.js";
import { authRouter } from "./routes/auth.js";
import { systemRouter } from "./routes/system.js";
import { readRouter } from "./routes/read.js";
import { indexedRouter } from "./routes/indexed.js";
import { tokenRouter } from "./routes/token.js";
import { transactionsRouter } from "./routes/transactions.js";
import { notificationsRouter } from "./routes/notifications.js";
import { analyticsRouter } from "./routes/analytics.js";
import { eventsRouter } from "./routes/events.js";
import { indexerStatusRouter } from "./routes/indexer-status.js";
import { reprocessEventsRouter } from "./routes/reprocess-events.js";
import { diagnosticsRouter } from "./routes/diagnostics.js";
import { backfillEventsRouter } from "./routes/backfill-events.js";
import { contactRouter } from "./routes/contact.js";
import { billingRouter } from "./routes/billing.js";
import { apiV1NotFoundHandler } from "./routes/not-found.js";
import { checkDbHealth, closePool, waitForDbReadiness } from "./db/index.js";
import { dbReadinessMiddleware, setApplicationReady } from "./middleware/db-readiness.js";
import { setupGracefulShutdown } from "./shutdown.js";
import { accessLogMiddleware } from "./middleware/access-log.js";
import { requestIdMiddleware } from "./middleware/request-id.js";
import {
  verifyAbiCompatibility,
  type AbiVerificationProvider,
  type OnChainContractClass,
} from "./starknet/abi.js";
import { provider, getEscrowAbi, getAgreementAbi } from "./starknet/client.js";
import { metricsRegistry, renderMetrics } from "./observability/metrics.js";
import Redis from "ioredis";
import { RedisStore } from "rate-limit-redis";
import { setLockoutStore, RedisLockoutStore } from "./auth/lockout.js";

export const app = express();
initLogger();


// eslint-disable-next-line no-console
console.log("[config] STARKNET_RPC_URL =", env.STARKNET_RPC_URL);

// Mount request-ID middleware first so every downstream handler and logger
// can read res.locals.requestId and every response carries X-Request-Id.
app.use(requestIdMiddleware);

// Apply access log middleware early
app.use(accessLogMiddleware);

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------
// resolveCorsConfig enforces environment-aware allow-list policy:
//  - development (or NODE_ENV unset): permissive wildcard default when
//    CORS_ORIGIN is not provided — a warning is logged at startup.
//  - non-development: CORS_ORIGIN MUST be set to an explicit, non-wildcard
//    comma-separated list of trusted origins; absence or "*" causes a fatal
//    startup error so the API never serves authenticated routes insecurely.
// ---------------------------------------------------------------------------
const { originHandler: corsOriginHandler, credentials: corsCredentials } = resolveCorsConfig(
  env.CORS_ORIGIN,
  env.NODE_ENV,
);

// Set trust proxy for correct client IP detection in rate limiting.
// Parse TRUST_PROXY env var - can be a number, "true", or comma-separated list.
let trustProxyValue: string | number | string[] | boolean = env.TRUST_PROXY;
if (env.TRUST_PROXY === "true") {
  trustProxyValue = true;
} else if (/^\d+$/.test(env.TRUST_PROXY)) {
  trustProxyValue = parseInt(env.TRUST_PROXY, 10);
} else if (env.TRUST_PROXY.includes(",")) {
  trustProxyValue = env.TRUST_PROXY.split(",").map((s) => s.trim());
}
app.set("trust proxy", trustProxyValue);

// Security: Add Helmet headers
app.use(helmet());

app.use(
  cors({
    origin: corsOriginHandler,
    credentials: corsCredentials,
  }),
);
app.use(express.json({ limit: "1mb" }));

// Prometheus scraping is intentionally outside /api/v1. Deployments should
// restrict this endpoint at the network or ingress layer when metrics are
// not intended to be public.
app.get("/metrics", async (_req, res, next) => {
  try {
    res.setHeader("Content-Type", metricsRegistry.contentType);
    res.send(await renderMetrics());
  } catch (error) {
    next(error);
  }
});

app.use(dbReadinessMiddleware);

// Rate limiting: limiters are built via the shared factory so the
// keyGenerator (IP, honouring trust proxy) and JSON 429 envelope stay
// consistent. See src/middleware/rate-limit.ts for the in-memory store
// limitation and the shared-store (Redis) seam.
const redisClient = env.REDIS_URL ? new Redis(env.REDIS_URL) : undefined;
const rateLimitStore = redisClient
  ? new RedisStore({
      // rate-limit-redis sends raw commands and expects a reply shaped like
      // boolean | number | string (or an array of those); ioredis's `call`
      // resolves to `unknown`, so narrow it once here at the adapter edge.
      sendCommand: (...args: string[]) =>
        redisClient.call(args[0]!, ...args.slice(1)) as Promise<
          boolean | number | string | Array<boolean | number | string>
        >,
    })
  : undefined;

// Shared lockout store: when Redis is available, use it so lockout state is
// shared across replicas.  Without Redis, the default in-memory store is used
// (single-instance only — see src/auth/lockout.ts for trade-offs).
if (redisClient) {
  setLockoutStore(
    new RedisLockoutStore({
      get: (key) => redisClient.get(key),
      set: (key, value, mode, ttl) => redisClient.set(key, value, mode, ttl),
      del: (key) => redisClient.del(key),
    }),
  );
}

// Global limiter (looser) — applied to all /api routes; /health is exempt.
const globalLimiter = makeLimiter({
  name: "global",
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_MAX,
  message: "Too many requests, please try again later.",
  store: rateLimitStore,
  // Don't count /health requests against the rate limit.
  skip: (req) => req.path === "/health",
});

// Strict limiter for unauthenticated, side-effecting auth endpoints.
const strictLimiter = makeLimiter({
  name: "strict",
  windowMs: env.RATE_LIMIT_STRICT_WINDOW_MS,
  max: env.RATE_LIMIT_STRICT_MAX,
  message: "Too many requests from this IP, please try again later.",
  store: rateLimitStore,
});

// Contact form limiter (stricter) - prevents spam on the public contact form.
const contactLimiter = makeLimiter({
  name: "contact",
  windowMs: env.RATE_LIMIT_CONTACT_WINDOW_MS,
  max: env.RATE_LIMIT_CONTACT_MAX,
  message: "Too many contact form submissions. Please try again later.",
  store: rateLimitStore,
});

// Analytics limiter - specific limit for analytics endpoints
const analyticsLimiter = makeLimiter({
  name: "analytics",
  windowMs: env.RATE_LIMIT_ANALYTICS_WINDOW_MS,
  max: env.RATE_LIMIT_ANALYTICS_MAX,
  message: "Too many analytics requests, please try again later.",
  store: rateLimitStore,
});

// Apply global rate limiter to all API routes
app.use("/api/", globalLimiter);

app.get("/health", (_req, res) => res.json({ ok: true }));
app.get("/ready", async (_req, res) => {
  const result = await checkDbHealth();
  res.status(result.healthy ? 200 : 503).json({
    ok: result.healthy,
    healthy: result.healthy,
    latencyMs: result.latencyMs,
    degraded: result.degraded,
  });
});

app.use("/api/v1", escrowRouter);
app.use("/api/v1", agreementRouter);
// Apply strict rate limiting to auth endpoint
app.use("/api/v1/auth", strictLimiter);
app.use("/api/v1", authRouter);
app.use("/api/v1", systemRouter);
app.use("/api/v1", readRouter);
app.use("/api/v1", indexedRouter);
app.use("/api/v1", tokenRouter);
app.use("/api/v1", transactionsRouter);
app.use("/api/v1", notificationsRouter);
app.use("/api/v1/analytics", analyticsLimiter);
app.use("/api/v1", analyticsRouter);
app.use("/api/v1", eventsRouter);
app.use("/api/v1", indexerStatusRouter);
app.use("/api/v1", reprocessEventsRouter);
app.use("/api/v1", diagnosticsRouter);
app.use("/api/v1", backfillEventsRouter);
app.use("/api/v1", contactRouter);
app.use("/api/v1", billingRouter);
app.use("/api/v1", apiV1NotFoundHandler);

// Basic error handler
app.use(
   
  (err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const requestId: string | undefined = res.locals.requestId;
    // eslint-disable-next-line no-console
    console.error("[api] error", {
      request_id: requestId,
      message: err?.message,
      cause: err?.cause,
      stack: err?.stack,
      issues: err?.issues,
    });
    // Zod validation errors are client errors: surface them as 400 with the
    // structured issue list rather than the default 500.
    const isZodError = err instanceof ZodError;
    const status = isZodError
      ? 400
      : typeof err?.status === "number"
        ? err.status
        : 500;
    res.status(status).json({
      error: isZodError ? "Validation failed" : (err?.message ?? "Internal error"),
      request_id: requestId,
      details: err?.issues ?? undefined,
      ...(env.NODE_ENV === "development"
        ? {
            cause: err?.cause?.message ?? err?.cause ?? undefined,
            stack: err?.stack,
          }
        : {}),
    });
  },
);

if (process.env.NODE_ENV !== "test") {
  /**
   * Thin adapter from the failover provider proxy to the minimal ABI-verification
   * surface. starknet.js types `getClassAt`'s result as the union of legacy and
   * Sierra contract classes, whose `abi` field is the library's own `Abi` type;
   * the verification module only needs the loose on-chain shape, so we narrow
   * once here instead of loosening AbiVerificationProvider.
   */
  const abiVerificationProvider: AbiVerificationProvider = {
    getClassAt: (contractAddress: string, blockIdentifier?: string) =>
      provider.getClassAt(
        contractAddress,
        blockIdentifier as Parameters<typeof provider.getClassAt>[1],
      ) as unknown as Promise<OnChainContractClass>,
  };

  const server = app.listen(env.PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`stellopay-backend listening on :${env.PORT}`);
  });

  // Setup graceful shutdown handling
  setupGracefulShutdown(server, closePool, env.SHUTDOWN_DRAIN_TIMEOUT_MS);

  void (async () => {
    await waitForDbReadiness();
    // eslint-disable-next-line no-console
    console.log("[startup] Database ready");

    // Verify ABI compatibility at startup unless explicitly skipped
    if (!env.SKIP_ABI_VERIFICATION) {
      try {
        // eslint-disable-next-line no-console
        console.log("[startup] Verifying ABI compatibility with deployed contracts...");

        const [escrowResult, agreementResult] = await Promise.all([
          verifyAbiCompatibility({
            provider: abiVerificationProvider,
            label: "PayrollEscrow",
            contractAddress: defaults.payrollEscrowAddress,
            bundledAbi: getEscrowAbi(),
            mode: env.ABI_VERIFICATION_MODE,
          }),
          verifyAbiCompatibility({
            provider: abiVerificationProvider,
            label: "WorkAgreement",
            contractAddress: defaults.workAgreementAddress,
            bundledAbi: getAgreementAbi(),
            mode: env.ABI_VERIFICATION_MODE,
          }),
        ]);

        // eslint-disable-next-line no-console
        console.log(escrowResult.message);
        // eslint-disable-next-line no-console
        console.log(agreementResult.message);

        if (!escrowResult.match || !agreementResult.match) {
          // eslint-disable-next-line no-console
          console.warn(
            "[startup] ⚠  ABI verification detected mismatches — event decoding may be unreliable",
          );
        }
      } catch (err) {
        const message = (err as Error).message;
        // eslint-disable-next-line no-console
        console.error(`[startup] ABI verification failed: ${message}`);

        // When mode is "fail" (default), verifyAbiCompatibility throws on mismatch.
        // Re-throw to abort startup.
        if (env.ABI_VERIFICATION_MODE === "fail") {
          // eslint-disable-next-line no-console
          console.error(
            "[startup] FATAL: ABI verification failed in fail-fast mode. " +
              "Set SKIP_ABI_VERIFICATION=true or ABI_VERIFICATION_MODE=warn to bypass.",
          );
          process.exit(1);
        }
      }
    } else {
      // eslint-disable-next-line no-console
      console.warn(
        "[startup] ⚠  ABI verification SKIPPED (SKIP_ABI_VERIFICATION=true). " +
          "Bundled ABIs may not match deployed contracts.",
      );
    }

    setApplicationReady(true);
    // eslint-disable-next-line no-console
    console.log("[startup] Application ready — serving traffic");
  })();
}
