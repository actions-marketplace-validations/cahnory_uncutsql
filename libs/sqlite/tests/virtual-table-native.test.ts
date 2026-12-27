// The known modules against node:sqlite 3.54.1: shadow tables (ADR 0077 Decision 6.3), arguments
// and columns (Decision 7).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError, StatementFlow } from "@uncutsql/core";

import {
  dialect,
  fromDatabaseSchema,
  languageService,
  sqliteModel,
  toDatabaseSchema,
} from "../src/index.ts";
import { createdShadowTables } from "../src/virtual-modules.ts";

const byName = <Item extends { readonly name: string }>(items: readonly Item[]) =>
  items.toSorted((left, right) => left.name.localeCompare(right.name));

/** What `pragma_table_list` and `pragma_table_xinfo` tell of the shadow tables of `t`. */
const nativeShadows = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    const listed = database
      .prepare(
        "SELECT name, wr FROM pragma_table_list WHERE type = 'shadow' AND name LIKE 't@_%' ESCAPE '@'",
      )
      .all();
    return byName(
      listed.map((row) => ({
        columns: database
          .prepare("SELECT name FROM pragma_table_xinfo(?)")
          .all(String(row["name"]))
          .map((column) => String(column["name"]).toLowerCase()),
        name: String(row["name"]).toLowerCase(),
        rowid: row["wr"] === 0,
      })),
    );
  } finally {
    database.close();
  }
};

const listedShadows = (sql: string) => {
  const schema = Effect.runSync(toDatabaseSchema(Effect.runSync(dialect.parse(sql))));
  const table = schema.virtualTables!.find((item) => item.identity.name === "t")!;
  return byName(
    createdShadowTables(table).map(({ columns, name, rowid }) => ({ columns, name, rowid })),
  );
};

const modules = [
  "fts5(a)",
  'fts5(a, "B c" UNINDEXED, [d])',
  "fts5(a, content='src')",
  "fts5(a, content='')",
  'fts5(a, content="")',
  "fts5(a, CONTENT = src)",
  "fts5(a, cont='src')",
  "fts5(a, columnsize=0)",
  "fts5(a, c=0)",
  "fts5(a, colum=0, content='')",
  "fts5(a, b UNINDEXED, content='', contentless_unindexed=1)",
  "fts5(a, content='', contentless_unindexed=1)",
  "fts5(a, b UNINDEXED, content='')",
  "fts5(a, b UNINDEXED, content='', contentless_unindexed=1, columnsize=0)",
  "fts5(a, content='', contentless_delete=1)",
  "fts5(a, b UNINDEXED, c, locale=1)",
  "fts5(a, tokenize = 'porter ascii', prefix='2 3', detail=none)",
  "fts3",
  "fts3(a integer, content=x, 'b c')",
  "fts3(tokenize porter)",
  "fts4",
  'fts4("My Col" text, b, compress=zip, uncompress=unzip)',
  "fts4(a, content='src')",
  "fts4(a, content='')",
  "fts4(content=src)",
  "fts4(a, matchinfo=fts3)",
  "fts4(a, matchinfo='FTS3', content=\"\")",
  "fts4(a, languageid=lid)",
  "fts4(a, order=desc, prefix=2, notindexed=a, tokenize=porter)",
  "rtree(id, x, y)",
  "rtree(id, x, y, +one text, +two)",
  "rtree_i32(id, x, y)",
  "geopoly()",
  "geopoly(a, b)",
  "fts4aux(f)",
  "fts5vocab(f, row)",
  "fts3tokenize(porter)",
  "dbstat",
];

test("the listed shadow tables are those that SQLite creates, with their columns", () => {
  for (const module of modules) {
    const sql = `CREATE TABLE src (a); CREATE VIRTUAL TABLE f USING fts5(a);
      CREATE VIRTUAL TABLE t USING ${module};`;
    assert.deepEqual(listedShadows(sql), nativeShadows(sql), module);
  }
});

// The columns and arguments of the known modules (ADR 0077 Decisions 6.2 and 7).

const setup =
  "CREATE VIRTUAL TABLE f USING fts5(a); CREATE VIRTUAL TABLE g USING fts4(a); CREATE TABLE p (a); ";

const toModel = (sql: string) =>
  Effect.runSync(Effect.result(toDatabaseSchema(Effect.runSync(dialect.parse(sql)))));

const modelled = (sql: string) => {
  const result = toModel(sql);
  assert.ok(Result.isSuccess(result), sql);
  return result.success.virtualTables!.find((item) => item.identity.name === "t")!;
};

const refusal = (sql: string) => {
  const result = toModel(sql);
  if (Result.isSuccess(result)) {
    return undefined;
  }
  return (result.failure as SchemaDiffError).diagnostics[0]!;
};

/** The name and hidden flag of each column of `t` in SQLite. */
const nativeColumns = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    return database
      .prepare("SELECT name, hidden FROM pragma_table_xinfo('t')")
      .all()
      .map((row) => [String(row["name"]), row["hidden"] !== 0]);
  } finally {
    database.close();
  }
};

