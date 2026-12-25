// ADR 0075 Decision 11 (PGS-06-2): DISCARD, LOAD, LISTEN, UNLISTEN and NOTIFY parse to typed nodes
// and are written back canonically. Replay does not model them yet.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, schema } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { trivia } from "../src/tokens.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const nodes = (sql: string) =>
  parse(sql).map((statement) => {
    const { source: _source, ...node } = statement as typeof statement & { source?: unknown };
    return node;
  });
const roundTrip = (sql: string, expected = sql) => {
  const written = Effect.runSync(documents.encode(parse(sql)));
  assert.equal(written, `${expected};`, sql);
  assert.deepEqual(nodes(written), nodes(sql), sql);
};

test("each session command parses and prints canonically", () => {
  for (const [written, printed = written] of [
    ["DISCARD ALL"],
    ["DISCARD PLANS"],
    ["DISCARD SEQUENCES"],
    ["DISCARD TEMP"],
    ["DISCARD TEMPORARY", "DISCARD TEMP"],
    ["LOAD 'auto_explain'"],
    ["LOAD E'$libdir/x'", "LOAD '$libdir/x'"],
    ["LISTEN c"],
    ['LISTEN "C"'],
    ["LISTEN C", "LISTEN c"],
    ["UNLISTEN c"],
    ["UNLISTEN *"],
    ["NOTIFY c"],
    ["NOTIFY c, 'it''s'"],
    ["NOTIFY c, $$x$$", "NOTIFY c, 'x'"],
  ] as const) {
    roundTrip(written, printed);
  }
  assert.deepEqual(nodes("UNLISTEN *"), [{ _tag: "Unlisten" }]);
  assert.deepEqual(nodes("NOTIFY c, 'p'"), [{ _tag: "Notify", channel: "c", payload: "p" }]);
});

test("a rule action NOTIFY is the node of the statement", () => {
  const rule = nodes("CREATE RULE r AS ON INSERT TO t DO NOTIFY c, 'p'")[0] as unknown as {
    actions: readonly unknown[];
  };
  assert.deepEqual(rule.actions, nodes("NOTIFY c, 'p'"));
});

test("command tags and interim replay", () => {
  const sql = "DISCARD ALL; DISCARD TEMPORARY; LOAD 'f'; LISTEN c; NOTIFY c; UNLISTEN *";
  assert.deepEqual(parse(sql).map(commandTag), [
    "DISCARD ALL",
    "DISCARD TEMP",
    "LOAD",
    "LISTEN",
    "NOTIFY",
    "UNLISTEN",
  ]);
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result));
  const { diagnostics } = result.failure as {
    diagnostics: readonly { code: string; message: string }[];
  };
  assert.deepEqual(
    diagnostics.map(({ code, message }) => `${code}: ${message}`),
    Array.from(
      { length: 6 },
      () => "NotModelledYet: DISCARD, LOAD, LISTEN, NOTIFY and UNLISTEN are not supported yet",
    ),
  );
});
