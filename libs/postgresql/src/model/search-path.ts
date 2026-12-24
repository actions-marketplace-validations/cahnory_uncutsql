// Name resolution under another `search_path` than the start value (ADR 0075 Decision 5.4, planner
// decisions S7, S8 and S12 of PGS-03): a statement is rewritten to its qualified form before replay
// reads it, so the resolvers know one rule, `public` for a name without schema.
import { NotModelledYet, tableKey } from "@uncutsql/core";
import type { DatabaseCollation, DatabaseExtension, DatabaseExternals } from "@uncutsql/core";
import { taggedNodes } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import { isCatalogRowType } from "../codecs/type-name.ts";
import { identitySequenceOf } from "../migration/names.ts";
import { holderOfName } from "./alterations.ts";
import type { Structure } from "./alterations.ts";
import {
  builtinConversions,
  builtinFunctionNames,
  builtinOperatorFamilies,
  builtinOperators,
  builtinTextSearchConfigurations,
  builtinTextSearchDictionaries,
  builtinTextSearchParsers,
  builtinTextSearchTemplates,
  builtinTypes,
} from "./builtin-catalog.ts";
import { extensionByName, extensionRelation, extensionType } from "./extensions/catalog.ts";
import { extensionSchema, fixedExtensionSchema } from "./extensions/declarations.ts";
import { defaultNamespace, identityOfKey, predefinedNamespaces } from "./identity.ts";
import { operatorClassNames } from "./operator-classes.ts";
import { rangeOfMultirange } from "./range-types.ts";
import { schemaName } from "./schema-elements.ts";
import { sessionSettingsOf } from "./session-settings.ts";
import { qualifyNames } from "./statement-names.ts";
import type { NameKind } from "./statement-names.ts";
import { temporarySchema } from "./temporary-tables.ts";
import type { Temporaries, TemporarySequences } from "./temporary-tables.ts";
import type { TransactionPosition } from "./transactions.ts";

const catalogSchema = "pg_catalog";
const informationSchema = "information_schema";

/** The schemas every session has beside the declared ones. */
const systemSchemas: ReadonlySet<string> = new Set([
  catalogSchema,
  informationSchema,
  "pg_toast",
  temporarySchema,
]);

/** The schemas `search_path` lists, without `"$user"`: the migration role has no name. */
export type SearchPath = readonly string[];

/**
 * The path each statement sees, `undefined` where it is the start value; `undefined` when no
 * statement sees another one. A value that is not known is refused where it is set.
 */
export const searchPathsOf = (
  statements: readonly Statement[],
  transactions: readonly TransactionPosition[],
): readonly (SearchPath | undefined)[] | undefined => {
  const settings = sessionSettingsOf(statements, transactions);
  const paths = statements.map((_, position): SearchPath | undefined => {
    const value = settings.at(position).get("search_path");
    if (typeof value !== "string") {
      return undefined;
    }
    const listed = (JSON.parse(value) as readonly string[]).filter((name) => name !== "$user");
    return listed.length === 1 && listed[0] === defaultNamespace ? undefined : listed;
  });
  return paths.some((path) => path !== undefined) ? paths : undefined;
};

/** What replay holds before the statement, which its names resolve against. */
export interface PathScope {
  readonly collations: ReadonlyMap<string, DatabaseCollation>;
  /** Managed and external, declared so far. */
  readonly extensions: readonly DatabaseExtension[];
  /** The external enums, by `tableKey`. */
  readonly externalTypes: ReadonlyMap<string, unknown>;
  readonly namespaces: { readonly has: (name: string) => boolean };
  readonly structure: Structure;
  readonly temporaries: Temporaries;
  readonly temporarySequences: TemporarySequences;
}

/** The first schema of the path that exists, where an object without schema is created. */
const creationSchema = (
  path: SearchPath,
  exists: (schema: string) => boolean,
): string | undefined => path.find((schema) => systemSchemas.has(schema) || exists(schema));

