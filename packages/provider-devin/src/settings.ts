/**
 * Devin instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module provider-devin/settings
 */
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DevinSettings = makeProviderSettingsSchema(
  {
    // Off by default (like Cursor and Grok): the provider needs the external
    // `devin` CLI and a signed-in account, so users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("devin").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the `devin` CLI binary; T3 runs `devin acp`.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type DevinSettings = typeof DevinSettings.Type;
