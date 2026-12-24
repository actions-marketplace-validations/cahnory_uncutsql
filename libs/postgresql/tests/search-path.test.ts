// `search_path` in name resolution and creation (ADR 0075 Decision 5.4, planner decisions S7, S8 and
// S12 of PGS-03): a statement under another path gives the model and the flows of the same statement
// written with schemas.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { replayAfter, toDatabaseSchema, toDataFlow } from "../src/database.ts";
import { combineDocuments } from "../src/documents.ts";
import { dialect } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { inSearchPath, searchPathsOf } from "../src/model/search-path.ts";
import { transactionsOf } from "../src/model/transactions.ts";
import { setup, statements } from "./search-path-statements.ts";

const parse = (sql: string): readonly Statement[] => Effect.runSync(dialect.parse(sql));

type Outcome =
  | { readonly diagnostics: readonly string[] }
  | { readonly flows: unknown; readonly model: unknown };

const outcome = (sql: string): Outcome => {
  const ast = parse(sql);
  const model = Effect.runSync(Effect.result(toDatabaseSchema(ast)));
  if (Result.isFailure(model)) {
    return {
      diagnostics: model.failure.diagnostics.map(
        ({ code, message, statement }) => `${code}@${statement}: ${message}`,
      ),
    };
  }
  return { flows: Effect.runSync(toDataFlow(ast)), model: model.success };
};

const diagnostics = (sql: string): readonly string[] => {
  const found = outcome(sql);
  assert.ok("diagnostics" in found, `${sql} should fail`);
  return found.diagnostics;
};

/** `written` after \`SET search_path TO path\` gives what `qualified` gives without it. */
const same = (setup: string, path: string, written: string, qualified: string): void => {
  const expected = outcome(`${setup} SET search_path TO DEFAULT; ${qualified}`);
  assert.ok(
    "model" in expected,
    `${qualified}: ${"diagnostics" in expected ? expected.diagnostics.join("; ") : ""}`,
  );
  assert.deepEqual(outcome(`${setup} SET search_path TO ${path}; ${written}`), expected, written);
};

test("a statement under SET search_path is the one written with schemas", async (t) => {
  for (const [written, qualified] of statements) {
    await t.test(written, () => same(setup, "app, public", written, qualified));
  }
});

test("a name found in public is the unqualified name of today, whatever its place in the path", () => {
  for (const sql of [
    "ALTER TABLE shared ADD COLUMN x integer",
    "INSERT INTO shared (id) SELECT id FROM shared",
    "CREATE VIEW public.v AS SELECT * FROM shared",
    "CREATE TABLE public.t (LIKE shared)",
  ]) {
    same(setup, "app, public", sql, sql);
    same(setup, '"$user", public', sql, sql);
    same(setup, "nowhere, public", sql, sql);
  }
  same(setup, '"$user", public', "CREATE TABLE t (id serial)", "CREATE TABLE t (id serial)");
});

test("the first schema of the path that has the name wins", () => {
  const two = `CREATE SCHEMA a; CREATE SCHEMA b;
    CREATE TABLE a.t (x integer); CREATE TABLE b.t (x integer); CREATE TABLE public.t (x integer);
    CREATE TYPE b.e AS ENUM ('b'); CREATE TYPE public.e AS ENUM ('p'); `;
  same(two, "a, b, public", "INSERT INTO t VALUES (1)", "INSERT INTO a.t VALUES (1)");
  same(two, "b, a", "INSERT INTO t VALUES (1)", "INSERT INTO b.t VALUES (1)");
  same(two, "public, a", "INSERT INTO t VALUES (1)", "INSERT INTO public.t VALUES (1)");
  same(two, "a, b, public", "CREATE TABLE u (y e, LIKE t)", "CREATE TABLE a.u (y b.e, LIKE a.t)");
  // Replay types no column by the row type of a table: the refusal names the one PostgreSQL finds.
  assert.deepEqual(
    diagnostics(`${two} SET search_path TO a, b; CREATE TABLE u (y t)`),
    diagnostics(`${two} SET search_path TO DEFAULT; CREATE TABLE a.u (y a.t)`),
  );
  // `pg_class` holds the composite types too: PostgreSQL finds app.t and refuses it.
  assert.match(
    diagnostics(
      "CREATE SCHEMA app; CREATE TABLE t (a integer); CREATE TYPE app.t AS (b integer); SET search_path TO app, public; SELECT * FROM t",
    )[0]!,
    /^UndeclaredTable@4: .*app\.t/,
  );
});

