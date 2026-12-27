import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { DevinSettings } from "../settings.ts";
import { DEVIN_LOGIN_METHOD_ID, makeDevinAuth } from "./auth.ts";
import { DEVIN_ACP_AUTH_METHOD_ID } from "./devinAcp.ts";

const settings = Schema.decodeSync(DevinSettings);

/**
 * Answers `initialize`, `authenticate`, and `session/new` over stdio so the
 * agent-method sign-in path runs end to end without a PTY. `authenticate`
 * writes the fake credentials file named by `DEVIN_FAKE_CRED_FILE`; calls
 * land in the `DEVIN_FAKE_LOG` log.
 */
const fakeDevinSource = `
import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
import * as readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "logout") {
  try { unlinkSync(process.env.DEVIN_FAKE_CRED_FILE); } catch {}
  appendFileSync(process.env.DEVIN_FAKE_LOG, "cli:auth logout\\n");
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim().length === 0) return;
  const message = JSON.parse(line);
  if (typeof message.method !== "string" || message.id === undefined || message.id === null) return;
  appendFileSync(process.env.DEVIN_FAKE_LOG, message.method + "\\n");
  if (message.method === "authenticate") {
    writeFileSync(process.env.DEVIN_FAKE_CRED_FILE, 'token = "fake"\\n');
  }
  const result =
    message.method === "initialize"
      ? {
          protocolVersion: 1,
          agentInfo: { name: "affogato", title: "Devin Agent", version: "0.0.0-dev" },
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
          },
          authMethods: [
            {
              id: "devin-browser",
              name: "Log in with browser",
              description: "Sign in via your browser",
            },
          ],
        }
      : message.method === "authenticate"
        ? {}
        : message.method === "session/new"
          ? { sessionId: "auth-probe-session" }
          : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
`;

interface DevinCliHomeShape {
  readonly directory: string;
  readonly binaryPath: string;
  readonly xdgDataHome: string;
  readonly credFile: string;
  readonly bridgeLog: string;
}

class DevinCliHome extends Context.Service<DevinCliHome, DevinCliHomeShape>()(
  "@t3tools/provider-devin/server/auth.test/DevinCliHome",
) {}

/** One temp home with one fake `devin` binary per suite; only the sign-in test spawns it. */
const makeCliHome = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "devin-auth-" });
  const xdgDataHome = path.join(directory, "xdg-data");
  const credFile = path.join(xdgDataHome, "devin", "credentials.toml");
  const bridgeLog = path.join(directory, "devin.log");
  yield* fs.makeDirectory(path.dirname(credFile), { recursive: true });
  const binaryPath = writeFakeCli({
    directory,
    name: "devin",
    source: fakeDevinSource,
    env: { DEVIN_FAKE_LOG: bridgeLog, DEVIN_FAKE_CRED_FILE: credFile },
  });
  return { directory, binaryPath, xdgDataHome, credFile, bridgeLog };
});

/** The credentials file and CLI call log are the only state tests share; reset both between rows. */
const resetCliState = (cli: DevinCliHomeShape) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(cli.credFile, { force: true });
    yield* fs.writeFileString(cli.bridgeLog, "");
  });

