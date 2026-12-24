// oxlint-disable effecttsgo/node-builtin-import -- spawn input must stat candidate
// config files synchronously; the spawn builders are plain functions.
/**
 * Launch and lifecycle support for `zcode app-server --stdio`: spawn argv/env
 * and the provider-config env the backend needs on a headless `~/.zcode`
 * install.
 *
 * @module provider-zcode/server/zcodeAppServer
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ZCodeClient from "@t3tools/effect-zcode-protocol/client";
import * as ZCodeError from "@t3tools/effect-zcode-protocol/errors";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ZcodeSettings } from "../settings.ts";

/** The zcode CLI binary; settings.binaryPath overrides it. */
export const ZCODE_CLI_BIN = "zcode";

/** Env var re-rooting the ZCode home directory (default `~/.zcode`). */
const ZCODE_HOME_ENV = "ZCODE_HOME";

/** Backend env var pointing at the builtin provider registry. */
export const ZCODE_BUILTIN_PROVIDER_CONFIG_ENV = "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE";

/** Backend env var pointing at the user's personal provider config. */
export const ZCODE_PERSONAL_PROVIDER_CONFIG_ENV = "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE";

type ZcodeAppServerSettings = Pick<ZcodeSettings, "binaryPath">;

export interface ZcodeAppServerSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

const nonBlankEnvValue = (value: string | undefined): string | undefined =>
  value !== undefined && value.trim() !== "" ? value : undefined;

const BUILTIN_RELEASE_FILE = "zcode-builtin.json";

interface BuiltinReleaseCandidate {
  readonly path: string;
  readonly mtimeMs: number;
}

