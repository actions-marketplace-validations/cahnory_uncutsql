// The resumption rule of ADR 0030 Decision 5 and ADR 0075 Decision 14.2: a pure comparison of the
// state recorded at the commit of a migration's transaction with the live state, given what its
// steps may change.
import type {
  Constraint,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
} from "@uncutsql/core";
import { compareCodePoints, isRecord, stableJson } from "@uncutsql/core/utils";
import { maintenanceReach } from "@uncutsql/postgresql";
import type { Cluster, Reindex } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "./catalog.ts";
import { historySchema, historyTable, progressTable } from "./inspect.ts";

/** A canonical model and catalog fingerprint, as recorded in a progress row. */
export interface ProgressState {
  readonly fingerprint: CatalogFingerprint;
  readonly snapshot: DatabaseSchema;
}

/** A schema-qualified name. */
export interface ObjectName {
  readonly name: string;
  readonly schema: string;
}

/**
 * What a step names (ADR 0030 Decision 4 and planner decision Y1): an index, or the statement of a
 * maintenance step. A comment's `comment` is its text, `null` for `IS NULL`.
 * `vacuum` is `VACUUM` or `ANALYZE`.
 */
export type StepTarget =
  | {
      readonly index: ObjectName;
      readonly kind: "create";
      readonly table: ObjectName;
    }
  | { readonly index: ObjectName; readonly kind: "drop" }
  | {
      readonly comment: string | null;
      readonly index: ObjectName;
      readonly kind: "comment";
    }
  | { readonly kind: "vacuum" }
  | { readonly kind: "cluster"; readonly statement: Cluster }
  | { readonly kind: "reindex"; readonly statement: Reindex };

/**
 * - `differs`: refuse, listing `entries`.
 * - `resume`: run the steps after `from`, once `dropInvalid` (the invalid indexes left by step
 *   `from + 1`) are dropped. `from` is `done + 1` when the progress update of step `done + 1` was
 *   lost.
 */
export type Resumption =
  | { readonly entries: readonly string[]; readonly kind: "differs" }
  | {
      readonly dropInvalid?: readonly ObjectName[];
      readonly from: number;
      readonly kind: "resume";
    };

const same = (left: ObjectName, right: ObjectName) =>
  left.name === right.name && left.schema === right.schema;

/** The invalid index that resumption handles: the target of a create or drop step `done + 1`. */
export const exemptIndexes = (
  steps: readonly StepTarget[],
  done: number,
): readonly ObjectName[] => {
  const next = steps[done];
  return next?.kind === "create" || next?.kind === "drop" ? [next.index] : [];
};

/** A name PostgreSQL gives an index of `REINDEX … CONCURRENTLY`, with its number when taken. */
const leftoverName = /_cc(?:new|old)[0-9]*$/;

/**
 * The relations whose invalid indexes, or those of their TOAST tables, step `k` of `steps` may have
 * left (planner decision Y4): none unless it is `REINDEX … CONCURRENTLY`. They are those it reaches
 * in `recorded`, plus the table of an index an earlier step creates, and the driver's own tables
 * where `SCHEMA` or `DATABASE` reaches them.
 */
export const leftoverRelations = (
  recorded: DatabaseSchema,
  steps: readonly StepTarget[],
  k: number,
): readonly ObjectName[] => {
  const step = steps[k];
  if (step?.kind !== "reindex" || step.statement.concurrently !== true) {
    return [];
  }
  const { kind, name, schema = "public" } = step.statement;
  const created =
    kind === "INDEX"
      ? steps
          .slice(0, k)
          .flatMap((earlier) =>
            earlier.kind === "create" && same(earlier.index, { name: name!, schema })
              ? [earlier.table]
              : [],
          )
      : [];
  const own =
    kind === "DATABASE" || (kind === "SCHEMA" && name === historySchema)
      ? [historyTable, progressTable].map((table) => ({ name: table, schema: historySchema }))
      : [];
  return [...maintenanceReach(recorded, step.statement).relations, ...created, ...own];
};