test("a name no schema of the path has is undeclared, also when public has it", () => {
  const outside = `CREATE SCHEMA app; CREATE TABLE t (a integer); CREATE TYPE e AS ENUM ('a');
    CREATE SEQUENCE s; CREATE EXTENSION citext; SET search_path TO app;`;
  for (const [sql, expected] of [
    ["SELECT * FROM t", /^UndeclaredTable@6: .*app\.t/],
    ["INSERT INTO t VALUES (1)", /^UndeclaredTable@6: .*app\.t/],
    ["ALTER TABLE t ADD b integer", /^UndeclaredTable@6: .*app\.t/],
    ["DROP TABLE t", /^Undeclared\w+@6: .*app\.t/],
    ["TRUNCATE t", /^UndeclaredTable@6: .*app\.t/],
    ["COMMENT ON TABLE t IS 'x'", /^Undeclared\w+@6: .*app\.t/],
    ["CREATE TABLE u (a e)", /^UndeclaredType@6: .*app\.e/],
    ["CREATE TABLE u (a t)", /^UndeclaredType@6: .*app\.t/],
    ["CREATE TABLE u (a citext)", /^UndeclaredType@6: .*app\.citext/],
    ["CREATE TABLE u (a integer REFERENCES t)", /^Undeclared\w+@6: .*app\.t/],
    ["CREATE TABLE u (a integer DEFAULT nextval('s'))", /^\w+@6: .*app\.s/],
  ] as const) {
    assert.match(diagnostics(`${outside} ${sql}`)[0]!, expected, sql);
  }
  for (const path of ["''", "missing", '"$user"']) {
    assert.match(
      diagnostics(`CREATE TABLE t (a integer); SET search_path TO ${path}; SELECT * FROM t`)[0]!,
      /^UndeclaredTable@2: /,
      path,
    );
  }
  assert.match(
    diagnostics(
      "CREATE TABLE t (a integer); SELECT set_config('search_path', '', false); SELECT * FROM t",
    )[0]!,
    /^UndeclaredTable@2: /,
  );
});

test("a creation takes the first schema that exists; without one it is refused", () => {
  same(
    "CREATE SCHEMA app;",
    "missing, app, public",
    "CREATE TABLE t (a integer)",
    "CREATE TABLE app.t (a integer)",
  );
  // An extension with a fixed schema does not read the path.
  same("CREATE SCHEMA app;", "app", "CREATE EXTENSION plperl", "CREATE EXTENSION plperl");
  for (const path of ["''", "missing", '"$user", missing']) {
    for (const sql of [
      "CREATE TABLE t (a integer)",
      "CREATE TABLE t AS SELECT 1 AS a",
      "CREATE VIEW t AS SELECT 1 AS a",
      "CREATE SEQUENCE t",
      "CREATE TYPE t AS ENUM ('a')",
      "CREATE DOMAIN t AS integer",
      "CREATE FUNCTION t() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
      "CREATE EXTENSION citext",
    ]) {
      assert.deepEqual(
        diagnostics(`SET search_path TO ${path}; ${sql}`),
        ["UndeclaredNamespace@1: no schema has been selected to create in"],
        `${path}: ${sql}`,
      );
    }
    assert.deepEqual(
      diagnostics(
        `SET search_path TO ${path}; CREATE PUBLICATION p FOR TABLES IN SCHEMA CURRENT_SCHEMA`,
      ),
      ["UndeclaredNamespace@1: no schema has been selected for CURRENT_SCHEMA"],
    );
  }
});

test("the path is read against the schemas at each statement", () => {
  const equal = (written: string, qualified: string) => {
    const expected = outcome(qualified);
    assert.ok("model" in expected, qualified);
    assert.deepEqual(
      (outcome(written) as { readonly model?: unknown }).model,
      expected.model,
      written,
    );
  };
  // Created after the SET.
  equal(
    "SET search_path TO app, public; CREATE TABLE a (x integer); CREATE SCHEMA app; CREATE TABLE b (x integer)",
    "CREATE TABLE a (x integer); CREATE SCHEMA app; CREATE TABLE app.b (x integer)",
  );
  // Dropped.
  equal(
    "CREATE SCHEMA app; SET search_path TO app, public; CREATE TABLE a (x integer); DROP SCHEMA app CASCADE; CREATE TABLE b (x integer)",
    "CREATE TABLE b (x integer)",
  );
  // Renamed away, and to the listed name.
  equal(
    "CREATE SCHEMA app; SET search_path TO app, public; ALTER SCHEMA app RENAME TO old; CREATE TABLE a (x integer); ALTER SCHEMA old RENAME TO app; CREATE TABLE b (x integer)",
    "CREATE SCHEMA app; CREATE TABLE a (x integer); CREATE TABLE app.b (x integer)",
  );
});

