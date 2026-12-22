import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";

const { select } = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock("../db/index.js", async () => ({
  readDb: { select },
  schema: await import("../db/schema.js"),
}));
vi.mock("../starknet/client.js", () => ({ agreementContract: vi.fn() }));

import { transactionsRouter } from "./transactions.js";

function query(rows: unknown[]) {
  const result = Promise.resolve(rows);
  const chain = {
    from: () => chain,
    where: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    then: result.then.bind(result),
  };
  return chain;
}

it("returns each escrow event once without referencing a payment row", async () => {
  const event = {
    id: "event-1",
    agreementId: "1",
    eventType: "Funded",
    amount: "1000000",
    employer: "0x123",
    to: "0x456",
    transactionHash: "0x123456789abcdef",
    createdAt: new Date("2026-01-01T00:00:00Z"),
  };
  const results = [
    [{ count: 0 }], [{ count: 1 }], [{ count: 0 }], [{ count: 0 }], [{ count: 0 }],
    [], [event], [], [], [],
    [{ id: "1", token: "0xabc", contractAddress: null }],
  ];
  for (const rows of results) select.mockReturnValueOnce(query(rows));

  const app = express();
  app.use(transactionsRouter);
  const response = await request(app).get("/transactions/0x123").expect(200);

  expect(response.body.transactions).toHaveLength(1);
  expect(response.body.transactions[0]).toMatchObject({ txHash: event.transactionHash });
});
