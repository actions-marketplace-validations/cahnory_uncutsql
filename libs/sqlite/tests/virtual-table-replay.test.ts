// Virtual tables in replay (ADR 0077 Decisions 6 and 8), against node:sqlite.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError, StatementFlow } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, sqliteModel, toDatabaseSchema } from "../src/index.ts";

const { toDataFlow } = sqliteModel();

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const combined = (documents: readonly string[]) => dialect.combineSchemas!(documents.map(parse));
const model = (...documents: string[]) => Effect.runSync(toDatabaseSchema(combined(documents)));
const refusals = (...documents: string[]) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(combined(documents))));
  return Result.isSuccess(result)
    ? []
    : (result.failure as SchemaDiffError).diagnostics.map(({ code, message }) => ({
        code,
        message,
      }));
};

/** The message of SQLite on `sql`, or `undefined` when it runs. */
const engine = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  } finally {
    database.close();
  }
};

/** Both accept the script. */
const accepted = (sql: string) => {
  assert.equal(engine(sql), undefined, sql);
  assert.deepEqual(refusals(sql), [], sql);
};

/** SQLite refuses the script with `message`, and replay with the code and that message. */
const refused = (sql: string, code: string, message: string) => {
  assert.equal(engine(sql), message, sql);
  const found = refusals(sql);
  assert.deepEqual(
    found.map((item) => item.code),
    [code],
    sql,
  );
  assert.ok(found[0]!.message.endsWith(message), found[0]!.message);
};

const u = "CREATE TABLE t (a); CREATE VIRTUAL TABLE u USING fts5(a, b);";
const aux = "ATTACH ':memory:' AS aux;";

const virtualNames = (sql: string) =>
  (model(sql).virtualTables ?? []).map(({ identity }) => `${identity.catalog}.${identity.name}`);

test("a virtual table is created in main, temp and an attached schema, which ends", () => {
  const sql = `${aux} CREATE VIRTUAL TABLE a USING fts5(x); CREATE VIRTUAL TABLE temp.b USING FTS5(x);
    CREATE VIRTUAL TABLE aux.c USING fts5(x);`;
  accepted(sql);
  assert.deepEqual(virtualNames(sql), ["main.a", "temp.b"]);
  assert.deepEqual(model("CREATE VIRTUAL TABLE Docs USING 'FTS5'(body  TEXT)").virtualTables, [
    {
      definition: { arguments: [[{ text: "body" }, { spaced: true, text: "TEXT" }]] },
      identity: { catalog: "main", name: "docs" },
      module: "fts5",
      name: "Docs",
    },
  ]);
  assert.deepEqual(
    model("CREATE VIRTUAL TABLE t USING m").virtualTables,
    model("CREATE VIRTUAL TABLE t USING m()").virtualTables,
  );
});

test("a virtual table shares the relation name space", () => {
  for (const [sql, message] of [
    [`${u} CREATE VIRTUAL TABLE u USING fts5(a);`, "the name is taken by a virtual table"],
    [`${u} CREATE VIRTUAL TABLE t USING fts5(a);`, "the name is taken by a table"],
    [`${u} CREATE TABLE u (a);`, "the name is taken by a virtual table"],
    [`${u} CREATE VIEW u AS SELECT 1;`, "the name is taken by a virtual table"],
    [`${u} CREATE INDEX u ON t (a);`, "the name is taken by a virtual table"],
  ] as const) {
    assert.ok(engine(sql), sql);
    const found = refusals(sql);
    assert.deepEqual(
      found.map((item) => item.code),
      ["RelationNameCollision"],
      sql,
    );
    assert.ok(found[0]!.message.endsWith(message), found[0]!.message);
  }
});

test("IF NOT EXISTS has no effect over an equal virtual table only", () => {
  accepted(`${u} CREATE VIRTUAL TABLE IF NOT EXISTS u USING FTS5(a, b);`);
  for (const sql of [
    `${u} CREATE VIRTUAL TABLE IF NOT EXISTS u USING nomod;`,
    `${u} CREATE VIRTUAL TABLE IF NOT EXISTS t USING fts5(a);`,
    `${u} CREATE TABLE IF NOT EXISTS u (a);`,
  ]) {
    assert.equal(engine(sql), undefined, sql);
    assert.deepEqual(
      refusals(sql).map((item) => item.code),
      ["IgnoredIfNotExists"],
      sql,
    );
  }
});

