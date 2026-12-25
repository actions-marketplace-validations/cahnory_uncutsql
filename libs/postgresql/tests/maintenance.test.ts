// Replay of VACUUM, ANALYZE and CHECKPOINT (ADR 0075 Decision 9, planner decisions M3 to M5 and M7
// of PGS-06): names, options, block rules and costs. Compared with PostgreSQL in
// `native/maintenance.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { completionCandidates, definitions, referenceAt } from "@uncutsql/core";
import type { CostItem, DiffDiagnostic, ExternalUse } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";
import {
  costTables,
  nameRefusals,
  optionRefusals,
  rewriteCases,
  skipped,
  vacuumOptionRefusals,
} from "./maintenance-runs.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const run = (sql: string) =>
  Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql), "after")));

const diagnostics = (sql: string): readonly string[] => {
  const result = run(sql);
  return Result.isSuccess(result)
    ? []
    : (result.failure as unknown as { diagnostics: readonly DiffDiagnostic[] }).diagnostics.map(
        ({ code, message }) => `${code}: ${message}`,
      );
};

const table = "CREATE TABLE t (a integer, b text)";

test("each option refusal of VACUUM and ANALYZE has PostgreSQL's message", () => {
  for (const [sql, message] of vacuumOptionRefusals) {
    assert.deepEqual(diagnostics(`${table}; ${sql};`), [`IncompatibleChange: ${message}`], sql);
  }
  for (const sql of optionRefusals) {
    assert.deepEqual(diagnostics(`${table}; ${sql};`), [], sql);
  }
});

test("options are refused before the transaction block, names after it", () => {
  const block = "InTransactionBlock: VACUUM cannot run inside a transaction block";
  const inBlock = (sql: string) => diagnostics(`${table}; BEGIN; ${sql}; COMMIT;`);
  assert.deepEqual(inBlock("VACUUM"), [block]);
  assert.deepEqual(inBlock("VACUUM nope"), [block]);
  assert.deepEqual(inBlock("VACUUM FULL t"), [block]);
  assert.deepEqual(inBlock("VACUUM (FULL, PARALLEL 2) t"), [
    "IncompatibleChange: VACUUM FULL cannot be performed in parallel",
  ]);
  assert.deepEqual(inBlock("ANALYZE t; CHECKPOINT"), []);
});

test("after COMMIT, VACUUM and ANALYZE are steps and CHECKPOINT is not", () => {
  const envelope = `BEGIN; ${table}; VACUUM; ANALYZE t; COMMIT`;
  assert.deepEqual(diagnostics(`BEGIN; ${table}; COMMIT; VACUUM FULL t; ANALYZE t;`), []);
  assert.deepEqual(diagnostics(`BEGIN; ${table}; COMMIT; CHECKPOINT;`), [
    "StatementAfterCommit: CHECKPOINT comes after COMMIT: the migration runner runs only steps after COMMIT, so write it between BEGIN and COMMIT",
  ]);
  assert.equal(diagnostics(`${envelope};`).length, 1);
});

test("a missing relation or column, and a column twice, are refused", () => {
  for (const [sql, , diagnostic] of nameRefusals) {
    assert.deepEqual(diagnostics(`${table}; ${sql};`), [diagnostic], sql);
  }
});

test("relations PostgreSQL skips, temporary and external ones are accepted", () => {
  for (const sql of skipped.statements) {
    assert.deepEqual(diagnostics(`${skipped.setup}; ${sql};`), [], sql);
  }
  const temporary =
    "CREATE TEMPORARY TABLE u (a integer); CREATE TEMPORARY VIEW w AS SELECT 1 AS x";
  assert.deepEqual(diagnostics(`${temporary}; ANALYZE u (a), w (y); VACUUM FULL u;`), []);
  const external = "DECLARE EXTERNAL TABLE auth.users (id integer)";
  assert.deepEqual(diagnostics(`${external}; ANALYZE auth.users (id); VACUUM auth.users;`), []);
  assert.deepEqual(diagnostics(`${external}; ANALYZE auth.users (nope);`), [
    'UndeclaredColumn: ANALYZE auth.users: column "nope" of relation "users" does not exist',
  ]);
});

test("external uses are the named table and columns", () => {
  const uses: ExternalUse[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(
      parse("DECLARE EXTERNAL TABLE auth.users (id integer, name text); ANALYZE auth.users (id);"),
      "after",
      { onExternalUse: (use) => uses.push(use) },
    ),
  );
  assert.deepEqual(
    uses.map((use) => use.externals.tables?.map((item) => item.columns.map(({ name }) => name))),
    [[["id"]]],
  );
});

const costsOf = (sql: string): readonly CostItem[] => {
  const flow = Effect.runSync(dialect.toDataFlow!(parse(sql))).at(-1)!;
  assert.ok(flow._tag === "StructureFlow" && flow.steps.length === 0, sql);
  return flow.costs ?? [];
};

test("VACUUM FULL locks and rewrites each table with storage it reaches", () => {
  for (const [sql, rewritten] of rewriteCases) {
    const costs = costsOf(`${costTables}; ${sql};`);
    const names = (tag: CostItem["_tag"]) =>
      costs
        .flatMap((item) => (item._tag === tag && "table" in item ? [item.table!.name] : []))
        .toSorted();
    assert.deepEqual(names("Rewrite"), rewritten, sql);
    assert.deepEqual(names("Lock"), rewritten, sql);
    for (const item of costs) {
      assert.ok(item._tag !== "Lock" || item.mode === "ACCESS EXCLUSIVE", sql);
    }
  }
  // Another session holds no temporary table.
  assert.deepEqual(costsOf("CREATE TEMPORARY TABLE u (a integer); VACUUM FULL u;"), []);
  for (const sql of ["VACUUM", "VACUUM (FULL false) t", "ANALYZE", "CHECKPOINT"]) {
    assert.deepEqual(costsOf(`${table}; ${sql};`), [], sql);
  }
});

test("the tables and columns of VACUUM and ANALYZE resolve and complete", () => {
  const source = `${table}; VACUUM (ANALYZE, VERBOSE) t (b); ANALYZE t (a, nope);`;
  const analysis = languageService.analyze(source);
  for (const [token, declared] of [
    ["t (b)", "t (a integer"],
    ["b);", "b text"],
    ["a, nope", "a integer"],
  ]) {
    const reference = referenceAt(analysis, source.indexOf(token!));
    assert.ok(reference, token);
    assert.deepEqual(
      definitions(reference, analysis).map((span) => span.start),
      [source.indexOf(declared!)],
      token,
    );
  }
  // The option words are no references.
  assert.equal(referenceAt(analysis, source.indexOf("VERBOSE")), undefined);
  assert.deepEqual(
    analysis.diagnostics.map((item) => item.message),
    ['ANALYZE public.t: column "nope" of relation "t" does not exist'],
  );
  for (const [text, expected] of [
    ["ANALYZE ", "t"],
    ["VACUUM (ANALYZE) t (", "a"],
  ]) {
    const completion = languageService.complete!(text!, text!.length)!;
    const candidates = completionCandidates(completion, [
      { declarations: completion.declarations ?? [] },
      languageService.analyze(`${table};`),
    ]).map((candidate) => candidate.text);
    assert.ok(candidates.includes(expected!), text);
  }
});
