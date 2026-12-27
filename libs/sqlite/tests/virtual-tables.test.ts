// ADR 0077 Decision 6: virtual tables of the model are written back, and generation refuses them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, DatabaseVirtualTable } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, lowerMigration, toDatabaseSchema } from "../src/index.ts";

const docs: DatabaseVirtualTable = {
  definition: { columns: ["body"] },
  identity: { catalog: "main", name: "docs" },
  module: "fts4",
  name: "docs",
};
const model: DatabaseSchema = { tables: [], virtualTables: [docs] };

const failure = (effect: Effect.Effect<unknown, unknown>) => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result));
  return (result.failure as Error).message;
};

test("lowerMigration refuses virtual tables by name", () => {
  for (const effect of [
    lowerMigration({ procedures: [] }, { tables: [] }, model),
    lowerMigration({ procedures: [] }, model, { tables: [] }),
    lowerMigration({ procedures: [] }, model, model),
  ]) {
    assert.equal(
      failure(effect),
      "Virtual table docs cannot be written: virtual tables are not supported in SQLite yet",
    );
  }
});

test("fromDatabaseSchema writes virtual tables last, after tables, indexes, views and triggers", () => {
  const statements = Effect.runSync(
    dialect.parse(
      "CREATE VIEW v AS SELECT a FROM t; CREATE TABLE t (a); CREATE INDEX i ON t (a); CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END; CREATE VIRTUAL TABLE docs USING fts5(body);",
    ),
  );
  const database = Effect.runSync(toDatabaseSchema(statements));
  const written = Effect.runSync(fromDatabaseSchema(database));
  assert.deepEqual(
    written.map(({ _tag }) => _tag),
    ["CreateTable", "CreateIndex", "CreateView", "CreateTrigger", "CreateVirtualTable"],
  );
  assert.deepEqual(Effect.runSync(toDatabaseSchema(written)), database);
});

test("fromDatabaseSchema refuses a snapshot that SQL cannot say", () => {
  for (const [change, message] of [
    [{ definition: {} }, "Invalid SQLite virtual table docs in snapshot"],
    [
      { definition: { arguments: [[{ text: "a,b" }]] }, module: "nomod" },
      "Invalid virtual table module arguments",
    ],
    [{ module: "FTS5" }, 'Invalid or conflicting SQLite virtual table identity ["main","docs"]'],
  ] as const) {
    const found = failure(
      fromDatabaseSchema({ tables: [], virtualTables: [{ ...docs, ...change }] }),
    );
    assert.ok(found.includes(message.split(" identity")[0]!), found);
  }
});
