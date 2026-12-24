// oxlint-disable effecttsgo/node-builtin-import -- the test recomputes the
// expected scriptHash over the served bundle bytes.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WatchWidgetSourceId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as WidgetTranspileService from "./WidgetTranspileService.ts";
import { WatchWidgetSourceError, WatchWidgetSourceErrorReason } from "@t3tools/contracts/watch";

const manifest = { subscriptions: [], actions: [] };

const input = (source: string) => ({ source, manifest });

const UNKNOWN_SOURCE_ID = WatchWidgetSourceId.make(`watch-widget-source:${"0".repeat(64)}`);

const layerTranspiler = (
  transpile: (source: string) => Effect.Effect<string, WidgetTranspileService.WidgetTranspileError>,
) => Layer.succeed(WidgetTranspileService.WidgetSourceTranspiler, { transpile });

const layerDeps = (transpiler: Layer.Layer<WidgetTranspileService.WidgetSourceTranspiler>) =>
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "widget-transpile-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
    transpiler,
    NodeServices.layer,
  );

const layerService = (
  transpiler: Layer.Layer<WidgetTranspileService.WidgetSourceTranspiler>,
  limits?: Parameters<typeof WidgetTranspileService.makeLayer>[0],
) => WidgetTranspileService.makeLayer(limits).pipe(Layer.provide(layerDeps(transpiler)));

/**
 * Like `layerService`, but keeps the shared deps visible to the test body so
 * it can touch the same ServerConfig/artifact directory as the service.
 */
const layerServiceWithDeps = (
  transpiler: Layer.Layer<WidgetTranspileService.WidgetSourceTranspiler>,
  limits?: Parameters<typeof WidgetTranspileService.makeLayer>[0],
) => {
  const deps = layerDeps(transpiler);
  return Layer.mergeAll(WidgetTranspileService.makeLayer(limits).pipe(Layer.provide(deps)), deps);
};

const isSourceError = Schema.is(WatchWidgetSourceError);

const expectSourceError = (
  reason: WatchWidgetSourceErrorReason,
  effect: Effect.Effect<unknown, WatchWidgetSourceError>,
) =>
  effect.pipe(
    Effect.matchEffect({
      onFailure: (error) => {
        assert.isTrue(isSourceError(error));
        if (isSourceError(error)) assert.equal(error.reason, reason);
        return Effect.void;
      },
      onSuccess: () => Effect.die(new Error(`expected a ${reason} WatchWidgetSourceError`)),
    }),
  );

it.effect("transpiles a TSX source into a cached single-file artifact", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const { source } = yield* service.publish(
        input('const App = () => <div className="card">hi</div>;\nT3.render(App);'),
      );
      assert.equal(source.status, "ready");
      assert.isNull(source.failure);
      assert.isNotNull(source.scriptHash);
      assert.isTrue(source.sourceId.startsWith("watch-widget-source:"));

      const { source: fetched, bundle } = yield* service.get({ sourceId: source.sourceId });
      assert.equal(fetched?.status, "ready");
      if (bundle === null) assert.fail("expected the emitted bundle");
      // JSX lowers to the host-provided T3 global, and the artifact is one
      // self-contained IIFE — no require/import left in it.
      assert.include(bundle, "T3.h");
      assert.notInclude(bundle, "require(");
    }),
  ).pipe(Effect.provide(layerService(WidgetTranspileService.layerTranspiler))),
);

it.effect("a bad build is returned as a failed record, not an error", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const { source } = yield* service.publish(input("const broken = ("));
      assert.equal(source.status, "failed");
      assert.isNull(source.scriptHash);
      assert.equal(source.failure?.cause, "transpileFailed");
      assert.isString(source.failure?.detail);

      const { source: fetched, bundle } = yield* service.get({ sourceId: source.sourceId });
      assert.equal(fetched?.failure?.cause, "transpileFailed");
      assert.isNull(bundle);
    }),
  ).pipe(Effect.provide(layerService(WidgetTranspileService.layerTranspiler))),
);

