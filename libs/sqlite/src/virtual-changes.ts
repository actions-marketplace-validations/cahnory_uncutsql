// What `diff` and `generate` do with virtual tables (ADR 0077, Decisions recorded at SQV-07 A to C).
import { Effect, Result } from "effect";

import { diffDatabases, schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DatabaseVirtualTable,
  TableIdentity,
  VirtualTableSupport,
} from "@uncutsql/core";

import { requiresRebuild } from "./add-column.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import { foldIdentifier } from "./schema-identity.ts";
import { syntaxConstraint } from "./schema-value.ts";
import {
  alsoDroppedShadowNames,
  createdShadowTables,
  isReadOnlyModule,
  knownModule,
  shippedModules,
} from "./virtual-modules.ts";
import { externalContent } from "./virtual-tables.ts";

/** The table of `tables` whose DROP TABLE drops the shadow table `name`; names are folded. */
export const shadowOwner = (
  tables: readonly DatabaseVirtualTable[],
  schema: string,
  name: string,
) =>
  tables.find(
    (table) =>
      table.identity.catalog === schema &&
      (createdShadowTables(table).some((item) => item.name === name) ||
        alsoDroppedShadowNames(table).includes(name)),
  );

const answers: VirtualTableSupport["answers"] = (before, after) => {
  // A table of a read-only module holds no rows of its own.
  if (isReadOnlyModule(before.module)) {
    return [];
  }
  const external = externalContent(before) !== undefined;
  if (after === undefined) {
    return external ? ["drop"] : ["drop", "drop_if_empty", "migrate"];
  }
  const next = externalContent(after) !== undefined;
  if (external) {
    return next ? ["drop", "rebuild"] : ["drop"];
  }
  return next && knownModule(before.module)
    ? ["drop", "drop_if_empty", "migrate", "rebuild"]
    : ["drop", "drop_if_empty", "migrate"];
};

const recreated: VirtualTableSupport["recreated"] = (before, after) => {
  const next = new Map(
    (after.virtualTables ?? []).map((item) => [tableKey(item.identity), item] as const),
  );
  const previous = before.virtualTables ?? [];
  const kept = previous.flatMap((table) => {
    const found = next.get(tableKey(table.identity));
    const content = externalContent(table);
    return found &&
      content &&
      found.module === table.module &&
      schemaValueEqual(found.definition, table.definition)
      ? [{ after: found, content, table }]
      : [];
  });
  return kept.length ? affectedReaders(before, after, previous, next, kept) : [];
};

const schemaOf = (identity: TableIdentity) => identity.catalog ?? "main";

const affectedReaders = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  previous: readonly DatabaseVirtualTable[],
  next: ReadonlyMap<string, DatabaseVirtualTable>,
  kept: readonly {
    readonly after: DatabaseVirtualTable;
    readonly content: NonNullable<ReturnType<typeof externalContent>>;
    readonly table: DatabaseVirtualTable;
  }[],
): readonly TableIdentity[] => {
  const compared = Effect.runSync(Effect.result(diffDatabases(before, after)));
  // `generate` has compared these schemas before it asks; if it could not, every reader is asked.
  if (Result.isFailure(compared)) {
    return kept.map(({ table }) => table.identity);
  }
  const { changes } = compared.success;
  /** The tables that are dropped, renamed or rebuilt, and the views that are changed. */
  const gone = new Set<string>();
  const changedViews = new Set<string>();
  /** The schemas whose views and triggers are dropped and created again. */
  const affected = new Set<string>();
  const removed = new Set<string>();
  const added = new Set<string>();
  const affect = (schema: string) => affected.add(schema).add("temp");
  for (const change of changes) {
    if (change._tag === "TableRemoved") {
      gone.add(tableKey(change.table));
      removed.add(schemaOf(change.table));
    } else if (change._tag === "TableAdded") {
      added.add(schemaOf(change.table));
    } else if (change._tag === "TableChanged") {
      const alterations = change.changes.map((item) =>
        item._tag === "ColumnAdded"
          ? {
              _tag: item._tag,
              column: {
                constraints: item.column.constraints.map(syntaxConstraint),
                name: item.column.name,
              } as unknown as ColumnDefinition,
            }
          : { _tag: item._tag },
      );
      if (requiresRebuild(alterations, change.before.columns, change.after.columns)) {
        gone.add(tableKey(change.table));
        affect(schemaOf(change.table));
      }
    } else if (change._tag === "ViewChanged") {
      changedViews.add(tableKey(change.before.identity));
    } else if (change._tag === "ViewRemoved") {
      changedViews.add(tableKey(change.view.identity));
    } else if (change._tag === "VirtualTableChanged") {
      affect(schemaOf(change.before.identity));
    }
  }
  // A removed table may be answered as renamed to an added one.
  for (const schema of removed) {
    if (added.has(schema)) {
      affect(schema);
    }
  }
  for (const change of changes) {
    if (
      change._tag === "VirtualTableRemoved" &&
      shippedModules.has(change.virtualTable.module) &&
      changes.some(
        (item) =>
          item._tag === "VirtualTableAdded" &&
          item.virtualTable.module === change.virtualTable.module &&
          item.virtualTable.identity.catalog === change.virtualTable.identity.catalog &&
          schemaValueEqual(item.virtualTable.definition, change.virtualTable.definition),
      )
    ) {
      affect(schemaOf(change.virtualTable.identity));
    }
  }
  const tables = new Set(before.tables.map((table) => tableKey(table.identity)));
  const views = new Set((before.views ?? []).map((view) => tableKey(view.identity)));
  const virtual = new Map(previous.map((table) => [tableKey(table.identity), table] as const));
  const listed = new Map<string, TableIdentity>();
  const lost = (table: DatabaseVirtualTable) => {
    const key = tableKey(table.identity);
    const found = next.get(key);
    return (
      listed.has(key) ||
      !found ||
      found.module !== table.module ||
      !schemaValueEqual(found.definition, table.definition)
    );
  };
  const sourceLost = (schema: string, name: string) => {
    const key = tableKey({ catalog: schema, name });
    if (tables.has(key)) {
      return gone.has(key);
    }
    if (views.has(key)) {
      return changedViews.has(key) || affected.has(schema);
    }
    const source = virtual.get(key) ?? shadowOwner(previous, schema, name);
    return source !== undefined && lost(source);
  };
  for (let size = -1; size < listed.size;) {
    size = listed.size;
    for (const { after: replacement, content, table } of kept) {
      const key = tableKey(table.identity);
      const schema = schemaOf(table.identity);
      if (
        !listed.has(key) &&
        (sourceLost(schema, content.source) ||
          !schemaValueEqual(
            (table.columns ?? []).map((column) => column.key),
            (replacement.columns ?? []).map((column) => column.key),
          ))
      ) {
        listed.set(key, table.identity);
        affect(schema);
      }
    }
  }
  return [...listed.values()];
};

/** `copy` is not offered until `generate` writes row copies (SQV-07-5). */
export const virtualTableSupport: VirtualTableSupport = {
  answers,
  recreated,
  renames: ({ module }) => shippedModules.has(foldIdentifier(module)),
};