/** Whether a schema is declared, or an external object is in it. */
const schemaExists = (scope: PathScope, schema: string): boolean =>
  scope.namespaces.has(schema) ||
  scope.extensions.some((item) => extensionSchema(item) === schema) ||
  scope.structure.externalTables.some((item) => item.identity.schema === schema) ||
  scope.structure.declaredExternalFunctions.some((item) => item.identity.schema === schema) ||
  [...scope.externalTypes.keys()].some((key) => identityOfKey(key).schema === schema);

/** Whether an extension declared in `schema` provides an object, by the name of its extension. */
const provides = (scope: PathScope, extension: string | undefined, schema: string): boolean =>
  extension !== undefined &&
  scope.extensions.some((item) => item.name === extension && extensionSchema(item) === schema);

/** Whether `schema` has a relation of the name, of any kind: `pg_class` holds one per name. */
const hasRelation = (scope: PathScope, schema: string, name: string): boolean => {
  if (schema === temporarySchema) {
    return scope.temporaries.has(name) || scope.temporarySequences.has(name);
  }
  if (schema === catalogSchema) {
    return isCatalogRowType(name);
  }
  const { structure } = scope;
  const key = tableKey({ name, schema });
  return (
    holderOfName(structure, { name, schema }) !== undefined ||
    identitySequenceOf(structure.relations.values(), key) !== undefined ||
    structure.types?.get(key)?.kind === "composite" ||
    provides(scope, extensionRelation(name)?.extension.name, schema)
  );
};

/** Whether `schema` has a type of the name that is not built in, the row types of its relations included. */
const hasType = (scope: PathScope, schema: string, name: string): boolean => {
  if (schema === temporarySchema) {
    return scope.temporaries.has(name);
  }
  const { structure } = scope;
  const key = tableKey({ name, schema });
  return (
    provides(scope, extensionType(name)?.extension.name, schema) ||
    structure.enums.has(key) ||
    structure.domains?.has(key) === true ||
    structure.types?.has(key) === true ||
    rangeOfMultirange(structure.types?.values() ?? [], key) !== undefined ||
    scope.externalTypes.has(key) ||
    structure.relations.has(key) ||
    structure.views.has(key) ||
    structure.externalTables.some((item) => tableKey(item.identity) === key)
  );
};

/** The schemas a relation or type name is searched in, in order (`recomputeNamespacePath`). */
const searched = (path: SearchPath): readonly string[] => [
  ...[temporarySchema, catalogSchema].filter((schema) => !path.includes(schema)),
  ...path,
];

interface Identified {
  readonly identity: { readonly name: string; readonly schema?: string };
}

const namesOf = (items: Iterable<Identified> | undefined, name: string): readonly Identified[] =>
  [...(items ?? [])].filter((item) => item.identity.name === name);

/** Whether `pg_catalog` has an object of a kind that S12 leaves to a later task, and the declared ones. */
const candidates = (
  scope: PathScope,
  kind: NameKind,
  name: string,
): { readonly builtin: boolean; readonly declared: readonly Identified[] } => {
  const { structure } = scope;
  const textSearch = (of: string, builtin: readonly { readonly name: string }[]) => ({
    builtin: builtin.some((item) => item.name === name),
    declared: namesOf(
      [...(structure.textSearch?.values() ?? [])].filter((item) => item.kind === of),
      name,
    ),
  });
  switch (kind) {
    case "function":
      return {
        builtin:
          builtinFunctionNames().has(name) ||
          // An extension of the catalog with a fixed schema.
          scope.extensions.some(
            (item) =>
              extensionSchema(item) === catalogSchema &&
              extensionByName(item.name)?.functions.some((fn) => fn.name === name) === true,
          ),
        declared: [
          ...namesOf(structure.functions.values(), name),
          ...namesOf(structure.declaredExternalFunctions, name),
        ],
      };
    case "operator":
      return {
        builtin: builtinOperators().some((item) => item.name === name),
        declared: namesOf(structure.operators?.values(), name),
      };
    case "collation": {
      // A name nothing declares is a collation `initdb` imported from the host.
      const declared = namesOf(scope.collations.values(), name);
      return { builtin: declared.length === 0, declared };
    }
    case "conversion":
      return {
        builtin: builtinConversions().some((item) => item.name === name),
        declared: namesOf(structure.conversions?.values(), name),
      };
    case "operator class":
      return {
        builtin: operatorClassNames.has(name),
        declared: namesOf(
          [...(structure.operatorFamilies?.values() ?? [])].flatMap(({ classes }) => classes ?? []),
          name,
        ),
      };
    case "operator family":
      return {
        builtin: builtinOperatorFamilies().some((item) => item.name === name),
        declared: namesOf(structure.operatorFamilies?.values(), name),
      };
    case "text search configuration":
      return textSearch("configuration", builtinTextSearchConfigurations());
    case "text search dictionary":
      return textSearch("dictionary", builtinTextSearchDictionaries());
    case "text search parser":
      return textSearch("parser", builtinTextSearchParsers());
    case "text search template":
      return textSearch("template", builtinTextSearchTemplates());
    default:
      return { builtin: false, declared: [] };
  }
};

