// Transactions and savepoints (ADR 0075 Decision 3.2, PGS-02-4): after a rollback, the replay,
// written back by `fromDatabaseSchema`, gives PostgreSQL's catalog. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { throughModel } from "./table-properties.ts";

const setup = `CREATE TABLE t (a integer NOT NULL, b text);
CREATE INDEX t_a ON t (a);
CREATE TYPE e AS ENUM ('a');
CREATE SEQUENCE q;
COMMENT ON TABLE t IS 'kept';\n`;

const changes = `CREATE TABLE u (id serial PRIMARY KEY, x e);
ALTER TABLE t ADD c integer;
ALTER TABLE t RENAME TO renamed;
DROP INDEX t_a;
CREATE INDEX renamed_b ON renamed (b);
ALTER TYPE e ADD VALUE 'b';
ALTER SEQUENCE q INCREMENT BY 5;
COMMENT ON TABLE renamed IS 'gone';`;

const scripts: readonly (readonly [name: string, script: string])[] = [
  ["ROLLBACK", `${setup}BEGIN;\n${changes}\nROLLBACK;`],
  [
    "ROLLBACK TO",
    `${setup}BEGIN;
CREATE TABLE kept (a integer);
SAVEPOINT s;
${changes}
ROLLBACK TO s;
CREATE INDEX t_b ON t (b);
COMMIT;`,
  ],
];

export const transactionTests = (native: Native, server: NativeServer): void => {
  for (const [name, script] of scripts) {
    native(`after ${name}, the catalog is the model's`, () =>
      server.withDatabase(async (client) => {
        // One query per statement: a multi-statement query is a transaction of its own.
        for (const statement of script.split(";\n")) {
          await client.query(statement);
        }
        const direct = await catalogSnapshot(client);
        const written = await throughModel(script);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }
};
