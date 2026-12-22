import { describe, it, expect, beforeEach, vi } from "vitest";
import request from "supertest";
import express from "express";

/**
 * End-to-end lifecycle test over the agreement, escrow and transactions
 * routers. Uses an in-memory DB double instead of a real Postgres instance so
 * the suite is deterministic and self-contained in CI.
 */

type Row = Record<string, any>;
type ColRef = { __col: true; table: string; column: string };
type Ctx = { baseTable: string; row: Row; joinedTable?: string; joinedRow?: Row };
type Pred =
  | { type: "eq"; col: ColRef; value: any }
  | { type: "and" | "or"; preds: Pred[] }
  | { type: "in"; col: ColRef; values: any[] }
  | { type: "cmp"; op: "gte" | "lte"; col: ColRef; value: any }
  | { type: "raw"; text: string };

const {
  store,
  schemaMock,
  dbMock,
  mockProvider,
  mockAgreement,
  mockEscrow,
  USDC_TOKEN,
} = vi.hoisted(() => {
  const USDC_TOKEN = "0x053b40a647cedfca6ca84f542a0fe36736031905a9639a7f19a3c1e66bfd5080";
  const store: Record<string, Row[]> = {
    agreements: [],
    payments: [],
    escrowEvents: [],
    agreementEvents: [],
    employees: [],
    milestones: [],
  };

  const makeTable = (name: string) =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "__table") return name;
          if (prop === "then") return undefined;
          return { __col: true, table: name, column: String(prop) } as ColRef;
        },
      },
    ) as { __table: string } & Record<string, any>;

  const schemaMock = {
    agreements: makeTable("agreements"),
    payments: makeTable("payments"),
    escrowEvents: makeTable("escrowEvents"),
    agreementEvents: makeTable("agreementEvents"),
    employees: makeTable("employees"),
    milestones: makeTable("milestones"),
  };

  function resolveCol(col: ColRef, ctx: Ctx): any {
    if (col.table === ctx.baseTable) return ctx.row[col.column];
    if (col.table === ctx.joinedTable) return ctx.joinedRow?.[col.column];
    return ctx.row[col.column];
  }

  function evalPred(pred: Pred | undefined, ctx: Ctx): boolean {
    if (!pred) return true;
    switch (pred.type) {
      case "eq": {
        const left = resolveCol(pred.col, ctx);
        const right =
          pred.value && typeof pred.value === "object" && pred.value.__col
            ? resolveCol(pred.value as ColRef, ctx)
            : pred.value;
        return left === right || (left != null && right != null && String(left) === String(right));
      }
      case "and":
        return pred.preds.every((p) => evalPred(p, ctx));
      case "or":
        return pred.preds.some((p) => evalPred(p, ctx));
      case "in":
        return pred.values.includes(resolveCol(pred.col, ctx));
      case "cmp": {
        const left = resolveCol(pred.col, ctx);
        const l = left instanceof Date ? left.getTime() : left;
        const r = pred.value instanceof Date ? pred.value.getTime() : pred.value;
        return pred.op === "gte" ? l >= r : l <= r;
      }
      case "raw":
        return !pred.text.includes("FALSE");
    }
  }

  const dbMock: any = {
    select: (selection?: Record<string, any>) => {
      const state: {
        baseTable?: string;
        join?: { table: string; cond: Pred; inner: boolean };
        where?: Pred;
        orderBy: Array<ColRef | { __desc?: ColRef }>;
        limit?: number;
        offset?: number;
      } = { orderBy: [] };

      const execute = (): any[] => {
        const baseTable = state.baseTable!;
        const baseRows = store[baseTable] ?? [];
        let rows: Ctx[] = baseRows.map((row) => ({ baseTable, row }));

        if (state.join) {
          const { table, cond, inner } = state.join;
          const joinedRows = store[table] ?? [];
          const joinedCtxs: Ctx[] = [];
          for (const ctx of rows) {
            const matches = joinedRows.filter((joinedRow) =>
              evalPred(cond, { ...ctx, joinedTable: table, joinedRow }),
            );
            if (matches.length === 0) {
              if (!inner) joinedCtxs.push(ctx);
            } else {
              for (const joinedRow of matches) {
                joinedCtxs.push({ ...ctx, joinedTable: table, joinedRow });
              }
            }
          }
          rows = joinedCtxs;
        }

        rows = rows.filter((ctx) => evalPred(state.where, ctx));

        if (state.orderBy.length > 0) {
          rows.sort((a, b) => {
            for (const order of state.orderBy) {
              const desc = Boolean(
                order && typeof order === "object" && "__desc" in order && (order as any).__desc,
              );
              const col = desc ? (order as { __desc: ColRef }).__desc : (order as ColRef);
              const av = resolveCol(col, a);
              const bv = resolveCol(col, b);
              const cmp =
                av instanceof Date && bv instanceof Date
                  ? av.getTime() - bv.getTime()
                  : typeof av === "number" && typeof bv === "number"
                    ? av - bv
                    : String(av ?? "").localeCompare(String(bv ?? ""));
              if (cmp !== 0) return desc ? -cmp : cmp;
            }
            return 0;
          });
        }

        const start = state.offset ?? 0;
        const end = state.limit !== undefined ? start + state.limit : undefined;
        rows = rows.slice(start, end);

        if (!selection) {
          return rows.map((ctx) => ({ ...ctx.row }));
        }
        if (selection.count) {
          return [{ count: String(rows.length) }];
        }
        return rows.map((ctx) => {
          const out: Row = {};
          for (const [key, ref] of Object.entries(selection)) {
            if (ref && typeof ref === "object" && ref.__col) {
              out[key] = resolveCol(ref, ctx);
            } else {
              out[key] = ref;
            }
          }
          return out;
        });
      };

      const chain: any = {
        from(table: { __table: string }) {
          state.baseTable = table.__table;
          return chain;
        },
        innerJoin(table: { __table: string }, cond: Pred) {
          state.join = { table: table.__table, cond, inner: true };
          return chain;
        },
        leftJoin(table: { __table: string }, cond: Pred) {
          state.join = { table: table.__table, cond, inner: false };
          return chain;
        },
        where(pred: Pred) {
          state.where = pred;
          return chain;
        },
        orderBy(...orders: Array<ColRef | { __desc?: ColRef }>) {
          state.orderBy = orders;
          return chain;
        },
        limit(n: number) {
          state.limit = n;
          return chain;
        },
        offset(n: number) {
          state.offset = n;
          return chain;
        },
        for() {
          return chain;
        },
        then(resolve: (value: any) => void, reject?: (reason?: unknown) => void) {
          return Promise.resolve()
            .then(() => resolve(execute()))
            .catch(reject);
        },
      };
      return chain;
    },
    insert(table: { __table: string }) {
      return {
        values: async (data: Row) => {
          (store[table.__table] ??= []).push({ ...data });
        },
      };
    },
    update(table: { __table: string }) {
      return {
        set(data: Row) {
          return {
            where: async (pred: Pred) => {
              for (const row of store[table.__table] ?? []) {
                if (evalPred(pred, { baseTable: table.__table, row })) {
                  Object.assign(row, data);
                }
              }
            },
          };
        },
      };
    },
    delete(table: { __table: string }) {
      return {
        where: async (pred: Pred) => {
          store[table.__table] = (store[table.__table] ?? []).filter(
            (row) => !evalPred(pred, { baseTable: table.__table, row }),
          );
        },
      };
    },
  };

  const mockProvider = {
    getNonceForAddress: vi.fn().mockResolvedValue("0x1"),
    getChainId: vi.fn().mockResolvedValue("0x534e5f4d41494e"),
  };

  const mockAgreement = {
    populate: vi.fn((entrypoint: string, calldata: unknown[]) => ({
      contractAddress: "0xmock",
      entrypoint,
      calldata,
    })),
    get_token: vi.fn().mockResolvedValue(USDC_TOKEN),
    get_status: vi.fn().mockResolvedValue(0n),
  };

  const mockEscrow = {
    populate: vi.fn((entrypoint: string, calldata: unknown[]) => ({
      contractAddress: "0xmock",
      entrypoint,
      calldata,
    })),
    get_agreement_balance: vi.fn().mockResolvedValue(0n),
    get_agreement_employer: vi.fn().mockResolvedValue("0x0"),
  };

  return {
    store,
    schemaMock,
    dbMock,
    mockProvider,
    mockAgreement,
    mockEscrow,
    USDC_TOKEN,
  };
});