test("SET LOCAL and rollbacks give the path back", () => {
  const tables = (sql: string) => {
    const found = outcome(`CREATE SCHEMA app; ${sql}`);
    assert.ok("model" in found, `${sql}: ${JSON.stringify(found)}`);
    return (
      found.model as { tables: readonly { identity: { name: string; schema: string } }[] }
    ).tables
      .map(({ identity }) => `${identity.schema}.${identity.name}`)
      .toSorted();
  };
  const create = (name: string) => `CREATE TABLE ${name} (x integer);`;
  assert.deepEqual(tables(`SET LOCAL search_path TO app; ${create("t")}`), ["public.t"]);
  assert.deepEqual(
    tables(
      `BEGIN; SET LOCAL search_path TO app; ${create("a")} COMMIT AND CHAIN; ${create("b")} COMMIT`,
    ),
    ["app.a", "public.b"],
  );
  assert.deepEqual(
    tables(`BEGIN; SET LOCAL search_path TO app; ${create("a")} ROLLBACK; ${create("a")}`),
    ["public.a"],
  );
  assert.deepEqual(
    tables(
      `BEGIN; SET search_path TO app; SAVEPOINT s; SET search_path TO public; ${create("a")} ROLLBACK TO s; ${create("a")} COMMIT AND CHAIN; ${create("b")} COMMIT`,
    ),
    ["app.a", "app.b"],
  );
  assert.deepEqual(tables(`SET search_path TO app; ${create("a")} RESET ALL; ${create("b")}`), [
    "app.a",
    "public.b",
  ]);
  // A schema that a rollback takes away is not one to create in.
  assert.deepEqual(
    tables(
      `SET search_path TO other, app; BEGIN; CREATE SCHEMA other; ${create("a")} ROLLBACK; ${create("a")}`,
    ),
    ["app.a"],
  );
});

test("each document starts with the start value", () => {
  const model = Effect.runSync(
    toDatabaseSchema(
      combineDocuments([
        parse("CREATE SCHEMA app; SET search_path TO app; CREATE TABLE a (x integer)"),
        parse("CREATE TABLE b (x integer)"),
      ]),
    ),
  );
  assert.deepEqual(
    model.tables.map(({ identity }) => identity),
    [
      { name: "a", schema: "app" },
      { name: "b", schema: "public" },
    ],
  );
});

test("pg_temp comes first unless it is listed", () => {
  const both =
    "CREATE SCHEMA app; CREATE TABLE app.t (a integer); CREATE TEMP TABLE t (a integer);";
  same(both, "app", "INSERT INTO t VALUES (1)", "INSERT INTO pg_temp.t VALUES (1)");
  same(both, "app, pg_temp", "INSERT INTO t VALUES (1)", "INSERT INTO app.t VALUES (1)");
  const publicToo = "CREATE TABLE public.t (a integer); CREATE TEMP TABLE t (a integer);";
  same(publicToo, "public, pg_temp", "INSERT INTO t VALUES (1)", "INSERT INTO public.t VALUES (1)");
  same(both, "app", "CREATE VIEW v AS SELECT a FROM t", "CREATE TEMP VIEW v AS SELECT a FROM t");
});

test("a relation created with pg_temp first is temporary", () => {
  const path = "pg_temp, public";
  same("", path, "CREATE TABLE t (a serial)", "CREATE TEMP TABLE t (a serial)");
  same("", path, "CREATE TABLE t AS SELECT 1 AS a", "CREATE TEMP TABLE t AS SELECT 1 AS a");
  same("", path, "SELECT 1 AS a INTO t", "SELECT 1 AS a INTO TEMP t");
  same("", path, "CREATE SEQUENCE s", "CREATE TEMP SEQUENCE s");
  same("", path, "CREATE VIEW v AS SELECT 1 AS a", "CREATE TEMP VIEW v AS SELECT 1 AS a");
  assert.deepEqual(diagnostics(`SET search_path TO ${path}; CREATE UNLOGGED TABLE t (a integer)`), [
    "IncompatibleChange@1: only temporary relations may be created in temporary schemas",
  ]);
  assert.match(
    diagnostics(`SET search_path TO ${path}; CREATE EXTENSION citext`)[0]!,
    /^IncompatibleChange@1: unacceptable extension schema name/,
  );
  // PostgreSQL creates them; the model has no temporary types, functions or materialized views.
  for (const sql of [
    "CREATE TYPE t AS ENUM ('a')",
    "CREATE FUNCTION t() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
    "CREATE MATERIALIZED VIEW t AS SELECT 1 AS a",
  ]) {
    assert.match(diagnostics(`SET search_path TO ${path}; ${sql}`)[0]!, /^NotModelledYet@1/, sql);
  }
});

