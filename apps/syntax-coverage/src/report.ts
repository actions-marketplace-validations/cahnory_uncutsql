// `report` writes docs/syntax-coverage/<dialect>.md from the probe catalogs; `--check` exits non-zero
// when a committed report differs. SQLite probes run on node:sqlite on every run. `--native` runs
// the PostgreSQL probes on a PostgreSQL server and records the catalog digest it checked in
// catalogs/postgresql/native.json. `--output` overrides the report directory (used by tests).
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";

import { postgresqlCatalog } from "../catalogs/postgresql/index.ts";
import { sqliteCatalog } from "../catalogs/sqlite/index.ts";
import { analyzeCatalog } from "./analyze.ts";
import type { SectionResult } from "./analyze.ts";
import type { Catalog } from "./catalog.ts";
import { catalogProblems, splitSections } from "./catalog.ts";
import type { PostgresqlWorkerData } from "./postgresql-worker.ts";
import { renderReport } from "./render.ts";
import type { SqliteWorkerData, SqliteWorkerMessage } from "./sqlite-worker.ts";

const command = "pnpm coverage:syntax";
const defaultOutput = resolve(import.meta.dirname, "../../../docs/syntax-coverage");
const nativeRecord = resolve(import.meta.dirname, "../catalogs/postgresql/native.json");

interface NativeRecord {
  readonly digest: string;
  readonly server: string;
}

const digest = (catalog: Catalog) =>
  createHash("sha256").update(JSON.stringify(catalog)).digest("hex");

const skipped = (catalog: Catalog) =>
  catalog.sections
    .flatMap((section) => section.items)
    .filter((item) => item.skipNative !== undefined)
    .reduce((sum, item) => sum + item.probes.length + (item.rejects?.length ?? 0), 0);

const except = (catalog: Catalog) => {
  const count = skipped(catalog);
  return count === 0
    ? ""
    : `, except ${count} probe${count === 1 ? "" : "s"} that cannot run there (see \`skipNative\` in the catalog)`;
};

const readRecord = (): NativeRecord | undefined =>
  existsSync(nativeRecord)
    ? (JSON.parse(readFileSync(nativeRecord, "utf8")) as NativeRecord)
    : undefined;

const nativeSentence = (catalog: Catalog): string => {
  if (catalog.dialect === "sqlite") {
    return `Every report run checks the probes on node:sqlite${except(catalog)}.`;
  }
  const record = readRecord();
  return record?.digest === digest(catalog)
    ? `The probes were checked on PostgreSQL ${record.server}${except(catalog)}.`
    : `The probes changed since the last check on PostgreSQL: run \`${command} --native\`.`;
};

const fail = (lines: readonly string[]): never => {
  process.stderr.write(`${lines.join("\n")}\n`);
  return process.exit(1);
};

const runNative = async (catalog: Catalog) => {
  const { embeddedCheck } = await import("./postgresql-native.ts");
  const check = await embeddedCheck(catalog, (done, total) => {
    if (done % 50 === 0 || done === total) {
      process.stdout.write(`checked ${done} of ${total} forms\n`);
    }
  });
  if (check.failures.length > 0) {
    fail([
      `${check.failures.length} probes fail the check on PostgreSQL ${check.server}:`,
      ...check.failures,
    ]);
  }
  const record: NativeRecord = { digest: digest(catalog), server: check.server };
  writeFileSync(nativeRecord, `${JSON.stringify(record, null, 2)}\n`);
};

const { values } = parseArgs({
  options: {
    check: { default: false, type: "boolean" },
    native: { default: false, type: "boolean" },
    output: { default: defaultOutput, type: "string" },
  },
});

const problems = [sqliteCatalog, postgresqlCatalog].flatMap((catalog) =>
  catalogProblems(catalog).map((problem) => `${catalog.dialect}: ${problem}`),
);
if (problems.length > 0) {
  fail(["The probe catalogs have mistakes:", ...problems]);
}

/** Starts the worker `file` and resolves to the one message it posts; a failed worker rejects. */
const startWorker = async <Message>(
  file: string,
  name: string,
  workerData: unknown,
): Promise<Message> => {
  const worker = new Worker(new URL(file, import.meta.url), { workerData });
  // Both reject on the worker's `error`; a message is always delivered before `exit`.
  const [message] = (await Promise.race([
    once(worker, "message"),
    once(worker, "exit").then(() => []),
  ])) as [Message?];
  return message ?? fail([`The ${name} worker exited without a result`]);
};

// The SQLite half runs in a worker, beside the PostgreSQL half.
const startSqlite = async (): Promise<string> => {
  const workerData: SqliteWorkerData = {
    command,
    nativeSentence: nativeSentence(sqliteCatalog),
  };
  const message = await startWorker<SqliteWorkerMessage>(
    "./sqlite-worker.ts",
    "SQLite",
    workerData,
  );
  return "failures" in message
    ? fail([
        `${message.failures.length} SQLite probes fail the check on node:sqlite:`,
        ...message.failures,
      ])
    : message.text;
};

/** Threads that share the PostgreSQL analysis: this one and `postgresqlParts - 1` workers. */
const postgresqlParts = 2;

const analyzePostgresql = async (): Promise<SectionResult[]> => {
  const parts = splitSections(postgresqlCatalog.sections, postgresqlParts);
  // This thread takes the last part, the slowest one: its modules are loaded, while a worker first
  // loads its own. Workers start before this thread's analysis, which is synchronous.
  const workers = parts.slice(0, -1).map((_, part) => {
    const workerData: PostgresqlWorkerData = { part, parts: postgresqlParts };
    return startWorker<SectionResult[]>("./postgresql-worker.ts", "PostgreSQL", workerData);
  });
  const own = analyzeCatalog({ ...postgresqlCatalog, sections: parts.at(-1)! });
  return [...(await Promise.all(workers)), own].flat();
};

const renderPostgresql = async () => {
  const results = await analyzePostgresql();
  return renderReport(postgresqlCatalog, results, nativeSentence(postgresqlCatalog), command);
};

const sqlite = startSqlite();
let postgresqlText: string;
if (values.native) {
  // A SQLite failure stops the run before the native check, whose record the sentence reads.
  await sqlite;
  if (values.check) {
    fail(["--check reads the recorded native check; it cannot be combined with --native"]);
  }
  await runNative(postgresqlCatalog);
  postgresqlText = await renderPostgresql();
} else {
  postgresqlText = await renderPostgresql();
}
const reports = [
  { dialect: sqliteCatalog.dialect, text: await sqlite },
  { dialect: postgresqlCatalog.dialect, text: postgresqlText },
];

const stale: string[] = [];
for (const { dialect, text } of reports) {
  const path = join(values.output, `${dialect}.md`);
  if (values.check) {
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
      stale.push(`${relative(process.cwd(), path)} is stale; run \`${command}\``);
    }
  } else {
    mkdirSync(values.output, { recursive: true });
    writeFileSync(path, text);
    process.stdout.write(`wrote ${relative(process.cwd(), path)}\n`);
  }
}
if (stale.length > 0) {
  fail(stale);
}
