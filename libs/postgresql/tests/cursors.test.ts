// `DECLARE`, `FETCH`, `MOVE` and `CLOSE` in replay and data flows (ADR 0075 Decision 7, planner
// decisions E8 to E10 of PGS-04).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { combineDocuments } from "../src/documents.ts";
import { dialect } from "../src/index.ts";
import { cursorsOf } from "../src/model/cursors.ts";
import { scriptDiagnostics } from "../src/script-diagnostics.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (sql: string) => run(dialect.parse(sql));

type Failure = { diagnostics: readonly { code: string; message: string }[] };

const failures = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result)
    ? (result.failure as Failure).diagnostics.map(({ code, message }) => `${code}: ${message}`)
    : [];

const replay = (sql: string) => run(Effect.result(dialect.toDatabaseSchema(parse(sql))));
const diagnostics = (sql: string) => failures(replay(sql));

const flows = (sql: string) => run(dialect.toDataFlow!(parse(sql)));

/** The writes of each statement from `from`: its flows' tags and side writes. */
const writes = (sql: string, from: number) =>
  flows(sql)
    .filter((flow) => flow.statement >= from)
    .map((flow) =>
      flow._tag === "DataFlow"
        ? `${flow.statement} ${flow.write}${flow.sideWrites === "every table" ? " every" : ""}`
        : `${flow.statement} structure`,
    );

const table = "CREATE TABLE t (a integer PRIMARY KEY, b text);";
const c = "DECLARE c CURSOR FOR SELECT a FROM t";
const held = "DECLARE c CURSOR WITH HOLD FOR SELECT a FROM t";

const refuses = (script: string, ...expected: readonly string[]) => {
  assert.deepEqual(diagnostics(`${table} ${script}`), expected, script);
};

const exists = 'DuplicateCursor: DECLARE c: cursor "c" already exists';
const missing = (verb: string) => `UndeclaredCursor: ${verb} c: cursor "c" does not exist`;

test("a name is declared once and used while open", () => {
  refuses(`BEGIN; ${c}; FETCH c; MOVE c; CLOSE c; ${c}; COMMIT;`);
  refuses(`BEGIN; ${c}; ${c}; COMMIT;`, exists);
  refuses("FETCH c;", missing("FETCH"));
  refuses("MOVE c;", missing("MOVE"));
  refuses("CLOSE c;", missing("CLOSE"));
  refuses("CLOSE ALL;");
  refuses(`BEGIN; ${c}; CLOSE ALL; FETCH c; COMMIT;`, missing("FETCH"));
});

test("a cursor without WITH HOLD ends with its transaction", () => {
  // What follows a COMMIT of the envelope is late too.
  for (const end of ["COMMIT", "COMMIT AND CHAIN", "ROLLBACK", "PREPARE TRANSACTION 'g'"]) {
    const found = diagnostics(table + " BEGIN; " + c + "; " + end + "; FETCH c;");
    assert.equal(found.includes(missing("FETCH")), true, end);
  }
  refuses(`${held}; FETCH c;`);
  refuses(`BEGIN; ${held}; COMMIT AND CHAIN; ROLLBACK; FETCH c;`);
  refuses(`BEGIN; ${held}; ROLLBACK; FETCH c;`, missing("FETCH"));
});

test("a rollback closes what it undoes declared and restores nothing", () => {
  refuses(`BEGIN; SAVEPOINT s; ${held}; ROLLBACK TO s; FETCH c; COMMIT;`, missing("FETCH"));
  refuses(
    `BEGIN; SAVEPOINT s; SAVEPOINT u; ${c}; RELEASE u; ROLLBACK TO s; FETCH c; COMMIT;`,
    missing("FETCH"),
  );
  refuses(`BEGIN; ${c}; SAVEPOINT s; CLOSE c; ROLLBACK TO s; FETCH c; COMMIT;`, missing("FETCH"));
  refuses(`BEGIN; ${c}; SAVEPOINT s; FETCH c; ROLLBACK TO s; FETCH c; COMMIT;`);
});