test("pg_catalog: no relation is created in it, and listed last its names are hidden", () => {
  for (const sql of [
    "CREATE TABLE t (a integer)",
    "CREATE VIEW t AS SELECT 1 AS a",
    "CREATE SEQUENCE t",
    "CREATE TYPE t AS (a integer)",
  ]) {
    assert.deepEqual(diagnostics(`SET search_path TO pg_catalog, public; ${sql}`), [
      'IncompatibleChange@1: permission denied to create "pg_catalog.t"',
    ]);
  }
  assert.match(
    diagnostics("SET search_path TO pg_catalog; CREATE TYPE t AS ENUM ('a')")[0]!,
    /^NotModelledYet@1/,
  );
  const own = "CREATE SCHEMA app; CREATE TABLE app.pg_class (a integer);";
  same(own, "app, pg_catalog", "SELECT a FROM pg_class", "SELECT a FROM app.pg_class");
  assert.match(
    diagnostics(`${own} SET search_path TO app; SELECT a FROM pg_class`)[0]!,
    /pg_catalog\.pg_class/,
  );
  // A built-in type or function hidden by one of an earlier schema.
  const hidden = `CREATE SCHEMA app; CREATE DOMAIN app.text AS integer;
    CREATE FUNCTION app.lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';`;
  const late = `${hidden} SET search_path TO app, pg_catalog;`;
  assert.match(diagnostics(`${late} CREATE TABLE t (a text)`)[0]!, /^NotModelledYet@4: .*text/);
  assert.match(diagnostics(`${late} SELECT lower('A')`)[0]!, /^NotModelledYet@4: function lower/);
  same(
    "CREATE SCHEMA app;",
    "app, pg_catalog",
    "CREATE TABLE t (a text)",
    "CREATE TABLE app.t (a text)",
  );
});

test("the elements of CREATE SCHEMA see the new schema, then the path", () => {
  const before = `CREATE SCHEMA app; CREATE TABLE app.base (id integer PRIMARY KEY);
    CREATE TYPE app.mood AS ENUM ('ok'); CREATE TABLE app.own (id integer PRIMARY KEY);`;
  same(
    before,
    "app",
    "CREATE SCHEMA s CREATE TABLE own (id integer PRIMARY KEY, m mood) CREATE TABLE u (a integer REFERENCES base, b integer REFERENCES own, LIKE own) CREATE VIEW v AS SELECT own.id FROM own, base",
    "CREATE SCHEMA s CREATE TABLE own (id integer PRIMARY KEY, m app.mood) CREATE TABLE u (a integer REFERENCES app.base, b integer REFERENCES s.own, LIKE s.own) CREATE VIEW v AS SELECT own.id FROM s.own, app.base",
  );
});

test("the objects a later task models are NotModelledYet without their schema", () => {
  for (const [sql, name] of [
    ["SELECT twice(1)", "function twice"],
    [
      "CREATE TRIGGER x AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION touch()",
      "function touch",
    ],
    ["DROP FUNCTION twice(integer)", "function twice"],
    ["COMMENT ON FUNCTION twice(integer) IS 'x'", "function twice"],
    ["SELECT 1 === 1", "operator ==="],
    ["SELECT 'a' COLLATE col", "collation col"],
    ["CREATE INDEX x ON users (name col_ops)", "operator class col_ops"],
    ["SELECT to_tsvector('ts', 'a')", "text search configuration ts"],
    ["DROP STATISTICS stats", "statistics object stats"],
    ["ALTER CONVERSION conv RENAME TO other", "conversion conv"],
    ["SET CONSTRAINTS posts_author_fkey DEFERRED", "constraint posts_author_fkey"],
  ] as const) {
    assert.deepEqual(
      diagnostics(
        `${setup} CREATE COLLATION app.col FROM "C"; SET search_path TO app, public; ${sql}`,
      ).map((item) => item.replace(/@\d+/, "")),
      [
        `NotModelledYet: ${name} is not modelled yet under a search_path other than public: write its schema`,
      ],
      sql,
    );
  }
  const provided =
    "SELECT lower(name), count(*) FROM users WHERE score + 1 > 2 AND name LIKE 'a%' COLLATE \"C\" GROUP BY name";
  same(setup, "app, public", provided, provided.replace("FROM users", "FROM app.users"));
});

