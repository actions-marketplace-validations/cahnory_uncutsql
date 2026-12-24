// Native checks of the session settings (ADR 0075 Decision 5): what the parser accepts and refuses
// is what PostgreSQL's grammar does.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { refusedSettingForms, settingForms } from "../session-setting-forms.ts";
import type { NativeServer } from "./server.ts";

export const sessionSettingTests = (
  native: (name: string, body: (t: TestContext) => Promise<void>) => void,
  server: NativeServer,
): void => {
  native("SET, RESET and SHOW: the engine's grammar takes and refuses the same forms", () =>
    server.withDatabase(async (client) => {
      /** The SQLSTATE PostgreSQL gives `sql`, or `undefined` when it runs. */
      const state = (sql: string) =>
        client.query(sql).then(
          () => undefined,
          (error: { readonly code?: string }) => error.code,
        );
      const failures: string[] = [];
      for (const forms of settingForms) {
        for (const sql of forms) {
          // A form may fail when it runs, never as a syntax error.
          const code = await state(sql);
          if (code === "42601") {
            failures.push(`refused: ${sql}`);
          }
          await client.query("RESET SESSION AUTHORIZATION");
          await client.query("RESET ALL");
        }
      }
      for (const [sql] of refusedSettingForms) {
        if ((await state(sql)) === undefined) {
          failures.push(`accepted: ${sql}`);
        }
      }
      assert.deepEqual(failures, []);
    }),
  );
};