/**
 * Where a name of those kinds is read: as written, in `pg_catalog`, or `undefined` when the choice
 * needs what a later task models. `pg_catalog` has the name in every accepted case, and wins unless
 * another schema of the path has it too: before `pg_catalog`, or, for a function or an operator,
 * with another signature. The overloads an extension adds to a built-in name are not told apart, as
 * under the start value.
 */
const builtinReading = (
  scope: PathScope,
  path: SearchPath,
  kind: NameKind,
  name: string,
): "written" | typeof catalogSchema | undefined => {
  const { builtin, declared } = candidates(scope, kind, name);
  const visible = declared.filter(({ identity }) => path.includes(identity.schema!));
  const signed = kind === "function" || kind === "operator";
  if (!builtin || (isLate(path) ? visible.length > 0 : signed && !visible.every(inPublic))) {
    return undefined;
  }
  // The resolvers would read a declared one of `public`, outside the path.
  return signed && visible.length === 0 && declared.some(inPublic) ? catalogSchema : "written";
};

const inPublic = ({ identity }: Identified): boolean => identity.schema === defaultNamespace;

/** Whether the path lists `pg_catalog` after another schema, whose objects then hide the built-in ones. */
const isLate = (path: SearchPath): boolean => path.indexOf(catalogSchema) > 0;

const builtinTypeNames = (): ReadonlySet<string> => new Set(builtinTypes().map(({ name }) => name));

/** A type of a schema listed before `pg_catalog` that has the name of a built-in one. */
const hidesBuiltinType = (scope: PathScope, path: SearchPath): string | undefined => {
  const before = isLate(path) ? path.slice(0, path.indexOf(catalogSchema)) : [];
  if (before.length === 0) {
    return undefined;
  }
  const { domains, enums, types } = scope.structure;
  const builtin = builtinTypeNames();
  return [...enums.values(), ...(domains?.values() ?? []), ...(types?.values() ?? [])].find(
    ({ identity }) => before.includes(identity.schema!) && builtin.has(identity.name),
  )?.identity.name;
};

/**
 * `statement` as PostgreSQL runs it when its creation schema is `pg_temp`: a relation written
 * without `TEMPORARY` is temporary (`RangeVarAdjustRelationPersistence`).
 */
const asTemporary = (statement: Statement): Statement => {
  switch (statement._tag) {
    case "CreateSequence":
      return statement.schema === undefined && statement.persistence === undefined
        ? { ...statement, persistence: "TEMPORARY" }
        : statement;
    case "CreateTable":
      return statement.schema === undefined && statement.unlogged !== true
        ? { _tag: "CreateTemporaryTable", table: statement }
        : statement;
    case "CreateTableAs":
      return statement.schema === undefined && statement.persistence === undefined
        ? { ...statement, persistence: "TEMP" }
        : statement;
    case "CreateView":
      return statement.schema === undefined && statement.materialized !== true
        ? { ...statement, temporary: true }
        : statement;
    case "QueryStatement": {
      const { body } = statement.query;
      return body._tag === "SelectCore" &&
        body.into !== undefined &&
        body.into.schema === undefined &&
        body.into.persistence === undefined
        ? {
            ...statement,
            query: {
              ...statement.query,
              body: { ...body, into: { ...body.into, persistence: "TEMP" } },
            },
          }
        : statement;
    }
    default:
      return statement;
  }
};