test("a built-in name is the one of pg_catalog, whatever the path hides", () => {
  // As in a dump: an empty path, and extensions in public that add to the built-in names.
  const dump =
    "CREATE EXTENSION citext; CREATE EXTENSION pgcrypto; CREATE TABLE t (id uuid, c citext);";
  for (const [written, qualified] of [
    [
      "CREATE TABLE public.u (id uuid DEFAULT gen_random_uuid(), a text CHECK (a = 'x' OR a LIKE ANY (ARRAY['y'])))",
    ],
    ["CREATE INDEX i ON public.t (lower(c::text))"],
    ["ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC"],
    [
      "CREATE FUNCTION public.lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE VIEW public.v AS SELECT lower('A') AS a",
      "CREATE FUNCTION public.lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE VIEW public.v AS SELECT pg_catalog.lower('A') AS a",
    ],
  ] as const) {
    same(dump, "''", written, qualified ?? written);
  }
  // With an overload in the path, the signature decides.
  assert.match(
    diagnostics(
      "CREATE SCHEMA app; CREATE FUNCTION app.lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'; SET search_path TO app; SELECT lower(1)",
    )[0]!,
    /^NotModelledYet@3: function lower/,
  );
});

test("the names of information_schema are not known", () => {
  assert.match(
    diagnostics(
      "CREATE TABLE t (a integer); SET search_path TO information_schema, public; SELECT * FROM t",
    )[0]!,
    /^NotModelledYet@2: relation t, which information_schema may have/,
  );
});

test("a derived sequence name collides in the schema the relations are created in", () => {
  same(
    "CREATE SCHEMA app;",
    "app",
    "CREATE TABLE t (id serial); CREATE TABLE public.t_id_seq (a integer)",
    "CREATE TABLE app.t (id serial); CREATE TABLE public.t_id_seq (a integer)",
  );
  const collision = "CREATE TABLE t (id serial); CREATE SEQUENCE t_id_seq";
  assert.deepEqual(
    diagnostics(`CREATE SCHEMA app; SET search_path TO app; ${collision}`),
    diagnostics(
      `CREATE SCHEMA app; SET search_path TO DEFAULT; ${collision.replace("TABLE t", "TABLE app.t").replace("SEQUENCE ", "SEQUENCE app.")}`,
    ),
  );
});

test("DECLARE EXTERNAL keeps its names, and gives the schemas and objects of the path", () => {
  same(
    "DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY); CREATE SCHEMA app;",
    "app, auth",
    "CREATE TABLE t (u integer REFERENCES users)",
    "CREATE TABLE app.t (u integer REFERENCES auth.users)",
  );
});

test("a document that does not change the path keeps its statement objects", () => {
  const ast = parse(`${setup} SET search_path TO public; SELECT * FROM shared; RESET ALL`);
  assert.equal(searchPathsOf(ast, transactionsOf(ast)), undefined);
  const [statement] = parse("CREATE SCHEMA s CREATE TABLE t (a integer)");
  const found = inSearchPath(statement!, ["app"], {} as Parameters<typeof inSearchPath>[2]);
  assert.ok("statement" in found && found.statement === statement);
});

test("replayAfter gives the flows of the combined document", () => {
  const run = (before: string, probe: string) => {
    const walks: string[] = [];
    const found = Effect.runSync(
      Effect.result(replayAfter(parse(before), (walk) => walks.push(walk))(parse(probe))),
    );
    const combined = combineDocuments([parse(before), parse(probe)]);
    const expected = Effect.runSync(
      Effect.result(Effect.andThen(toDatabaseSchema(combined), toDataFlow(combined))),
    );
    assert.deepEqual(
      Result.isSuccess(found) ? found.success : found.failure.diagnostics,
      Result.isSuccess(expected) ? expected.success : expected.failure.diagnostics,
      probe,
    );
    return walks;
  };
  assert.deepEqual(
    run(setup, "SET search_path TO app; INSERT INTO posts (id) SELECT id FROM users"),
    ["setup", "combined"],
  );
  assert.deepEqual(run(`${setup} SET search_path TO app; TRUNCATE posts;`, "TABLE shared"), [
    "setup",
  ]);
  run(setup, "SET search_path TO app; SELECT * FROM shared");
});