test("DROP TABLE drops a virtual table, DROP VIEW does not", () => {
  for (const sql of [
    `${u} DROP TABLE u; CREATE TABLE u (a);`,
    "CREATE VIRTUAL TABLE temp.v USING fts5(a); DROP TABLE v;",
    `${aux} CREATE VIRTUAL TABLE aux.v USING fts5(a); DROP TABLE aux.v; CREATE TABLE aux.v (a);`,
  ]) {
    accepted(sql);
    assert.deepEqual(virtualNames(sql), [], sql);
  }
  assert.equal(engine(`${u} DROP VIEW u;`), "use DROP TABLE to delete table u");
  assert.deepEqual(refusals(`${u} DROP VIEW u;`), [
    { code: "WrongObjectKind", message: "DROP VIEW u: u is a virtual table, not a view" },
  ]);
  // A view that still reads it is left unresolved.
  assert.deepEqual(
    refusals(`${u} CREATE VIEW v AS SELECT a FROM u; DROP TABLE u;`).map((item) => item.code),
    ["UndeclaredTable"],
  );
});

test("ALTER TABLE, indexes and triggers are refused as SQLite refuses them", () => {
  for (const [sql, message] of [
    ["ALTER TABLE u ADD COLUMN c", "virtual tables may not be altered"],
    ["ALTER TABLE u RENAME COLUMN a TO c", 'cannot rename columns of virtual table "u"'],
    ["ALTER TABLE u DROP COLUMN a", 'cannot drop column from virtual table "u"'],
    ["ALTER TABLE u ALTER COLUMN a SET NOT NULL", 'cannot edit constraints of virtual table "u"'],
    ["ALTER TABLE u ALTER COLUMN a DROP NOT NULL", 'cannot edit constraints of virtual table "u"'],
    ["ALTER TABLE u ADD CHECK (a > 0)", 'cannot edit constraints of virtual table "u"'],
    ["ALTER TABLE u DROP CONSTRAINT c", 'cannot edit constraints of virtual table "u"'],
    ["CREATE INDEX i ON u (a)", "virtual tables may not be indexed"],
    ["CREATE INDEX IF NOT EXISTS main.i ON u (zz)", "virtual tables may not be indexed"],
    [
      "CREATE TRIGGER x AFTER INSERT ON u BEGIN SELECT 1; END",
      "cannot create triggers on virtual tables",
    ],
    [
      "CREATE TRIGGER x INSTEAD OF INSERT ON u BEGIN SELECT 1; END",
      "cannot create triggers on virtual tables",
    ],
    [
      "CREATE TEMP TRIGGER x AFTER DELETE ON u BEGIN SELECT 1; END",
      "cannot create triggers on virtual tables",
    ],
  ] as const) {
    refused(`${u} ${sql};`, "IncompatibleChange", message);
  }
});

test("RENAME TO rewrites views, triggers and foreign keys as SQLite does", () => {
  const sql = `CREATE TABLE t (a); CREATE VIRTUAL TABLE u USING fts5(a);
    CREATE TABLE child (p REFERENCES u (a));
    CREATE VIEW v AS SELECT a FROM u;
    CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO u VALUES (new.a); END;
    ALTER TABLE u RENAME TO w;`;
  accepted(sql);
  const database = new DatabaseSync(":memory:");
  database.exec(sql);
  const rows = database
    .prepare("SELECT sql FROM sqlite_schema WHERE name IN ('w', 'child', 'v', 'x')")
    .all() as { sql: string }[];
  database.close();
  const native = model("CREATE TABLE t (a);", ...rows.map((row) => `${row.sql};`));
  assert.deepEqual(virtualNames(sql), ["main.w"]);
  const found = model(sql);
  assert.deepEqual(found.views, native.views);
  assert.deepEqual(found.triggers, native.triggers);
  assert.deepEqual(
    found.tables.find((table) => table.name === "child"),
    native.tables.find((table) => table.name === "child"),
  );
});

test("RENAME TO works for the shipped modules only", () => {
  for (const module of [
    "fts5(a)",
    "fts4(a)",
    "fts3(a)",
    "rtree(id, a, b)",
    "geopoly()",
    "dbstat",
  ]) {
    accepted(`CREATE VIRTUAL TABLE x USING ${module}; ALTER TABLE x RENAME TO y;`);
  }
  assert.deepEqual(refusals("CREATE VIRTUAL TABLE x USING nomod; ALTER TABLE x RENAME TO y;"), [
    { code: "IncompatibleChange", message: "ALTER TABLE x RENAME TO y: no such module: nomod" },
  ]);
  assert.deepEqual(
    refusals(`${u} ALTER TABLE u RENAME TO t;`).map((item) => item.code),
    ["DuplicateTable"],
  );
});