it.effect("a missing transpiler binary records failed and latches", () => {
  let calls = 0;
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const first = yield* service.publish(input("const a = 1;"));
      assert.equal(first.source.status, "failed");
      assert.equal(first.source.failure?.cause, "transpileFailed");
      assert.include(first.source.failure?.detail ?? "", "platform binary");

      // A missing @tsc-rs/* binary cannot appear mid-process, so the second
      // publish fast-fails from the latch without probing the transpiler.
      const second = yield* service.publish(input("const a = 2;"));
      assert.equal(second.source.status, "failed");
      assert.equal(second.source.failure?.cause, "transpileFailed");
      assert.equal(calls, 1);
    }),
  ).pipe(
    Effect.provide(
      layerService(
        Layer.effect(
          WidgetTranspileService.WidgetSourceTranspiler,
          Effect.map(
            WidgetTranspileService.makeTranspile(() => {
              calls += 1;
              return Effect.fail(
                new WidgetTranspileService.WidgetTranspileError({
                  reason: "unavailable",
                  detail: "The tsc-rs platform binary could not run: spawn ENOENT.",
                }),
              );
            }),
            (transpile) => ({ transpile }),
          ),
        ),
      ),
    ),
  );
});

it.effect("rejects a source that imports anything", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const { source } = yield* service.publish(input('import fs from "node:fs";\nT3.render(fs);'));
      assert.equal(source.status, "failed");
      assert.include(source.failure?.detail ?? "", "single self-contained file");
    }),
  ).pipe(Effect.provide(layerService(WidgetTranspileService.layerTranspiler))),
);

it.effect("rejects a non-literal dynamic import instead of shipping it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      // `import(globalThis.X)` lowers to a `require(...)` call under
      // CommonJS output, and the residual-output check then rejects the
      // artifact — the record is failed, not ready-but-broken.
      const { source } = yield* service.publish(
        input("const m = import(globalThis.X);\nT3.render(() => m);"),
      );
      assert.equal(source.status, "failed");
      assert.isNull(source.scriptHash);
      assert.equal(source.failure?.cause, "transpileFailed");
      assert.include(source.failure?.detail ?? "", "import");
    }),
  ).pipe(Effect.provide(layerService(WidgetTranspileService.layerTranspiler))),
);

it.effect("fails the build when import.meta survives the emit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      // `import.meta` is emitted verbatim by transpileModule — a live
      // module specifier in hash-authorized code must not ship.
      const { source } = yield* service.publish(input("const url = import.meta.url;"));
      assert.equal(source.status, "failed");
      assert.include(source.failure?.detail ?? "", "import.meta");
    }),
  ).pipe(Effect.provide(layerService(WidgetTranspileService.layerTranspiler))),
);

it.effect("rejects a source that calls require", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const { source } = yield* service.publish(
        input('const fs = require("node:fs");\nT3.render(fs);'),
      );
      assert.equal(source.status, "failed");
      assert.include(source.failure?.detail ?? "", "single self-contained file");
    }),
  ).pipe(Effect.provide(layerService(WidgetTranspileService.layerTranspiler))),
);

it.effect("identical source and manifest reuse the artifact without retranspiling", () => {
  let calls = 0;
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const first = yield* service.publish(input("const a = 1;"));
      const second = yield* service.publish(input("const a = 1;"));
      assert.equal(first.source.sourceId, second.source.sourceId);
      assert.equal(second.source.status, "ready");

      const other = yield* service.publish(input("const a = 2;"));
      assert.notEqual(other.source.sourceId, first.source.sourceId);
      assert.equal(calls, 2);
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler((source) => {
          calls += 1;
          return Effect.succeed(`/* ${source.length} */ T3.render();`);
        }),
      ),
    ),
  );
});

