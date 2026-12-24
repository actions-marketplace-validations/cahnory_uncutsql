// `COPY … TO` and the option checks (ADR 0075 Decision 8, PGS-05-3): what replay refuses is what
// PostgreSQL 18 refuses, with its message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import {
  accepted,
  optionRefusals,
  queryRefusals,
  readerRefusals,
  relationRefusals,
} from "../copy-scripts.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { refusalDisagreements } from "./session-settings.ts";

/** The diagnostic code of each SQLSTATE these scripts get. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "22023": "IncompatibleChange",
  "25006": "ReadOnlyTransaction",
  "42601": "IncompatibleChange",
  "42701": "DuplicateColumn",
  "42703": "UndeclaredColumn",
  "42809": "WrongObjectKind",
  "42P01": "UndeclaredTable",
  "42P02": "IncompatibleChange",
  "42P10": "IncompatibleChange",
  "55000": "IncompatibleChange",
};

export const copyTests = (native: Native, server: NativeServer): void => {
  const agrees = async (scripts: readonly (readonly string[])[]) =>
    assert.deepEqual(await refusalDisagreements(server, scripts, codes), []);

  native("the relations COPY TO refuses are PostgreSQL's", () =>
    agrees(relationRefusals.map(({ script }) => script)),
  );

  native("the options COPY refuses are PostgreSQL's", () =>
    agrees(optionRefusals.map(({ script }) => script)),
  );

  native("the queries COPY TO refuses are PostgreSQL's", () =>
    agrees([...queryRefusals, ...readerRefusals].map(({ script }) => script)),
  );

  native("what COPY TO runs on PostgreSQL, replay accepts", () => agrees(accepted));
};
