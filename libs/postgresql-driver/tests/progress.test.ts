// The resumption rule of ADR 0030 Decision 5 (`src/progress.ts`), without a server.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseIndex, DatabaseSchema } from "@uncutsql/core";
import { canonicalDatabaseSchema } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "../src/catalog.ts";
import { emptyFingerprint, emptySchema } from "../src/history.ts";
import { differsMessage, exemptIndexes, resumption } from "../src/progress.ts";
import type { ProgressState, StepTarget } from "../src/progress.ts";
import { parseScript } from "../src/script.ts";
import { replayedModel } from "./migrations.ts";

const orders = { name: "orders", schema: "public" };
const created = { name: "orders_created_idx", schema: "public" };
const status = { name: "orders_status_idx", schema: "public" };

// The rule compares JSON only, so the models hold just what it reads.
const index = (name: string, comment?: string) =>
  ({
    ...(comment === undefined ? {} : { comment }),
    name,
  }) as unknown as DatabaseIndex;

/** A state holding `orders`, with `indexes` on it and `comments` on those indexes. */
const state = (
  indexes: readonly string[] = [],
  comments: Readonly<Record<string, string>> = {},
  column = "created_at",
): ProgressState => {
  const snapshot: DatabaseSchema = {
    ...emptySchema,
    tables: [
      {
        columns: [{ constraints: [], name: column }],
        constraints: [],
        identity: orders,
        ...(indexes.length ? { indexes: indexes.map((name) => index(name, comments[name])) } : {}),
        name: "orders",
        options: {},
      } as unknown as DatabaseSchema["tables"][number],
    ],
  };
  const fingerprint: CatalogFingerprint = {
    ...emptyFingerprint,
    columns: [{ name: column, relation: "orders", schema: "public" }],
    comments: Object.entries(comments).map(([name, comment]) => ({
      comment,
      kind: "index",
      name,
      schema: "public",
      sub: null,
    })),
    indexes: indexes.map((name) => ({
      definition: `CREATE INDEX ${name} ON public.orders USING btree (created_at)`,
      name,
      schema: "public",
      table: "orders",
    })),
    relations: [
      ...indexes.map((name) => ({
        kind: "i",
        name,
        persistence: "p",
        schema: "public",
      })),
      { kind: "r", name: "orders", persistence: "p", schema: "public" },
    ],
  };
  return { fingerprint, snapshot };
};

const create: StepTarget = { index: created, kind: "create", table: orders };
const comment: StepTarget = {
  comment: "Recent orders.",
  index: created,
  kind: "comment",
};
const drop: StepTarget = { index: status, kind: "drop" };

test("a create step that had no effect runs again", () => {
  assert.deepEqual(resumption(state(), state(), [create, comment], 0, []), {
    from: 0,
    kind: "resume",
  });
});

test("a create step whose index is valid on its table is recorded without running", () => {
  assert.deepEqual(resumption(state(), state([created.name]), [create, comment], 0, []), {
    from: 1,
    kind: "resume",
  });
});

test("an invalid index left by a create step is dropped, then the step runs again", () => {
  assert.deepEqual(resumption(state(), state([created.name]), [create], 0, [created]), {
    dropInvalid: created,
    from: 0,
    kind: "resume",
  });
});

test("an index of the step's name on another table is not its effect", () => {
  const other: StepTarget = {
    ...create,
    table: { name: "archive", schema: "public" },
  };
  assert.deepEqual(resumption(state(), state([created.name]), [other], 0, []), {
    from: 0,
    kind: "resume",
  });
});

test("a drop step: absent is its effect, valid or invalid runs again", () => {
  const recorded = state([status.name]);
  assert.deepEqual(resumption(recorded, state(), [drop], 0, []), {
    from: 1,
    kind: "resume",
  });
  assert.deepEqual(resumption(recorded, recorded, [drop], 0, []), {
    from: 0,
    kind: "resume",
  });
  assert.deepEqual(resumption(recorded, recorded, [drop], 0, [status]), {
    from: 0,
    kind: "resume",
  });
});

test("a comment step: the same live comment is its effect", () => {
  const recorded = state();
  const built = state([created.name]);
  const commented = state([created.name], { [created.name]: "Recent orders." });
  assert.deepEqual(resumption(recorded, commented, [create, comment], 1, []), {
    from: 2,
    kind: "resume",
  });
  assert.deepEqual(resumption(recorded, built, [create, comment], 1, []), {
    from: 1,
    kind: "resume",
  });
});

test("after the last step, only the comparison remains", () => {
  const done = state([created.name], { [created.name]: "Recent orders." });
  assert.deepEqual(resumption(state(), done, [create, comment], 2, []), {
    from: 2,
    kind: "resume",
  });
});

test("differences outside the steps' indexes are refused by entry", () => {
  assert.deepEqual(resumption(state(), state([], {}, "placed_at"), [create], 0, []), {
    entries: ["catalog columns", "table public.orders"],
    kind: "differs",
  });
  // The index of a later step is not among steps 1 to done + 1.
  const later: StepTarget = { index: status, kind: "create", table: orders };
  assert.deepEqual(resumption(state(), state([status.name]), [create, later], 0, []), {
    entries: ["catalog indexes", "catalog relations", "table public.orders"],
    kind: "differs",
  });
});