it.effect("rejects an oversized source before transpiling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      yield* expectSourceError("sourceTooLarge", service.publish(input("a".repeat(64))));
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler(() => Effect.die(new Error("transpile must not run"))),
        { maxSourceBytes: 32 },
      ),
    ),
  ),
);

it.effect("rejects an over-declared bridge manifest", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      yield* expectSourceError(
        "manifestInvalid",
        service.publish({
          source: "const a = 1;",
          manifest: { subscriptions: ["a", "b"], actions: [] },
        }),
      );
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler(() => Effect.succeed("T3.render();")),
        {
          maxBridgeDeclarations: 1,
        },
      ),
    ),
  ),
);

it.effect("a transpile that exceeds the timeout records a failed record", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      // The test clock never advances on its own, so the publish runs on a
      // fiber while the timeout horizon is pushed past it.
      const publishing = yield* service
        .publish(input("const a = 1;"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(100);
      const { source } = yield* Fiber.join(publishing);
      assert.equal(source.status, "failed");
      assert.equal(source.failure?.cause, "transpileFailed");
      assert.include(source.failure?.detail ?? "", "exceeded the 50ms limit");
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler(() => Effect.never),
        { transpileTimeoutMs: 50 },
      ),
    ),
  ),
);

it.effect("caps publishes per window", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      yield* service.publish(input("const a = 1;"));
      yield* service.publish(input("const a = 2;"));
      yield* expectSourceError("publishRateLimited", service.publish(input("const a = 3;")));
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler((source) => Effect.succeed(`/* ${source} */`)),
        {
          maxPublishesPerWindow: 2,
        },
      ),
    ),
  ),
);

it.effect("a failed record is rebuilt on republish", () => {
  let calls = 0;
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const failed = yield* service.publish(input("const a = 1;"));
      assert.equal(failed.source.status, "failed");
      const rebuilt = yield* service.publish(input("const a = 1;"));
      assert.equal(rebuilt.source.sourceId, failed.source.sourceId);
      assert.equal(rebuilt.source.status, "ready");
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler(() => {
          calls += 1;
          return calls === 1
            ? Effect.fail(
                new WidgetTranspileService.WidgetTranspileError({
                  reason: "failed",
                  detail: "synthetic build failure",
                }),
              )
            : Effect.succeed("T3.render();");
        }),
      ),
    ),
  );
});

it.effect("a pruned bundle behind a ready meta is rebuilt on republish", () => {
  let calls = 0;
  return Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const service = yield* WidgetTranspileService.WidgetTranspileService;

      const first = yield* service.publish(input("const a = 1;"));
      assert.equal(first.source.status, "ready");
      yield* fs.remove(
        path.join(serverConfig.widgetArtifactsDir, `${first.source.artifactHash}.js`),
      );

      const second = yield* service.publish(input("const a = 1;"));
      assert.equal(second.source.sourceId, first.source.sourceId);
      assert.equal(second.source.status, "ready");
      assert.equal(calls, 2);

      const { bundle } = yield* service.get({ sourceId: second.source.sourceId });
      assert.isNotNull(bundle);
    }),
  ).pipe(
    Effect.provide(
      layerServiceWithDeps(
        layerTranspiler(() => {
          calls += 1;
          return Effect.succeed("T3.render();");
        }),
      ),
    ),
  );
});

it.effect("unknown sources get and subscribe as null", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const { source, bundle } = yield* service.get({ sourceId: UNKNOWN_SOURCE_ID });
      assert.isNull(source);
      assert.isNull(bundle);
      const first = yield* service
        .subscribe({ sourceId: UNKNOWN_SOURCE_ID })
        .pipe(Stream.take(1), Stream.runCollect);
      assert.deepEqual([...first], [null]);
    }),
  ).pipe(Effect.provide(layerService(layerTranspiler(() => Effect.succeed("T3.render();"))))),
);

