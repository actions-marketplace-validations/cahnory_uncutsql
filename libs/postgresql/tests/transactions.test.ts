// Replay of transactions and savepoints (ADR 0075 Decisions 3.2 to 3.4, PGS-02-4).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DiffDiagnostic, StatementFlow } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const combined = (documents: readonly string[]) => dialect.combineSchemas!(documents.map(parse));

const run = (...documents: readonly string[]) =>
  Effect.runSync(Effect.result(dialect.toDatabaseSchema(combined(documents), "after")));

const model = (...documents: readonly string[]) => {
  const result = run(...documents);
  if (Result.isFailure(result)) {
    assert.fail(JSON.stringify(result.failure, null, 2));
  }
  return result.success;
};

const diagnostics = (...documents: readonly string[]): readonly DiffDiagnostic[] => {
  const result = run(...documents);
  assert.ok(Result.isFailure(result), "expected a refusal");
  return (result.failure as unknown as { diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

/** `script` gives the model of `standing`, the script without what is rolled back. */
const restores = (script: string, standing: string) =>
  assert.deepStrictEqual(model(script), model(standing), script);

const table = "CREATE TABLE t (a integer, b text);";

test("nested savepoints and ROLLBACK TO, which keeps its savepoint", () => {
  const script = `BEGIN; ${table}
    SAVEPOINT one; ALTER TABLE t ADD c integer;
    SAVEPOINT two; ALTER TABLE t ADD d integer;
    ROLLBACK TO two; ALTER TABLE t ADD e integer;
    ROLLBACK TO one; ALTER TABLE t ADD f integer;
    ROLLBACK TO SAVEPOINT one; ALTER TABLE t ADD g integer;
    COMMIT;`;
  restores(script, `${table} ALTER TABLE t ADD g integer;`);
});

test("the latest savepoint of a name wins, and RELEASE drops it and those after it", () => {
  restores(
    `BEGIN; ${table}
     SAVEPOINT s; ALTER TABLE t ADD c integer;
     SAVEPOINT s; ALTER TABLE t ADD d integer;
     SAVEPOINT later; RELEASE SAVEPOINT s; ROLLBACK TO s; COMMIT;`,
    table,
  );
  restores(
    `BEGIN; ${table} SAVEPOINT s; ALTER TABLE t ADD c integer; RELEASE s; ROLLBACK;`,
    "SELECT 1;",
  );
});

test("AND CHAIN starts a transaction that a rollback undoes alone", () => {
  restores(
    `BEGIN; ${table} COMMIT AND CHAIN; ALTER TABLE t ADD c integer;
     ROLLBACK AND CHAIN; ALTER TABLE t ADD d integer; ROLLBACK;`,
    table,
  );
  restores(
    `BEGIN; ${table} ROLLBACK AND CHAIN; CREATE TABLE u (a int); COMMIT;`,
    "CREATE TABLE u (a int);",
  );
});

test("renames, drops, comments, privileges, roles, extensions and indexes are restored", () => {
  const setup = `CREATE ROLE r; ${table}
    CREATE TYPE s AS ENUM ('a'); CREATE SEQUENCE q; CREATE INDEX i ON t (a);
    COMMENT ON TABLE t IS 'kept';`;
  for (const undone of [
    "ALTER TABLE t RENAME TO u;",
    "DROP TABLE t;",
    "DROP INDEX i; DROP SEQUENCE q; DROP TYPE s;",
    "CREATE INDEX j ON t (b); ALTER INDEX i RENAME TO k;",
    "COMMENT ON TABLE t IS 'gone'; COMMENT ON INDEX i IS 'gone';",
    "GRANT SELECT ON t TO r;",
    "ALTER TABLE t OWNER TO r; CREATE ROLE other; GRANT r TO other; DROP ROLE other;",
    "CREATE EXTENSION citext; CREATE TABLE c (a citext);",
    "DROP EXTENSION plpgsql;",
    "CREATE SCHEMA n; CREATE TYPE n.e AS ENUM ('x'); CREATE TABLE n.t (a n.e);",
    "ALTER TYPE s ADD VALUE 'b';",
    "DECLARE EXTERNAL TYPE public.x AS ENUM ('x'); DECLARE EXTERNAL TABLE public.o (a int PRIMARY KEY); CREATE TABLE v (a x REFERENCES o, b x);",
  ]) {
    restores(`${setup} BEGIN; ${undone} ROLLBACK;`, setup);
    restores(`${setup} BEGIN; SAVEPOINT s; ${undone} ROLLBACK TO s; COMMIT;`, setup);
  }
});

test("a state restored twice is restored twice", () => {
  restores(
    `${table} BEGIN; SAVEPOINT s; CREATE INDEX i ON t (a); ROLLBACK TO s;
     CREATE INDEX i ON t (b); ROLLBACK TO s; CREATE INDEX i ON t (a, b); COMMIT;`,
    `${table} CREATE INDEX i ON t (a, b);`,
  );
});

test("temporary tables are restored, and go with an undone creation", () => {
  const temporary = "CREATE TEMPORARY TABLE x (a int) ON COMMIT DROP;";
  // After the commit the name is free: the late statement has no collision.
  assert.deepEqual(
    diagnostics(`BEGIN; ${temporary} ROLLBACK; BEGIN; ${temporary} COMMIT; ${temporary}`).map(
      ({ code }) => code,
    ),
    ["StatementAfterCommit"],
  );
  // The drop is undone: the table is still there.
  const kept = "CREATE TEMPORARY TABLE x (a int);";
  assert.deepEqual(
    diagnostics(`${kept} BEGIN; DROP TABLE x; ROLLBACK; ${kept}`).map(({ code }) => code),
    ["RelationNameCollision"],
  );
  // `COMMIT AND CHAIN` drops the `ON COMMIT DROP` tables too.
  model(`BEGIN; ${temporary} COMMIT AND CHAIN; ${temporary} COMMIT;`);
});

test("each document has its own transaction", () => {
  const found = diagnostics(`BEGIN; ${table}`, "ROLLBACK;");
  assert.deepEqual(
    found.map(({ code, document }) => [code, document]),
    [["UnmatchedTransaction", 1]],
  );
  // A transaction left open keeps its changes.
  assert.deepStrictEqual(model(`BEGIN; ${table}`, "SELECT 1;"), model(table));
});

test("UnmatchedTransaction at its statement, with PostgreSQL's messages", () => {
  const none = "there is no transaction in progress";
  const missing = 'savepoint "s" does not exist';
  for (const [script, at, message] of [
    ["BEGIN; BEGIN;", 1, "there is already a transaction in progress"],
    ["COMMIT;", 0, none],
    ["END;", 0, none],
    ["ROLLBACK;", 0, none],
    ["ABORT;", 0, none],
    ["COMMIT AND CHAIN;", 0, "COMMIT AND CHAIN can only be used in transaction blocks"],
    ["ROLLBACK AND CHAIN;", 0, "ROLLBACK AND CHAIN can only be used in transaction blocks"],
    ["SAVEPOINT s;", 0, "SAVEPOINT can only be used in transaction blocks"],
    ["RELEASE s;", 0, "RELEASE SAVEPOINT can only be used in transaction blocks"],
    ["ROLLBACK TO s;", 0, "ROLLBACK TO SAVEPOINT can only be used in transaction blocks"],
    [
      "LOCK TABLE nothing IN ACCESS EXCLUSIVE MODE;",
      0,
      "LOCK TABLE can only be used in transaction blocks",
    ],
    ["BEGIN; SAVEPOINT s; RELEASE s; ROLLBACK TO s;", 3, missing],
    ["BEGIN; SAVEPOINT s; ROLLBACK; BEGIN; RELEASE s;", 4, missing],
  ] as const) {
    assert.deepEqual(
      diagnostics(script).map((item) => [item.code, item.statement, item.message]),
      [["UnmatchedTransaction", at, message]],
      script,
    );
  }
});

test("COMMIT AND CHAIN and a first ROLLBACK do not end the migration's envelope", () => {
  model(`BEGIN; ${table} COMMIT AND CHAIN; INSERT INTO t (a) VALUES (1); COMMIT;`);
  model(`BEGIN; ROLLBACK; CREATE TABLE u (a int); INSERT INTO u VALUES (1); BEGIN; COMMIT;`);
});

const flows = (sql: string): readonly StatementFlow[] =>
  Effect.runSync(dialect.toDataFlow!(parse(sql)));

test("the flows of undone statements keep their costs and have no steps", () => {
  const change = "ALTER TABLE t ALTER COLUMN a TYPE bigint; DELETE FROM t;";
  const standing = flows(`${table} BEGIN; ${change} COMMIT;`).slice(2, 4);
  const undone = flows(`${table} BEGIN; ${change} ROLLBACK;`).slice(2, 4);
  assert.ok(standing[0]!.costs!.length > 0);
  assert.deepEqual(
    undone.map((flow) => ("steps" in flow ? [flow._tag, flow.steps, flow.costs] : flow._tag)),
    standing.map((flow) => ["StructureFlow", [], flow.costs]),
  );
});

test("ON COMMIT acts on the flows at every commit and never at a rollback", () => {
  const temporary =
    "CREATE TEMP TABLE d (a int) ON COMMIT DELETE ROWS; CREATE TEMP TABLE x (a int) ON COMMIT DROP;";
  const after = (end: string) => flows(`BEGIN; ${temporary} ${end};`).slice(3);
  for (const end of ["COMMIT", "COMMIT AND CHAIN"]) {
    assert.deepEqual(
      after(end).map((flow) => flow._tag),
      ["StructureFlow", "DataFlow"],
      end,
    );
  }
  assert.deepEqual(
    after("ROLLBACK").map((flow) => [flow._tag, "steps" in flow ? flow.steps : undefined]),
    [["StructureFlow", []]],
  );
});

test("a rollback restores the role, and LOCAL ends with the transaction", () => {
  const setup = "CREATE ROLE r; CREATE ROLE o;";
  restores(
    `${setup} BEGIN; SET ROLE r; ROLLBACK; CREATE TABLE t (a int);`,
    `${setup} CREATE TABLE t (a int);`,
  );
  restores(
    `${setup} BEGIN; SET ROLE r; SAVEPOINT s; SET ROLE o; ROLLBACK TO s; CREATE TABLE t (a int); COMMIT;`,
    `${setup} SET ROLE r; CREATE TABLE t (a int);`,
  );
  restores(
    `${setup} BEGIN; SET LOCAL ROLE r; COMMIT AND CHAIN; CREATE TABLE t (a int); COMMIT;`,
    `${setup} CREATE TABLE t (a int);`,
  );
});
