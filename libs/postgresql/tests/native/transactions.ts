// Transactions and savepoints (ADR 0075 Decision 3.2, PGS-02-4): after a rollback, the replay,
// written back by `fromDatabaseSchema`, gives PostgreSQL's catalog. Block rules (Decision 4, PGS-02-5):
// the refusals are the engine's. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import { outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";
import { throughModel } from "./table-properties.ts";

const setup = `CREATE TABLE t (a integer NOT NULL, b text);
CREATE INDEX t_a ON t (a);
CREATE TYPE e AS ENUM ('a');
CREATE SEQUENCE q;
COMMENT ON TABLE t IS 'kept';\n`;

const changes = `CREATE TABLE u (id serial PRIMARY KEY, x e);
ALTER TABLE t ADD c integer;
ALTER TABLE t RENAME TO renamed;
DROP INDEX t_a;
CREATE INDEX renamed_b ON renamed (b);
ALTER TYPE e ADD VALUE 'b';
ALTER SEQUENCE q INCREMENT BY 5;
COMMENT ON TABLE renamed IS 'gone';`;

const scripts: readonly (readonly [name: string, script: string])[] = [
  ["ROLLBACK", `${setup}BEGIN;\n${changes}\nROLLBACK;`],
  [
    "ROLLBACK TO",
    `${setup}BEGIN;
CREATE TABLE kept (a integer);
SAVEPOINT s;
${changes}
ROLLBACK TO s;
CREATE INDEX t_b ON t (b);
COMMIT;`,
  ],
];

const table = "CREATE TABLE t (a integer)";
const partitioned = [
  "CREATE TABLE p (a integer) PARTITION BY LIST (a)",
  "CREATE TABLE p1 PARTITION OF p FOR VALUES IN (1)",
];
const create = (name = "s", parameters = "connect = false", publications = "p") =>
  `CREATE SUBSCRIPTION ${name} CONNECTION 'dbname=x' PUBLICATION ${publications} WITH (${parameters})`;
const disabled = [create()];
const enabled = [create(), "ALTER SUBSCRIPTION s ENABLE"];

/**
 * A statement, after the statements it needs. `block` sends them all inside a transaction block,
 * which is rolled back; without it, the statement runs on its own. A form that needs another
 * server or a path is refused before it uses it.
 */
interface Refusal {
  readonly before?: readonly string[];
  readonly block: boolean;
  readonly sql: string;
}
const inside = (sql: string, before?: readonly string[]): Refusal => ({
  ...(before === undefined ? {} : { before }),
  block: true,
  sql,
});

const refusals: readonly Refusal[] = [
  inside("CREATE INDEX CONCURRENTLY i ON t (a)", [table]),
  inside("CREATE INDEX CONCURRENTLY i ON nothing (a)"),
  inside("DROP INDEX CONCURRENTLY i", [table, "CREATE INDEX i ON t (a)"]),
  inside("DROP INDEX CONCURRENTLY nothing"),
  inside("ALTER TABLE p DETACH PARTITION p1 CONCURRENTLY", partitioned),
  inside("ALTER TABLE nothing DETACH PARTITION p1 CONCURRENTLY"),
  inside("CREATE DATABASE pgt_block"),
  inside("DROP DATABASE nothing"),
  inside("DROP DATABASE IF EXISTS nothing"),
  inside("ALTER DATABASE nothing SET TABLESPACE nowhere"),
  inside("CREATE TABLESPACE pgt_block LOCATION '/nowhere'"),
  inside("DROP TABLESPACE nothing"),
  inside("ALTER SYSTEM SET work_mem = '1MB'"),
  inside(create("s", "enabled = false")),
  inside(create("s", "enabled = false"), disabled),
  inside("ALTER SUBSCRIPTION nothing REFRESH PUBLICATION"),
  inside("ALTER SUBSCRIPTION s REFRESH PUBLICATION", disabled),
  inside("ALTER SUBSCRIPTION s REFRESH PUBLICATION", enabled),
  inside("ALTER SUBSCRIPTION s SET PUBLICATION q", disabled),
  inside("ALTER SUBSCRIPTION s SET PUBLICATION q", enabled),
  inside("ALTER SUBSCRIPTION s ADD PUBLICATION q", enabled),
  inside("ALTER SUBSCRIPTION s DROP PUBLICATION p", [
    create("s", "connect = false", "p, q"),
    "ALTER SUBSCRIPTION s ENABLE",
  ]),
  inside("ALTER SUBSCRIPTION s SET (failover = false)", disabled),
  inside("ALTER SUBSCRIPTION s SET (failover = true)", enabled),
  inside("ALTER SUBSCRIPTION s SET (two_phase = false)", disabled),
  inside("ALTER SUBSCRIPTION s SET (two_phase = false, failover = true)", disabled),
  inside("DROP SUBSCRIPTION s", disabled),
  inside("DROP SUBSCRIPTION nothing"),
  ...[
    "LOCK TABLE t IN ACCESS EXCLUSIVE MODE",
    "LOCK TABLE nothing IN ACCESS EXCLUSIVE MODE",
    "SAVEPOINT s",
    "RELEASE SAVEPOINT s",
    "ROLLBACK TO SAVEPOINT s",
    "COMMIT AND CHAIN",
    "ROLLBACK AND CHAIN",
  ].map((sql): Refusal => ({ before: [table], block: false, sql })),
];

const sqlStates: ReadonlyMap<string, string> = new Map([
  ["InTransactionBlock", "25001"],
  ["UnmatchedTransaction", "25P01"],
]);

/** The diagnostics of the replay at the last statement of `script`. */
const lastDiagnostics = (script: readonly string[]) => {
  const result = Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(`${script.join(";\n")};`), dialect.toDatabaseSchema),
    ),
  );
  if (result._tag === "Success") {
    return [];
  }
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  return result.failure.diagnostics.filter((item) => item.statement === script.length - 1);
};

export const transactionTests = (native: Native, server: NativeServer): void => {
  native("transaction blocks: the refusals are the engine's", async () => {
    const failures: string[] = [];
    for (const { before = [], block, sql } of refusals) {
      await server.withDatabase(async (client) => {
        const script = [...(block ? ["BEGIN"] : []), ...before, sql];
        for (const statement of script.slice(0, -1)) {
          await client.query(statement);
        }
        const engine = await outcome(client, sql);
        const ours = lastDiagnostics(script);
        const [found] = ours;
        const state = found === undefined ? undefined : sqlStates.get(found.code);
        // A block refusal has PostgreSQL's code and message; another refusal is the model's own.
        const agrees =
          ours.length === 1 &&
          (state === undefined
            ? engine !== undefined && !["25001", "25P01"].includes(engine.code)
            : engine?.code === state && found!.message.split(": ")[0] === engine.text);
        if (!agrees) {
          failures.push(
            `${script.join("; ")}\n  engine ${JSON.stringify(engine)}\n  replay ${JSON.stringify(ours)}`,
          );
        }
      });
    }
    assert.deepEqual(failures, []);
  });

  for (const [name, script] of scripts) {
    native(`after ${name}, the catalog is the model's`, () =>
      server.withDatabase(async (client) => {
        // One query per statement: a multi-statement query is a transaction of its own.
        for (const statement of script.split(";\n")) {
          await client.query(statement);
        }
        const direct = await catalogSnapshot(client);
        const written = await throughModel(script);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }
};
