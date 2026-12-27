// The shadow tables of the known modules against node:sqlite (ADR 0077 Decision 6.3).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect, toDatabaseSchema } from "../src/index.ts";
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
