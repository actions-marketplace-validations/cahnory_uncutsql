// The value of each setting replay models or tracks before each statement (ADR 0075 Decisions 5.3
// and 5.4, planner decision S3 of PGS-03). It depends only on the statements before it in its
// document. `tests/native/session-settings.ts` compares it with the engine.
import type { Statement } from "../codecs/schema.ts";
import { statementLocation } from "../documents.ts";
import { builtinSettingParameters } from "./builtin-catalog.ts";
import { settingEffects } from "./setting-changes.ts";
import type { SettingChange } from "./setting-changes.ts";
import { parameterValue, settingStartValues } from "./setting-values.ts";
import { transactionsOf } from "./transactions.ts";
import type { TransactionPosition } from "./transactions.ts";
import type { ReplicationRole } from "./trigger-states.ts";

/** One change a statement makes to a state, for the session or for the transaction only. */
export interface LayerChange<State> {
  readonly apply: (state: State) => State;
  readonly local: boolean;
}

/**
 * The state each statement sees, of a session value with a `LOCAL` override (PostgreSQL's GUC
 * stack): `SET` writes both, `SET LOCAL` the override and only in an open transaction. `COMMIT` and
 * `PREPARE TRANSACTION` drop the override, `AND CHAIN` included; `ROLLBACK` and `ROLLBACK TO` give
 * back the values saved at their target; `RELEASE` keeps them. Each document starts with `start`.
 */
export const layeredStates = <State>(
  statements: readonly Statement[],
  transactions: readonly TransactionPosition[],
  start: State,
  changesOf: (statement: Statement) => readonly LayerChange<State>[],
): readonly State[] => {
  let document: number | undefined;
  // What lasts after the transaction, and what the statement sees.
  let session = start;
  let local = start;
  /** The two values after each start and savepoint that a rollback restores. */
  const saved = new Map<number, { readonly local: State; readonly session: State }>();
  return statements.map((statement, index) => {
    const found = statementLocation(statements, index).document ?? 0;
    if (found !== document) {
      document = found;
      session = start;
      local = start;
    }
    const seen = local;
    const transaction = transactions[index]!;
    if (statement._tag === "Commit" || statement._tag === "PrepareTransaction") {
      local = session;
    } else if (statement._tag === "Rollback") {
      if (transaction.target !== undefined) {
        ({ local, session } = saved.get(transaction.target)!);
      }
    } else {
      for (const change of changesOf(statement)) {
        if (!change.local) {
          // Each of the two values has its own `LOCAL` override.
          session = change.apply(session);
          local = change.apply(local);
        } else if (transaction.open) {
          local = change.apply(local);
        }
      }
    }
    if (transaction.saved) {
      saved.set(index, { local, session });
    }
    return seen;
  });
};

/**
 * The settings that differ from their start value, by name; `null` is a value not known
 * statically.
 */
export type SettingValues = ReadonlyMap<string, string | null>;

/** `session_replication_role` of `values`; `undefined` for its start value, `origin`. */
export const replicationRoleOf = (values: SettingValues): ReplicationRole | undefined =>
  (values.get("session_replication_role") ?? undefined) as ReplicationRole | undefined;

export interface SessionSettings {
  /** The values the statement at `position` sees. */
  readonly at: (position: number) => SettingValues;
}

const startValues: SettingValues = new Map();

const unchanged: SessionSettings = { at: () => startValues };

const applied = (values: SettingValues, { name, value }: SettingChange): SettingValues => {
  if (name === null) {
    return startValues;
  }
  const next = new Map(values);
  if (value === undefined) {
    next.delete(name);
    return next;
  }
  const start = settingStartValues.get(name)!;
  let normalized = value;
  if (value !== null) {
    const checked = parameterValue(
      name,
      builtinSettingParameters().get(name)!,
      value,
      values.get(name) ?? undefined,
    );
    normalized = "value" in checked ? checked.value : null;
  }
  if (normalized === start && normalized !== null) {
    next.delete(name);
  } else {
    next.set(name, normalized);
  }
  return next;
};

/** Whether `change` is of a setting replay models or tracks; `RESET ALL` is of all of them. */
const tracked = ({ name }: SettingChange): boolean => name === null || settingStartValues.has(name);

const layerChanges = (statement: Statement): readonly LayerChange<SettingValues>[] =>
  settingEffects(statement)
    .changes.filter(tracked)
    .map((change) => ({ apply: (values) => applied(values, change), local: change.local }));

/**
 * The value of each setting before each statement. A document that changes none shares one constant
 * and pays one scan.
 */
export const sessionSettingsOf = (
  statements: readonly Statement[],
  transactions?: readonly TransactionPosition[],
): SessionSettings => {
  if (!statements.some((statement) => settingEffects(statement).changes.some(tracked))) {
    return unchanged;
  }
  const states = layeredStates(
    statements,
    transactions ?? transactionsOf(statements),
    startValues,
    layerChanges,
  );
  return { at: (position) => states[position]! };
};
