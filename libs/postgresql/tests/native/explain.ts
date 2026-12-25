// `EXPLAIN` (ADR 0075 Decision 10.1 to 10.3, planner decisions X5, X6, X8 and X9 of PGS-07):
// PostgreSQL 18.7 runs the forms replay accepts without changing anything, and refuses the others
// with the SQLSTATE replay mirrors. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { accepted, refusals, setup } from "../explain-forms.ts";
import { rejected } from "./alter-index.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import { run } from "./materialized-view-indexes.ts";
import type { NativeServer } from "./server.ts";

/** What a plain `EXPLAIN` must leave as it found it. */
const state = `SELECT
  (SELECT string_agg(relname, ',' ORDER BY relname) FROM pg_class
    WHERE relnamespace = 'public'::regnamespace),
  (SELECT string_agg(name, ',') FROM pg_cursors),
  (SELECT setting FROM pg_settings WHERE name = 'search_path'),
  (SELECT count(*) FROM t) + (SELECT count(*) FROM u) + (SELECT count(*) FROM nr)`;

export const explainTests = (native: Native, server: NativeServer): void => {
  native("EXPLAIN: PostgreSQL runs the forms replay accepts, and they change nothing", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const sql of accepted) {
        await client.query("BEGIN");
        const before = await values(client, state);
        await client.query(sql);
        assert.deepEqual(await values(client, state), before, sql);
        await client.query("ROLLBACK");
      }
    }),
  );

  native("EXPLAIN: replay's refusals are PostgreSQL's", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const { engine, message, sql, sqlState } of refusals) {
        const refusal = await rejected(client, sql);
        assert.equal(refusal.code, sqlState, sql);
        assert.ok(refusal.message.includes(engine ?? message), `${sql}: ${refusal.message}`);
      }
    }),
  );

  native("EXPLAIN: a write is accepted read-only, and EXPLAIN counts as a query", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      // No transaction block is needed, and no cursor name is looked up.
      await client.query("EXPLAIN DECLARE c CURSOR FOR SELECT a FROM t");
      await client.query("BEGIN");
      await client.query("DECLARE c CURSOR FOR SELECT 1");
      await client.query("EXPLAIN DECLARE c CURSOR FOR SELECT a FROM t");
      await client.query("ROLLBACK");
      for (const sql of [
        "EXPLAIN INSERT INTO t VALUES (1)",
        "EXPLAIN CREATE TABLE x AS SELECT 1",
        "EXPLAIN REFRESH MATERIALIZED VIEW m",
      ]) {
        await client.query("BEGIN READ ONLY");
        await client.query(sql);
        const refusal = await rejected(client, "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        assert.equal(refusal.code, "25001", sql);
        await client.query("ROLLBACK");
      }
    }),
  );

  native("EXPLAIN: PREPARE TRANSACTION is refused after one that used temporaries", () =>
    server.withDatabase(async (client) => {
      await client.query("BEGIN");
      await client.query("EXPLAIN CREATE TEMP TABLE x AS SELECT 1");
      assert.equal((await rejected(client, "PREPARE TRANSACTION 'x'")).code, "0A000");
    }),
  );

  native("EXPLAIN EXECUTE: the arguments are evaluated", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const [at, sql] of [
        "EXPLAIN EXECUTE q(nextval('sq')::integer)",
        "EXPLAIN CREATE TABLE x AS EXECUTE q(nextval('sq')::integer)",
      ].entries()) {
        await client.query(sql);
        assert.deepEqual(
          await values(client, "SELECT last_value FROM sq"),
          [[String(at + 1)]],
          sql,
        );
      }
      await client.query("EXPLAIN SELECT nextval('sq')");
      assert.deepEqual(await values(client, "SELECT last_value FROM sq"), [["2"]]);
    }),
  );

  native("EXPLAIN ANALYZE REFRESH MATERIALIZED VIEW runs nothing", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      const rows = await values(client, "EXPLAIN ANALYZE REFRESH MATERIALIZED VIEW m");
      assert.deepEqual(rows, [["Utility statements have no plan structure"]]);
      assert.deepEqual(
        await values(client, "SELECT ispopulated FROM pg_matviews WHERE matviewname = 'm'"),
        [[false]],
      );
    }),
  );
};
