// Virtual tables in the model (ADR 0077 Decisions 6 to 8): the module and its definition, which
// is what a known module reads from the arguments, and otherwise their tokens.
import { Effect, Option } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseVirtualTable, SchemaValue } from "@uncutsql/core";

import type { StatementDocument } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type { CreateVirtualTable, ModuleArgument } from "./codecs/create-virtual-table.ts";
import { foldIdentifier, tableIdentity } from "./schema-identity.ts";
import { semanticValue } from "./schema-value.ts";
import { knownModule } from "./virtual-modules.ts";
import type { Fts5Definition } from "./virtual-modules/fts5.ts";
import { isModuleRefusal } from "./virtual-modules/shared.ts";
import type {
  ColumnsOf,
  KnownModule,
  ModuleContext,
  ModuleRefusal,
} from "./virtual-modules/shared.ts";

const moduleColumns = (
  known: KnownModule<unknown>,
  definition: unknown,
  table: string,
  columnsOf?: ColumnsOf,
) =>
  known.columns(definition, table, columnsOf)?.map(({ hidden, name }) => ({
    ...(hidden ? { hidden } : {}),
    key: foldIdentifier(name),
    name,
  }));

/** The model under a new name, which a hidden column may bear. */
export const renamedVirtualTable = (
  model: DatabaseVirtualTable,
  name: string,
): DatabaseVirtualTable => {
  const known = knownModule(model.module);
  // Columns that follow from another relation are not derived again: only the hidden column that
  // bears the table's name changes.
  const columns =
    known &&
    (moduleColumns(known, model.definition, name) ??
      model.columns?.map((column) =>
        column.hidden && column.key === model.identity.name
          ? { ...column, key: foldIdentifier(name), name }
          : column,
      ));
  return {
    ...model,
    ...(columns ? { columns } : {}),
    identity: { ...model.identity, name: foldIdentifier(name) },
    name,
  };
};

/** `USING m` and `USING m()` have no tokens: they are the same value. */
export const virtualTableModel = (
  statement: CreateVirtualTable,
  attached: ModuleContext["attached"],
  columnsOf?: (schema: string) => ColumnsOf,
): DatabaseVirtualTable | ModuleRefusal => {
  const { name, schema } = tableIdentity({ ...statement, temporary: false });
  const module = foldIdentifier(statement.module);
  const known = knownModule(module);
  const args = statement.arguments ?? [];
  const sources = columnsOf?.(schema);
  const read = known?.read(args, {
    attached,
    ...(sources ? { columnsOf: sources } : {}),
    name: statement.name,
    schema,
  });
  if (isModuleRefusal(read)) {
    return read;
  }
  const columns = known && moduleColumns(known, read, statement.name, sources);
  return {
    ...(columns ? { columns } : {}),
    definition: known
      ? (semanticValue(read) as DatabaseVirtualTable["definition"])
      : { arguments: semanticValue(args) },
    identity: { catalog: schema, name },
    module,
    name: statement.name,
  };
};

/** A column of a virtual table with the type its module reports, empty for none. */
export interface VirtualColumn {
  readonly hidden: boolean;
  readonly key: string;
  readonly name: string;
  readonly type: string;
}

/** What reads of a virtual table follow from its definition (ADR 0077 Decisions 7.1 and 9.1). */
export interface VirtualReads {
  readonly columns: readonly VirtualColumn[] | undefined;
  /** `content=''`. */
  readonly contentless: boolean;
  readonly readsAnyTable: boolean;
  readonly rowid: boolean;
  /** The folded columns that a contentless `fts5` table does not store, so read `NULL`. */
  readonly unstored: readonly string[];
}

export const virtualReads = (model: DatabaseVirtualTable): VirtualReads => {
  const known = knownModule(model.module);
  const definition = model.definition as unknown as Fts5Definition;
  const types = new Map(
    known
      ?.columns(definition, model.name)
      ?.map(({ name, type }) => [foldIdentifier(name), type] as const),
  );
  const contentless = known !== undefined && definition.content === "";
  return {
    columns: model.columns?.map(({ hidden, key, name }) => ({
      hidden: hidden === true,
      key,
      name,
      type: types.get(key) ?? "",
    })),
    contentless,
    readsAnyTable: known ? known.readsAnyTable(definition) : true,
    rowid: known?.rowid ?? false,
    unstored:
      contentless && model.module === "fts5"
        ? definition.columns
            .filter((column) => !(column.unindexed && definition.contentlessUnindexed))
            .map((column) => foldIdentifier(column.name))
        : [],
  };
};

/** The arguments that `fromDatabaseSchema` writes; `undefined` when the definition has none. */
const writtenArguments = ({
  definition,
  module,
}: DatabaseVirtualTable): readonly ModuleArgument[] | undefined => {
  const known = knownModule(module);
  if (!known) {
    const list: SchemaValue | undefined = definition["arguments"];
    return Array.isArray(list) ? (list as unknown as readonly ModuleArgument[]) : undefined;
  }
  // A definition that the module did not read may be of any shape.
  return Option.getOrUndefined(Option.liftThrowable(known.write)(definition));
};

/** `codec` writes and rereads each virtual table, as views are. */
export const virtualTablesFromDatabaseSchema = (
  database: DatabaseSchema,
  codec: StatementDocument<CreateVirtualTable>,
) =>
  Effect.forEach(database.virtualTables ?? [], (table) =>
    Effect.gen(function* () {
      const { identity } = table;
      if (
        identity.catalog === undefined ||
        foldIdentifier(identity.catalog) !== identity.catalog ||
        identity.schema !== undefined ||
        foldIdentifier(table.name) !== identity.name ||
        foldIdentifier(table.module) !== table.module ||
        /^sqlite_/i.test(table.name)
      ) {
        return yield* Effect.fail(
          new EncodeError({
            message: `Invalid or conflicting SQLite virtual table identity ${tableKey(identity)}`,
          }),
        );
      }
      const invalid = () =>
        new EncodeError({ message: `Invalid SQLite virtual table ${table.name} in snapshot` });
      const list = writtenArguments(table);
      if (list === undefined) {
        return yield* Effect.fail(invalid());
      }
      const ast: CreateVirtualTable = {
        _tag: "CreateVirtualTable",
        ...(list.length ? { arguments: list } : {}),
        module: table.module,
        name: table.name,
        schema: identity.catalog,
      };
      const sql = yield* codec.encode(ast).pipe(Effect.catchDefect(() => Effect.fail(invalid())));
      const parsed = yield* codec
        .decode(sql)
        .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
      // A snapshot does not say which schemas were attached.
      const model = virtualTableModel(parsed, () => true);
      if (isModuleRefusal(model) || !schemaValueEqual(table.definition, model.definition)) {
        return yield* Effect.fail(invalid());
      }
      return parsed;
    }),
  );
