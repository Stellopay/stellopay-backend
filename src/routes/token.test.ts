import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { Contract } from "starknet";

const {
  callContract,
  contractCall,
  contractPopulate,
  envMock,
  getChainId,
  getNonceForAddress,
  requireSession,
  tokenContract,
} = vi.hoisted(() => {
  const contractCall = vi.fn();
  const contractPopulate = vi.fn();
  return {
    callContract: vi.fn(),
    contractCall,
    contractPopulate,
    envMock: { TOKEN_METADATA_CACHE_TTL_MS: 1_000 },
    getChainId: vi.fn(),
    getNonceForAddress: vi.fn(),
    requireSession: vi.fn(),
    tokenContract: { call: contractCall, populate: contractPopulate },
  };
});

vi.mock("../starknet/client.js", () => ({
  provider: {
    callContract,
    getNonceForAddress,
    getChainId,
  },
  staleProvider: {
    callContract,
  },
}));
vi.mock("../config.js", () => ({ env: envMock }));
vi.mock("../auth/session.js", () => ({ requireSession }));
vi.mock("starknet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("starknet")>();
  return {
    ...actual,
    Contract: vi.fn().mockImplementation(function () {
      return tokenContract;
    }),
  };
});

import {
  clearTokenMetadataCache,
  getTokenMetadata,
  getTokenMetadataBatch,
  tokenRouter,
} from "./token.js";

const CANONICAL_TOKEN = `0x${"0".repeat(61)}abc`;
const CANONICAL_WALLET = `0x${"0".repeat(61)}123`;
const CANONICAL_SPENDER = `0x${"0".repeat(61)}456`;
const CANONICAL_OWNER = `0x${"0".repeat(63)}1`;
const CANONICAL_ALLOWANCE_SPENDER = `0x${"0".repeat(63)}2`;

function mockMetadataCalls() {
  callContract.mockImplementation(({ entrypoint }: { entrypoint: string }) => {
    const values: Record<string, string[]> = {
      name: ["0x55534420436f696e"],
      symbol: ["0x55534443"],
      decimals: ["0x6"],
    };
    return Promise.resolve(values[entrypoint]);
  });
}

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1", tokenRouter);
  app.use(
    (error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error instanceof ZodError ? 400 : 500).json({ error: error.message });
    },
  );
  return app;
}

beforeEach(() => {
  clearTokenMetadataCache();
  callContract.mockReset();
  contractCall.mockReset();
  contractPopulate.mockReset();
  getChainId.mockReset();
  getNonceForAddress.mockReset();
  requireSession.mockReset();
  mockMetadataCalls();
});

afterEach(() => {
  clearTokenMetadataCache();
  vi.useRealTimers();
});

describe("token metadata TTL cache", () => {
  it("fetches metadata on a cache miss", async () => {
    const response = await request(makeApp()).get("/api/v1/token/0xabc/metadata");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      token: CANONICAL_TOKEN,
      name: "USD Coin",
      symbol: "USDC",
      decimals: 6,
    });
    expect(callContract).toHaveBeenCalledTimes(3);
    expect(callContract).toHaveBeenCalledWith({
      contractAddress: CANONICAL_TOKEN,
      entrypoint: "name",
      calldata: [],
    });
  });

  it("serves equivalent address variants from one cache entry within the TTL", async () => {
    const first = await getTokenMetadata("0xabc");
    const second = await getTokenMetadata("0X000ABC");

    expect(second).toBe(first);
    expect(callContract).toHaveBeenCalledTimes(3);
  });

  it("refetches expired metadata transparently", async () => {
    vi.useFakeTimers();
    await getTokenMetadata("0xabc");
    vi.advanceTimersByTime(envMock.TOKEN_METADATA_CACHE_TTL_MS + 1);

    const refreshed = await getTokenMetadata("0xabc");

    expect(refreshed.symbol).toBe("USDC");
    expect(callContract).toHaveBeenCalledTimes(6);
  });

  it("coalesces concurrent misses for the same token", async () => {
    const [first, second] = await Promise.all([
      getTokenMetadata("0xabc"),
      getTokenMetadata("0x0abc"),
    ]);

    expect(second).toBe(first);
    expect(callContract).toHaveBeenCalledTimes(3);
  });

  it("deduplicates canonical addresses in a bounded metadata batch", async () => {
    const metadata = await getTokenMetadataBatch(["0xabc", "0x0abc", "0xdef"]);

    expect(metadata.size).toBe(2);
    expect(metadata.get(CANONICAL_TOKEN)?.symbol).toBe("USDC");
    expect(metadata.has(`0x${"0".repeat(61)}def`)).toBe(true);
    expect(callContract).toHaveBeenCalledTimes(6);
  });

  it("does not cache a failed metadata lookup", async () => {
    callContract.mockRejectedValueOnce(new Error("RPC unavailable"));

    await expect(getTokenMetadata("0xabc")).rejects.toThrow("RPC unavailable");
    await expect(getTokenMetadata("0xabc")).resolves.toMatchObject({ symbol: "USDC" });
    expect(callContract).toHaveBeenCalledTimes(6);
  });

  it("accepts wrapped RPC results and preserves text that is not a short string", async () => {
    callContract.mockImplementation(({ entrypoint }: { entrypoint: string }) => {
      if (entrypoint === "name") return Promise.resolve({ result: ["plain-name"] });
      if (entrypoint === "symbol") return Promise.resolve(["0x55534443"]);
      return Promise.resolve(["0x6"]);
    });

    await expect(getTokenMetadata("0xabc")).resolves.toMatchObject({
      name: "plain-name",
      symbol: "USDC",
    });
  });

  it("rejects an unexpected RPC result without caching it", async () => {
    callContract.mockResolvedValue(undefined);

    await expect(getTokenMetadata("0xabc")).rejects.toThrow("Unexpected name result");
    expect(callContract).toHaveBeenCalledTimes(3);
  });

  it("rejects a malformed address with a 400", async () => {
    const response = await request(makeApp()).get("/api/v1/token/not-hex/metadata");

    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/hex string/);
    expect(callContract).not.toHaveBeenCalled();
  });

  it("returns a 404 for a well-formed but unknown address", async () => {
    callContract.mockRejectedValueOnce(new Error("Contract not found"));

    const response = await request(makeApp()).get("/api/v1/token/0xabcdef/metadata");

    expect(response.status).toBe(404);
    expect(response.body.error).toBe("Token not found");
    expect(callContract).toHaveBeenCalled();
  });

  it("preserves stale metadata when staleProvider serves a cached fallback", async () => {
    callContract.mockImplementation(({ entrypoint }: { entrypoint: string }) => {
      const values: Record<string, { value: string[]; stale: boolean }> = {
        name: { value: ["0x55534420436f696e"], stale: true },
        symbol: { value: ["0x55534443"], stale: true },
        decimals: { value: ["0x6"], stale: true },
      };
      return Promise.resolve(values[entrypoint]);
    });

    const response = await request(makeApp()).get("/api/v1/token/0xabc/metadata");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      token: CANONICAL_TOKEN,
      name: "USD Coin",
      symbol: "USDC",
      decimals: 6,
      stale: true,
    });
    expect(callContract).toHaveBeenCalledTimes(3);
  });
});

