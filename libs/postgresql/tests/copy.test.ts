// `COPY … TO` in replay and data flows, and the option checks of both directions (ADR 0075
// Decisions 8.3 and 8.4, planner decisions C3, C4 and C7 of PGS-05).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { referenceAt } from "@uncutsql/core";
import type { DataStatementUse } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";
import {
  accepted,
  optionRefusals,
  queryRefusals,
  readerRefusals,
  relationRefusals,
  setup,
} from "./copy-scripts.ts";
import type { Refused } from "./copy-scripts.ts";
import { replayedScript } from "./native/session-settings.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const script = (statements: readonly string[]) => `${statements.join(";\n")};`;

const refusedAs = async (refusals: readonly Refused[]) => {
  for (const { code, message, script: statements } of refusals) {
    const [found] = await replayedScript(statements);
    assert.deepEqual(
      { code: found?.code, message: found?.message },
      { code, message },
      statements.at(-1),
    );
  }
};

test("COPY TO refuses the relations and column lists PostgreSQL refuses", () =>
  refusedAs(relationRefusals));

test("COPY refuses the options PostgreSQL refuses, in both directions", () =>
  refusedAs(optionRefusals));

test("COPY (query) TO refuses what PostgreSQL refuses of its query", () =>
  refusedAs(queryRefusals));

test("the readers of a statement see the query COPY runs", () => refusedAs(readerRefusals));

test("COPY TO is accepted", async () => {
  for (const statements of accepted) {
    assert.deepEqual(await replayedScript(statements), [], statements.at(-1));
  }
});

test("COPY FROM is not modelled yet", async () => {
  const [found] = await replayedScript([...setup, "COPY t FROM STDIN"]);
  assert.equal(found?.code, "NotModelledYet");
});

const flowsAt = (statements: readonly string[]) =>
  Effect.runSync(dialect.toDataFlow!(parse(script(statements))))
    .filter((flow) => flow.statement === statements.length - 1)
    .map(({ statement: _, ...flow }) => flow);

test("COPY TO has the flows of the statement it runs", () => {
  const same = (copy: string, run: string, before: readonly string[] = setup) => {
    const flows = flowsAt([...before, copy]);
    assert.notEqual(flows.length, 0, copy);
    assert.deepEqual(flows, flowsAt([...before, run]), copy);
  };
  same("COPY t TO STDOUT", "SELECT a, b FROM ONLY t");
  same("COPY t (b) TO STDOUT", "SELECT b FROM ONLY t");
  same("COPY (SELECT a FROM t) TO STDOUT", "SELECT a FROM t");
  same(
    "COPY (DELETE FROM t WHERE a > 0 RETURNING a) TO STDOUT",
    "DELETE FROM t WHERE a > 0 RETURNING a",
  );
  const inherited = ["CREATE TABLE h (a integer)", "CREATE TABLE k () INHERITS (h)"];
  same("COPY h TO STDOUT", "SELECT a FROM ONLY h", inherited);
  const secured = [...setup, "ALTER TABLE t ENABLE ROW LEVEL SECURITY"];
  same("COPY t TO STDOUT", "SELECT a, b FROM ONLY t", secured);
});

test("COPY (DELETE …) TO gives the data facts of its DELETE", () => {
  const facts = (statement: string) => {
    const uses: DataStatementUse[] = [];
    Effect.runSync(
      dialect.toDatabaseSchema(parse(script([...setup, statement])), "after", {
        onDataStatement: (use) => uses.push(use),
      }),
    );
    const { print: _, ...use } = uses.at(-1)!;
    return use;
  };
  const query = "DELETE FROM t WHERE a > 0 RETURNING a";
  assert.deepEqual(facts(`COPY (${query}) TO STDOUT`), facts(query));
});

test("a set_config in the query of COPY sets the setting", async () => {
  const before = ["CREATE SCHEMA s", "CREATE TABLE s.u (a integer)"];
  const set = "COPY (SELECT set_config('search_path', 's', false)) TO STDOUT";
  assert.deepEqual(await replayedScript([...before, set, "SELECT a FROM u"]), []);
  assert.equal((await replayedScript([...before, "SELECT a FROM u"])).length, 1);
});

test("COPY (query) TO uses the enum labels of its query", async () => {
  const found = await replayedScript([
    "CREATE TYPE e AS ENUM ('a')",
    "CREATE TABLE u (v e)",
    "BEGIN",
    "ALTER TYPE e ADD VALUE 'b'",
    "COPY (INSERT INTO u VALUES ('b') RETURNING v) TO STDOUT",
    "COMMIT",
  ]);
  assert.equal(found[0]?.code, "NewEnumValueUsed");
});

test("COPY from a temporary table stops PREPARE TRANSACTION", async () => {
  const found = await replayedScript([
    "CREATE TEMPORARY TABLE x (a integer)",
    "BEGIN",
    "COPY x TO STDOUT",
    "PREPARE TRANSACTION 'g'",
  ]);
  assert.equal(
    found[0]?.message,
    "cannot PREPARE a transaction that has operated on temporary objects",
  );
});

test("the language service resolves the names of COPY TO", () => {
  for (const copy of ["COPY t TO STDOUT", "COPY (SELECT a FROM t) TO STDOUT"]) {
    const source = `CREATE TABLE t (a int);\n${copy};`;
    const analysis = languageService.analyze(source);
    const at = source.lastIndexOf("t", source.indexOf(" TO "));
    assert.equal(referenceAt(analysis, at)?.key, analysis.declarations[0]!.key, copy);
    assert.deepEqual(analysis.diagnostics, [], copy);
  }
});
