import { expect, it } from "@effect/vitest";
// oxlint-disable effecttsgo/node-builtin-import -- the release resolver under test reads the real filesystem synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as ZCodeSchema from "@t3tools/effect-zcode-protocol/schema";
import * as ZCodeClient from "@t3tools/effect-zcode-protocol/client";
import * as ZCodeReplay from "@t3tools/effect-zcode-protocol/replay";

import { ZcodeSettings, type ZcodeSettings as ZcodeSettingsType } from "../settings.ts";
import {
  resolveZcodeBuiltinProviderConfigPath,
  zcodeProviderConfigEnv,
  ZCODE_BUILTIN_PROVIDER_CONFIG_ENV,
  ZCODE_PERSONAL_PROVIDER_CONFIG_ENV,
  ZcodeAppServerSpawnOpenError,
  type ZcodeAppServerSpawnInput,
} from "./zcodeAppServer.ts";
import { buildZcodeAccountOverlay } from "./zcodeCredentials.ts";
import { checkZcodeProviderStatus, zcodeModelsFromSessionSettings } from "./status.ts";

const settings = Schema.decodeSync(ZcodeSettings);
const PROVIDER_ID = "account:zai-individual-coding-plan";

const BASE_RELEASE = {
  schemaVersion: 1,
  revision: 44,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: PROVIDER_ID,
          providerName: "ZAI",
          config: {
            access: { type: "zhipu-account", accountType: "zai", mode: "individual-coding-plan" },
            builtinModelIds: ["GLM-5.3", "GLM-5.3-Flash"],
          },
        },
      ],
    },
  },
};

// Captured from `zcode app-server --stdio` 0.18.0 on an Individual Coding
// Plan after ZCode's builtin release added GLM-5.4.
const REGISTRY_SNAPSHOT = {
  session: { sessionId: "sess_draft" },
  settings: {
    mode: { current: "build" },
    model: {
      available: [
        {
          ref: { providerId: PROVIDER_ID, modelId: "GLM-5.4" },
          label: "GLM-5.4",
          providerLabel: "Z.AI Individual Coding Plan",
          contextWindow: 1000000,
          maxOutputTokens: 128000,
          reasoning: {
            levels: [
              { value: "low", label: "low" },
              { value: "high", label: "high" },
              { value: "max", label: "max" },
            ],
            defaultLevel: "max",
          },
          properties: { inputFormat: { supportsText: true, supportsImage: true } },
        },
        {
          ref: { providerId: PROVIDER_ID, modelId: "GLM-5.3-Flash" },
          label: "GLM-5.3-Flash",
          reasoning: {
            levels: [{ value: "low" }, { value: "high" }],
            defaultLevel: "high",
          },
        },
        {
          ref: { providerId: "custom-provider", modelId: "no-reasoning" },
          properties: { outputFormat: { supportsText: false } },
        },
      ],
      current: {
        providerId: PROVIDER_ID,
        modelId: "GLM-5.4",
        options: { reasoningLevel: "max" },
      },
    },
    thoughtLevel: { available: [{ value: "max" }], current: "max" },
  },
};

it("lists the registry's models with their own effort levels and default", () => {
  const models = zcodeModelsFromSessionSettings(REGISTRY_SNAPSHOT.settings);
  expect(models.map((model) => model.slug)).toEqual([
    `${PROVIDER_ID}/GLM-5.4`,
    `${PROVIDER_ID}/GLM-5.3-Flash`,
    "custom-provider/no-reasoning",
  ]);
  // A new model needs no T3 change: the registry names it, marks it as the
  // selection a new session runs, and carries its reasoning levels.
  expect(models[0]).toEqual({
    slug: `${PROVIDER_ID}/GLM-5.4`,
    name: "GLM-5.4",
    isCustom: false,
    isDefault: true,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "low", label: "low" },
            { id: "high", label: "high" },
            { id: "max", label: "max", isDefault: true },
          ],
          currentValue: "max",
        },
      ],
    },
  });
  expect(models[1]?.isDefault).toBeUndefined();
  expect(models[1]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
    options: [
      { id: "low", label: "low" },
      { id: "high", label: "high", isDefault: true },
    ],
    currentValue: "high",
  });
  // A model the registry gives no reasoning levels gets no effort control, and
  // one it says cannot generate text is not offered for text generation.
  expect(models[2]).toEqual({
    slug: "custom-provider/no-reasoning",
    name: "no-reasoning",
    isCustom: false,
    capabilities: null,
    supportsTextGeneration: false,
  });
  expect(models[0]?.supportsTextGeneration).toBeUndefined();
});

