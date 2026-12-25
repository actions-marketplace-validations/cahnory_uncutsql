// Maintenance and session commands (ADR 0075 Decisions 9 and 11, PGS-06-2): the parse refusals are
// PostgreSQL's, an option written twice takes the last value, and a read-only transaction accepts
// them all. Replay of VACUUM, ANALYZE and CHECKPOINT (PGS-06-4) refuses what PostgreSQL refuses and
// costs the relations it rewrites. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import type pg from "pg";

import type { DiffDiagnostic } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { optionRefusals, syntaxRefusals } from "../maintenance-forms.ts";
import {
  optionRefusals as acceptedOptions,
  costTables,
  nameRefusals,
  rewriteCases,
  skipped,
  vacuumOptionRefusals,
} from "../maintenance-runs.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

/** The message PostgreSQL refuses `sql` with, `undefined` when it runs. */
const refusal = async (client: pg.Client, sql: string): Promise<string | undefined> => {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
};

/** The diagnostics replay gives `sql`. */
const replayed = (sql: string): readonly string[] => {
  const result = Effect.runSync(
    Effect.result(dialect.toDatabaseSchema(Effect.runSync(dialect.parse(sql)), "after")),
  );
  return Result.isSuccess(result)
    ? []
    : (result.failure as unknown as { diagnostics: readonly DiffDiagnostic[] }).diagnostics.map(
        ({ message }) => message,
      );
};

/** The relations replay says `sql` rewrites after `costTables`, sorted. */
const costed = (sql: string): readonly string[] =>
  (
    Effect.runSync(dialect.toDataFlow!(Effect.runSync(dialect.parse(`${costTables}; ${sql};`)))).at(
      -1,
    )!.costs ?? []
  )
    .flatMap((item) => (item._tag === "Rewrite" ? [item.table.name] : []))
    .toSorted();

/** The file of each relation with storage in `public`. */
const files = async (client: pg.Client) => {
  const { rows } = await client.query<{ name: string; node: number }>(
    `SELECT relname AS name, relfilenode AS node FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'm')`,
  );
  return new Map(rows.map(({ name, node }) => [name, node]));
};

const setup = async (client: pg.Client) => {
  await client.query("CREATE TABLE t (a integer)");
  await client.query("CREATE INDEX i ON t (a)");
};

export const maintenanceTests = (native: Native, server: NativeServer) => {
  native("the parse refusals of maintenance commands are PostgreSQL's", () =>
    server.withDatabase(async (client) => {
      await setup(client);
      for (const [sql, message] of optionRefusals) {
        assert.equal(await refusal(client, sql), message, sql);
      }
      for (const sql of syntaxRefusals) {
        assert.match((await refusal(client, sql)) ?? "", /^syntax error/, sql);
      }
    }),
  );

  native("a maintenance option written twice takes the last value", () =>
    server.withDatabase(async (client) => {
      await setup(client);
      let notices = 0;
      client.on("notice", () => (notices += 1));
      assert.equal(await refusal(client, "VACUUM (PARALLEL 2, FULL, FULL false) t"), undefined);
      assert.equal(
        await refusal(client, "VACUUM (FULL false, FULL, PARALLEL 2) t"),
        "VACUUM FULL cannot be performed in parallel",
      );
      for (const sql of ["ANALYZE (V) t", "CLUSTER (V) t USING i"]) {
        notices = 0;
        await client.query(sql.replace("V", "VERBOSE, VERBOSE false"));
        assert.equal(notices, 0, sql);
        await client.query(sql.replace("V", "VERBOSE false, VERBOSE"));
        assert.ok(notices > 0, sql);
      }
      assert.equal(
        await refusal(client, "REINDEX (TABLESPACE pg_global, TABLESPACE pg_default) TABLE t"),
        undefined,
      );
      assert.equal(
        await refusal(client, "REINDEX (TABLESPACE pg_default, TABLESPACE pg_global) TABLE t"),
        "only shared relations can be placed in pg_global tablespace",
      );
    }),
  );

  native("a read-only transaction accepts maintenance and session commands", () =>
    server.withDatabase(async (client) => {
      await setup(client);
      await client.query("SET default_transaction_read_only = on");
      for (const sql of [
        "VACUUM t",
        "ANALYZE t",
        "CLUSTER t USING i",
        "CLUSTER",
        "REINDEX TABLE t",
        "REINDEX TABLE CONCURRENTLY t",
        "REINDEX (TABLESPACE pg_default) TABLE t",
        "CHECKPOINT",
        "DISCARD ALL",
        "SET default_transaction_read_only = on",
        "DISCARD TEMP",
        "DISCARD PLANS",
        "DISCARD SEQUENCES",
        "LOAD 'auto_explain'",
        "LISTEN c",
        "NOTIFY c",
        "UNLISTEN *",
      ]) {
        assert.equal(await refusal(client, sql), undefined, sql);
      }
    }),
  );

  const table = "CREATE TABLE t (a integer, b text)";

  native("replay refuses the options of VACUUM and ANALYZE as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      await client.query(table);
      for (const [sql, message] of vacuumOptionRefusals) {
        const state = message.startsWith("BUFFER_USAGE_LIMIT option")
          ? "22023"
          : message.startsWith("parallel workers")
            ? "42601"
            : "0A000";
        await assert.rejects(client.query(sql), { code: state, message }, sql);
        assert.deepEqual(replayed(`${table}; ${sql};`), [message], sql);
      }
      for (const sql of acceptedOptions) {
        await client.query(sql);
      }
    }),
  );

  native("replay refuses the names of VACUUM and ANALYZE as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      await client.query(table);
      for (const [sql, state, diagnostic] of nameRefusals) {
        // Replay words the refusal after the statement it names.
        const message = diagnostic.slice(diagnostic.lastIndexOf(": ") + 2);
        await assert.rejects(client.query(sql), { code: state, message }, sql);
      }
    }),
  );

  native("VACUUM and ANALYZE accept the relations they skip", () =>
    server.withDatabase(async (client) => {
      await client.query(skipped.setup);
      for (const sql of skipped.statements) {
        await client.query(sql);
      }
    }),
  );

  native("VACUUM is refused in a transaction block, and ANALYZE and CHECKPOINT run", () =>
    server.withDatabase(async (client) => {
      await client.query(table);
      for (const [sql, message] of [
        ["VACUUM", "VACUUM cannot run inside a transaction block"],
        ["VACUUM nope", "VACUUM cannot run inside a transaction block"],
        ["VACUUM (FULL, PARALLEL 2) t", "VACUUM FULL cannot be performed in parallel"],
      ] as const) {
        await client.query("BEGIN");
        await assert.rejects(client.query(sql), { message }, sql);
        await client.query("ROLLBACK");
        assert.deepEqual(replayed(`${table}; BEGIN; ${sql}; COMMIT;`), [message], sql);
      }
      for (const sql of ["BEGIN", "ANALYZE t", "CHECKPOINT", "COMMIT", "VACUUM t", "ANALYZE t"]) {
        await client.query(sql);
      }
    }),
  );

  native("the costs of VACUUM FULL name the relations PostgreSQL rewrites", () =>
    server.withDatabase(async (client) => {
      await client.query(costTables);
      for (const [sql, rewritten] of rewriteCases) {
        const before = await files(client);
        await client.query(sql);
        const changed = [...(await files(client))]
          .filter(([name, node]) => before.get(name) !== node)
          .map(([name]) => name)
          .toSorted();
        assert.deepEqual(changed, rewritten, sql);
        assert.deepEqual(costed(sql), rewritten, sql);
      }
    }),
  );
};
