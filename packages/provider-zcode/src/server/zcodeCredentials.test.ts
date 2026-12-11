import { describe, expect, it } from "@effect/vitest";
// oxlint-disable effecttsgo/node-builtin-import -- the test fixtures build the
// CLI's encrypted value shapes with raw AES-GCM, mirroring the cipher under test.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as FileSystem from "effect/FileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import {
  makeZcodeCredentialCipher,
  readZcodeCredentialStore,
  resolveZcodeRequestApiKey,
} from "./zcodeCredentials.ts";

const sha256 = (value: string | Buffer): Buffer =>
  NodeCrypto.createHash("sha256").update(value).digest();

const encryptAesGcm = (plaintext: string, key: Buffer): string => {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  return [
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
};

const v1Value = (plaintext: string, key: Buffer): string =>
  `enc:v1:${encryptAesGcm(plaintext, key)}`;

const v2EnvValue = (plaintext: string, key: Buffer): string =>
  `enc:v2:env:${sha256(key).toString("hex").slice(0, 24)}:${encryptAesGcm(plaintext, key)}`;

describe("zcode credential cipher", () => {
  const legacyKey = sha256("legacy-secret");
  const v2EnvKey = sha256("managed-secret");
  const cipher = makeZcodeCredentialCipher({ legacyKeys: [legacyKey], v2EnvKey });

  it("decrypts enc:v1: values with the matching legacy key", () => {
    expect(cipher.decrypt(v1Value("plan-key", legacyKey))).toBe("plan-key");
  });

  it("fails closed on enc:v1: values no legacy key opens", () => {
    expect(cipher.decrypt(v1Value("plan-key", sha256("other-secret")))).toBeUndefined();
  });

  it("decrypts enc:v2:env: values with the managed-secret key", () => {
    expect(cipher.decrypt(v2EnvValue("plan-key", v2EnvKey))).toBe("plan-key");
  });

  it("fails closed when the enc:v2:env: fingerprint names another key", () => {
    expect(cipher.decrypt(v2EnvValue("plan-key", sha256("other-managed-secret")))).toBeUndefined();
  });

  it("fails closed on enc:v2:env: values when no managed secret resolved", () => {
    const keyless = makeZcodeCredentialCipher({ legacyKeys: [legacyKey], v2EnvKey: undefined });
    expect(keyless.decrypt(v2EnvValue("plan-key", v2EnvKey))).toBeUndefined();
  });

  it("fails closed on enc:v2:os: values bound to the OS keyring", () => {
    const value = `enc:v2:os:${sha256(v2EnvKey).toString("hex").slice(0, 24)}:${encryptAesGcm("plan-key", v2EnvKey)}`;
    expect(cipher.decrypt(value)).toBeUndefined();
  });

  it("fails closed on unknown enc: markers instead of passing ciphertext through", () => {
    expect(cipher.decrypt("enc:v3:env:abc:payload")).toBeUndefined();
    expect(cipher.decrypt("enc:")).toBeUndefined();
  });

  it("passes plaintext values through unchanged", () => {
    expect(cipher.decrypt("raw-value")).toBe("raw-value");
  });

  it("rejects malformed encrypted payloads and v2 headers", () => {
    const fingerprint = sha256(v2EnvKey).toString("hex").slice(0, 24);
    const payload = encryptAesGcm("plan-key", v2EnvKey);
    expect(cipher.decrypt(`enc:v2:env:${fingerprint}:only-two.segments`)).toBeUndefined();
    expect(cipher.decrypt(`enc:v2:env::${payload}`)).toBeUndefined();
    expect(cipher.decrypt(`enc:v2:env:ZZZZZZZZZZZZZZZZZZZZZZZZ:${payload}`)).toBeUndefined();
    expect(cipher.decrypt(`enc:v2:sub:${fingerprint}:${payload}`)).toBeUndefined();
  });
});

describe("readZcodeCredentialStore", () => {
  const managedSecret = "0123456789abcdef0123456789abcdef0123456789";
  const v2Key = sha256(managedSecret);
  const apiKeyName =
    "account-provider:coding-plan:account:zai-individual-coding-plan:account:u:api-key";

  const withZcodeHome = (
    build: (
      home: string,
    ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>,
    environment: NodeJS.ProcessEnv = {},
  ): Effect.Effect<ReadonlyMap<string, string>, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const temp = yield* fileSystem.makeTempDirectory();
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* build(temp);
          return yield* readZcodeCredentialStore({ ...environment, ZCODE_HOME: temp });
        }),
        fileSystem.remove(temp, { recursive: true }).pipe(Effect.ignore, Effect.orDie),
      );
    }).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)));

  it.effect("decrypts v2:env: entries via the untrimmed credential-secret file", () =>
    withZcodeHome((home) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = path.join(home, "v2");
        yield* fileSystem.makeDirectory(dir);
        // The secret file's bytes feed sha256 verbatim — trailing newline included.
        const fileKey = sha256(`${managedSecret}\n`);
        yield* fileSystem.writeFileString(
          path.join(dir, "credentials.json"),
          JSON.stringify({
            [apiKeyName]: v2EnvValue("real-api-key", fileKey),
            "oauth:active_provider": v2EnvValue("zai", fileKey),
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(dir, "credential-secret"),
          `${managedSecret}\n`,
          {
            mode: 0o600,
          },
        );
      }),
    ).pipe(
      Effect.map((store) => {
        expect(store.get("oauth:active_provider")).toBe("zai");
        expect(resolveZcodeRequestApiKey(store, "account:zai-individual-coding-plan")).toBe(
          "real-api-key",
        );
      }),
    ),
  );

  it.effect("drops v2:env: entries when the secret file is group/world readable", () =>
    withZcodeHome((home) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = path.join(home, "v2");
        yield* fileSystem.makeDirectory(dir);
        yield* fileSystem.writeFileString(
          path.join(dir, "credentials.json"),
          JSON.stringify({ "oauth:active_provider": v2EnvValue("zai", v2Key) }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "credential-secret"), managedSecret, {
          mode: 0o644,
        });
      }),
    ).pipe(
      Effect.map((store) => {
        expect(store.size).toBe(0);
      }),
    ),
  );

  it.effect("still decrypts enc:v1: entries via the ZCODE_CREDENTIAL_SECRET env var", () =>
    withZcodeHome(
      (home) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = path.join(home, "v2");
          yield* fileSystem.makeDirectory(dir);
          yield* fileSystem.writeFileString(
            path.join(dir, "credentials.json"),
            JSON.stringify({ stored: v1Value("value", sha256("legacy-env-secret")) }),
          );
        }),
      { ZCODE_CREDENTIAL_SECRET: "legacy-env-secret" },
    ).pipe(
      Effect.map((store) => {
        expect(store.get("stored")).toBe("value");
      }),
    ),
  );
});