/**
 * The leftovers among `invalid`, the invalid indexes on {@link leftoverRelations} and their TOAST
 * tables: those with such a name that are not in the recorded state.
 */
export const leftoversOf = <T extends ObjectName>(
  recorded: ProgressState,
  invalid: readonly T[],
): readonly T[] =>
  invalid.filter(
    (index) =>
      leftoverName.test(index.name) &&
      !recorded.fingerprint.indexes.some(
        (row) => row["schema"] === index.schema && row["name"] === index.name,
      ),
  );

/** What the comparison of two states leaves out (planner decision Y3). */
interface Ignored {
  /** Relations whose clustering index may change. */
  readonly clustered: readonly ObjectName[];
  /** Indexes ignored whole, with their comments. */
  readonly indexes: readonly ObjectName[];
  /** Indexes whose tablespace may change. */
  readonly moved: readonly ObjectName[];
}

/** What `steps` may change; a `CLUSTER` or `REINDEX` reaches what it does in `recorded`. */
const ignoredBy = (recorded: DatabaseSchema, steps: readonly StepTarget[]): Ignored => {
  const clustered: ObjectName[] = [];
  const indexes: ObjectName[] = [];
  const moved: ObjectName[] = [];
  for (const step of steps) {
    if (step.kind === "create" || step.kind === "drop" || step.kind === "comment") {
      indexes.push(step.index);
    } else if (step.kind === "cluster") {
      clustered.push(...maintenanceReach(recorded, step.statement).clustered);
    } else if (step.kind === "reindex" && step.statement.tablespace !== undefined) {
      moved.push(...maintenanceReach(recorded, step.statement).reindexed);
    }
  }
  return { clustered, indexes, moved };
};

type Snapshot = Readonly<Record<string, unknown>>;

const includes = (names: readonly ObjectName[], name: string, schema: string): boolean =>
  names.some((item) => same(item, { name, schema }));

/** `item` without the option `key`; emptied options are removed, as inspection does. */
const withoutOption = <T extends DatabaseIndex | DatabaseTable | DatabaseView>(
  item: T,
  key: string,
): T => {
  if (item.options?.[key] === undefined) {
    return item;
  }
  const { options, ...rest } = item;
  const { [key]: _, ...kept } = options!;
  return (Object.keys(kept).length ? { ...rest, options: kept } : rest) as T;
};

const stripIndex = (index: DatabaseIndex, schema: string, moved: readonly ObjectName[]) =>
  includes(moved, index.name, schema) ? withoutOption(index, "postgresql:tablespace") : index;

/** The constraint without the tablespace of its index, when that may change. */
const stripConstraint = (
  constraint: Constraint,
  schema: string,
  moved: readonly ObjectName[],
): Constraint => {
  const name = constraint.properties["name"];
  if (typeof name !== "string" || !includes(moved, name, schema)) {
    return constraint;
  }
  const { tablespace: _, ...properties } = constraint.properties;
  return { ...constraint, properties };
};

const stripTable = (table: DatabaseTable, ignored: Ignored): DatabaseTable => {
  const schema = table.identity.schema ?? "public";
  const { indexes, ...rest } = includes(ignored.clustered, table.identity.name, schema)
    ? withoutOption(table, "postgresql:clusterOn")
    : table;
  const kept = (indexes ?? [])
    .filter((index) => !includes(ignored.indexes, index.name, schema))
    .map((index) => stripIndex(index, schema, ignored.moved));
  return {
    ...rest,
    ...(kept.length ? { indexes: kept } : {}),
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map((item) => stripConstraint(item, schema, ignored.moved)),
    })),
    constraints: table.constraints.map((item) => stripConstraint(item, schema, ignored.moved)),
  };
};