it.effect("rejects a sourceId that escapes the artifact directory", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const traversalId = WatchWidgetSourceId.make("watch-widget-source:../../escape");
      const { source, bundle } = yield* service.get({ sourceId: traversalId });
      assert.isNull(source);
      assert.isNull(bundle);
      const first = yield* service
        .subscribe({ sourceId: traversalId })
        .pipe(Stream.take(1), Stream.runCollect);
      assert.deepEqual([...first], [null]);
    }),
  ).pipe(Effect.provide(layerService(layerTranspiler(() => Effect.succeed("T3.render();"))))),
);

it.effect("ignores a planted meta whose artifactHash names a path", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const service = yield* WidgetTranspileService.WidgetTranspileService;

      const artifactHash = "a".repeat(64);
      const sourceId = WatchWidgetSourceId.make(`watch-widget-source:${artifactHash}`);
      yield* fs.writeFileString(
        path.join(serverConfig.widgetArtifactsDir, `${artifactHash}.json`),
        JSON.stringify({
          sourceId,
          source: "T3.render();",
          manifest,
          // Would resolve outside the artifact directory if the decoded
          // record were trusted as a filename.
          artifactHash: "../../escape",
          scriptHash: null,
          status: "ready",
          failure: null,
        }),
      );

      const { source, bundle } = yield* service.get({ sourceId });
      assert.isNull(source);
      assert.isNull(bundle);
    }),
  ).pipe(
    Effect.provide(layerServiceWithDeps(layerTranspiler(() => Effect.succeed("T3.render();")))),
  ),
);

it.effect("subscribe emits the current record, then the republished one", () => {
  let calls = 0;
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const failed = yield* service.publish(input("const a = 1;"));

      const collected = yield* service
        .subscribe({ sourceId: failed.source.sourceId })
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      const rebuilt = yield* service.publish(input("const a = 1;"));
      assert.equal(rebuilt.source.status, "ready");

      const chunk = yield* Fiber.join(collected);
      assert.deepEqual(
        [...chunk].map((record) => record?.status ?? null),
        ["failed", "ready"],
      );
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler(() => {
          calls += 1;
          return calls === 1
            ? Effect.fail(
                new WidgetTranspileService.WidgetTranspileError({
                  reason: "failed",
                  detail: "synthetic build failure",
                }),
              )
            : Effect.succeed("T3.render();");
        }),
      ),
    ),
  );
});

it.effect("trusted publishes bypass the per-window cap without consuming it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      // Three trusted publishes under a two-per-window cap — and none of
      // them spends the agent-facing budget.
      yield* service.publishTrusted(input("const a = 1;"));
      yield* service.publishTrusted(input("const a = 2;"));
      yield* service.publishTrusted(input("const a = 3;"));
      yield* service.publish(input("const a = 4;"));
      yield* service.publish(input("const a = 5;"));
      yield* expectSourceError("publishRateLimited", service.publish(input("const a = 6;")));
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler((source) => Effect.succeed(`/* ${source} */`)),
        { maxPublishesPerWindow: 2 },
      ),
    ),
  ),
);

it.effect("remove deletes the artifact files and emits a tombstone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const service = yield* WidgetTranspileService.WidgetTranspileService;

      const { source } = yield* service.publish(input("const a = 1;"));
      const collected = yield* service
        .subscribe({ sourceId: source.sourceId })
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      yield* service.remove({ sourceId: source.sourceId });

      const chunk = yield* Fiber.join(collected);
      assert.deepEqual(
        [...chunk].map((record) => record?.status ?? null),
        ["ready", null],
      );

      const { source: gone, bundle } = yield* service.get({ sourceId: source.sourceId });
      assert.isNull(gone);
      assert.isNull(bundle);
      const artifactFile = path.join(serverConfig.widgetArtifactsDir, `${source.artifactHash}.js`);
      const metaFile = path.join(serverConfig.widgetArtifactsDir, `${source.artifactHash}.json`);
      assert.isFalse(yield* fs.exists(artifactFile));
      assert.isFalse(yield* fs.exists(metaFile));

      // A second removal is a no-op, not an error.
      yield* service.remove({ sourceId: source.sourceId });
    }),
  ).pipe(
    Effect.provide(layerServiceWithDeps(layerTranspiler(() => Effect.succeed("T3.render();")))),
  ),
);