it("drops duplicate and malformed registry entries", () => {
  const models = zcodeModelsFromSessionSettings({
    model: {
      available: [
        { ref: { providerId: PROVIDER_ID, modelId: "GLM-5.4" }, label: "  " },
        { ref: { providerId: PROVIDER_ID, modelId: "GLM-5.4" } },
        { ref: { providerId: "", modelId: "GLM-5.3" } },
        { ref: { providerId: PROVIDER_ID, modelId: " " } },
      ],
      // Only a model the registry offers can be the default.
      current: { providerId: PROVIDER_ID, modelId: "GLM-5.3" },
    },
  });
  // A blank label falls back to the model id.
  expect(models).toEqual([
    { slug: `${PROVIDER_ID}/GLM-5.4`, name: "GLM-5.4", isCustom: false, capabilities: null },
  ]);
});

const makeTempHome = (prefix: string) => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));

it("points the app-server at the newest builtin release under ZCODE_HOME", () => {
  const home = makeTempHome("zcode-release-");
  try {
    const providerRoot = NodePath.join(home, "v2", "runtime", "provider");
    const base = NodePath.join(providerRoot, "bundled", "zcode-builtin.json");
    NodeFS.mkdirSync(NodePath.dirname(base), { recursive: true });
    NodeFS.writeFileSync(base, JSON.stringify(BASE_RELEASE));
    const environment = { ZCODE_HOME: home, PATH: "" };

    // Only the base release: that is what the registry resolves.
    expect(resolveZcodeBuiltinProviderConfigPath(environment)).toBe(base);
    expect(zcodeProviderConfigEnv(environment)).toEqual({
      [ZCODE_BUILTIN_PROVIDER_CONFIG_ENV]: base,
    });

    // ZCode's host refreshes its own release from Z.AI as models ship; the
    // base release only changes when the host itself updates.
    const stale = NodePath.join(providerRoot, "linux-x86_64", "3.12.3", "endpoint-abc");
    const current = NodePath.join(providerRoot, "linux-x86_64", "3.19.1", "endpoint-abc");
    for (const [directory, revision] of [
      [stale, 31],
      [current, 47],
    ] as const) {
      NodeFS.mkdirSync(directory, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(directory, "zcode-builtin.json"),
        JSON.stringify({ ...BASE_RELEASE, revision }),
      );
    }
    const newest = NodePath.join(current, "zcode-builtin.json");
    expect(resolveZcodeBuiltinProviderConfigPath(environment)).toBe(newest);
    // The env the app-server spawns with names that release, and only for
    // variables the caller left unset.
    expect(zcodeProviderConfigEnv(environment)).toEqual({
      [ZCODE_BUILTIN_PROVIDER_CONFIG_ENV]: newest,
    });
    expect(
      zcodeProviderConfigEnv({
        ...environment,
        [ZCODE_BUILTIN_PROVIDER_CONFIG_ENV]: base,
        [ZCODE_PERSONAL_PROVIDER_CONFIG_ENV]: "/elsewhere/provider_config.json",
      }),
    ).toEqual({});

    // A file that is not a builtin release never wins, however new: the
    // next-newest release does.
    NodeFS.writeFileSync(newest, "{not json");
    expect(resolveZcodeBuiltinProviderConfigPath(environment)).toBe(base);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

it("resolves no builtin release on a ZCODE_HOME without one", () => {
  const home = makeTempHome("zcode-empty-");
  try {
    expect(resolveZcodeBuiltinProviderConfigPath({ ZCODE_HOME: home })).toBeUndefined();
    expect(zcodeProviderConfigEnv({ ZCODE_HOME: home })).toEqual({});
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

const storageReady = {
  type: "emit_inbound" as const,
  frame: {
    method: "startup/storageState",
    params: {
      schemaVersion: 1,
      attemptId: "a1",
      sequence: 1,
      databaseId: "db",
      databaseKind: "session",
      phase: "ready",
      elapsedMs: 1,
    },
  },
};

const probeTranscript = (
  overlay: ZCodeSchema.ZCodeProviderUpdateAccountConfigParams,
  createResult: unknown,
  workspace: { readonly workspacePath: string; readonly workspaceKey: string },
) =>
  ({
    provider: "zcode",
    protocol: "zcode.app-server-v4",
    version: "1",
    scenario: "status probe",
    entries: [
      storageReady,
      {
        type: "expect_outbound" as const,
        frame: { id: 1, method: "provider/updateAccountConfig", params: overlay },
      },
      {
        type: "emit_inbound" as const,
        frame: {
          id: 1,
          result: { receivedRevision: "t3-status-probe", providerCount: 1, status: "received" },
        },
      },
      {
        type: "expect_outbound" as const,
        frame: { id: 2, method: "provider/refreshRegistry", params: { reason: "t3-status-probe" } },
      },
      { type: "emit_inbound" as const, frame: { id: 2, result: { refreshed: true } } },
      {
        type: "expect_outbound" as const,
        // A deferred session never reaches the session store, so probing
        // leaves nothing behind in the user's ZCode history.
        frame: {
          id: 3,
          method: "session/create",
          params: {
            workspace,
            persistence: "deferred",
            mode: "build",
            titleGenerationEnabled: false,
          },
        },
      },
      { type: "emit_inbound" as const, frame: { id: 3, result: createResult } },
      {
        type: "expect_outbound" as const,
        frame: { id: 4, method: "skills/referenceCatalog", params: { workspace } },
      },
      {
        type: "emit_inbound" as const,
        frame: { id: 4, result: { authority: "workspace", skills: [] } },
      },
      {
        type: "expect_outbound" as const,
        frame: { id: 5, method: "workspace/readPresentation", params: { workspace } },
      },
      {
        type: "emit_inbound" as const,
        frame: { id: 5, result: { workspace, mode: "build", slashCommands: [] } },
      },
    ],
  }) satisfies ZCodeReplay.ZCodeAppServerReplayTranscript;

/**
 * Runs the status check against a replayed app-server signed in through the
 * Individual Coding Plan that answers the draft `session/create` with
 * `createResult`. The temp ZCODE_HOME is the probed workspace too, and
 * `node --version` stands in for the CLI's version probe.
 */
const checkStatus = Effect.fn(function* (input: {
  readonly zcodeSettings?: Partial<ZcodeSettingsType>;
  readonly createResult: unknown;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectory();
  return yield* Effect.gen(function* () {
    const v2 = `${home}/v2`;
    yield* fileSystem.makeDirectory(`${v2}/runtime/provider/bundled`, { recursive: true });
    yield* fileSystem.writeFileString(
      `${v2}/runtime/provider/bundled/zcode-builtin.json`,
      JSON.stringify(BASE_RELEASE),
    );
    yield* fileSystem.writeFileString(
      `${v2}/credentials.json`,
      JSON.stringify({
        "oauth:active_provider": "zai",
        [`account-provider:coding-plan:${PROVIDER_ID}:account:u1:api-key`]: "test-api-key",
      }),
    );
    yield* fileSystem.writeFileString(`${v2}/provider_config.json`, "{}");
    const environment: NodeJS.ProcessEnv = {
      ZCODE_HOME: home,
      PATH: NodePath.dirname(process.execPath),
    };
    const workspace = { workspacePath: home, workspaceKey: home };

    const overlay = yield* buildZcodeAccountOverlay({ environment, revision: "t3-status-probe" });
    if (overlay === undefined) return yield* Effect.die("overlay unresolved");
    const driver = yield* ZCodeReplay.makeReplayDriver(
      probeTranscript(overlay, input.createResult, workspace),
    );
    const openClient = (_input: ZcodeAppServerSpawnInput) =>
      Layer.build(ZCodeReplay.layerReplayWithDriver(driver)).pipe(
        Effect.map((context) => Context.get(context, ZCodeClient.ZCodeAppServerClient)),
        Effect.mapError((cause) => new ZcodeAppServerSpawnOpenError({ command: "replay", cause })),
      );
    const snapshot = yield* checkZcodeProviderStatus(
      settings({ enabled: true, binaryPath: process.execPath, ...input.zcodeSettings }),
      environment,
      home,
      { openClient },
    );
    // The probe drove the whole transcript: nothing unexpected went out.
    const state = yield* Ref.get(driver.state);
    expect(state).toEqual({ cursor: driver.transcript.entries.length, failure: null });
    return snapshot;
  }).pipe(
    Effect.ensuring(fileSystem.remove(home, { recursive: true }).pipe(Effect.ignore, Effect.orDie)),
  );
});

it.live("discovers the model list from the app-server registry, not a config file", () =>
  Effect.gen(function* () {
    // The CLI's own tables stop at GLM-5.3; only the registry knows GLM-5.4.
    const snapshot = yield* checkStatus({ createResult: REGISTRY_SNAPSHOT });
    expect(snapshot.status).toBe("ready");
    expect(snapshot.message).toBeUndefined();
    expect(snapshot.auth.status).toBe("authenticated");
    expect(snapshot.models.map((model) => model.slug)).toEqual([
      `${PROVIDER_ID}/GLM-5.4`,
      `${PROVIDER_ID}/GLM-5.3-Flash`,
      "custom-provider/no-reasoning",
    ]);
    expect(snapshot.models[0]?.isDefault).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps custom models beside the registry's list", () =>
  Effect.gen(function* () {
    const snapshot = yield* checkStatus({
      createResult: REGISTRY_SNAPSHOT,
      zcodeSettings: {
        customModels: [
          // A registry model keeps the registry's capabilities under a new name.
          { slug: `${PROVIDER_ID}/GLM-5.4`, name: "GLM 5.4 (plan)" },
          // A model the registry does not list borrows the default model's effort control.
          `${PROVIDER_ID}/GLM-4.7`,
        ],
      },
    });
    expect(snapshot.models.map((model) => [model.slug, model.name, model.isCustom])).toEqual([
      [`${PROVIDER_ID}/GLM-5.4`, "GLM 5.4 (plan)", false],
      [`${PROVIDER_ID}/GLM-5.3-Flash`, "GLM-5.3-Flash", false],
      ["custom-provider/no-reasoning", "no-reasoning", false],
      [`${PROVIDER_ID}/GLM-4.7`, `${PROVIDER_ID}/GLM-4.7`, true],
    ]);
    expect(snapshot.models[0]?.isDefault).toBe(true);
    expect(snapshot.models[3]?.capabilities).toEqual(snapshot.models[0]?.capabilities);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reports a registry with no models instead of inventing a default", () =>
  Effect.gen(function* () {
    const snapshot = yield* checkStatus({
      createResult: {
        session: { sessionId: "sess_draft" },
        settings: { model: { available: [] } },
      },
    });
    expect(snapshot.models).toEqual([]);
    expect(snapshot.status).toBe("warning");
    expect(snapshot.message).toContain("lists no models");
  }).pipe(Effect.provide(NodeServices.layer)),
);
