// Cursors (ADR 0075 Decision 7, PGS-04-4): what replay refuses of `DECLARE`, `FETCH`, `MOVE` and
// `CLOSE` is what PostgreSQL refuses, with its message, and the cursors it holds open are those of
// `pg_cursors`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import type pg from "pg";

import { dialect } from "../../src/index.ts";
import { cursorsOf } from "../../src/model/cursors.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { firstError, refusalDisagreements, replayedScript } from "./session-settings.ts";

/** The diagnostic code of each SQLSTATE these scripts get. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "25006": "ReadOnlyTransaction",
  "25P01": "UnmatchedTransaction",
  "34000": "UndeclaredCursor",
  "42P03": "DuplicateCursor",
  "42P11": "IncompatibleChange",
};

const table = "CREATE TABLE t (a integer PRIMARY KEY, b text)";
const filled = [table, "INSERT INTO t VALUES (1, 'x'), (2, 'y'), (3, 'z')"];
const c = "DECLARE c CURSOR FOR SELECT a FROM t";
const held = "DECLARE c CURSOR WITH HOLD FOR SELECT a FROM t";
const locking = "SELECT a FROM t FOR UPDATE";

/** Which locking clauses count: those of the cursor's query itself. */
const lockingQueries = [
  locking,
  "SELECT a FROM t FOR SHARE",
  "TABLE t FOR NO KEY UPDATE",
  "SELECT * FROM (SELECT a FROM t FOR UPDATE) s",
  "SELECT * FROM (SELECT a FROM t) s FOR UPDATE",
  "SELECT * FROM (SELECT 1) s FOR UPDATE",
  "SELECT 1 FOR UPDATE",
  "WITH w AS (SELECT a FROM t) SELECT * FROM w FOR UPDATE",
  "WITH w AS (SELECT a FROM t FOR UPDATE) SELECT * FROM w",
  "SELECT (SELECT a FROM t FOR UPDATE LIMIT 1) FROM t",
];

const refusals: readonly (readonly string[])[] = [
  ...["WITH HOLD", "SCROLL", "INSENSITIVE"].flatMap((option) =>
    lockingQueries.map((query) => [
      ...filled,
      "BEGIN",
      option === "WITH HOLD"
        ? `DECLARE c CURSOR WITH HOLD FOR ${query}`
        : `DECLARE c ${option} CURSOR FOR ${query}`,
    ]),
  ),
  [table, c],
  [table, `DECLARE c SCROLL CURSOR FOR ${locking}`],
  [table, "BEGIN", c, c],
  [table, held, held],
  [table, "FETCH c"],
  [table, "MOVE c"],
  [table, "CLOSE c"],
  [table, "CLOSE ALL"],
  [table, "BEGIN READ ONLY", `${c} FOR UPDATE`],
  [table, "BEGIN READ ONLY", c, "FETCH c", "MOVE c", "CLOSE c"],
  [table, "BEGIN", held, "PREPARE TRANSACTION 'g'"],
  [table, "BEGIN", "CREATE TEMPORARY TABLE u (a integer)", held, "PREPARE TRANSACTION 'g'"],
];

/** Scripts after which `pg_cursors` lists what replay holds open. */
const lifetimes: readonly (readonly string[])[] = [
  ["BEGIN", c, "COMMIT"],
  ["BEGIN", c, "COMMIT AND CHAIN"],
  ["BEGIN", held, "COMMIT AND CHAIN", "ROLLBACK"],
  ["BEGIN", c, "ROLLBACK"],
  ["BEGIN", held, "ROLLBACK"],
  ["BEGIN", held, "COMMIT"],
  [held, "BEGIN", "ROLLBACK"],
  ["BEGIN", "SAVEPOINT s", held, "ROLLBACK TO s"],
  ["BEGIN", c, "SAVEPOINT s", "ROLLBACK TO s"],
  ["BEGIN", "SAVEPOINT s", "SAVEPOINT u", c, "RELEASE u", "ROLLBACK TO s"],
  ["BEGIN", c, "SAVEPOINT s", "CLOSE c", "ROLLBACK TO s"],
  [held, "BEGIN", "CLOSE c", "ROLLBACK"],
];