/**
 * A minimal `WidgetTscRsClient` stand-in for `makeBuild`: only
 * `transpileModule` and `formatDiagnostics` are exercised by the
 * transpiler.
 */
const fakeTscRsClient = (options: {
  readonly transpileModule: (
    input: string,
    options: {
      readonly fileName: string;
      readonly reportDiagnostics: boolean;
      readonly compilerOptions: unknown;
    },
  ) => Promise<{
    readonly outputText: string;
    readonly diagnostics?: ReadonlyArray<{ readonly text?: string }>;
  }>;
  readonly formatDiagnostics?: (diagnostics: ReadonlyArray<{ readonly text?: string }>) => string;
}) =>
  ({
    transpileModule: options.transpileModule,
    formatDiagnostics:
      options.formatDiagnostics ??
      ((diagnostics) => diagnostics.map((diagnostic) => diagnostic.text ?? "").join("\n")),
  }) as unknown as WidgetTranspileService.WidgetTscRsClient;

/**
 * A minimal `TscRsModule` stand-in for `makeTranspilerLayer`: `API` is the
 * lazily-spawned compiler client, `formatDiagnostics` its host-bound
 * renderer. `onConstruct`/`close` let a test watch the client lifecycle.
 */
const fakeTscRsModule = (options: {
  readonly onConstruct?: () => void;
  readonly transpileModule: (
    input: string,
    options: {
      readonly fileName: string;
      readonly reportDiagnostics: boolean;
      readonly compilerOptions: unknown;
    },
  ) => Promise<{
    readonly outputText: string;
    readonly diagnostics?: ReadonlyArray<{ readonly text?: string }>;
  }>;
  readonly close?: () => Promise<void>;
}) =>
  ({
    API: class {
      constructor() {
        options.onConstruct?.();
      }
      transpileModule = options.transpileModule;
      close = options.close ?? (() => Promise.resolve());
    },
    formatDiagnostics: (diagnostics: ReadonlyArray<{ text?: string }>) =>
      diagnostics.map((diagnostic) => diagnostic.text ?? "").join("\n"),
  }) as unknown as WidgetTranspileService.TscRsModule;

it.effect("the shared compiler client is reused across publishes and closed at scope end", () => {
  let constructions = 0;
  let transpiles = 0;
  let closes = 0;
  const module = fakeTscRsModule({
    onConstruct: () => {
      constructions += 1;
    },
    transpileModule: () => {
      transpiles += 1;
      return Promise.resolve({ outputText: "T3.render();" });
    },
    close: () => {
      closes += 1;
      return Promise.resolve();
    },
  });
  return Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const service = yield* WidgetTranspileService.WidgetTranspileService;
        yield* service.publish(input("const a = 1;"));
        yield* service.publish(input("const a = 2;"));
        assert.equal(transpiles, 2);
        // Both publishes rode one lazily-spawned compiler server.
        assert.equal(constructions, 1);
      }),
    ).pipe(
      Effect.provide(
        layerService(
          WidgetTranspileService.makeTranspilerLayer(Effect.succeed(module), wasmUnavailable),
        ),
      ),
    );
    // Layer teardown closed the shared server exactly once.
    assert.equal(closes, 1);
  });
});

