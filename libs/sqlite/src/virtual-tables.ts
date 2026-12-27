// Virtual tables in the model (ADR 0077 Decisions 6 and 8): the module and its arguments as tokens.
import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseVirtualTable, SchemaValue } from "@uncutsql/core";

import type { StatementDocument } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type { CreateVirtualTable, ModuleArgument } from "./codecs/create-virtual-table.ts";
import { foldIdentifier, tableIdentity } from "./schema-identity.ts";
import { semanticValue } from "./schema-value.ts";

/** `USING m` and `USING m()` have no tokens: they are the same value. */
export const virtualTableModel = (statement: CreateVirtualTable): DatabaseVirtualTable => {
  const { name, schema } = tableIdentity({ ...statement, temporary: false });
  return {
    definition: { arguments: semanticValue(statement.arguments ?? []) },
    identity: { catalog: schema, name },
    module: foldIdentifier(statement.module),
    name: statement.name,
  };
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
      const list: SchemaValue | undefined = table.definition["arguments"];
      if (!Array.isArray(list)) {
        return yield* Effect.fail(invalid());
      }
      const ast: CreateVirtualTable = {
        _tag: "CreateVirtualTable",
        ...(list.length ? { arguments: list as unknown as readonly ModuleArgument[] } : {}),
        module: table.module,
        name: table.name,
        schema: identity.catalog,
      };
      const sql = yield* codec.encode(ast).pipe(Effect.catchDefect(() => Effect.fail(invalid())));
      const parsed = yield* codec
        .decode(sql)
        .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
      if (!schemaValueEqual(table.definition, virtualTableModel(parsed).definition)) {
        return yield* Effect.fail(invalid());
      }
      return parsed;
    }),
  );
