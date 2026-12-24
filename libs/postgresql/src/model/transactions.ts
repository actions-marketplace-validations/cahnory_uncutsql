// The transaction state of each document (ADR 0075 Decisions 3 and 4, planner decisions T1 and
// T2). Whether a transaction is open, which savepoints exist and what a rollback undoes depend
// only on the transaction statements, so they are read from the statements. Each document starts
// with no transaction.
import type { Statement } from "../codecs/schema.ts";
import { statementLocation } from "../documents.ts";

/** The transaction state at one statement. */
export interface TransactionPosition {
  /** Whether a transaction is open before the statement. */
  readonly open: boolean;
  /** Whether a later statement of the document restores the state found after this one. */
  readonly saved: boolean;
  /**
   * The position of the start or savepoint that a `ROLLBACK`, `ROLLBACK TO` or `RELEASE` reaches;
   * the start is a `BEGIN` or an `AND CHAIN`.
   */
  readonly target?: number;
  /** Whether a later rollback of the document undoes the statement. */
  readonly undone: boolean;
  /** Why the statement matches no transaction or savepoint, in PostgreSQL's words. */
  readonly unmatched?: string;
}

/** An open transaction (no name) or savepoint. */
interface Frame {
  readonly at: number;
  readonly name?: string;
}

const none = "there is no transaction in progress";

export const transactionsOf = (
  statements: readonly Statement[],
): readonly TransactionPosition[] => {
  const found: { -readonly [K in keyof TransactionPosition]: TransactionPosition[K] }[] = [];
  let document: number | undefined;
  let frames: Frame[] = [];
  for (const [position, statement] of statements.entries()) {
    const own = statementLocation(statements, position).document ?? 0;
    if (own !== document) {
      document = own;
      frames = [];
    }
    const at: (typeof found)[number] = { open: frames.length > 0, saved: false, undone: false };
    found.push(at);
    /** Reaches the start or savepoint `frame`; a rollback to it undoes what follows it. */
    const reach = (frame: Frame, rollback: boolean) => {
      at.target = frame.at;
      if (rollback) {
        found[frame.at]!.saved = true;
        for (let undone = frame.at + 1; undone < position; undone += 1) {
          found[undone]!.undone = true;
        }
      }
    };
    const savepoint = (name: string) => {
      const index = frames.findLastIndex((frame) => frame.name === name);
      if (index < 0) {
        at.unmatched = `savepoint "${name}" does not exist`;
      }
      return index;
    };
    switch (statement._tag) {
      case "Begin": {
        if (at.open) {
          at.unmatched = "there is already a transaction in progress";
        } else {
          frames = [{ at: position }];
        }
        break;
      }
      case "Commit": {
        if (!at.open) {
          at.unmatched = none;
        } else {
          frames = statement.chain === true ? [{ at: position }] : [];
        }
        break;
      }
      case "Savepoint": {
        if (!at.open) {
          at.unmatched = none;
        } else {
          frames.push({ at: position, name: statement.name });
        }
        break;
      }
      case "Release": {
        const index = savepoint(statement.name);
        if (index >= 0) {
          reach(frames[index]!, false);
          frames.length = index;
        }
        break;
      }
      case "Rollback": {
        if (statement.to !== undefined) {
          const index = savepoint(statement.to);
          if (index >= 0) {
            reach(frames[index]!, true);
            frames.length = index + 1;
          }
        } else if (!at.open) {
          at.unmatched = none;
        } else {
          reach(frames[0]!, true);
          frames = statement.chain === true ? [{ at: position }] : [];
        }
        break;
      }
    }
  }
  return found;
};

/** The statements that no rollback undoes, for the scans made over a whole document. */
export const standingStatements = (
  statements: readonly Statement[],
  transactions: readonly TransactionPosition[] = transactionsOf(statements),
): readonly Statement[] =>
  transactions.some((item) => item.undone)
    ? statements.filter((_, position) => !transactions[position]!.undone)
    : statements;

/** A copy of a map, with the lists it holds. */
const mapCopy = (map: ReadonlyMap<unknown, unknown>): Map<unknown, unknown> =>
  new Map(
    Array.from(map, ([key, item]): [unknown, unknown] => [
      key,
      Array.isArray(item) ? [...item] : item,
    ]),
  );

/** A map, set or list of the replay state. */
type Container = ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> | readonly unknown[];

const savedContainer = (value: Container): (() => void) => {
  if (value instanceof Map) {
    const saved = mapCopy(value);
    return () => {
      value.clear();
      mapCopy(saved).forEach((item, key) => value.set(key, item));
    };
  }
  if (value instanceof Set) {
    const saved = new Set<unknown>(value);
    return () => {
      value.clear();
      saved.forEach((item) => value.add(item));
    };
  }
  const list = value as unknown[];
  const saved = [...list];
  return () => void list.splice(0, list.length, ...saved);
};

/**
 * Saves the contents of each map, set and list of `state`; the returned function puts them back
 * into the same containers, which others keep references to, and can run again.
 */
export const savedContents = (state: Readonly<Record<string, Container>>): (() => void) => {
  const restores = Object.values(state).map(savedContainer);
  return () => restores.forEach((restore) => restore());
};

/**
 * `savedContents` of a record whose other fields are replaced rather than changed: they are
 * assigned back. `lists` names the fields whose list is changed in place.
 */
export const savedRecord = (record: object, lists: readonly string[]): (() => void) => {
  const fields = record as Record<string, unknown>;
  const restores = Object.entries(fields).map(([key, value]) =>
    value instanceof Map || value instanceof Set || lists.includes(key)
      ? savedContainer(value as Container)
      : () => void (fields[key] = value),
  );
  return () => restores.forEach((restore) => restore());
};