vi.mock("../db/index.js", () => ({
  db: dbMock,
  readDb: dbMock,
  schema: schemaMock,
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: ColRef, value: any): Pred => ({ type: "eq", col, value }),
  and: (...preds: Pred[]): Pred => ({ type: "and", preds }),
  or: (...preds: Pred[]): Pred => ({ type: "or", preds }),
  inArray: (col: ColRef, values: any[]): Pred => ({ type: "in", col, values }),
  gte: (col: ColRef, value: any): Pred => ({ type: "cmp", op: "gte", col, value }),
  lte: (col: ColRef, value: any): Pred => ({ type: "cmp", op: "lte", col, value }),
  lt: (col: ColRef, value: any): Pred => ({ type: "cmp", op: "lte", col, value }),
  desc: (col: ColRef) => ({ __desc: col }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]): Pred => ({
    type: "raw",
    text: strings.join("") + values.join(""),
  }),
  count: () => ({ __count: true }),
  SQL: class SQL {},
}));

vi.mock("../config.js", () => ({
  env: {
    LOG_LEVEL: "info",
    TOKEN_STRK: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
    TOKEN_USDC: USDC_TOKEN,
    TOKEN_USDT: "0x02ab8758891e84b968ff11361789070c6b1af2df618d6d2f4a78b0757573c6eb",
  },
  defaults: {
    payrollEscrowAddress: "0x0",
    workAgreementAddress: "0x0",
  },
  abiPaths: { escrow: null, agreement: null },
}));

