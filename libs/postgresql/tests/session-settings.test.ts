// ADR 0075 Decision 5.1 (PGS-03-2): every SET, RESET and SHOW form parses to a typed node and is
// written back canonically. PGS-03-3: replay checks names, values and contexts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, grammar, schema } from "../src/index.ts";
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

const diagnostics = (sql: string) => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql), "after")));
  return Result.isSuccess(result)
    ? []
    : (
        result.failure as unknown as { diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => [code, message]);
};

test("an unknown parameter is undeclared in SET, RESET and SHOW", () => {
  const found = [["UndeclaredParameter", 'unrecognized configuration parameter "nonsense"']];
  for (const sql of ["SET nonsense TO 1", "RESET nonsense", "SHOW nonsense"]) {
    assert.deepEqual(diagnostics(sql), found, sql);
  }
});

test("a context that forbids SET is refused for SET and RESET, not for SHOW", () => {
  for (const [name, reason] of [
    ["server_version", "cannot be changed"],
    ["is_superuser", "cannot be changed"],
    ["max_connections", "cannot be changed without restarting the server"],
    ["autovacuum", "cannot be changed now"],
    ["log_connections", "cannot be set after connection start"],
  ]) {
    const found = [["IncompatibleChange", `parameter "${name}" ${reason}`]];
    assert.deepEqual(diagnostics(`SET ${name} TO DEFAULT`), found);
    assert.deepEqual(diagnostics(`RESET ${name}`), found);
    assert.deepEqual(diagnostics(`SHOW ${name}`), []);
  }
});

test("a value is checked for its type, range, unit and count", () => {
  for (const [sql, message] of [
    ["SET enable_seqscan TO maybe", 'parameter "enable_seqscan" requires a Boolean value'],
    ["SET work_mem TO 'x'", 'invalid value for parameter "work_mem": "x"'],
    ["SET work_mem TO '1 parsec'", 'invalid value for parameter "work_mem": "1 parsec"'],
    ["SET work_mem TO 1, 2", "SET work_mem takes only one argument"],
    [
      "SET work_mem TO 1",
      '1 kB is outside the valid range for parameter "work_mem" (64 kB .. 2147483647 kB)',
    ],
    ["SET IntervalStyle TO x", 'invalid value for parameter "IntervalStyle": "x"'],
    ["SET client_encoding TO 'nope'", 'invalid value for parameter "client_encoding": "nope"'],
    ["SET NAMES 'nope'", 'invalid value for parameter "client_encoding": "nope"'],
    ["SET DateStyle TO 'ISO,'", 'invalid value for parameter "DateStyle": "ISO,"'],
    ["SET seed TO 2", '2 is outside the valid range for parameter "seed" (-1 .. 1)'],
    ["RESET seed", 'parameter "seed" cannot be reset'],
    ["SET transaction_isolation TO DEFAULT", 'parameter "transaction_isolation" cannot be reset'],
  ]) {
    assert.deepEqual(diagnostics(sql!), [["IncompatibleChange", message]], sql);
  }
});

test("a placeholder takes any value; a malformed one is refused", () => {
  assert.deepEqual(diagnostics("SET a.b TO 'x'; RESET a.b; SHOW a.b; SHOW c.d"), []);
  assert.equal(diagnostics('SET "a..b" TO 1')[0]![0], "IncompatibleChange");
  assert.deepEqual(diagnostics("SET a.b TO 1, 2"), [
    ["IncompatibleChange", "SET a.b takes only one argument"],
  ]);
});

test("the settings that change how later text is read are refused by design", () => {
  assert.deepEqual(diagnostics("SET standard_conforming_strings TO off"), [
    [
      "OpaqueStatement",
      "standard_conforming_strings = off changes how later string constants are read: write E'…' strings instead",
    ],
  ]);
  assert.deepEqual(diagnostics("SET transform_null_equals TO true"), [
    [
      "OpaqueStatement",
      "transform_null_equals = on changes how later comparisons with NULL are read: write IS NULL instead",
    ],
  ]);
});

test("SHOW, RESET ALL, start values and settings without effect are accepted", () => {
  const sql = `SHOW ALL; SHOW TIME ZONE; SHOW SESSION AUTHORIZATION; RESET ALL; RESET search_path;
    SET work_mem TO '64MB'; SET LOCAL statement_timeout = '5s'; SET application_name TO 'x';
    SET client_encoding TO 'latin1'; SET work_mem FROM CURRENT; SET seed = 0.5;
    SET search_path TO public; SET search_path = "public"; SET SCHEMA 'public';
    SET standard_conforming_strings = true; SET transform_null_equals = 'f';
    SET session_replication_role = 'ORIGIN'; SET row_security TO 1; SET DateStyle TO iso;
    SET default_transaction_isolation TO 'READ COMMITTED'; SET transaction_read_only TO off;
    SET default_tablespace = ''; SET default_table_access_method = heap; SET TIME ZONE DEFAULT;
    SET extra_float_digits = '1'; SET xmloption TO DEFAULT`;
  assert.deepEqual(diagnostics(sql), []);
  const found = Effect.runSync(dialect.toDataFlow!(parse(sql)));
  assert.equal(found.length, parse(sql).length);
  assert.ok(found.every((flow) => flow._tag === "StructureFlow" && flow.steps.length === 0));
});

test("a modelled setting with another value is not modelled yet", () => {
  for (const sql of [
    "SET search_path TO x",
    'SET search_path TO "$user", public',
    "SET session_replication_role = replica",
    "SET row_security = off",
    "SET default_tablespace = pg_default",
    "SET default_table_access_method = x",
    "SET default_transaction_read_only = on",
    "SET default_transaction_isolation = serializable",
    "SET transaction_deferrable = on",
    "SET default_text_search_config = 'pg_catalog.simple'",
    "SET DateStyle = German",
    "SET IntervalStyle = sql_standard",
    "SET TIME ZONE 'UTC'",
    "SET TIME ZONE INTERVAL '+01' HOUR",
    "SET extra_float_digits = 3",
    "SET bytea_output = escape",
    "SET xmloption = document",
    "SET lc_monetary = 'C'",
    "SET array_nulls = off",
  ]) {
    assert.equal(diagnostics(sql)[0]?.[0], "NotModelledYet", sql);
  }
});