const nativeMessage = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  } finally {
    database.close();
  }
};

const written = (sql: string) => {
  const schema = Effect.runSync(toDatabaseSchema(Effect.runSync(dialect.parse(sql))));
  const statement = Effect.runSync(fromDatabaseSchema(schema)).find(
    (item) => item._tag === "CreateVirtualTable" && item.name === "t",
  )!;
  return Effect.runSync(dialect.format([statement]));
};

/** Argument sets, each with another spelling of the same definition. */
const accepted: readonly (readonly [string, string?])[] = [
  ["rtree(id, x, y)", 'RTREE("id", [x] real, `y` junk)'],
  ["rtree(id, a, b, c, d, +one text, +[t w o])", "rtree(id,a,b,c,d,,+one int,+'t w o')"],
  ["rtree(id, a,b,c,d,e,f,g,h,i,j, +k)"],
  ['rtree_i32(id, "my x", y, +v)'],
  ["geopoly"],
  ["geopoly()"],
  [
    'geopoly(a, "b c" text not null, c hidden, d int HIDDEN collate nocase)',
    'geopoly([a] default 1, `b c` TEXT unique, c "hidden", d hidden INT COLLATE NOCASE, )',
  ],
  ["geopoly(a b c d, rowid)"],
  ["dbstat", "dbstat(main)"],
  ["dbstat(temp)", "dbstat([TEMP] ignored)"],
  ["dbstat(main, 1 2, x)", "dbstat('MAIN', 1 2, x)"],
  ["fts5vocab(f, row)", "fts5vocab('F', \"ROW\")"],
  ["fts5vocab(f, col)"],
  ["fts5vocab(f, instance)", "fts5vocab(f, 'instance' junk)"],
  ["fts5vocab(nothing, row)"],
  ["fts4aux(g)", "fts4aux([G])"],
  ["fts3tokenize", "fts3tokenize(simple)"],
  ["fts3tokenize(porter)", "fts3tokenize('porter')"],
  ["fts3tokenize(unicode61, remove_diacritics=1, 'tokenchars=-')"],
  ["fts3tokenize(simple, a, b)"],
];

const temporary = [
  ["fts5vocab(f, row)", "fts5vocab(temp, f, row)"],
  ["fts5vocab(main, f, col)"],
  ["fts4aux(main, g)"],
  ["fts4aux(g)", "fts4aux(temp, g)"],
];

test("the derived columns of a known module are SQLite's, and the canonical text keeps them", () => {
  const cases = [
    ...accepted.map((item) => ["", ...item] as const),
    ...temporary.map((item) => ["temp.", ...item] as const),
  ];
  for (const [schema, module, variant] of cases) {
    const sql = `${setup}CREATE VIRTUAL TABLE ${schema}t USING ${module};`;
    const table = modelled(sql);
    const columns = table.columns!.map(({ hidden, name }) => [name, hidden === true]);
    assert.deepEqual(columns, nativeColumns(sql), module);
    const canonical = `${setup}${written(sql)};`;
    assert.deepEqual(modelled(canonical), table, canonical);
    assert.deepEqual(nativeColumns(canonical), columns, canonical);
    if (variant) {
      const other = `${setup}CREATE VIRTUAL TABLE ${schema}t USING ${variant};`;
      assert.deepEqual(modelled(other).definition, table.definition, variant);
      assert.deepEqual(nativeColumns(other), columns, variant);
    }
  }
});

const refused = [
  "rtree",
  "rtree(id, x)",
  "rtree(id, x, y, z)",
  "rtree(id, a,b,c,d,e,f,g,h,i,j,k)",
  "rtree(id, x, +y)",
  "rtree(id, +z, x, y)",
  "rtree(id, x, y, +z, w)",
  "rtree(id, x, ID)",
  "rtree_i32(id, x, y, +x)",
  "rtree(id, order, y)",
  "rtree(1, 2, 3)",
  "rtree(id, x, y, + a)",
  "rtree(id, x, y, +, +b)",
  "geopoly(a, A)",
  "geopoly(_SHAPE int)",
  "geopoly(order)",
  "geopoly(a + 1)",
  "geopoly(a as (1))",
  "geopoly(a primary key, b primary key)",
  "geopoly(a collate zork)",
  "dbstat(nope)",
  "dbstat(main x)",
  "dbstat( 'no pe' )",
  "fts5vocab",
  "fts5vocab(f)",
  "fts5vocab(f, )",
  "fts5vocab(main, f, row)",
  "fts5vocab(f, bogus)",
  "fts5vocab(f, 'Bo''gus')",
  "fts4aux",
  "fts4aux(main, f)",
  "fts3tokenize(nope)",
  "fts3tokenize(Porter)",
  "fts3tokenize('no pe')",
  "fts3tokenize(unicode61, foo)",
];