test("foreign keys, views, temp triggers and trigger bodies may name a virtual table", () => {
  accepted(`${u} CREATE TABLE child (p REFERENCES u);
    CREATE VIEW v AS SELECT a, rank FROM u WHERE u MATCH 'x';
    CREATE VIEW w AS SELECT * FROM u('x');
    CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO u VALUES (new.a, 1); DELETE FROM u WHERE a = 1; END;
    CREATE TEMP TRIGGER y AFTER INSERT ON t BEGIN SELECT a FROM u; END;`);
});

test("rollback restores virtual tables, and EXPLAIN changes nothing", () => {
  for (const [sql, names] of [
    ["BEGIN; CREATE VIRTUAL TABLE a USING fts5(x); ROLLBACK;", []],
    [`${u} BEGIN; DROP TABLE u; ROLLBACK;`, ["main.u"]],
    [`${u} SAVEPOINT s; ALTER TABLE u RENAME TO w; ROLLBACK TO s; RELEASE s;`, ["main.u"]],
    ["EXPLAIN CREATE VIRTUAL TABLE a USING fts5(x);", []],
  ] as const) {
    accepted(sql);
    assert.deepEqual(virtualNames(sql), names, sql);
  }
});

test("ANALYZE and REINDEX take a virtual table; only ANALYZE locks its schema", () => {
  accepted(`${u} ANALYZE u; ANALYZE main.u; REINDEX u; REINDEX main.u;`);
  const open = `${aux} CREATE VIRTUAL TABLE aux.v USING fts5(a); BEGIN;`;
  accepted(`${open} REINDEX aux.v; DETACH aux; COMMIT;`);
  refused(`${open} ANALYZE aux.v; DETACH aux;`, "IncompatibleChange", "database aux is locked");
});

test("an unknown module is recorded, read and written as opaque", () => {
  const sql = `CREATE TABLE t (a INTEGER NOT NULL);
    CREATE VIRTUAL TABLE m USING nomod(anything, x = 1);
    INSERT INTO t SELECT whatever FROM m;
    INSERT INTO m (p, q) VALUES (1, 2);
    UPDATE m SET p = 1 WHERE q = 2;
    DELETE FROM m;`;
  const flows = Effect.runSync(toDataFlow(parse(sql))) as readonly Extract<
    StatementFlow,
    { _tag: "DataFlow" }
  >[];
  const [, , read, insert, update, remove] = flows;
  assert.equal(read!.reads, "every table");
  assert.equal(read!.rows.shape._tag, "Opaque");
  assert.ok(read!.assignments.every(({ value }) => value._tag === "Opaque"));
  for (const flow of [insert!, update!, remove!]) {
    assert.equal(flow.mayAbort, true);
    assert.equal(flow.rows.shape._tag, "Opaque");
    assert.deepEqual(flow.target, { catalog: "main", name: "m" });
    assert.ok(flow.assignments.every(({ value }) => value._tag === "Opaque"));
  }
  assert.equal(update!.reads, "every table");
  assert.equal(remove!.reads, "every table");
});

test("creating, renaming and dropping a virtual table are steps on a table", () => {
  const flows = Effect.runSync(
    toDataFlow(
      parse(`CREATE VIRTUAL TABLE a USING fts5(x); CREATE VIRTUAL TABLE IF NOT EXISTS a USING fts5(x);
        ALTER TABLE a RENAME TO b; DROP TABLE b;`),
    ),
  );
  const a = { catalog: "main", name: "a" };
  const b = { catalog: "main", name: "b" };
  assert.deepEqual(
    flows.map((flow) => (flow._tag === "StructureFlow" ? flow.steps : undefined)),
    [
      [{ _tag: "TableCreated", columns: [], table: a }],
      [],
      [{ _tag: "TableRenamed", from: a, to: b }],
      [{ _tag: "TableDropped", table: b }],
    ],
  );
  assert.deepEqual(
    flows.map((flow) => flow.costs?.map((cost) => cost._tag)),
    [["Lock"], undefined, undefined, undefined],
  );
});

test("virtual tables round-trip through the model", () => {
  const database = model(
    "CREATE VIRTUAL TABLE a USING m; CREATE VIRTUAL TABLE temp.b USING m(,x (y), 'z')",
  );
  const written = Effect.runSync(fromDatabaseSchema(database));
  assert.deepEqual(Effect.runSync(toDatabaseSchema(written)), database);
});