describe("existing token routes", () => {
  it("returns a bigint allowance", async () => {
    contractCall.mockResolvedValue(15n);

    const response = await request(makeApp()).get("/api/v1/token/0xabc/allowance/0x1/0x2");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      token: CANONICAL_TOKEN,
      owner: CANONICAL_OWNER,
      spender: CANONICAL_ALLOWANCE_SPENDER,
      allowance: "0xf",
    });
    expect(contractCall).toHaveBeenCalledWith("allowance", [
      CANONICAL_OWNER,
      CANONICAL_ALLOWANCE_SPENDER,
    ]);
    expect(Contract).toHaveBeenLastCalledWith({
      abi: expect.any(Array),
      address: CANONICAL_TOKEN,
      providerOrAccount: { callContract, getNonceForAddress, getChainId },
    });
  });

  it("unwraps an allowance result object", async () => {
    contractCall.mockResolvedValue({ allowance: 16n });

    const response = await request(makeApp()).get("/api/v1/token/0xabc/allowance/0x1/0x2");

    expect(response.status).toBe(200);
    expect(response.body.allowance).toBe("0x10");
  });

  it("rejects approve preparation without a valid session", async () => {
    requireSession.mockResolvedValue(false);

    const response = await request(makeApp()).post("/api/v1/prepare/token/0xabc/approve").send({
      wallet_address: "0x123",
      session_token: "session-token",
      spender: "0x456",
      amount: "5",
    });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Invalid session" });
    expect(requireSession).toHaveBeenCalledWith(CANONICAL_WALLET, "session-token");
    expect(contractPopulate).not.toHaveBeenCalled();
  });

  it("rejects a malformed session wallet before checking the session", async () => {
    const response = await request(makeApp()).post("/api/v1/prepare/token/0xabc/approve").send({
      wallet_address: "not-hex",
      session_token: "session-token",
      spender: "0x456",
      amount: "5",
    });

    expect(response.status).toBe(400);
    expect(requireSession).not.toHaveBeenCalled();
    expect(contractPopulate).not.toHaveBeenCalled();
    expect(getNonceForAddress).not.toHaveBeenCalled();
  });

  it("rejects a malformed spender before checking the session", async () => {
    const response = await request(makeApp()).post("/api/v1/prepare/token/0xabc/approve").send({
      wallet_address: "0x123",
      session_token: "session-token",
      spender: "not-hex",
      amount: "5",
    });

    expect(response.status).toBe(400);
    expect(requireSession).not.toHaveBeenCalled();
    expect(contractPopulate).not.toHaveBeenCalled();
    expect(getNonceForAddress).not.toHaveBeenCalled();
  });

  it("prepares an approve call for an authenticated wallet", async () => {
    requireSession.mockResolvedValue(true);
    contractPopulate.mockReturnValue({ entrypoint: "approve" });
    getNonceForAddress.mockResolvedValue("0x1");
    getChainId.mockResolvedValue("0x534e5f5345504f4c4941");

    const response = await request(makeApp()).post("/api/v1/prepare/token/0xabc/approve").send({
      wallet_address: "0x123",
      session_token: "session-token",
      spender: "0x456",
      amount: "5",
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      call: { entrypoint: "approve" },
      wallet_address: CANONICAL_WALLET,
      nonce: "0x1",
      chain_id: "0x534e5f5345504f4c4941",
    });
    expect(requireSession).toHaveBeenCalledWith(CANONICAL_WALLET, "session-token");
    expect(contractPopulate).toHaveBeenCalledWith("approve", [
      CANONICAL_SPENDER,
      { low: "5", high: "0" },
    ]);
    expect(getNonceForAddress).toHaveBeenCalledWith(CANONICAL_WALLET, "pending");
  });
});