test("the arguments that a known module refuses are refused with its message", () => {
  for (const module of refused) {
    const sql = `${setup}CREATE VIRTUAL TABLE t USING ${module};`;
    const message = nativeMessage(sql);
    assert.ok(message, module);
    const found = refusal(sql)!;
    assert.ok(found, module);
    assert.equal(found.code, "IncompatibleChange", module);
    assert.equal(found.message, `CREATE VIRTUAL TABLE t: ${message}`, module);
  }
});

test("a table constraint in the arguments of geopoly is not supported yet", () => {
  const sql = "CREATE VIRTUAL TABLE t USING geopoly(a, unique(a));";
  assert.equal(nativeMessage(sql), undefined);
  assert.equal(refusal(sql)!.code, "NotModelledYet");
});

const readOnly = ["dbstat", "fts5vocab(f, row)", "fts4aux(g)", "fts3tokenize"];

test("a read-only module refuses writes, but not the trigger that would write", () => {
  for (const module of readOnly) {
    const table = `${setup}CREATE VIRTUAL TABLE t USING ${module}; `;
    for (const write of [
      "INSERT INTO t DEFAULT VALUES;",
      "UPDATE T SET rowid = 1;",
      "DELETE FROM t;",
    ]) {
      const message = nativeMessage(table + write);
      assert.equal(message, "table t may not be modified");
      assert.ok(refusal(table + write)!.message.endsWith(`: ${message}`), write);
    }
    const trigger = `${table}CREATE TRIGGER r AFTER INSERT ON p BEGIN DELETE FROM t; END;`;
    assert.equal(nativeMessage(trigger), undefined);
    assert.equal(refusal(trigger), undefined);
  }
});

test("a read sees the visible columns with `*`, and a hidden one or rowid by name", () => {
  for (const [module, visible, hidden] of [
    ["dbstat", 10, "schema"],
    ["fts4aux(g)", 4, "languageid"],
    ["geopoly(a, h hidden)", 2, "h"],
  ] as const) {
    const table = `${setup}CREATE VIRTUAL TABLE t USING ${module}; `;
    const columns = Array.from({ length: visible }, (_, index) => `c${index}`).join(", ");
    for (const statement of [
      `CREATE TABLE c (${columns}); INSERT INTO c SELECT * FROM t;`,
      `SELECT ${hidden}, rowid FROM t;`,
      `SELECT t.${hidden} FROM t;`,
    ]) {
      assert.equal(nativeMessage(table + statement), undefined, statement);
      assert.equal(refusal(table + statement), undefined, statement);
    }
    const unknown = refusal(`${table}SELECT nope FROM t;`)!;
    assert.equal(unknown.code, "UndeclaredColumn");
    const view = `${table}CREATE VIEW v (${columns}) AS SELECT * FROM t; SELECT c0 FROM v;`;
    assert.equal(refusal(view), undefined);
  }
  const rtree = "CREATE VIRTUAL TABLE t USING rtree(id, x, y); ";
  assert.equal(refusal(`${rtree}INSERT INTO t VALUES (1, 2, 3);`), undefined);
  assert.equal(refusal(`${rtree}INSERT INTO t (rowid, x, y) VALUES (1, 2, 3);`), undefined);
  assert.equal(refusal(`${rtree}UPDATE t SET nope = 1;`)!.code, "UndeclaredColumn");
});

test("the rows of a known module stay opaque", () => {
  const sql = `CREATE VIRTUAL TABLE t USING rtree(id, x, y); CREATE TABLE p (a);
    SELECT * FROM t; INSERT INTO p SELECT x FROM t; DELETE FROM t WHERE x = 1;`;
  const flows = Effect.runSync(
    sqliteModel().toDataFlow(Effect.runSync(dialect.parse(sql))),
  ) as readonly Extract<StatementFlow, { _tag: "DataFlow" }>[];
  for (const flow of flows.slice(-3)) {
    assert.equal(flow.rows.shape._tag, "Opaque");
  }
});

test("the outline and completion list the visible columns of a known module", () => {
  const source = "CREATE VIRTUAL TABLE t USING fts4aux(g);";
  const { declarations, symbols } = languageService.analyze(source);
  assert.deepEqual(
    symbols[0]!.children.map(({ name, selection }) => [name, selection]),
    ["term", "col", "documents", "occurrences"].map((name) => [name, symbols[0]!.selection]),
  );
  // Completion offers the column declarations of the table's scope; only the table is renamable.
  assert.deepEqual(
    declarations.filter((item) => item.kind === "column").map((item) => item.text),
    ["term", "col", "documents", "occurrences"],
  );
  assert.deepEqual(
    declarations.filter((item) => item.nameKey !== undefined).map((item) => item.text),
    ["t"],
  );
  const query = "CREATE VIRTUAL TABLE t USING rtree(id, x, y); CREATE TABLE c (a REFERENCES t (";
  assert.equal(languageService.complete!(query, query.length)!.expected, "column");
});