const directions = [
  "NEXT",
  "PRIOR",
  "FIRST",
  "LAST",
  "ABSOLUTE 2",
  "ABSOLUTE 0",
  "ABSOLUTE -2",
  "RELATIVE 2",
  "RELATIVE 0",
  "RELATIVE -1",
  "RELATIVE -2",
  "0",
  "2",
  "-1",
  "ALL",
  "FORWARD",
  "FORWARD 0",
  "FORWARD -1",
  "FORWARD ALL",
  "BACKWARD",
  "BACKWARD 0",
  "BACKWARD -1",
  "BACKWARD ALL",
];

export const cursorTests = (native: Native, server: NativeServer): void => {
  native("the refusals of cursors are PostgreSQL's", async () => {
    assert.deepEqual(await refusalDisagreements(server, refusals, codes), []);
  });

  native("a data-modifying WITH in a DECLARE is refused as PostgreSQL refuses it", () =>
    server.withDatabase(async (client) => {
      const sql = "DECLARE c CURSOR FOR WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d";
      const error = await firstError(client, [table, "BEGIN", sql]);
      assert.equal(error?.code, "0A000");
      await assert.rejects(Effect.runPromise(dialect.parse(sql)), (failure: Error) =>
        failure.message.includes(error.message),
      );
    }),
  );

  native("the cursors replay holds open are those of pg_cursors", async () => {
    for (const script of lifetimes) {
      await server.withDatabase(async (client) => {
        assert.equal(await firstError(client, [table, ...script]), undefined, script.join("; "));
        const { rows } = await client.query<{ name: string }>(
          "SELECT name FROM pg_cursors WHERE name <> ''",
        );
        const statements = await Effect.runPromise(
          dialect.parse(`${[table, ...script, "FETCH c"].join(";\n")};`),
        );
        assert.deepEqual(
          cursorsOf(statements).at(-1)?.cursor === undefined ? [] : ["c"],
          rows.map((row) => row.name),
          script.join("; "),
        );
      });
    }
  });

  native("a NO SCROLL cursor refuses the directions PostgreSQL always refuses", () =>
    server.withDatabase(async (client) => {
      await firstError(client, filled);
      const disagreements: string[] = [];
      for (const verb of ["FETCH", "MOVE"]) {
        for (const direction of directions) {
          const statement = `${verb} ${direction} FROM c`;
          const errors: (pg.DatabaseError | undefined)[] = [];
          for (const before of [[], ["FETCH 2 FROM c"]]) {
            const declare = "DECLARE c NO SCROLL CURSOR FOR SELECT a FROM t";
            errors.push(await firstError(client, ["BEGIN", declare, ...before, statement]));
            await client.query("ROLLBACK");
          }
          const always = errors.every((error) => error?.code === "55000");
          const found = await replayedScript([
            table,
            "BEGIN",
            "DECLARE c NO SCROLL CURSOR FOR SELECT a FROM t",
            statement,
            "COMMIT",
          ]);
          const agrees = always
            ? found[0]?.code === "IncompatibleChange" &&
              found[0].message.endsWith(errors[0]!.message)
            : found.length === 0;
          if (!agrees) {
            disagreements.push(
              `${statement}: ${errors.map((error) => error?.code).join(", ")}, replay says ${JSON.stringify(found)}`,
            );
          }
        }
      }
      assert.deepEqual(disagreements, []);
    }),
  );

  native("a cursor's volatile function runs at each FETCH and at the COMMIT that keeps it", () =>
    server.withDatabase(async (client) => {
      const setup = [
        ...filled,
        "CREATE TABLE log (n integer)",
        "CREATE FUNCTION w() RETURNS integer LANGUAGE sql AS 'INSERT INTO log VALUES (1) RETURNING n'",
      ];
      assert.equal(await firstError(client, setup), undefined);
      const logged = async () =>
        (await client.query<{ n: number }>("SELECT count(*)::integer AS n FROM log")).rows[0]!.n;
      await client.query("BEGIN");
      await client.query("DECLARE c CURSOR WITH HOLD FOR SELECT w() FROM t");
      assert.equal(await logged(), 0);
      await client.query("FETCH c");
      assert.equal(await logged(), 1);
      await client.query("COMMIT");
      // PostgreSQL rewinds the cursor and runs the query to its end.
      assert.equal(await logged(), 4);
    }),
  );
};
