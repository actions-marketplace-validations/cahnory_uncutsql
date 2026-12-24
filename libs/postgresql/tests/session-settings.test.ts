// ADR 0075 Decision 5.1 (PGS-03-2): every SET, RESET and SHOW form parses to a typed node and is
// written back canonically; replay does not model the settings yet.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { grammar, schema } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { trivia } from "../src/tokens.ts";
import { refusedSettingForms, settingForms } from "./session-setting-forms.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const encode = (sql: string) => Effect.runSync(documents.encode(parse(sql)));
const nodes = (sql: string) =>
  parse(sql).map((statement) => {
    const { source: _source, ...node } = statement as typeof statement & { source?: unknown };
    return node;
  });

test("every SET, RESET and SHOW form round-trips through canonical SQL", () => {
  for (const [sql, expected] of settingForms) {
    const written = encode(sql);
    assert.equal(written, `${expected};`, sql);
    assert.deepEqual(nodes(written), nodes(sql), sql);
  }
});

test("the nodes are typed; spellings of one parameter give one node", () => {
  assert.deepEqual(
    nodes(
      "SET SESSION a.B TO x, 'y', -1; SET LOCAL TIME ZONE INTERVAL '1' HOUR TO MINUTE; SET TIME ZONE LOCAL; SET SCHEMA 's'; SET NAMES; SET work_mem FROM CURRENT",
    ),
    [
      {
        _tag: "SetSetting",
        name: "a.b",
        value: [
          { kind: "identifier", value: "x" },
          { kind: "string", value: "y" },
          { kind: "number", value: "-1" },
        ],
      },
      {
        _tag: "SetSetting",
        local: true,
        name: "TimeZone",
        value: { fields: "HOUR TO MINUTE", kind: "interval", value: "1" },
      },
      { _tag: "SetSetting", name: "TimeZone", value: "DEFAULT" },
      { _tag: "SetSetting", name: "search_path", value: [{ kind: "string", value: "s" }] },
      { _tag: "SetSetting", name: "client_encoding", value: "DEFAULT" },
      { _tag: "SetSetting", name: "work_mem", value: "FROM CURRENT" },
    ],
  );
  assert.deepEqual(
    nodes("RESET TIME ZONE; RESET ALL; SHOW TRANSACTION ISOLATION LEVEL; SHOW ALL"),
    [
      { _tag: "ResetSetting", name: "TimeZone" },
      { _tag: "ResetAllSettings" },
      { _tag: "ShowSetting", name: "transaction_isolation" },
      { _tag: "ShowAllSettings" },
    ],
  );
});

test("the role parameters are the role switches", () => {
  assert.deepEqual(
    nodes(
      "SET role TO r; SET LOCAL \"Role\" = DEFAULT; SET SESSION role TO 'none'; SET session_authorization TO DEFAULT; SET LOCAL session_authorization = r; RESET role; RESET session_authorization",
    ),
    [
      { _tag: "SetRole", role: "r" },
      { _tag: "SetRole", scope: "LOCAL" },
      { _tag: "SetRole", scope: "SESSION" },
      { _tag: "SetSessionAuthorization" },
      { _tag: "SetSessionAuthorization", role: "r", scope: "LOCAL" },
      { _tag: "ResetRole" },
      { _tag: "ResetSessionAuthorization" },
    ],
  );
});

test("forms PostgreSQL refuses are refused", () => {
  for (const [sql, message] of refusedSettingForms) {
    const result = Effect.runSync(Effect.result(documents.decode(sql)));
    assert.ok(Result.isFailure(result), `${sql} should be rejected`);
    assert.match(result.failure.message, message, sql);
  }
});

test("a hand-built node with another node's parameter does not encode", () => {
  for (const [codec, value] of [
    [grammar.setSetting, { _tag: "SetSetting", name: "role", value: "DEFAULT" }],
    [grammar.setSetting, { _tag: "SetSetting", name: "timezone", value: "DEFAULT" }],
    [
      grammar.setSetting,
      { _tag: "SetSetting", name: "a", value: { kind: "interval", value: "1" } },
    ],
    [grammar.resetSetting, { _tag: "ResetSetting", name: "role" }],
    [grammar.showSetting, { _tag: "ShowSetting", name: "TIMEZONE" }],
  ] as const) {
    const result = Effect.runSync(Effect.result(codec.encode(value as never)));
    assert.ok(Result.isFailure(result), JSON.stringify(value));
  }
});

test("the statements have their command tags", () => {
  assert.deepEqual(parse("SET a TO 1; RESET a; RESET ALL; SHOW a; SHOW ALL").map(commandTag), [
    "SET",
    "RESET",
    "RESET",
    "SHOW",
    "SHOW",
  ]);
});