const listBuiltinReleaseCandidates = (
  providerRoot: string,
): ReadonlyArray<BuiltinReleaseCandidate> => {
  const readDirectory = (directory: string): ReadonlyArray<string> => {
    try {
      return NodeFS.readdirSync(directory);
    } catch {
      return [];
    }
  };
  const candidates: Array<BuiltinReleaseCandidate> = [];
  const add = (filePath: string) => {
    try {
      candidates.push({ path: filePath, mtimeMs: NodeFS.statSync(filePath).mtimeMs });
    } catch {
      // Not installed: only present files are candidates.
    }
  };
  add(NodePath.join(providerRoot, "bundled", BUILTIN_RELEASE_FILE));
  // runtime/provider/<platform>/<appVersion>/endpoint-<hash>/zcode-builtin.json
  for (const platform of readDirectory(providerRoot)) {
    const platformDirectory = NodePath.join(providerRoot, platform);
    for (const appVersion of readDirectory(platformDirectory)) {
      const appVersionDirectory = NodePath.join(platformDirectory, appVersion);
      for (const entry of readDirectory(appVersionDirectory)) {
        if (entry.startsWith("endpoint-")) {
          add(NodePath.join(appVersionDirectory, entry, BUILTIN_RELEASE_FILE));
        }
      }
    }
  }
  return candidates.toSorted((left, right) => left.path.localeCompare(right.path));
};

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const readBuiltinReleaseRevision = (filePath: string): number | undefined => {
  let release: unknown;
  try {
    release = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
  const record = asRecord(release);
  const rules = asRecord(asRecord(record?.config)?.providerConfigRules)?.providerRules;
  return typeof record?.revision === "number" && Array.isArray(rules) ? record.revision : undefined;
};

let newestReleaseCache:
  | { readonly signature: string; readonly path: string | undefined }
  | undefined;

/**
 * The newest builtin release ZCode's host keeps under `runtime/provider`:
 * highest revision, latest write on a tie. Memoized on the candidates'
 * mtimes, because every app-server spawn resolves this on the main thread.
 */
const newestBuiltinRelease = (providerRoot: string): string | undefined => {
  const candidates = listBuiltinReleaseCandidates(providerRoot);
  const signature = candidates
    .map((candidate) => `${candidate.path}:${candidate.mtimeMs}`)
    .join("\n");
  if (newestReleaseCache?.signature === signature) return newestReleaseCache.path;
  let newest: (BuiltinReleaseCandidate & { readonly revision: number }) | undefined;
  for (const candidate of candidates) {
    const revision = readBuiltinReleaseRevision(candidate.path);
    if (revision === undefined) continue;
    if (
      newest === undefined ||
      revision > newest.revision ||
      (revision === newest.revision && candidate.mtimeMs > newest.mtimeMs)
    ) {
      newest = { ...candidate, revision };
    }
  }
  newestReleaseCache = { signature, path: newest?.path };
  return newest?.path;
};

/**
 * The builtin release the app-server's registry resolves and the account
 * overlay must name: an explicit `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`, else the
 * newest under ZCODE_HOME. Only ZCode's desktop app and server refresh theirs as
 * models ship; `runtime/provider/bundled/` holds the release they installed with.
 */
export function resolveZcodeBuiltinProviderConfigPath(
  environment: NodeJS.ProcessEnv | undefined,
): string | undefined {
  const effective = environment ?? process.env;
  const configured = nonBlankEnvValue(effective[ZCODE_BUILTIN_PROVIDER_CONFIG_ENV]);
  if (configured !== undefined) return configured;
  const zcodeHome =
    nonBlankEnvValue(effective[ZCODE_HOME_ENV]) ?? NodePath.join(NodeOS.homedir(), ".zcode");
  return newestBuiltinRelease(NodePath.join(zcodeHome, "v2", "runtime", "provider"));
}

/**
 * Provider-config env vars the app-server needs on a headless `~/.zcode`
 * install (`provider-node/src/runtime-paths.ts` throws at boot without them).
 * Point at the well-known files under ZCODE_HOME — only for variables the
 * caller's environment leaves unset, so user overrides always win.
 */
export function zcodeProviderConfigEnv(
  environment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  const effective = environment ?? process.env;
  const isSet = (name: string) => nonBlankEnvValue(effective[name]) !== undefined;
  const zcodeHome =
    nonBlankEnvValue(effective[ZCODE_HOME_ENV]) ?? NodePath.join(NodeOS.homedir(), ".zcode");
  const env: NodeJS.ProcessEnv = {};
  for (const [name, filePath] of [
    [ZCODE_BUILTIN_PROVIDER_CONFIG_ENV, resolveZcodeBuiltinProviderConfigPath(effective)],
    [ZCODE_PERSONAL_PROVIDER_CONFIG_ENV, NodePath.join(zcodeHome, "v2", "provider_config.json")],
  ] as const) {
    if (isSet(name) || filePath === undefined || !NodeFS.existsSync(filePath)) continue;
    env[name] = filePath;
  }
  return env;
}

export function buildZcodeAppServerSpawnInput(
  settings: ZcodeAppServerSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): ZcodeAppServerSpawnInput {
  return {
    command: settings?.binaryPath || ZCODE_CLI_BIN,
    args: ["app-server", "--stdio"],
    cwd,
    env: { ...zcodeProviderConfigEnv(environment), ...environment },
  };
}

/** Test seam: replaces the spawned process with a replay/in-memory client. */
export type ZcodeAppServerClientOpener = (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}) => Effect.Effect<
  ZCodeClient.ZCodeAppServerClient["Service"],
  ZCodeError.ZCodeAppServerError | ZcodeAppServerSpawnOpenError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
>;

export class ZcodeAppServerSpawnOpenError extends Schema.TaggedError<ZcodeAppServerSpawnOpenError>()(
  "ZcodeAppServerSpawnOpenError",
  {
    command: Schema.String,
    cause: Schema.Unknown,
  },
) {}

/** Spawn `zcode app-server --stdio` and hand the process to the client layer. */
export const openZcodeAppServerClient = Effect.fn("openZcodeAppServerClient")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const scope = yield* Scope.Scope;
  const spawn = yield* resolveSpawnCommand(input.command, input.args, { env: input.env });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner
    .spawn(
      ChildProcess.make(spawn.command, spawn.args, {
        cwd: input.cwd,
        env: input.env,
        shell: spawn.shell,
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.mapError(
        (cause) => new ZcodeAppServerSpawnOpenError({ command: input.command, cause }),
      ),
    );
  const context = yield* Layer.build(ZCodeClient.layerChildProcess(handle)).pipe(
    Effect.mapError((cause) => new ZcodeAppServerSpawnOpenError({ command: input.command, cause })),
  );
  return yield* ZCodeClient.ZCodeAppServerClient.pipe(Effect.provide(context));
});