it.effect("a timed-out transpile fails the record but leaves the shared client usable", () => {
  let calls = 0;
  const client = fakeTscRsClient({
    transpileModule: () => {
      calls += 1;
      return calls === 1
        ? new Promise<never>(() => {})
        : Promise.resolve({ outputText: "T3.render();" });
    },
  });
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      // The test clock never advances on its own: the publish runs on a
      // fiber while the timeout horizon is pushed past it.
      const publishing = yield* service
        .publish(input("const a = 1;"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(100);
      const { source } = yield* Fiber.join(publishing);
      assert.equal(source.status, "failed");
      assert.include(source.failure?.detail ?? "", "exceeded the 50ms limit");
      // There is no per-request cancel — the timed-out call keeps running
      // inside the shared server — but the client itself stays usable.
      const second = yield* service.publish(input("const a = 2;"));
      assert.equal(second.source.status, "ready");
      assert.equal(calls, 2);
    }),
  ).pipe(
    Effect.provide(
      layerService(layerTranspiler(WidgetTranspileService.makeBuild(client)), {
        transpileTimeoutMs: 50,
      }),
    ),
  );
});

it.effect("a transient tsc-rs error records failed and does not latch", () => {
  let builds = 0;
  const client = fakeTscRsClient({
    transpileModule: () => {
      builds += 1;
      return builds === 1
        ? Promise.reject(new Error("The server was stopped"))
        : Promise.resolve({ outputText: "T3.render();" });
    },
  });
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const first = yield* service.publish(input("const a = 1;"));
      assert.equal(first.source.status, "failed");
      assert.equal(first.source.failure?.cause, "transpileFailed");
      // A wedged compiler server is not a missing binary — the detail must
      // say so and the next publish must retry the transpiler instead of
      // fast-failing from the latch.
      assert.include(first.source.failure?.detail ?? "", "unexpectedly");
      const second = yield* service.publish(input("const a = 2;"));
      assert.equal(second.source.status, "ready");
      assert.equal(builds, 2);
    }),
  ).pipe(
    Effect.provide(
      layerService(
        Layer.effect(
          WidgetTranspileService.WidgetSourceTranspiler,
          Effect.map(
            WidgetTranspileService.makeTranspile(WidgetTranspileService.makeBuild(client)),
            (transpile) => ({
              transpile,
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("a missing platform binary still latches unavailable", () => {
  let transpiles = 0;
  const client = fakeTscRsClient({
    transpileModule: () => {
      transpiles += 1;
      return Promise.reject(new Error("spawn /app/node_modules/@tsc-rs/linux-x64/lib/tsc ENOENT"));
    },
  });
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const first = yield* service.publish(input("const a = 1;"));
      assert.equal(first.source.status, "failed");
      assert.include(first.source.failure?.detail ?? "", "platform binary");
      const second = yield* service.publish(input("const a = 2;"));
      assert.equal(second.source.status, "failed");
      // The latch fast-fails the second publish without re-probing tsc-rs.
      assert.equal(transpiles, 1);
    }),
  ).pipe(
    Effect.provide(
      layerService(
        Layer.effect(
          WidgetTranspileService.WidgetSourceTranspiler,
          Effect.map(
            WidgetTranspileService.makeTranspile(WidgetTranspileService.makeBuild(client)),
            (transpile) => ({
              transpile,
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("a ready cache hit does not spend the publish budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      yield* service.publish(input("const a = 1;"));
      // Republishing the cached {source, manifest} returns the artifact
      // without consuming the one-per-window admission slot.
      const hit = yield* service.publish(input("const a = 1;"));
      assert.equal(hit.source.status, "ready");
      yield* expectSourceError("publishRateLimited", service.publish(input("const a = 2;")));
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler((source) => Effect.succeed(`/* ${source} */`)),
        { maxPublishesPerWindow: 1 },
      ),
    ),
  ),
);

it.effect("evicts the oldest artifact pairs past the count cap", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const service = yield* WidgetTranspileService.WidgetTranspileService;

      const dir = serverConfig.widgetArtifactsDir;
      const stamp = (artifactHash: string, ms: number) =>
        Effect.all(
          [
            fs.utimes(path.join(dir, `${artifactHash}.js`), ms, ms),
            fs.utimes(path.join(dir, `${artifactHash}.json`), ms, ms),
          ],
          { discard: true },
        );

      const first = yield* service.publish(input("const a = 1;"));
      yield* stamp(first.source.artifactHash, 1_000);
      const second = yield* service.publish(input("const b = 2;"));
      yield* stamp(second.source.artifactHash, 2_000);
      const third = yield* service.publish(input("const c = 3;"));
      yield* stamp(third.source.artifactHash, 3_000);
      // Crossing the two-pair cap evicts the oldest pairs — both of them.
      const fourth = yield* service.publish(input("const d = 4;"));

      for (const hash of [first, second].map(({ source }) => source.artifactHash)) {
        assert.isFalse(yield* fs.exists(path.join(dir, `${hash}.js`)));
        assert.isFalse(yield* fs.exists(path.join(dir, `${hash}.json`)));
      }
      for (const hash of [third, fourth].map(({ source }) => source.artifactHash)) {
        assert.isTrue(yield* fs.exists(path.join(dir, `${hash}.js`)));
        assert.isTrue(yield* fs.exists(path.join(dir, `${hash}.json`)));
      }

      // Eviction drops the cached record too: `get` reports the same
      // missing-source state an explicit `remove` would.
      const { source, bundle } = yield* service.get({ sourceId: first.source.sourceId });
      assert.isNull(source);
      assert.isNull(bundle);
    }),
  ).pipe(
    Effect.provide(
      layerServiceWithDeps(
        layerTranspiler(() => Effect.succeed("T3.render();")),
        {
          maxArtifacts: 2,
        },
      ),
    ),
  ),
);

it.effect("evicts the oldest artifact pair past the byte cap", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const service = yield* WidgetTranspileService.WidgetTranspileService;

      const first = yield* service.publish(input("const a = 1;"));
      // A one-byte budget is below a single pair, but the pair just written
      // is never evicted by the publish that created it — the next publish
      // is what pushes the oldest out.
      const second = yield* service.publish(input("const b = 2;"));

      const dir = serverConfig.widgetArtifactsDir;
      assert.isFalse(yield* fs.exists(path.join(dir, `${first.source.artifactHash}.js`)));
      assert.isFalse(yield* fs.exists(path.join(dir, `${first.source.artifactHash}.json`)));
      const { source, bundle } = yield* service.get({ sourceId: second.source.sourceId });
      assert.equal(source?.status, "ready");
      assert.isNotNull(bundle);
    }),
  ).pipe(
    Effect.provide(
      layerServiceWithDeps(
        layerTranspiler(() => Effect.succeed("T3.render();")),
        {
          maxArtifactBytes: 1,
        },
      ),
    ),
  ),
);

it.effect("escapes </script> in the artifact and hashes the escaped bytes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const { source } = yield* service.publish(input("const html = '</script>';"));
      assert.equal(source.status, "ready");

      const { bundle } = yield* service.get({ sourceId: source.sourceId });
      if (bundle === null) assert.fail("expected the emitted bundle");
      assert.notInclude(bundle, "</script");
      assert.include(bundle, "<\\/script");
      // The CSP hash covers the escaped bytes exactly as served.
      assert.equal(
        source.scriptHash,
        NodeCrypto.createHash("sha256").update(bundle, "utf8").digest("base64"),
      );
      // `\/` is the same character as `/` to the parser — the artifact
      // still parses as a self-contained function body.
      assert.doesNotThrow(() => new Function(bundle));
    }),
  ).pipe(
    Effect.provide(
      layerService(
        layerTranspiler(() => Effect.succeed('var html = "</script>";\nT3.render(() => html);')),
      ),
    ),
  ),
);

// ── Backend selection ────────────────────────────────────────────────────

/**
 * The real vendored wasm compiler wrapped as a `WidgetTscRsClient` —
 * layer init's preferred backend.
 */
const realWasmClient = Effect.map(
  WidgetTranspileService.loadTsRustWasm,
  WidgetTranspileService.makeWasmClient,
);

const wasmUnavailable = Effect.fail(
  new WidgetTranspileService.WidgetTranspileError({
    reason: "unavailable",
    detail: "The vendored ts-rust wasm module could not be loaded: ENOENT.",
  }),
);

const unavailableNativeModule = Effect.fail(
  new WidgetTranspileService.WidgetTranspileError({
    reason: "unavailable",
    detail: "The tsc-rs package could not be loaded: Cannot find module 'tsc-rs'.",
  }),
);

it.effect("the wasm backend produces the same artifact shape without touching native", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      // The native module load fails if it ever runs — a ready artifact
      // proves the publish went through the vendored wasm backend.
      const { source } = yield* service.publish(
        input('const App = () => <div className="card">hi</div>;\nT3.render(App);'),
      );
      assert.equal(source.status, "ready");

      const { bundle } = yield* service.get({ sourceId: source.sourceId });
      if (bundle === null) assert.fail("expected the emitted bundle");
      assert.include(bundle, "T3.h");
      assert.notInclude(bundle, "require(");
      assert.isTrue(bundle.startsWith("(async () => {"));
      assert.equal(
        source.scriptHash,
        NodeCrypto.createHash("sha256").update(bundle, "utf8").digest("base64"),
      );
    }),
  ).pipe(
    Effect.provide(
      layerService(
        WidgetTranspileService.makeTranspilerLayer(unavailableNativeModule, realWasmClient),
      ),
    ),
  ),
);