/** A materialized view keeps its indexes in an option. */
const stripView = (view: DatabaseView, ignored: Ignored): DatabaseView => {
  const schema = view.identity.schema ?? "public";
  const stripped = includes(ignored.clustered, view.identity.name, schema)
    ? withoutOption(view, "postgresql:clusterOn")
    : view;
  const indexes = isRecord(view.options) ? view.options["postgresql:indexes"] : undefined;
  if (!Array.isArray(indexes)) {
    return stripped;
  }
  const kept = (indexes as unknown as readonly DatabaseIndex[])
    .filter((index) => !includes(ignored.indexes, index.name, schema))
    .map((index) => stripIndex(index, schema, ignored.moved));
  return kept.length
    ? {
        ...stripped,
        options: {
          ...stripped.options,
          "postgresql:indexes": kept as unknown as NonNullable<DatabaseView["options"]>[string],
        },
      }
    : withoutOption(stripped, "postgresql:indexes");
};

/** The model without what `ignored` holds; an emptied index list is removed, as inspection does. */
const stripModel = (model: DatabaseSchema, ignored: Ignored): Snapshot => ({
  ...model,
  tables: model.tables.map((table) => stripTable(table, ignored)),
  ...(model.views === undefined
    ? {}
    : { views: model.views.map((view) => stripView(view, ignored)) }),
});

type Row = Readonly<Record<string, unknown>>;

/** The row of `entry` as compared, or `undefined` when it is left out. */
const fingerprintRow = (entry: string, row: Row, ignored: Ignored): Row | undefined => {
  const reached = (names: readonly ObjectName[]) =>
    includes(names, row["name"] as string, row["schema"] as string);
  switch (entry) {
    case "indexes":
      if (reached(ignored.indexes)) {
        return undefined;
      }
      return reached(ignored.moved) ? { ...row, tablespace: null } : row;
    case "relations":
      return row["kind"] === "i" && reached(ignored.indexes) ? undefined : row;
    case "comments":
      return row["kind"] === "index" && reached(ignored.indexes) ? undefined : row;
    case "views":
      return reached(ignored.clustered) ? { ...row, clustered: null } : row;
    default:
      return row;
  }
};

/** The fingerprint without what `ignored` holds. */
const stripFingerprint = (fingerprint: CatalogFingerprint, ignored: Ignored): Snapshot =>
  Object.fromEntries(
    Object.entries(fingerprint).map(([entry, rows]) => [
      entry,
      (rows as readonly Row[]).flatMap((row) => fingerprintRow(entry, row, ignored) ?? []),
    ]),
  );

const identityKey = (item: unknown): string => {
  const { identity, name } = item as {
    readonly identity?: { readonly name: string; readonly schema?: string };
    readonly name?: string;
  };
  return identity === undefined ? String(name) : `${identity.schema ?? "public"}.${identity.name}`;
};

/** The differing members of two stripped models: `table s.n` and `view s.n`, or the member. */
const modelDifferences = (recorded: Snapshot, live: Snapshot): string[] =>
  [...new Set([...Object.keys(recorded), ...Object.keys(live)])].flatMap((member) => {
    const [left, right] = [recorded[member], live[member]];
    if (stableJson(left) === stableJson(right)) {
      return [];
    }
    if (member !== "tables" && member !== "views") {
      return [member];
    }
    const byKey = (items: unknown) =>
      new Map(((items ?? []) as readonly unknown[]).map((item) => [identityKey(item), item]));
    const [before, after] = [byKey(left), byKey(right)];
    return [...new Set([...before.keys(), ...after.keys()])]
      .filter((key) => stableJson(before.get(key)) !== stableJson(after.get(key)))
      .map((key) => `${member === "tables" ? "table" : "view"} ${key}`);
  });

const hasIndex = (
  live: ProgressState,
  index: ObjectName,
  table?: ObjectName,
): Readonly<Record<string, unknown>> | undefined =>
  live.fingerprint.indexes.find(
    (row) =>
      row["schema"] === index.schema &&
      row["name"] === index.name &&
      (table === undefined || (table.schema === index.schema && row["table"] === table.name)),
  );

