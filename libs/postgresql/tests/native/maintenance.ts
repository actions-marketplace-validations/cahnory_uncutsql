// Maintenance and session commands (ADR 0075 Decisions 9 and 11, PGS-06-2): the parse refusals are
// PostgreSQL's, an option written twice takes the last value, and a read-only transaction accepts
// them all. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type pg from "pg";

import { optionRefusals, syntaxRefusals } from "../maintenance-forms.ts";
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
};