vi.mock("../starknet/client.js", () => ({
  provider: mockProvider,
  agreementContract: vi.fn(() => mockAgreement),
  escrowContract: vi.fn(() => mockEscrow),
}));

vi.mock("../auth/session.js", () => ({
  requireSession: vi.fn().mockResolvedValue(true),
}));

import { agreementRouter } from "./agreement.js";
import { escrowRouter, clearEscrowIdempotencyStore } from "./escrow.js";
import { transactionsRouter } from "./transactions.js";
import { db, schema } from "../db/index.js";
import { eq } from "drizzle-orm";
import { normalizeStarknetAddress } from "../utils/address.js";

// Setup Express application mounting the relevant routers
const app = express();
app.use(express.json());
app.use(agreementRouter);
app.use(escrowRouter);
app.use(transactionsRouter);
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(err?.status ?? 500).json({ error: err?.message ?? "Internal error" });
});

describe("Escrow & Agreement End-to-End Lifecycle E2E", () => {
  const contractAddress = normalizeStarknetAddress(
    "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  );
  const escrowAddress = normalizeStarknetAddress(
    "0x0223456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  );
  const employerAddress = normalizeStarknetAddress(
    "0x0333333333333333333333333333333333333333333333333333333333333333"
  );
  const contributorAddress = normalizeStarknetAddress(
    "0x0444444444444444444444444444444444444444444444444444444444444444"
  );
  const tokenAddress = normalizeStarknetAddress(
    "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"
  );

  const agreementId = "1001";
  const sessionToken = "valid_session_token_12345";
  const fundingAmount = "1000000000000000000"; // 1 token (18 decimals)

  beforeEach(async () => {
    clearEscrowIdempotencyStore();

    // Clean up test records
    await db.delete(schema.payments).where(eq(schema.payments.agreementId, agreementId));
    await db.delete(schema.escrowEvents).where(eq(schema.escrowEvents.agreementId, agreementId));
    await db.delete(schema.agreementEvents).where(eq(schema.agreementEvents.agreementId, agreementId));
    await db.delete(schema.agreements).where(eq(schema.agreements.id, agreementId));
  });

  it("drives the full agreement, funding, activation, event indexing, and release lifecycle", async () => {
    // -------------------------------------------------------------------------
    // Step 1: Seed Initial Agreement Record in Database
    // -------------------------------------------------------------------------
    await db.insert(schema.agreements).values({
      id: agreementId,
      contractAddress: contractAddress,
      employer: employerAddress,
      contributor: contributorAddress,
      token: tokenAddress,
      totalAmount: fundingAmount,
      paidAmount: "0",
      status: 0, // Pending / Unfunded
      mode: 0,   // Escrow mode
      createdAt: new Date(),
    });

    // Verify seeded state via GET route
    const statusRes = await request(app)
      .get(`/agreement/${contractAddress}/get_status/${agreementId}`)
      .expect(200);

    expect(statusRes.body).toEqual({
      agreement_id: agreementId,
      status: 0,
      source: "indexed",
    });

    // -------------------------------------------------------------------------
    // Step 2: Failure Branch - Attempt release before funding
    // -------------------------------------------------------------------------
    const releasePayload = {
      wallet_address: employerAddress,
      session_token: sessionToken,
      agreement_id: agreementId,
      to: contributorAddress,
      amount: fundingAmount,
    };

    const failReleaseRes = await request(app)
      .post(`/prepare/escrow/${escrowAddress}/release`)
      .set("Idempotency-Key", "idempotency-key-early-release")
      .send(releasePayload)
      .expect(400);

    expect(failReleaseRes.body).toEqual({
      error: "Insufficient agreement balance",
    });

    // Confirm DB state remains unaltered
    const dbPaymentsBefore = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.agreementId, agreementId));
    expect(dbPaymentsBefore).toHaveLength(0);

    // -------------------------------------------------------------------------
    // Step 3: Funding Phase
    // -------------------------------------------------------------------------
    const fundPrepRes = await request(app)
      .post(`/prepare/escrow/${escrowAddress}/fund_agreement`)
      .send({
        wallet_address: employerAddress,
        session_token: sessionToken,
        agreement_id: agreementId,
        employer: employerAddress,
        amount: fundingAmount,
      })
      .expect(200);

    expect(fundPrepRes.body).toHaveProperty("call");

    // Index the Funded event (simulating indexer processing on-chain event)
    await db.insert(schema.escrowEvents).values({
      id: "tx_fund_1001_0",
      contractAddress: escrowAddress,
      agreementId: agreementId,
      eventType: "Funded",
      amount: fundingAmount,
      employer: employerAddress,
      to: escrowAddress,
      blockNumber: 100,
      transactionHash: "0xfund1001hash",
      createdAt: new Date(),
    });

    // Verify balance is now updated via API
    const balanceRes = await request(app)
      .get(`/escrow/${escrowAddress}/get_agreement_balance/${agreementId}`)
      .expect(200);

    expect(balanceRes.body).toEqual({
      agreement_id: agreementId,
      balance: fundingAmount,
      source: "indexed",
    });

    // -------------------------------------------------------------------------
    // Step 4: Agreement Activation
    // -------------------------------------------------------------------------
    await request(app)
      .post(`/prepare/agreement/${contractAddress}/activate`)
      .send({
        wallet_address: employerAddress,
        session_token: sessionToken,
        agreement_id: agreementId,
      })
      .expect(200);

    // Update agreement status and index Activation event
    await db
      .update(schema.agreements)
      .set({ status: 1 }) // 1 = Active
      .where(eq(schema.agreements.id, agreementId));

    await db.insert(schema.agreementEvents).values({
      id: "tx_act_1001_0",
      contractAddress: contractAddress,
      agreementId: agreementId,
      eventType: "AgreementActivated",
      blockNumber: 101,
      transactionHash: "0xact1001hash",
      createdAt: new Date(),
    });

    // -------------------------------------------------------------------------
    // Step 5: Payment Release Phase
    // -------------------------------------------------------------------------
    const releasePrepRes = await request(app)
      .post(`/prepare/escrow/${escrowAddress}/release`)
      .set("Idempotency-Key", "idempotency-key-valid-release")
      .send(releasePayload)
      .expect(200);

    expect(releasePrepRes.body).toHaveProperty("call");

    // Index Released and PaymentSent events upon transaction execution
    await db.insert(schema.escrowEvents).values({
      id: "tx_rel_1001_0",
      contractAddress: escrowAddress,
      agreementId: agreementId,
      eventType: "Released",
      amount: fundingAmount,
      employer: employerAddress,
      to: contributorAddress,
      blockNumber: 102,
      transactionHash: "0xrel1001hash",
      createdAt: new Date(),
    });

    await db.insert(schema.payments).values({
      id: "tx_pay_1001_0",
      agreementId: agreementId,
      contractAddress: contractAddress,
      eventType: "PaymentSent",
      from: employerAddress,
      to: contributorAddress,
      token: tokenAddress,
      amount: fundingAmount,
      blockNumber: 102,
      transactionHash: "0xrel1001hash",
      createdAt: new Date(),
    });

    await db
      .update(schema.agreements)
      .set({ paidAmount: fundingAmount, status: 2 }) // 2 = Completed
      .where(eq(schema.agreements.id, agreementId));

    // -------------------------------------------------------------------------
    // Step 6: Final Assertions Across Routers & Unified Feed
    // -------------------------------------------------------------------------
    // 1. Escrow balance should now resolve to 0
    const finalBalanceRes = await request(app)
      .get(`/escrow/${escrowAddress}/get_agreement_balance/${agreementId}`)
      .expect(200);

    expect(finalBalanceRes.body.balance).toBe("0");

    // 2. Agreement status should be Completed (2)
    const finalStatusRes = await request(app)
      .get(`/agreement/${contractAddress}/get_status/${agreementId}`)
      .expect(200);

    expect(finalStatusRes.body.status).toBe(2);

    // 3. Transactions route should reflect all merged events
    const txFeedRes = await request(app)
      .get(`/transactions/${employerAddress}`);

    expect(txFeedRes.status, JSON.stringify(txFeedRes.body)).toBe(200);

    expect(txFeedRes.body.total).toBeGreaterThanOrEqual(3);
    const txTypes = txFeedRes.body.transactions.map((t: { type: string }) => t.type);
    expect(txTypes).toContain("Agreement Activated");
    expect(txTypes).toContain("Agreement Funded");
    expect(txTypes).toContain("Payment Sent");
  });
});