const makeAuth = (
  cli: DevinCliHomeShape,
  overrides: { enabled?: boolean } = {},
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.gen(function* () {
    let changed: boolean | undefined;
    const auth = makeDevinAuth({
      instanceId: ProviderInstanceId.make("devin"),
      settings: settings({
        enabled: overrides.enabled ?? true,
        binaryPath: cli.binaryPath,
      }),
      cwd: cli.directory,
      environment: { XDG_DATA_HOME: cli.xdgDataHome },
      onChanged: (authenticated) => Effect.sync(() => (changed = authenticated)),
    });
    const controller = yield* spawner === undefined
      ? auth
      : auth.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    return {
      controller,
      credFile: cli.credFile,
      bridgeLog: cli.bridgeLog,
      isChanged: () => changed,
    };
  });

const awaitPhase = (
  controller: Pick<ProviderAuthController, "subscribe">,
  phase: ProviderAuthState["phase"],
) =>
  controller.subscribe("owner").pipe(
    Stream.filter((state) => state.phase === phase),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

/** An already-exited fake CLI process for spawns answered in process. */
const exitedCliHandle = (code: number, stderr: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(-1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({
      _tag: "Exited" as const,
      code: ChildProcessSpawner.ExitCode(code),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: stderr === "" ? Stream.empty : Stream.make(new TextEncoder().encode(stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

describe("Devin auth", () => {
  it.layer(
    Layer.mergeAll(
      NodeServices.layer,
      SecureRandom.layerWebCrypto,
      Layer.effect(DevinCliHome, makeCliHome.pipe(Effect.orDie)).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  )((it) => {
    it.effect("advertises only the browser agent method and binds to the Devin data dir", () =>
      Effect.gen(function* () {
        const cli = yield* DevinCliHome;
        yield* resetCliState(cli);
        const path = yield* Path.Path;
        const { controller } = yield* makeAuth(cli);
        expect(controller.credentialBinding).toEqual({
          owner: "provider",
          key: `devin:${path.join(cli.xdgDataHome, "devin")}`,
        });
        yield* controller.refreshMethods ?? Effect.void;
        const state = yield* controller.subscribe("owner").pipe(
          Stream.filter((current) => current.methods !== undefined),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        // No PtyAdapter is provided, so the terminal login method stays hidden.
        expect(state.methods?.map((method) => method.id)).toEqual([DEVIN_ACP_AUTH_METHOD_ID]);
        expect(state.methods?.[0]?.type).toBe("agent");
        expect(state.methods?.some((method) => method.id === DEVIN_LOGIN_METHOD_ID)).toBe(false);
      }),
    );

    it.effect("rejects sign-in while the provider is disabled", () =>
      Effect.gen(function* () {
        const cli = yield* DevinCliHome;
        yield* resetCliState(cli);
        const { controller, isChanged } = yield* makeAuth(cli, { enabled: false });
        yield* controller.start("owner");
        const done = yield* awaitPhase(controller, "failed");
        expect(done.message).toContain("Enable this provider before signing in.");
        expect(isChanged()).toBeUndefined();
      }),
    );

    it.effect("logs out through `devin auth logout` and removes credentials", () =>
      Effect.gen(function* () {
        const cli = yield* DevinCliHome;
        yield* resetCliState(cli);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(cli.credFile, 'token = "stale"\n');
        const calls: Array<string> = [];
        const spawns: Array<{
          readonly command: unknown;
          readonly args: ReadonlyArray<unknown>;
        }> = [];
        // Logout is a one-shot CLI run, so an in-process `ChildProcessSpawner`
        // answers it without a subprocess: same argv and env contract, exit
        // code 0, and the credentials file removed through the XDG data dir
        // the spawn environment carries.
        const logoutSpawner = ChildProcessSpawner.make((command) =>
          Effect.suspend(() => {
            if (command._tag !== "StandardCommand") {
              return Effect.succeed(exitedCliHandle(1, `unexpected piped logout command`));
            }
            const env = command.options.env ?? {};
            spawns.push({ command: command.command, args: [...command.args] });
            const xdgDataHome = env.XDG_DATA_HOME;
            const isLogout =
              command.command === cli.binaryPath &&
              command.args.length === 2 &&
              command.args[0] === "auth" &&
              command.args[1] === "logout" &&
              typeof xdgDataHome === "string";
            if (!isLogout) {
              return Effect.succeed(exitedCliHandle(1, "unexpected devin logout argv"));
            }
            calls.push("cli:auth logout");
            return fs
              .remove(path.join(xdgDataHome, "devin", "credentials.toml"), { force: true })
              .pipe(Effect.orDie, Effect.as(exitedCliHandle(0, "")));
          }),
        );
        const { controller, credFile, isChanged } = yield* makeAuth(cli, {}, logoutSpawner);
        const state = yield* controller.logout(Effect.void);
        expect(state.phase).toBe("idle");
        expect(state.message).toBe("Signed out of Devin.");
        expect(yield* fs.exists(credFile)).toBe(false);
        expect(isChanged()).toBe(false);
        expect(calls).toEqual(["cli:auth logout"]);
        expect(spawns).toEqual([{ command: cli.binaryPath, args: ["auth", "logout"] }]);
      }),
    );
  });

  // The suite's single end-to-end spawn: the real fake binary as `devin acp`.
  it.live("verifies the devin-browser method against the credentials file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cli = yield* makeCliHome;
      const { controller, bridgeLog, credFile, isChanged } = yield* makeAuth(cli);
      yield* controller.start("owner");
      const done = yield* awaitPhase(controller, "succeeded");
      expect(done.message).toBe("Sign-in complete.");
      expect(isChanged()).toBe(true);
      expect(yield* fs.exists(credFile)).toBe(true);
      // initialize → authenticate (agent method) → session/new verification.
      const calls = (yield* fs.readFileString(bridgeLog)).trim().split("\n");
      expect(calls).toEqual(["initialize", "authenticate", "session/new"]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto))),
  );
});
