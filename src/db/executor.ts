import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { db, schema } from "./index.js";

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Query executor shared by a database connection and its transactions. */
export type DbExecutor = NodePgDatabase<typeof schema> | DbTransaction;
