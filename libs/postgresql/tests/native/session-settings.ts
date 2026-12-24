// Native checks of the session settings (ADR 0075 Decision 5): what the parser accepts and refuses
// is what PostgreSQL's grammar does, and what replay refuses of a name, a context or a value is what
// the engine refuses, with its message.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";
import type pg from "pg";

import { dialect } from "../../src/index.ts";
import { builtinSettingParameters } from "../../src/model/builtin-catalog.ts";
import {
  hiddenEnumValues,
  hiddenParameters,
  parameterValue,
} from "../../src/model/session-settings.ts";
import { refusedSettingForms, settingForms } from "../session-setting-forms.ts";
import type { NativeServer } from "./server.ts";

/** The diagnostics of replaying `sql`. */
const replayed = async (sql: string): Promise<readonly { code: string; message: string }[]> => {
  const result = await Effect.runPromise(
    Effect.result(
      Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
    ),
  );
  return Result.isSuccess(result)
    ? []
    : (result.failure as unknown as { diagnostics: { code: string; message: string }[] })
        .diagnostics;
};

/** Accepted by the engine: replay may still not model it, or refuse it by design. */
const deferred: ReadonlySet<string> = new Set(["NotModelledYet", "OpaqueStatement"]);

/** The diagnostic code of each SQLSTATE a setting statement gets. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "22023": "IncompatibleChange",
  "42602": "IncompatibleChange",
  "42704": "UndeclaredParameter",
  "55P02": "IncompatibleChange",
};

/** Runs `sql` on the engine and in replay; a message describes a disagreement. */
const disagreement = async (client: pg.Client, sql: string): Promise<string | undefined> => {
  const error = await client.query(sql).then(
    () => undefined,
    (failure: unknown) => failure as pg.DatabaseError,
  );
  await client.query("RESET ALL");
  const diagnostics = await replayed(sql);
  if (error === undefined) {
    return diagnostics.every((item) => deferred.has(item.code))
      ? undefined
      : `${sql}: the engine runs it, replay says ${diagnostics[0]!.message}`;
  }
  const [found] = diagnostics;
  return found !== undefined &&
    found.code === codes[error.code!] &&
    found.message.startsWith(error.message)
    ? undefined
    : `${sql}: ${error.code} ${error.message}, replay says ${JSON.stringify(diagnostics)}`;
};

const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** A value each checked string parameter refuses. */
const invalidStrings: Readonly<Record<string, string>> = {
  backtrace_functions: "a;b",
  client_encoding: "nope",
  createrole_self_grant: "nonsense",
  DateStyle: "nonsense",
  restrict_nonsystem_relation_kind: "nonsense",
  wal_consistency_checking: "a b",
};

/**
 * The string parameters replay does not refuse any value of (planner decision S5): the value is
 * free text, depends on data of the server, or is checked by the task that models the setting.
 */
const uncheckedStrings: readonly string[] = [
  "TimeZone",
  "application_name",
  "default_table_access_method",
  "default_tablespace",
  "default_text_search_config",
  "dynamic_library_path",
  "extension_control_path",
  "lc_messages",
  "lc_monetary",
  "lc_numeric",
  "lc_time",
  "local_preload_libraries",
  "output_plugin_libraries",
  "search_path",
  "session_preload_libraries",
  "temp_tablespaces",
  "timezone_abbreviations",
];

