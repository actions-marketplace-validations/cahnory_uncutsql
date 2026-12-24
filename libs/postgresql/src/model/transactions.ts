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

/** PostgreSQL's refusal of a statement it runs only inside a transaction block (25P01). */
const onlyInBlocks = (what: string) => `${what} can only be used in transaction blocks`;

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
      case "LockTable": {
        if (!at.open) {
          at.unmatched = onlyInBlocks("LOCK TABLE");
        }
        break;
      }
      case "Commit": {
        if (!at.open) {
          at.unmatched = statement.chain === true ? onlyInBlocks("COMMIT AND CHAIN") : none;
        } else {
          frames = statement.chain === true ? [{ at: position }] : [];
        }
        break;
      }
      case "Savepoint": {
        if (!at.open) {
          at.unmatched = onlyInBlocks("SAVEPOINT");
        } else {
          frames.push({ at: position, name: statement.name });
        }
        break;
      }
      case "Release": {
        if (!at.open) {
          at.unmatched = onlyInBlocks("RELEASE SAVEPOINT");
          break;
        }
        const index = savepoint(statement.name);
        if (index >= 0) {
          reach(frames[index]!, false);
          frames.length = index;
        }
        break;
      }
      case "Rollback": {
        if (statement.to !== undefined) {
          if (!at.open) {
            at.unmatched = onlyInBlocks("ROLLBACK TO SAVEPOINT");
            break;
          }
          const index = savepoint(statement.to);
          if (index >= 0) {
            reach(frames[index]!, true);
            frames.length = index + 1;
          }
        } else if (!at.open) {
          at.unmatched = statement.chain === true ? onlyInBlocks("ROLLBACK AND CHAIN") : none;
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

/** A form PostgreSQL refuses inside a transaction block (25001, ADR 0075 Decision 4.1). */
export interface BlockedForm {
  readonly advice?: string;
  /**
   * PostgreSQL looks the object up and checks its state first: its other refusals replace this
   * one. Elsewhere this refusal comes before all others.
   */
  readonly checkedFirst?: true;
  /** The statement, in the words of PostgreSQL's message. */
  readonly what: string;
}

/** What the refusals that depend on the structure read. */
export interface BlockContext {
  /** Whether the model holds a subscription of that name with a slot name. */
  readonly hasSlot: (subscription: string) => boolean;
}

type BlockedForms = {
  readonly [Tag in Statement["_tag"]]?: (
    statement: Extract<Statement, { readonly _tag: Tag }>,
    context: BlockContext,
  ) => BlockedForm | undefined;
};

const concurrentIndex = (what: string): BlockedForm => ({
  advice:
    "PostgreSQL refuses it between BEGIN and COMMIT. Write it after COMMIT, as generated migrations do",
  what,
});

const detachesConcurrently = (statement: Statement): boolean =>
  statement._tag === "AlterTable" &&
  statement.actions.some(
    (action) => action._tag === "DetachPartition" && action.mode === "CONCURRENTLY",
  );

/** A subscription statement that refreshes, which the engine checks against the subscription. */
const afterChecks = (what: string): BlockedForm => ({ checkedFirst: true, what });

/** The forms refused in a transaction block; a new form is a new entry. */
const blockedForms: BlockedForms = {
  AlterDatabaseTablespace: () => ({ what: "ALTER DATABASE SET TABLESPACE" }),
  AlterSubscriptionParameters: ({ parameters }) =>
    parameters.twoPhase === false
      ? afterChecks("ALTER SUBSCRIPTION ... SET (two_phase)")
      : parameters.failover === undefined
        ? undefined
        : afterChecks("ALTER SUBSCRIPTION ... SET (failover)"),
  AlterSubscriptionPublications: ({ refresh }) =>
    refresh === false ? undefined : afterChecks("ALTER SUBSCRIPTION with refresh"),
  AlterSubscriptionRefresh: () => afterChecks("ALTER SUBSCRIPTION ... REFRESH"),
  AlterSystem: () => ({ what: "ALTER SYSTEM" }),
  AlterTable: (statement) =>
    detachesConcurrently(statement) ? { what: "ALTER TABLE ... DETACH CONCURRENTLY" } : undefined,
  CreateDatabase: () => ({ what: "CREATE DATABASE" }),
  CreateIndex: ({ concurrently }) =>
    concurrently === true ? concurrentIndex("CREATE INDEX CONCURRENTLY") : undefined,
  CreateSubscription: ({ parameters }) =>
    parameters?.connect === false || parameters?.createSlot === false
      ? undefined
      : { what: "CREATE SUBSCRIPTION ... WITH (create_slot = true)" },
  CreateTablespace: () => ({ what: "CREATE TABLESPACE" }),
  DropDatabase: () => ({ what: "DROP DATABASE" }),
  DropIndex: ({ concurrently }) =>
    concurrently === true ? concurrentIndex("DROP INDEX CONCURRENTLY") : undefined,
  DropSubscription: ({ name }, { hasSlot }) =>
    hasSlot(name) ? afterChecks("DROP SUBSCRIPTION") : undefined,
  DropTablespace: () => ({ what: "DROP TABLESPACE" }),
};

/** How PostgreSQL refuses `statement` inside a transaction block, if it does. */
export const blockedForm = (statement: Statement, context: BlockContext): BlockedForm | undefined =>
  (
    blockedForms[statement._tag] as
      | ((statement: Statement, context: BlockContext) => BlockedForm | undefined)
      | undefined
  )?.(statement, context);

/**
 * Whether the migration runner runs `statement` as a step after `COMMIT` (ADR 0075 Decision 14),
 * judged by its kind.
 */
export const isStep = (statement: Statement): boolean =>
  ((statement._tag === "CreateIndex" || statement._tag === "DropIndex") &&
    statement.concurrently === true) ||
  (statement._tag === "CommentOn" && statement.target.kind === "INDEX") ||
  detachesConcurrently(statement);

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