test("PostgreSQL's refusals of a DECLARE", () => {
  const locked = (options: string) =>
    `BEGIN; DECLARE c ${options} FOR SELECT a FROM t FOR UPDATE; COMMIT;`;
  refuses(
    locked("CURSOR WITH HOLD"),
    "IncompatibleChange: DECLARE c: DECLARE CURSOR WITH HOLD ... FOR UPDATE is not supported",
  );
  refuses(
    locked("SCROLL CURSOR"),
    "IncompatibleChange: DECLARE c: DECLARE SCROLL CURSOR ... FOR UPDATE is not supported",
  );
  refuses(
    locked("INSENSITIVE CURSOR"),
    "IncompatibleChange: DECLARE c: DECLARE INSENSITIVE CURSOR ... FOR UPDATE is not valid",
  );
  refuses(locked("NO SCROLL CURSOR"));
  // A locking clause of a subquery is not the cursor query's.
  refuses(
    "BEGIN; DECLARE c SCROLL CURSOR FOR SELECT * FROM (SELECT a FROM t FOR UPDATE) s; COMMIT;",
  );
  refuses("BEGIN; DECLARE c SCROLL CURSOR FOR SELECT 1 FOR UPDATE; COMMIT;");
  assert.throws(
    () => parse("DECLARE c CURSOR FOR WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d"),
    /data-modifying statements in WITH/,
  );
  refuses(c, "UnmatchedTransaction: DECLARE CURSOR can only be used in transaction blocks");
  assert.equal(
    diagnostics("BEGIN; DECLARE c CURSOR FOR SELECT a FROM u; COMMIT;")[0]!.split(":")[0],
    "UndeclaredTable",
  );
});

test("a DECLARE after COMMIT and a locking query in a read-only transaction", () => {
  refuses(
    `BEGIN; COMMIT; ${held}; FETCH c; MOVE c; CLOSE c;`,
    ...["DECLARE CURSOR", "FETCH", "MOVE", "CLOSE CURSOR"].map(
      (tag) =>
        `StatementAfterCommit: ${tag} comes after COMMIT: the migration runner runs only steps after COMMIT, so write it between BEGIN and COMMIT`,
    ),
  );
  refuses(
    `BEGIN READ ONLY; ${c} FOR UPDATE; COMMIT;`,
    "ReadOnlyTransaction: cannot execute SELECT FOR UPDATE in a read-only transaction",
  );
  refuses(`BEGIN READ ONLY; ${c}; FETCH c; MOVE c; CLOSE c; COMMIT;`);
});

test("PREPARE TRANSACTION refuses a WITH HOLD cursor declared in the transaction", () => {
  const refusal =
    "IncompatibleChange: cannot PREPARE a transaction that has created a cursor WITH HOLD";
  refuses(`BEGIN; ${held}; PREPARE TRANSACTION 'g';`, refusal);
  refuses(`BEGIN; ${held}; CLOSE c; PREPARE TRANSACTION 'g';`);
  refuses(`${held}; BEGIN; PREPARE TRANSACTION 'g'; FETCH c;`);
});

test("a NO SCROLL cursor only scans forward", () => {
  const backward = "IncompatibleChange: FETCH c: cursor can only scan forward";
  const script = (direction: string, scroll: string) =>
    `BEGIN; DECLARE c ${scroll} CURSOR FOR SELECT a FROM t; FETCH ${direction} FROM c; COMMIT;`;
  for (const direction of [
    "PRIOR",
    "LAST",
    "BACKWARD",
    "BACKWARD 0",
    "BACKWARD ALL",
    "FORWARD -1",
    "ABSOLUTE -2",
    "RELATIVE -1",
    "-1",
  ]) {
    refuses(script(direction, "NO SCROLL"), backward);
    refuses(script(direction, "SCROLL"));
    refuses(script(direction, ""));
  }
  for (const direction of [
    "NEXT",
    "FIRST",
    "ALL",
    "0",
    "FORWARD 0",
    "BACKWARD -1",
    "ABSOLUTE 0",
    "ABSOLUTE 2",
    "RELATIVE 0",
  ]) {
    refuses(script(direction, "NO SCROLL"));
  }
});