/** What the engine refuses to create in a system schema, or what the model cannot hold there. */
const systemCreation = (
  statement: Statement,
  kind: NameKind,
  name: string,
  schema: string,
): PathProblem => {
  const relation = kind === "relation" || statement._tag === "CreateCompositeType";
  if (relation && schema === catalogSchema) {
    return {
      code: "IncompatibleChange",
      message: `permission denied to create "${schema}.${name}"`,
    };
  }
  if (schema === temporarySchema) {
    if (kind === "extension") {
      return {
        code: "IncompatibleChange",
        message: `unacceptable extension schema name "${schema}"`,
      };
    }
    if (
      relation &&
      !(statement._tag === "CreateView" || statement._tag === "CreateCompositeType")
    ) {
      return {
        code: "IncompatibleChange",
        message: "only temporary relations may be created in temporary schemas",
      };
    }
  }
  return {
    code: NotModelledYet,
    message: `the creation of ${kind} ${name} in ${schema}, the first schema of search_path, is not modelled yet`,
  };
};

/** Why a statement is not replayed. */
export interface PathProblem {
  readonly code: string;
  readonly message: string;
}

/** `statement` with its names in the schemas PostgreSQL finds or creates them in, or why not. */
export const inSearchPath = (
  written: Statement,
  path: SearchPath,
  scope: PathScope,
): PathProblem | { readonly statement: Statement } => {
  // Its elements are statements of their own, after it; `DECLARE EXTERNAL` runs nothing.
  if (written._tag === "CreateSchema" || written._tag.startsWith("DeclareExternal")) {
    return { statement: written };
  }
  const creation = creationSchema(path, (name) => schemaExists(scope, name));
  const statement = creation === temporarySchema ? asTemporary(written) : written;
  const problems: PathProblem[] = [];
  const later = (what: string) => {
    problems.push({
      code: NotModelledYet,
      message: `${what} is not modelled yet under a search_path other than public: write its schema`,
    });
    return undefined;
  };
  // `public` is what a name without schema means to the resolvers, unless a temporary object, which
  // they look up first, has the name.
  const asRead = (schema: string, name: string) =>
    schema === defaultNamespace && !hasRelation(scope, temporarySchema, name) ? undefined : schema;
  const find = (
    kind: string,
    name: string,
    has: (scope: PathScope, schema: string, name: string) => boolean,
  ): string | undefined => {
    for (const schema of searched(path)) {
      if (schema === informationSchema) {
        return later(`${kind} ${name}, which information_schema may have,`);
      }
      if (has(scope, schema, name)) {
        return asRead(schema, name);
      }
    }
    // Never read from `public`, outside the path.
    return asRead(path[0] ?? catalogSchema, name);
  };
  const current = (none: string): string | undefined => {
    if (creation === undefined) {
      problems.push({ code: "UndeclaredNamespace", message: none });
    }
    return creation;
  };
  const qualified = qualifyNames(statement, {
    created: (kind, name) => {
      if (kind === "extension" && fixedExtensionSchema(name) !== undefined) {
        return undefined;
      }
      const schema = current("no schema has been selected to create in");
      if (schema !== undefined && systemSchemas.has(schema)) {
        problems.push(systemCreation(statement, kind, name, schema));
      }
      return schema === defaultNamespace && kind !== "multirange type" ? undefined : schema;
    },
    current: () => current("no schema has been selected for CURRENT_SCHEMA"),
    named: (kind, name) => {
      switch (kind) {
        case "relation":
          return find(kind, name, hasRelation);
        case "type":
          return find(kind, name, hasType);
        case "built-in type": {
          const hiding = hidesBuiltinType(scope, path);
          return hiding === undefined
            ? undefined
            : later(`a built-in type name after type ${hiding}, which hides one of pg_catalog,`);
        }
        default: {
          const reading = builtinReading(scope, path, kind, name);
          return reading === undefined
            ? later(`${kind} ${name}`)
            : reading === "written"
              ? undefined
              : reading;
        }
      }
    },
  });
  if (problems.length > 0) {
    return problems[0]!;
  }
  // A view that reads a temporary relation is temporary: it is not created in the path.
  return {
    statement:
      statement._tag === "CreateView" &&
      statement.schema === undefined &&
      statement.temporary !== true &&
      taggedNodes((qualified as typeof statement).query, "TableReference").some(
        (reference) => reference["schema"] === temporarySchema,
      )
        ? { ...(qualified as typeof statement), schema: temporarySchema }
        : qualified,
  };
};

