// ADR 0077 Decision 6.1: SQLite refuses virtual tables by name until it models them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  tables: [],
  virtualTables: [
    { definition: {}, identity: { catalog: "main", name: "docs" }, module: "fts5", name: "docs" },
  ],
};
const refusal =
  "Virtual table docs cannot be written: virtual tables are not supported in SQLite yet";

test("fromDatabaseSchema and lowerMigration refuse virtual tables by name", () => {
  for (const effect of [
    fromDatabaseSchema(model),
    lowerMigration({ procedures: [] }, { tables: [] }, model),
    lowerMigration({ procedures: [] }, model, { tables: [] }),
    lowerMigration({ procedures: [] }, model, model),
  ]) {
    const result = Effect.runSync(Effect.result<unknown, unknown, never>(effect));
    assert.ok(Result.isFailure(result));
    assert.equal((result.failure as Error).message, refusal);
  }
});