export const sessionSettingTests = (
  native: (name: string, body: (t: TestContext) => Promise<void>) => void,
  server: NativeServer,
): void => {
  native("SET, RESET and SHOW: the engine's grammar takes and refuses the same forms", () =>
    server.withDatabase(async (client) => {
      /** The SQLSTATE PostgreSQL gives `sql`, or `undefined` when it runs. */
      const state = (sql: string) =>
        client.query(sql).then(
          () => undefined,
          (error: { readonly code?: string }) => error.code,
        );
      const failures: string[] = [];
      for (const forms of settingForms) {
        for (const sql of forms) {
          // A form may fail when it runs, never as a syntax error.
          const code = await state(sql);
          if (code === "42601") {
            failures.push(`refused: ${sql}`);
          }
          await client.query("RESET SESSION AUTHORIZATION");
          await client.query("RESET ALL");
        }
      }
      for (const [sql] of refusedSettingForms) {
        if ((await state(sql)) === undefined) {
          failures.push(`accepted: ${sql}`);
        }
      }
      assert.deepEqual(failures, []);
    }),
  );

  native("settings: every parameter's name and context are checked as the engine does", () =>
    server.withDatabase(async (client) => {
      const failures: (string | undefined)[] = [];
      for (const [name, parameter] of [...builtinSettingParameters(), ...hiddenParameters]) {
        if (name === "role" || name === "session_authorization") {
          continue;
        }
        failures.push(await disagreement(client, `SHOW ${name}`));
        if (parameter.context !== "user" && parameter.context !== "superuser") {
          failures.push(await disagreement(client, `SET ${name} TO DEFAULT`));
          failures.push(await disagreement(client, `RESET ${name}`));
        }
      }
      for (const sql of [
        "SHOW nonsense",
        "SET nonsense TO 1",
        "RESET nonsense",
        "SET nonsense TO 1, 2",
        "SET work_mem TO 1, 2",
        "SET a.b TO 'anything'",
        "SET a.b TO 1, 2",
        "RESET a.b",
        'SET "a..b" TO 1',
        "SET sort_mem TO '1MB'",
        "SET seed TO DEFAULT",
        "RESET seed",
        "RESET transaction_isolation",
        "SET transaction_read_only TO DEFAULT",
        "SET transaction_deferrable TO DEFAULT",
        "RESET ALL",
        "SHOW ALL",
      ]) {
        failures.push(await disagreement(client, sql));
      }
      assert.deepEqual(
        failures.filter((failure) => failure !== undefined),
        [],
      );
    }),
  );

  native("settings: a valid and an invalid value of each settable parameter agree", () =>
    server.withDatabase(async (client) => {
      const { rows } = await client.query<{ name: string; setting: string }>(
        "SELECT name, setting FROM pg_settings",
      );
      const current = new Map(rows.map((row) => [row.name, row.setting]));
      const failures: (string | undefined)[] = [];
      const unchecked: string[] = [];
      for (const [name, parameter] of [...builtinSettingParameters(), ...hiddenParameters]) {
        const { context, max, type } = parameter;
        if (
          (context !== "user" && context !== "superuser") ||
          name === "role" ||
          name === "session_authorization"
        ) {
          continue;
        }
        const valid = name === "seed" ? "0.5" : (current.get(name) ?? String(max));
        failures.push(await disagreement(client, `SET ${name} TO ${literal(valid)}`));
        const invalid =
          type === "bool"
            ? ["maybe", "o"]
            : type === "enum"
              ? ["nonsense"]
              : type === "string"
                ? invalidStrings[name] === undefined
                  ? []
                  : [invalidStrings[name]]
                : ["nonsense", "1 nonsense", ...(max! < 2 ** 40 ? [String(max! * 2 + 1)] : [])];
        if (invalid.length === 0) {
          unchecked.push(name);
        }
        for (const value of invalid) {
          failures.push(await disagreement(client, `SET ${name} TO ${literal(value)}`));
        }
      }
      assert.deepEqual(
        failures.filter((failure) => failure !== undefined),
        [],
      );
      assert.deepEqual(unchecked.toSorted(), [...uncheckedStrings]);
    }),
  );

  native("settings: the enum spellings the engine takes are the recorded ones", () =>
    server.withDatabase(async (client) => {
      const failures: string[] = [];
      const candidates = [
        "true",
        "false",
        "yes",
        "no",
        "on",
        "off",
        "1",
        "0",
        "t",
        "f",
        "y",
        "n",
        "debug",
        "debug1",
        "info",
        "log",
        "notice",
        "warning",
        "error",
        "fatal",
        "panic",
        "all",
        "none",
        "auto",
        "default",
        "always",
        "never",
      ];
      for (const [name, parameter] of builtinSettingParameters()) {
        const { context, enumValues, type } = parameter;
        if (type !== "enum" || (context !== "user" && context !== "superuser")) {
          continue;
        }
        const values = [...enumValues!, ...(hiddenEnumValues.get(name) ?? [])];
        for (const value of new Set([...values, ...candidates, ...values.map(upper)])) {
          const accepted = await client.query(`SET ${name} TO ${literal(value)}`).then(
            () => true,
            () => false,
          );
          await client.query("RESET ALL");
          if (accepted !== "value" in parameterValue(name, parameter, value)) {
            failures.push(`${name} = ${value}: the engine ${accepted ? "takes" : "refuses"} it`);
          }
        }
      }
      assert.deepEqual(failures, []);
    }),
  );

  native("settings: units, ranges and number spellings are read as the engine reads them", () =>
    server.withDatabase(async (client) => {
      const failures: string[] = [];
      const cases: Readonly<Record<string, readonly string[]>> = {
        cpu_tuple_cost: ["1.5", "-1", "inf", "NaN", "0x10", ".5", " .5", "1e400"],
        effective_cache_size: ["1000kB", "1.5GB", "3 B", "1MB ", " 2MB", "2 M B"],
        extra_float_digits: ["3", "-16", "4", "1.5", "2.5", "010", "08", "1e0", "+1"],
        statement_timeout: ["1.5s", "500us", "2.5min", "1d", "1h", "0x10ms", "-1", "25d", "1S"],
        temp_buffers: ["1.5MB", "100", "1TB", "1GB"],
        vacuum_cost_delay: ["500us", "0.2s", "1min", "-1", "1kB"],
        work_mem: ["64kB", "64KB", "0x100", "1.5GB", "1e3kB", "100 kB", "1MB kB", "63", "4TB"],
      };
      for (const [name, values] of Object.entries(cases)) {
        const parameter = builtinSettingParameters().get(name)!;
        for (const value of values) {
          const sql = `SET ${name} TO ${literal(value)}`;
          const error = await client.query(sql).then(
            () => undefined,
            (failure: pg.DatabaseError) => failure.message,
          );
          const checked = parameterValue(name, parameter, value);
          if (error !== undefined) {
            if (!("message" in checked) || checked.message !== error) {
              failures.push(`${sql}: ${error}, replay gives ${JSON.stringify(checked)}`);
            }
          } else {
            const { rows } = await client.query<{ setting: string }>(
              "SELECT setting FROM pg_settings WHERE name = $1",
              [name],
            );
            if (!("value" in checked) || Number(checked.value) !== Number(rows[0]!.setting)) {
              failures.push(`${sql}: ${rows[0]!.setting}, replay gives ${JSON.stringify(checked)}`);
            }
          }
          await client.query("RESET ALL");
        }
      }
      // Numbers written as SQL constants reach the setting in decimal.
      for (const sql of [
        "SET work_mem TO 0o200",
        "SET work_mem TO 010",
        "SET work_mem TO 1_000",
        "SET work_mem TO 0b1",
        "SET DateStyle TO ISO, DMY",
        "SET DateStyle TO German, SQL",
        "SET DateStyle TO 'ISO,'",
        "SET client_encoding TO 'UniCode'",
        "SET search_path TO 'a b', \"C\"",
        "SET createrole_self_grant TO 'set, inherit'",
        "SET standard_conforming_strings TO off",
        "SET transform_null_equals TO on",
      ]) {
        const found = await disagreement(client, sql);
        if (found !== undefined) {
          failures.push(found);
        }
      }
      assert.deepEqual(failures, []);
    }),
  );
};

const upper = (value: string): string => value.toUpperCase();
