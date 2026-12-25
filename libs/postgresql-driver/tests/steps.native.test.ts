// The maintenance steps after COMMIT (ADR 0075 Decision 14): VACUUM, ANALYZE, CLUSTER and REINDEX
// run, are recorded, resume and replay as `adopt` runs them. The environment variables of
// `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import type { MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations } from "../src/index.ts";
import { replay, withReplayDatabase } from "../src/replay.ts";
import { historyRows, rowsOf, verify } from "./migrations.ts";
import { progressRows, whileHeld, withLockTimeout, withTablespace } from "./sessions.ts";

const server = nativeServer();

const space = `uncutsql_steps_${process.pid}`;

const urlOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

/** Migration `id`: `body` in the envelope, then `steps`. */
const migration = (
  id: number,
  body: readonly string[],
  steps: readonly string[] = [],
): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...body, "COMMIT", ...steps].map((statement) => `${statement};\n`).join(""),
  });

/** The model the dialect's replay gives for `sources`, after `declarations`. */
const modelOf = (sources: readonly MigrationSource[], declarations: readonly string[]) =>
  Effect.runPromise(
    Effect.forEach([...declarations, ...sources.map(({ sql }) => sql)], (sql) =>
      dialect.parse(sql),
    ).pipe(Effect.flatMap((parts) => dialect.toDatabaseSchema(dialect.combineSchemas!(parts)))),
  );

const apply = async (
  target: string,
  sources: readonly MigrationSource[],
  declarations: readonly string[] = [],
) =>
  Effect.runPromise(applyMigrations(target, sources, await modelOf(sources, declarations), verify));

/** A replay of the whole prefix, as `adopt` runs it, records what `apply` did. */
const replaysAs = async (client: pg.Client, sources: readonly MigrationSource[]) => {
  const url = await urlOf(client);
  const snapshots = await Effect.runPromise(
    withReplayDatabase({ session: client, url }, {}, (session) => replay(session, sources)),
  );
  assert.deepEqual(rowsOf(snapshots), await historyRows(client));
};

const column = async (client: pg.Client, sql: string) =>
  (await client.query(sql)).rows.map((row) => Object.values(row)[0]);

const clusteredIndexes = (client: pg.Client) =>
  column(
    client,
    "SELECT c.relname::text FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid WHERE x.indisclustered ORDER BY 1",
  );

const indexesIn = (client: pg.Client) =>
  column(
    client,
    `SELECT c.relname::text FROM pg_class c JOIN pg_tablespace s ON s.oid = c.reltablespace
    WHERE s.spcname = '${space}' ORDER BY 1`,
  );

const tables = [
  "CREATE TABLE public.t (id integer CONSTRAINT t_pkey PRIMARY KEY, a integer)",
  "CREATE INDEX t_a ON public.t (a)",
  "CREATE TABLE public.p (id integer, a integer) PARTITION BY RANGE (id)",
  "CREATE TABLE public.p1 PARTITION OF public.p FOR VALUES FROM (0) TO (10)",
  "CREATE TABLE public.p2 PARTITION OF public.p FOR VALUES FROM (10) TO (20)",
  "CREATE INDEX p_a ON public.p (a)",
  "CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.t",
  "CREATE INDEX m_a ON public.m (a)",
  "CREATE TABLE public.u (a integer)",
  "CREATE INDEX u_a ON public.u (a)",
];

test("every maintenance step runs after COMMIT and replays", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const sources = [
      migration(1, tables),
      migration(
        2,
        ["INSERT INTO public.t VALUES (1, 2)", "INSERT INTO public.p VALUES (1, 2), (11, 3)"],
        [
          "VACUUM ANALYZE public.t",
          "VACUUM (FULL) public.t",
          "ANALYZE",
          "CLUSTER public.p USING p_a",
          "CLUSTER public.m USING m_a",
          "CLUSTER",
          "REINDEX TABLE public.p",
          "REINDEX SCHEMA public",
        ],
      ),
    ];
    // A table's clustering index is not read back: the table is dropped before the verification.
    const all = [...sources, migration(3, ["DROP TABLE public.p"])];
    assert.deepEqual((await apply(target, all)).appliedIds, [1, 2, 3]);
    assert.deepEqual(await progressRows(client), []);
    assert.deepEqual(await clusteredIndexes(client), ["m_a"]);
    await replaysAs(client, all);
  }),
);