const liveComment = (live: ProgressState, index: ObjectName): string | null => {
  const row = live.fingerprint.comments.find(
    (comment) =>
      comment["kind"] === "index" &&
      comment["schema"] === index.schema &&
      comment["name"] === index.name,
  );
  return typeof row?.["comment"] === "string" ? row["comment"] : null;
};

/**
 * Decides how an unfinished migration resumes after `done` of its `steps` (ADR 0030 Decision 5,
 * steps 2 to 4). The live state must equal the recorded one except for what steps 1 to
 * `done + 1` may change. Step `done + 1` then:
 *
 * - `CREATE`: an invalid index of its name is dropped and the step runs again; a valid one on its
 *   table is its effect, so the step is recorded without running;
 * - `DROP`: an absent index is its effect; an invalid or valid one is dropped by running it again;
 * - `COMMENT ON`: the same live comment is its effect;
 * - `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX`: nothing shows that it completed, so it runs again,
 *   after `leftovers` are dropped.
 *
 * `invalid` lists the invalid indexes of the managed scope; inspection refuses those other than
 * {@link exemptIndexes} and `leftovers`, which the comparison ignores.
 */
export const resumption = (
  recorded: ProgressState,
  live: ProgressState,
  steps: readonly StepTarget[],
  done: number,
  invalid: readonly ObjectName[],
  leftovers: readonly ObjectName[] = [],
): Resumption => {
  const stepped = ignoredBy(recorded.snapshot, steps.slice(0, done + 1));
  const ignored = { ...stepped, indexes: [...stepped.indexes, ...leftovers] };
  const entries = [
    ...modelDifferences(stripModel(recorded.snapshot, ignored), stripModel(live.snapshot, ignored)),
    ...modelDifferences(
      stripFingerprint(recorded.fingerprint, ignored),
      stripFingerprint(live.fingerprint, ignored),
    ).map((entry) => `catalog ${entry}`),
  ];
  if (entries.length) {
    return { entries: [...new Set(entries)].toSorted(compareCodePoints), kind: "differs" };
  }
  const next = steps[done];
  if (next === undefined) {
    return { from: done, kind: "resume" };
  }
  const isInvalid = (name: ObjectName) => invalid.some((index) => same(index, name));
  switch (next.kind) {
    case "vacuum":
    case "cluster":
      return { from: done, kind: "resume" };
    case "reindex":
      return {
        ...(leftovers.length ? { dropInvalid: leftovers } : {}),
        from: done,
        kind: "resume",
      };
    case "create":
      if (isInvalid(next.index)) {
        return { dropInvalid: [next.index], from: done, kind: "resume" };
      }
      return {
        from: hasIndex(live, next.index, next.table) ? done + 1 : done,
        kind: "resume",
      };
    case "drop":
      return {
        from: isInvalid(next.index) || hasIndex(live, next.index) ? done : done + 1,
        kind: "resume",
      };
    case "comment":
      return {
        from: liveComment(live, next.index) === next.comment ? done + 1 : done,
        kind: "resume",
      };
  }
};

/** ADR 0010 Decision 3's refusal when the live state differs beyond the resumed step. */
export const differsMessage = (
  id: number,
  stopped: { readonly committed: number; readonly total: number },
  entries: readonly string[],
  down = false,
): string => {
  const subject = down ? `The rollback of migration ${id}` : `Migration ${id}`;
  const remedy = `Restore those objects, then run ${down ? "down" : "apply"} again.`;
  const { committed, total } = stopped;
  return committed < total
    ? `${subject} stopped after statement ${committed} of ${total}, and the database differs from the recorded state beyond statement ${committed + 1}: ${entries.join(", ")}. ${remedy}`
    : `${subject} stopped after its last statement (${total} of ${total}), and the database differs from the recorded state: ${entries.join(", ")}. ${remedy}`;
};