/** The schemas of the external objects a replay is given beside its statements. */
const externalSchemas = (externals: DatabaseExternals | undefined): readonly string[] => [
  ...[
    ...(externals?.enums ?? []),
    ...(externals?.functions ?? []),
    ...(externals?.tables ?? []),
  ].flatMap(({ identity }) => identity.schema ?? []),
  ...(externals?.extensions ?? []).map(extensionSchema),
];

/**
 * The statements with the names they create in their schema, for the scans of a whole document,
 * which read them before the walk (S8). The schemas that exist are the ones the statements give;
 * `DROP OWNED` is not followed. The other names stay as written.
 */
export const withCreatedNames = (
  statements: readonly Statement[],
  paths: readonly (SearchPath | undefined)[],
  transactions: readonly TransactionPosition[],
  externals: DatabaseExternals | undefined,
): readonly Statement[] => {
  let schemas = new Set([...predefinedNamespaces, ...externalSchemas(externals)]);
  /** The relations created so far, for the schema of an index: that of its table. */
  const created = new Set<string>();
  const saved = new Map<number, ReadonlySet<string>>();
  const held = new Map<number, ReadonlySet<string>>();
  return statements.map((written, position) => {
    const path = paths[position];
    let statement = written;
    if (
      path !== undefined &&
      written._tag !== "CreateSchema" &&
      !written._tag.startsWith("DeclareExternal")
    ) {
      const schema = creationSchema(path, (name) => schemas.has(name)) ?? path[0];
      statement = qualifyNames(written, {
        created: () => schema,
        named: (kind, name) =>
          written._tag === "CreateIndex" && kind === "relation"
            ? path.find((item) => created.has(tableKey({ name, schema: item })))
            : undefined,
      });
    }
    const { applies, committedBy, saved: saves, target } = transactions[position]!;
    switch (statement._tag) {
      case "AlterSchemaRename":
        schemas.delete(statement.name);
        schemas.add(statement.target);
        break;
      case "CommitPrepared":
        schemas = new Set([...schemas, ...(held.get(applies ?? -1) ?? [])]);
        break;
      case "CreateSchema":
        schemas.add(schemaName(statement) ?? defaultNamespace);
        break;
      case "CreateForeignTable":
      case "CreateTable":
      case "CreateTableAs":
      case "CreateView":
        created.add(
          tableKey({ name: statement.name, schema: statement.schema ?? defaultNamespace }),
        );
        break;
      case "DeclareExternalExtension":
      case "DeclareExternalFunction":
      case "DeclareExternalTable":
      case "DeclareExternalType":
        schemas.add(statement.schema ?? defaultNamespace);
        break;
      case "DropSchema":
        statement.schemas.forEach((name) => schemas.delete(name));
        break;
      case "PrepareTransaction":
      case "Rollback":
        if (statement._tag === "PrepareTransaction" && committedBy !== undefined) {
          held.set(position, new Set(schemas));
        }
        schemas = new Set(saved.get(target ?? -1) ?? schemas);
        break;
    }
    if (saves) {
      saved.set(position, new Set(schemas));
    }
    return statement;
  });
};