test(
  "an interrupted VACUUM resumes, and a change made by hand is refused",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const target = await urlOf(client);
      const sources = [
        migration(1, tables),
        migration(
          2,
          ["INSERT INTO public.t VALUES (1, 2)"],
          ["CLUSTER public.m USING m_a", "VACUUM public.t"],
        ),
      ];
      await apply(target, sources.slice(0, 1));
      await whileHeld(target, "LOCK TABLE public.t IN SHARE UPDATE EXCLUSIVE MODE", () =>
        assert.rejects(
          apply(withLockTimeout(target, "300ms"), sources),
          /Migration 2 stopped at statement 5 of 5 \(VACUUM public\.t\): canceling statement due to lock timeout/,
        ),
      );
      const [row] = await progressRows(client);
      assert.equal(row?.steps_done, 1);
      await client.query("CREATE INDEX by_hand ON public.t (a)");
      await assert.rejects(
        apply(target, sources),
        /differs from the recorded state beyond statement 5: .*table public\.t/,
      );
      await client.query("DROP INDEX public.by_hand");
      assert.deepEqual((await apply(target, sources)).appliedIds, [2]);
      assert.deepEqual(await progressRows(client), []);
      await replaysAs(client, sources);
    }),
);

test(
  "REINDEX (TABLESPACE) moves what it reaches, resumes and replays",
  { skip: server.skip },
  (context) =>
    withTablespace(server, space, context, async (client) => {
      const target = await urlOf(client);
      const declarations = [`DECLARE EXTERNAL TABLESPACE ${space};`];
      const sources = [
        migration(1, tables),
        migration(
          2,
          ["INSERT INTO public.t VALUES (1, 2)"],
          [
            "CREATE INDEX CONCURRENTLY t_b ON public.t (a, id)",
            `REINDEX (TABLESPACE ${space}) TABLE public.t`,
            `REINDEX (TABLESPACE ${space}) INDEX public.p_a`,
            "VACUUM public.u",
          ],
        ),
      ];
      await apply(target, sources.slice(0, 1), declarations);
      await whileHeld(target, "LOCK TABLE public.u IN SHARE UPDATE EXCLUSIVE MODE", () =>
        assert.rejects(
          apply(withLockTimeout(target, "300ms"), sources, declarations),
          /statement 7 of 7 \(VACUUM public\.u\): canceling statement due to lock timeout/,
        ),
      );
      // The tablespace of an index no step reaches.
      await client.query(`ALTER INDEX public.u_a SET TABLESPACE ${space}`);
      await assert.rejects(
        apply(target, sources, declarations),
        /differs from the recorded state.*: catalog indexes, table public\.u\./,
      );
      await client.query("ALTER INDEX public.u_a SET TABLESPACE pg_default");
      assert.deepEqual((await apply(target, sources, declarations)).appliedIds, [2]);
      assert.deepEqual(await indexesIn(client), ["p1_a_idx", "p2_a_idx", "t_a", "t_b", "t_pkey"]);
      await replaysAs(client, sources);

      // The index of a partitioned key: the reach follows the partitions' cloned constraints.
      const keyed = migration(
        1,
        [
          "CREATE TABLE public.k (id integer PRIMARY KEY) PARTITION BY RANGE (id)",
          "CREATE TABLE public.k1 PARTITION OF public.k FOR VALUES FROM (0) TO (10)",
        ],
        [`REINDEX (TABLESPACE ${space}) INDEX public.k_pkey`],
      );
      const [snapshot] = await Effect.runPromise(
        withReplayDatabase({ session: client, url: target }, {}, (session) =>
          replay(session, [keyed]),
        ),
      );
      assert.equal(
        snapshot!.fingerprint.indexes.find((row) => row["name"] === "k1_pkey")?.["tablespace"],
        space,
      );
    }),
);