it.effect("a missing wasm module falls back to the native tsc-rs client", () => {
  let transpiles = 0;
  const module = fakeTscRsModule({
    transpileModule: () => {
      transpiles += 1;
      return Promise.resolve({ outputText: "T3.render();" });
    },
  });
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const { source } = yield* service.publish(input("const a = 1;"));
      assert.equal(source.status, "ready");
      assert.equal(transpiles, 1);
    }),
  ).pipe(
    Effect.provide(
      layerService(
        WidgetTranspileService.makeTranspilerLayer(Effect.succeed(module), wasmUnavailable),
      ),
    ),
  );
});

it.effect("unavailable latches only when both backends fail", () => {
  let nativeLoads = 0;
  const nativeModule = Effect.suspend(() => {
    nativeLoads += 1;
    return unavailableNativeModule;
  });
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const first = yield* service.publish(input("const a = 1;"));
      assert.equal(first.source.status, "failed");
      assert.include(first.source.failure?.detail ?? "", "could not be loaded");

      // The second publish fast-fails from the native latch — the wasm
      // probe and the tsc-rs require ran once each, at init/first build.
      const second = yield* service.publish(input("const a = 2;"));
      assert.equal(second.source.status, "failed");
      assert.equal(nativeLoads, 1);
    }),
  ).pipe(
    Effect.provide(
      layerService(WidgetTranspileService.makeTranspilerLayer(nativeModule, wasmUnavailable)),
    ),
  );
});

it.effect("the wasm backend reports a bad build through the same failed record", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* WidgetTranspileService.WidgetTranspileService;
      const { source } = yield* service.publish(input("const broken = ("));
      assert.equal(source.status, "failed");
      assert.equal(source.failure?.cause, "transpileFailed");
      // Diagnostics render in the same file(line,char): error TSxxxx
      // shape the native formatter produces.
      assert.include(source.failure?.detail ?? "", "TS1109");
    }),
  ).pipe(
    Effect.provide(
      layerService(
        WidgetTranspileService.makeTranspilerLayer(unavailableNativeModule, realWasmClient),
      ),
    ),
  ),
);