test("the state of each statement: cursor, position, held", () => {
  const found = cursorsOf(
    parse(
      `BEGIN; ${held}; FETCH 0 c; FETCH c; MOVE 0 c; MOVE ALL c; MOVE c; COMMIT; FETCH ABSOLUTE 0 c; FETCH c;`,
    ),
  );
  const state = (at: number) => [found[at]?.cursor, found[at]?.positioned, found[at]?.held];
  assert.deepEqual([2, 3, 4, 5, 6, 8, 9].map(state), [
    [1, false, false],
    [1, false, false],
    [1, true, false],
    [1, true, false],
    [1, false, false],
    [1, true, true],
    [1, false, true],
  ]);
  assert.deepEqual(found[7]?.kept, [1]);
});

test("each document starts with no cursor", () => {
  const statements = combineDocuments([parse(`${table} ${held};`), parse("FETCH c;")]);
  assert.deepEqual(failures(run(Effect.result(dialect.toDatabaseSchema(statements)))), [
    missing("FETCH"),
  ]);
});

test("DECLARE has its query's flows; FETCH, MOVE and CLOSE none", () => {
  const sql = `${table} BEGIN; ${c}; FETCH c; MOVE c; CLOSE c; COMMIT;`;
  assert.deepEqual(writes(sql, 2), [
    "2 none",
    "3 structure",
    "4 structure",
    "5 structure",
    "6 structure",
  ]);
  const [declared] = flows(sql).filter((flow) => flow.statement === 2);
  const [query] = flows(`${table} BEGIN; SELECT a FROM t;`).filter((flow) => flow.statement === 2);
  assert.deepEqual(declared, query);
});

test("a cursor whose query may write gives its write again", () => {
  const setup = `${table} CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1';`;
  const calling = "CURSOR WITH HOLD FOR SELECT f() FROM t";
  assert.deepEqual(
    writes(
      `${setup} BEGIN; DECLARE c ${calling}; FETCH c; MOVE c; COMMIT AND CHAIN; FETCH c; COMMIT;`,
      3,
    ),
    [
      "3 none every",
      "4 none every",
      "5 none every",
      "6 structure",
      "6 none every",
      "7 none every",
      "8 structure",
    ],
  );
  // Without WITH HOLD the COMMIT runs nothing; an undone cursor writes nothing.
  assert.deepEqual(writes(`${setup} BEGIN; DECLARE c CURSOR FOR SELECT f(); COMMIT;`, 3), [
    "3 none every",
    "4 structure",
  ]);
  assert.deepEqual(writes(`${setup} BEGIN; DECLARE c ${calling}; FETCH c; ROLLBACK;`, 3), [
    "3 structure",
    "4 structure",
    "5 structure",
  ]);
});

test("the set_config calls of a cursor's query may not run exactly once", () => {
  assert.match(
    diagnostics(
      "BEGIN; DECLARE c CURSOR FOR SELECT set_config('search_path', 'o', false); COMMIT;",
    )[0]!,
    /^OpaqueStatement: set_config\('search_path', …\) that may not run exactly once/,
  );
});

test("a cursor's query is told as a data statement of kind query", () => {
  const told: string[] = [];
  run(
    dialect.toDatabaseSchema(parse(`${table} BEGIN; ${c}; COMMIT;`), "after", {
      onDataStatement: (use) => void told.push(`${use.kind} ${use.print}`),
    }),
  );
  assert.deepEqual(told, [`query ${c}`]);
});

test("the editor shows an undeclared cursor", () => {
  const { shown } = scriptDiagnostics(parse("FETCH c;"));
  assert.deepEqual(
    [...shown.values()].flat().map((item) => item.code),
    ["UndeclaredCursor"],
  );
});