test("only the target of a create or drop step c + 1 is exempt from the invalid refusal", () => {
  assert.deepEqual(exemptIndexes([create, comment, drop], 0), [created]);
  assert.deepEqual(exemptIndexes([create, comment, drop], 1), []);
  assert.deepEqual(exemptIndexes([create, comment, drop], 2), [status]);
  assert.deepEqual(exemptIndexes([create, comment, drop], 3), []);
});

test("the refusal names the committed statements and the entries", () => {
  assert.equal(
    differsMessage(3, { committed: 6, total: 8 }, ["table public.orders"]),
    "Migration 3 stopped after statement 6 of 8, and the database differs from the recorded state beyond statement 7: table public.orders. Restore those objects, then run apply again.",
  );
  assert.equal(
    differsMessage(3, { committed: 8, total: 8 }, ["catalog columns"], true),
    "The rollback of migration 3 stopped after its last statement (8 of 8), and the database differs from the recorded state: catalog columns. Restore those objects, then run down again.",
  );
});

const target = (step: string): StepTarget =>
  Effect.runSync(parseScript(`BEGIN; COMMIT; ${step};`)).steps[0]!.target;

const maintenanceModel = async (extra = "") =>
  Effect.runPromise(
    canonicalDatabaseSchema(
      await replayedModel(
        `DECLARE EXTERNAL TABLESPACE fast;
CREATE TABLE public.t (id integer CONSTRAINT t_pkey PRIMARY KEY, a integer);
CREATE INDEX t_a ON public.t (a);
CREATE TABLE public.u (a integer);
CREATE INDEX u_a ON public.u (a);
CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.t;
CREATE INDEX m_a ON public.m (a);
${extra}`,
      ),
    ),
  );

/** A state of the replayed model, with the catalog rows that name its indexes and its view. */
const maintenanceState = async (
  extra = "",
  tablespaces: Readonly<Record<string, string>> = {},
  clustered: string | null = null,
): Promise<ProgressState> => ({
  fingerprint: {
    ...emptyFingerprint,
    indexes: ["m_a", "t_a", "t_pkey", "u_a"].map((name) => ({
      definition: name,
      name,
      schema: "public",
      table: name[0]!,
      tablespace: tablespaces[name] ?? null,
    })),
    views: [{ clustered, name: "m", schema: "public" }],
  },
  snapshot: await maintenanceModel(extra),
});

const move = (name: string) => `ALTER INDEX public.${name} SET TABLESPACE fast;`;

const resumed = (recorded: ProgressState, live: ProgressState, ...steps: readonly string[]) =>
  resumption(recorded, live, steps.map(target), 0, []);

test("VACUUM and ANALYZE ignore nothing and run again", async () => {
  const recorded = await maintenanceState();
  const moved = await maintenanceState(move("t_a"), { t_a: "fast" });
  for (const step of ["VACUUM public.t", "ANALYZE"]) {
    assert.deepEqual(resumed(recorded, recorded, step), { from: 0, kind: "resume" }, step);
    assert.equal(resumed(recorded, moved, step).kind, "differs", step);
  }
});

test("REINDEX ignores the tablespace of the indexes it reaches, and nothing else", async () => {
  const recorded = await maintenanceState();
  const step = "REINDEX (TABLESPACE fast) TABLE public.t";
  const moved = await maintenanceState(move("t_a") + move("t_pkey"), {
    t_a: "fast",
    t_pkey: "fast",
  });
  assert.deepEqual(resumed(recorded, moved, step), { from: 0, kind: "resume" });
  assert.deepEqual(
    resumed(
      recorded,
      await maintenanceState(move("m_a"), { m_a: "fast" }),
      "REINDEX (TABLESPACE fast) INDEX public.m_a",
    ),
    { from: 0, kind: "resume" },
  );
  // Without TABLESPACE nothing may change.
  assert.equal(resumed(recorded, moved, "REINDEX TABLE public.t").kind, "differs");
  // An index not reached.
  assert.deepEqual(resumed(recorded, await maintenanceState(move("u_a"), { u_a: "fast" }), step), {
    entries: ["catalog indexes", "table public.u"],
    kind: "differs",
  });
  // Another property of a reindexed index.
  assert.deepEqual(
    resumed(
      recorded,
      await maintenanceState("ALTER INDEX public.t_a SET (fillfactor = 50);"),
      step,
    ),
    { entries: ["table public.t"], kind: "differs" },
  );
});

test("CLUSTER ignores the clustering index of the relations it reaches", async () => {
  const recorded = await maintenanceState();
  const live = await maintenanceState("CLUSTER public.m USING m_a;", {}, "m_a");
  assert.deepEqual(resumed(recorded, live, "CLUSTER public.m USING m_a"), {
    from: 0,
    kind: "resume",
  });
  assert.deepEqual(resumed(recorded, live, "CLUSTER public.t USING t_a"), {
    entries: ["catalog view m", "view public.m"],
    kind: "differs",
  });
});

test("a later step's changes are refused, an earlier step's are ignored", async () => {
  const recorded = await maintenanceState();
  const moved = await maintenanceState(move("t_a"), { t_a: "fast" });
  const steps = [target("VACUUM"), target("REINDEX (TABLESPACE fast) INDEX public.t_a")];
  assert.equal(resumption(recorded, moved, steps, 0, []).kind, "differs");
  assert.deepEqual(resumption(recorded, moved, steps, 1, []), { from: 1, kind: "resume" });
  assert.deepEqual(resumption(recorded, moved, steps, 2, []), { from: 2, kind: "resume" });
  assert.deepEqual(exemptIndexes(steps, 1), []);
});
