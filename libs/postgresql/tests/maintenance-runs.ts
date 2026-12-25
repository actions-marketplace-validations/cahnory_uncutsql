// The VACUUM, ANALYZE and CHECKPOINT runs that the replay tests and the native tests share. The
// messages are PostgreSQL 18.7's.

/** Option combinations and ranges PostgreSQL refuses, on a table `t (a integer, b text)`. */
export const vacuumOptionRefusals: readonly (readonly [sql: string, message: string])[] = [
  ["VACUUM (FULL, PARALLEL 2) t", "VACUUM FULL cannot be performed in parallel"],
  [
    "VACUUM (FULL, DISABLE_PAGE_SKIPPING) t",
    "VACUUM option DISABLE_PAGE_SKIPPING cannot be used with FULL",
  ],
  ["VACUUM (FULL, PROCESS_TOAST false) t", "PROCESS_TOAST required with VACUUM FULL"],
  [
    "VACUUM (FULL, BUFFER_USAGE_LIMIT 0) t",
    "BUFFER_USAGE_LIMIT cannot be specified for VACUUM FULL",
  ],
  [
    "VACUUM (ONLY_DATABASE_STATS) t",
    "ONLY_DATABASE_STATS cannot be specified with a list of tables",
  ],
  ...[
    "ANALYZE",
    "FREEZE",
    "FULL",
    "SKIP_LOCKED",
    "DISABLE_PAGE_SKIPPING",
    "SKIP_DATABASE_STATS",
  ].map(
    (option) =>
      [
        `VACUUM (ONLY_DATABASE_STATS, ${option})`,
        "ONLY_DATABASE_STATS cannot be specified with other VACUUM options",
      ] as const,
  ),
  ["VACUUM t (a)", "ANALYZE option must be specified when a column list is provided"],
  ["VACUUM (PARALLEL -1) t", "parallel workers for vacuum must be between 0 and 1024"],
  ["VACUUM (PARALLEL 1025) t", "parallel workers for vacuum must be between 0 and 1024"],
  ...[
    "VACUUM (BUFFER_USAGE_LIMIT 127) t",
    "VACUUM (BUFFER_USAGE_LIMIT '17 GB') t",
    "VACUUM (BUFFER_USAGE_LIMIT -1) t",
    "ANALYZE (BUFFER_USAGE_LIMIT 'x') t",
  ].map(
    (sql) =>
      [sql, "BUFFER_USAGE_LIMIT option must be 0 or between 128 kB and 16777216 kB"] as const,
  ),
];

/** Option forms at the edge of a refusal that PostgreSQL runs, on the same table. */
export const optionRefusals: readonly string[] = [
  "VACUUM (FULL, PARALLEL 0) t",
  "VACUUM (PARALLEL 1024) t",
  "VACUUM (FULL, ANALYZE, BUFFER_USAGE_LIMIT '1MB') t (a)",
  "VACUUM (BUFFER_USAGE_LIMIT '0x100') t",
  "VACUUM (ONLY_DATABASE_STATS, VERBOSE, PROCESS_MAIN, BUFFER_USAGE_LIMIT 128)",
  "ANALYZE (BUFFER_USAGE_LIMIT 16777216) t",
];

/** Refused names on the same table: PostgreSQL's SQLSTATE and replay's diagnostic. */
export const nameRefusals: readonly (readonly [sql: string, state: string, diagnostic: string])[] =
  [
    [
      "ANALYZE nope",
      "42P01",
      'UndeclaredTable: ANALYZE public.nope: relation "nope" does not exist',
    ],
    [
      "VACUUM t, public.nope",
      "42P01",
      'UndeclaredTable: VACUUM public.nope: relation "public.nope" does not exist',
    ],
    [
      "ANALYZE t (nope), nope",
      "42P01",
      'UndeclaredTable: ANALYZE public.nope: relation "nope" does not exist',
    ],
    [
      "ANALYZE nope.t",
      "3F000",
      'UndeclaredNamespace: ANALYZE nope.t: schema "nope" does not exist',
    ],
    [
      "ANALYZE t (a, nope)",
      "42703",
      'UndeclaredColumn: ANALYZE public.t: column "nope" of relation "t" does not exist',
    ],
    [
      "VACUUM (ANALYZE) t (ctid)",
      "42703",
      'UndeclaredColumn: VACUUM public.t: column "ctid" of relation "t" does not exist',
    ],
    [
      "ANALYZE t (a, b, a)",
      "42701",
      'DuplicateColumn: ANALYZE public.t: column "a" of relation "t" appears more than once',
    ],
  ];

/** Every other kind of relation: PostgreSQL skips it with a warning and reads no column of it. */
export const skipped = {
  setup: `CREATE TABLE t (a integer PRIMARY KEY);
    CREATE INDEX i ON t (a);
    CREATE VIEW v AS SELECT a FROM t;
    CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
    CREATE SEQUENCE s;
    CREATE TYPE c AS (x integer)`,
  statements: [
    "ANALYZE v (nope), s (nope), i (nope), c (nope), t_pkey (nope), m (a), t (a)",
    "VACUUM (ANALYZE) v (nope), s, i, c, m",
    "VACUUM v, s, i, c, m, t",
  ],
};

/** An inheritance parent, a partitioned table, a materialized view and plain tables. */
export const costTables = `CREATE TABLE t (a integer, b text);
  CREATE TABLE parent (a integer);
  CREATE TABLE child () INHERITS (parent);
  CREATE TABLE p (a integer) PARTITION BY RANGE (a);
  CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
  CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) PARTITION BY RANGE (a);
  CREATE TABLE p3 PARTITION OF p2 FOR VALUES FROM (10) TO (15);
  CREATE VIEW v AS SELECT a FROM t;
  CREATE MATERIALIZED VIEW m AS SELECT a FROM t`;

/** The relations of `costTables` that each statement rewrites, sorted. */
export const rewriteCases: readonly (readonly [sql: string, rewritten: readonly string[]])[] = [
  ["VACUUM FULL t", ["t"]],
  ["VACUUM FULL parent", ["child", "parent"]],
  ["VACUUM FULL ONLY parent", ["parent"]],
  ["VACUUM FULL p", ["p1", "p3"]],
  ["VACUUM FULL ONLY p", []],
  ["VACUUM (FULL) m, v, parent, child", ["child", "m", "parent"]],
  ["VACUUM FULL", ["child", "m", "p1", "p3", "parent", "t"]],
];
