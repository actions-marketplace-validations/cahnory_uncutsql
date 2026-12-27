// The virtual table modules that SQLite ships (ADR 0077 Decision 6). Names are folded.

/** The ten modules of SQLite's build, which all support `ALTER TABLE … RENAME TO`. */
export const shippedModules: ReadonlySet<string> = new Set([
  "dbstat",
  "fts3",
  "fts3tokenize",
  "fts4",
  "fts4aux",
  "fts5",
  "fts5vocab",
  "geopoly",
  "rtree",
  "rtree_i32",
]);
