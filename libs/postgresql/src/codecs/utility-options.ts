// The option values of PostgreSQL's utility statements (`opt_boolean_or_string` and `NumericOnly`)
// and how `commands/define.c` reads them. `COPY` and the maintenance statements share them.
import { Effect } from "effect";

import type { ParseError } from "@uncutsql/codec";

import { need, take, takeWordOrString } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { keyword, numberValue, operator } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** An option's argument, as the node PostgreSQL's grammar makes of it. */
export type Argument =
  | { readonly kind: "float" | "string"; readonly text: string }
  | { readonly kind: "integer"; readonly value: number }
  | { readonly items: readonly string[]; readonly kind: "list" }
  | { readonly kind: "star" };

export const textArgument = (text: string): Argument => ({ kind: "string", text });

/** The words PostgreSQL's `opt_boolean_or_string` reads that are reserved. */
const reservedValues = [
  [keyword("TRUE"), "true"],
  [keyword("FALSE"), "false"],
  [keyword("ON"), "on"],
] as const;

const minus = operator("-");
const plus = operator("+");

export const takeBooleanOrString = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    for (const [codec, text] of reservedValues) {
      if ((yield* take(state, codec)) !== undefined) {
        return text;
      }
    }
    return (yield* takeWordOrString(names, state))?.value;
  });

const integerDigits =
  /^(?:0[xX](?:_?[0-9a-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|\d(?:_?\d)*)$/;

export const integerOf = (digits: string): bigint | undefined =>
  integerDigits.test(digits) ? BigInt(digits.replaceAll("_", "")) : undefined;

/** PostgreSQL's `NumericOnly`, or nothing: an integer of 32 bits, else the text of the number. */
export const takeNumber = (state: Reader): Effect.Effect<Argument | undefined, ParseError> =>
  Effect.gen(function* () {
    const negative = (yield* take(state, minus)) !== undefined;
    const signed = negative || (yield* take(state, plus)) !== undefined;
    const digits = signed
      ? yield* need(state, numberValue)
      : (yield* take(state, numberValue))?.value;
    if (digits === undefined) {
      return undefined;
    }
    const value = integerOf(digits);
    return value !== undefined && value <= 2147483647n
      ? { kind: "integer", value: Number(negative ? -value : value) }
      : { kind: "float", text: negative ? `-${digits}` : digits };
  });

/** `defGetString`, for an argument that is there. */
export const textOf = (argument: Argument): string => {
  switch (argument.kind) {
    case "integer":
      return String(argument.value);
    case "list":
      return argument.items.join(".");
    case "star":
      return "*";
    default:
      return argument.text;
  }
};

/** `defGetBoolean`: no argument is true. */
export const booleanOf = (argument: Argument | undefined): boolean | undefined => {
  if (argument === undefined) {
    return true;
  }
  if (argument.kind === "integer") {
    return argument.value === 1 ? true : argument.value === 0 ? false : undefined;
  }
  const lower = textOf(argument).toLowerCase();
  return lower === "true" || lower === "on"
    ? true
    : lower === "false" || lower === "off"
      ? false
      : undefined;
};
