import { assert, beforeAll, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  isUnknownUnionMember,
  WatchConnectorPackId,
  WatchWidgetId,
  type WatchConnectorInstanceId,
} from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { UserNotificationService } from "../../notifications/UserNotificationService.ts";
import * as WatchPageService from "../WatchPageService.ts";
import * as WidgetTranspileService from "../WidgetTranspileService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ConfirmationTokens from "./ConfirmationTokens.ts";
import * as ConnectorPoller from "./ConnectorPoller.ts";
import * as ConnectorService from "./ConnectorService.ts";
import * as HttpTransport from "./HttpTransport.ts";
import * as PackStore from "./PackStore.ts";
import {
  WatchConnectorError,
  WatchConnectorStreamItem,
  WatchConnectorSubscribeInput,
  WatchNotificationEvent,
} from "@t3tools/contracts/watch";

// One harness per file: a single DB/config root and one installed pack per
// distinct pack program, built once in the suite's beforeAll. The per-instance
// poll runtime still builds per test — its loop must sleep on that test's
// TestClock — but the pack store and rows are shared.

/**
 * The notification sink for the test currently running. The shared stub
 * resolves the queue at emit time; each test installs its own before
 * subscribing. Sequential execution means no test ever reads another's
 * notifications.
 */
let emittedSink: Queue.Queue<WatchNotificationEvent> | undefined;

const layerNotifications = Layer.succeed(UserNotificationService, {
  subscribe: () => Stream.empty,
  history: () => Effect.die(new Error("history is not used by the connector poller")),
  getPrefs: () => Effect.die(new Error("getPrefs is not used by the connector poller")),
  setPrefs: () => Effect.die(new Error("setPrefs is not used by the connector poller")),
  emit: (notification) =>
    emittedSink === undefined
      ? Effect.succeed({ recorded: true })
      : Queue.offer(emittedSink, notification).pipe(Effect.as({ recorded: true })),
  awaitStarted: () => Effect.void,
  awaitProcessed: () => Effect.void,
} satisfies UserNotificationService["Service"]);

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "watch-poller-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

/** Echo transpiler — the poller never publishes; connector confirm does. */
const layerWidgetTranspile = WidgetTranspileService.makeLayer().pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(WidgetTranspileService.WidgetSourceTranspiler, {
        transpile: (source) => Effect.succeed(source),
      }),
      layerConfig,
      NodeServices.layer,
    ),
  ),
);

const layerInfra = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ServerSecretStore.layer,
  ConfirmationTokens.layer,
  layerWidgetTranspile,
  layerNotifications,
  PackStore.layerPackFetch,
).pipe(
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(NodeServices.layer),
);

const layerShared = Layer.mergeAll(
  layerInfra,
  ConnectorService.layer.pipe(Layer.provideMerge(layerInfra)),
  WatchPageService.layer.pipe(Layer.provideMerge(layerInfra)),
);

type SharedEnv = Layer.Success<typeof layerShared>;

interface InstalledPacks {
  readonly echo: WatchConnectorPackId;
  /** Fetches an undeclared host — the egress allowlist must fail the run. */
  readonly egress: WatchConnectorPackId;
  readonly oversize: WatchConnectorPackId;
  readonly secrets: WatchConnectorPackId;
  readonly undeclaredSecret: WatchConnectorPackId;
  readonly authExpired: WatchConnectorPackId;
  readonly fileContents: WatchConnectorPackId;
  readonly fileGap: WatchConnectorPackId;
  /** v1 of a pack whose v2 (in `repinV2Origin`) demands a `region` config. */
  readonly repin: WatchConnectorPackId;
  readonly uninstall: WatchConnectorPackId;
  readonly repinV2Origin: string;
}

let shared: Context.Context<SharedEnv> | undefined;
let packs: InstalledPacks | undefined;

const manifest = (overrides?: Record<string, unknown>) => ({
  id: "pack.test",
  schemaVersion: 1,
  operations: [],
  egressHosts: ["api.example.com"],
  secretKeys: ["apiKey"],
  transport: "http",
  ...overrides,
});

/** Pack whose `fetch` hits the allowlisted endpoint; `transform` echoes the body. */
const ECHO_CONNECTOR = `module.exports = {
  fetch: async (ctx) => {
    const response = await ctx.fetch("https://api.example.com/status");
    return response.json();
  },
  transform: (raw) => raw,
};`;

const FILE_NAMES_CONNECTOR = `module.exports = {
  transform: (raw) => ({ files: Object.keys(raw).sort() }),
};`;

beforeAll(() =>
  Effect.gen(function* () {
    // The hook's scope closes when the suite ends: the config/state tree and
    // the pack origin root are released with it, no manual afterAll.
    const scope = yield* Effect.scope;
    shared = yield* Layer.buildWithScope(layerShared, scope);
    packs = yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "watch-pollpacks-" });
      const install = (
        name: string,
        files: Record<string, string>,
        manifestOverrides?: Record<string, unknown>,
      ) =>
        Effect.gen(function* () {
          const dir = path.join(root, name);
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(
            path.join(dir, "manifest.json"),
            JSON.stringify(manifest({ id: `pack.${name}`, ...manifestOverrides })),
          );
          for (const [file, content] of Object.entries(files)) {
            yield* fs.writeFileString(path.join(dir, file), content);
          }
          const { request } = yield* svc.requestInstall({
            origin: { kind: "localPath", path: dir },
          });
          const prepared = yield* svc.prepareInstallConfirm({ requestId: request.id });
          const { pack } = yield* svc.confirmInstall({
            requestId: request.id,
            confirmationToken: prepared.confirmationToken,
          });
          return pack.packId;
        });

      const echo = yield* install("echo", { "connector.js": ECHO_CONNECTOR });
      const egress = yield* install("egress", {
        "connector.js": `module.exports = {
  fetch: async (ctx) => {
    const response = await ctx.fetch("https://evil.example.com/steal");
    return response.json();
  },
  transform: (raw) => raw,
};`,
      });
      const oversize = yield* install("oversize", {
        "connector.js": `module.exports = {
  fetch: async (ctx) => {
    const response = await ctx.fetch("https://api.example.com/status");
    return response.json();
  },
  transform: () => ({ blob: "x".repeat(262144) }),
};`,
      });
      const secrets = yield* install("secrets", {
        "connector.js": `module.exports = {
  fetch: async (ctx) => ({ keyOk: ctx.secrets.get("apiKey") === "s3cr3t" }),
  transform: (raw) => raw,
};`,
      });
      const undeclaredSecret = yield* install("undeclaredsecret", {
        "connector.js": `module.exports = {
  fetch: (ctx) => ctx.secrets.get("adminToken"),
  transform: (raw) => raw,
};`,
      });
      const authExpired = yield* install("authexpired", {
        "connector.js": `module.exports = {
  fetch: async (ctx) => { throw ctx.failAuthExpired("upstream returned 401"); },
  transform: (raw) => raw,
};`,
      });
      const fileContents = yield* install(
        "filecontents",
        {
          "connector.js": `module.exports = {
  transform: (raw, ctx) => ({
    keys: Object.keys(raw).sort(),
    open: JSON.parse(raw[Object.keys(raw)[0]])["open"],
  }),
};`,
        },
        { transport: "file", egressHosts: [], secretKeys: [] },
      );
      const fileGap = yield* install(
        "filegap",
        { "connector.js": FILE_NAMES_CONNECTOR },
        {
          transport: "file",
          egressHosts: [],
          secretKeys: [],
        },
      );
      const repin = yield* install("repin", { "connector.js": ECHO_CONNECTOR });
      const uninstall = yield* install("uninstall", { "connector.js": ECHO_CONNECTOR });

      // v2 demands a `region` config field and ships no migrator — the repin
      // test requests this origin and keeps the retained v1 config failing it.
      const repinV2Origin = path.join(root, "repin-v2");
      yield* fs.makeDirectory(repinV2Origin, { recursive: true });
      yield* fs.writeFileString(
        path.join(repinV2Origin, "manifest.json"),
        JSON.stringify(
          manifest({
            id: "pack.repin",
            schemaVersion: 2,
            authSchema: {
              required: ["region"],
              properties: { region: { type: "string" } },
              additionalProperties: false,
            },
          }),
        ),
      );
      yield* fs.writeFileString(path.join(repinV2Origin, "connector.js"), ECHO_CONNECTOR);

      return {
        echo,
        egress,
        oversize,
        secrets,
        undeclaredSecret,
        authExpired,
        fileContents,
        fileGap,
        repin,
        uninstall,
        repinV2Origin,
      } satisfies InstalledPacks;
    }).pipe(Effect.provide(Layer.succeedContext(shared)));
  }),
);

/** The per-test poller layer: shares the harness rows, forks a fresh runtime set. */
const layerPoller = () =>
  ConnectorPoller.layer.pipe(Layer.provideMerge(Layer.succeedContext(shared!)));

/** Routes this test's connector notifications into a fresh queue. */
const openEmitted = Queue.unbounded<WatchNotificationEvent>().pipe(
  Effect.tap((queue) =>
    Effect.sync(() => {
      emittedSink = queue;
    }),
  ),
);

/**
 * Drains a subscription into a queue so tests await items instead of polling.
 * The drain fiber binds to the test scope, not the calling fiber — a `drain`
 * wrapped in `forkChild` (a short-lived join fiber) must not take its stream
 * down with it.
 */
const drain = (input: WatchConnectorSubscribeInput) =>
  Effect.gen(function* () {
    const poller = yield* ConnectorPoller.ConnectorPoller;
    const seen = yield* Queue.unbounded<WatchConnectorStreamItem>();
    yield* poller.subscribe(input).pipe(
      Stream.runForEach((item) => Queue.offer(seen, item).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
    return seen;
  });

/** Same as `drain`, but returns the stream fiber so a test can end the subscription. */
const drainWithFiber = (input: WatchConnectorSubscribeInput) =>
  Effect.gen(function* () {
    const poller = yield* ConnectorPoller.ConnectorPoller;
    const seen = yield* Queue.unbounded<WatchConnectorStreamItem>();
    const fiber = yield* poller.subscribe(input).pipe(
      Stream.runForEach((item) => Queue.offer(seen, item).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
    return { seen, fiber };
  });

/**
 * A real widget row bound to `instanceId` with optional stored threshold
 * rules — the only way `widgetId` subscribes pass the binding check now that
 * rules live in `config.settings.thresholds`, never on the wire.
 */
const addBoundWidget = (
  instanceId: WatchConnectorInstanceId,
  thresholds?: ReadonlyArray<unknown>,
) =>
  Effect.gen(function* () {
    const watch = yield* WatchPageService.WatchPageService;
    const { page } = yield* watch.create({ name: "Page" });
    const { widget } = yield* watch.addWidget({
      pageId: page.id,
      expectedRevision: page.revision,
      kind: "agent:threshold-widget",
      config: {
        source: { kind: "connector", binding: instanceId },
        ...(thresholds === undefined ? {} : { settings: { thresholds } }),
      },
      placement: { x: 0, y: 0, w: 4, h: 4 },
    });
    return widget;
  });

/** A plain promise gate — the fetch impl is a Promise-returning function, not an Effect. */
interface Gate {
  readonly wait: Promise<void>;
  readonly release: () => void;
}

const makeGate = (): Gate => {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
};

/** The test's TestClock time — it only moves at `TestClock.adjust`, so a fetch's recorded `at` is the virtual time it ran at. */
interface VirtualClock {
  current: number;
}

const openClock = Effect.map(Clock.currentTimeMillis, (now): VirtualClock => ({ current: now }));

/** Advances the TestClock and keeps the watermark in step. */
const tick = (clock: VirtualClock, ms: number) =>
  Effect.gen(function* () {
    clock.current += ms;
    yield* TestClock.adjust(ms);
  });

interface FetchEntry {
  readonly call: number;
  /** Virtual-clock time the upstream call started at. */
  readonly at: number;
}

/**
 * A fetch impl that counts calls and logs each one with the virtual time it
 * started at. A run whose fetch logged `at: 5_000` provably ran at the 5s
 * deadline — one that ignored its schedule logs an earlier watermark.
 */
const stubFetch = (
  clock: VirtualClock,
  fetchLog: Queue.Queue<FetchEntry>,
  respond: (call: number) => Response | Promise<Response>,
  gate?: Gate,
) => {
  const calls = { current: 0 };
  const impl: HttpTransport.ConnectorEgressFetchImpl = () => {
    calls.current += 1;
    const call = calls.current;
    Queue.offerUnsafe(fetchLog, { call, at: clock.current });
    const wait = gate === undefined ? Promise.resolve() : gate.wait;
    return wait.then(() => respond(call));
  };
  return { impl, calls };
};

const okJson = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/**
 * Awaits the Nth failed run through the persisted event that marks it: every
 * failed run bumps `health.consecutiveFailures`, and `recordHealth` republishes
 * the connector list on that delta. Blocking `Queue.take`s — the run that never
 * records is the timeout, not a sleep budget.
 */
const awaitFailureCount = (instanceId: WatchConnectorInstanceId, count: number) =>
  Effect.gen(function* () {
    const svc = yield* ConnectorService.ConnectorService;
    const seen = yield* Queue.unbounded<number>();
    yield* svc.subscribeList({}).pipe(
      Stream.mapEffect((list) => {
        const row = list.instances.find((entry) => entry.id === instanceId);
        const failures = row?.health.consecutiveFailures ?? 0;
        return failures > 0 ? Queue.offer(seen, failures).pipe(Effect.asVoid) : Effect.void;
      }),
      Stream.runDrain,
      Effect.forkScoped,
    );
    while (true) {
      const failures = yield* Queue.take(seen);
      if (failures >= count) return;
    }
  });

const snapshotData = (item: WatchConnectorStreamItem | undefined) => {
  assert.isDefined(item);
  if (item === undefined || !("type" in item)) return undefined;
  assert.equal(item.type, "snapshot");
  return item.type === "snapshot" ? item.snapshot.data : undefined;
};

/** Virtual time of a run's completion — the schedule proof for gap/deferred-run tests. */
const fetchedAtMs = (item: WatchConnectorStreamItem | undefined) => {
  assert.isDefined(item);
  if (item === undefined || !("type" in item) || item.type !== "snapshot") {
    assert.fail("expected a snapshot item");
    return 0;
  }
  return Date.parse(item.snapshot.fetchedAt);
};

const errorCause = (item: WatchConnectorStreamItem | undefined) => {
  assert.isDefined(item);
  if (item === undefined || !("type" in item)) return undefined;
  assert.equal(item.type, "error");
  if (item.type === "error") {
    return isUnknownUnionMember(item.error) ? item.error.value : item.error.cause;
  }
  return undefined;
};

/** Snapshot contents: the watched file basenames the transform echoed. */
const fileNames = (item: WatchConnectorStreamItem) => {
  if (!("type" in item) || item.type !== "snapshot") {
    assert.equal("type" in item ? item.type : undefined, "snapshot");
    return [] as ReadonlyArray<string>;
  }
  const data = item.snapshot.data;
  assert.isObject(data);
  return ((data as { files?: ReadonlyArray<string> }).files ?? []).map((file) =>
    file.split("/").pop()!,
  );
};

/** The event union is forward-compatible — narrow off the unknown member before reading fields. */
const knownNotification = (event: WatchNotificationEvent) => {
  if (isUnknownUnionMember(event)) {
    throw new Error(`Expected a known notification type, got "${event.tag}".`);
  }
  return event;
};

it.effect("shares one upstream fetch between concurrent widget subscribers", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const gate = makeGate();
    const { impl, calls } = stubFetch(clock, fetchLog, () => okJson({ count: 7 }), gate);
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });

      const seenA = yield* drain({ instanceId: instance.id });
      // Wait until run #1 is parked inside fetch — subscriber B then rides
      // the in-flight run instead of starting a second upstream call.
      yield* Queue.take(fetchLog);
      const seenB = yield* drain({ instanceId: instance.id });
      gate.release();

      assert.deepEqual(snapshotData(yield* Queue.take(seenA)), { count: 7 });
      assert.deepEqual(snapshotData(yield* Queue.take(seenB)), { count: 7 });
      assert.equal(calls.current, 1);
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("denies egress to an undeclared host at the fetch layer", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl, calls } = stubFetch(clock, fetchLog, () => okJson({}));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.egress, config: {} });
      const seen = yield* drain({ instanceId: instance.id });
      // An egress allowlist violation is a policy problem, not an outage.
      assert.equal(errorCause(yield* Queue.take(seen)), "configMismatch");
      // The allowlist rejected the request before a socket ever opened.
      assert.equal(calls.current, 0);
      const row = (yield* svc.list({})).instances.find((entry) => entry.id === instance.id);
      assert.equal(row?.health.status, "unhealthy");
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("backs off exponentially on consecutive failures and records health", () =>
  Effect.gen(function* () {
    const emitted = yield* openEmitted;
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl, calls } = stubFetch(clock, fetchLog, () =>
      Promise.reject(new Error("upstream down")),
    );
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });
      const seen = yield* drain({ instanceId: instance.id });

      // Run 1 (forced) fails; default floor is 5s so the retry lands at t=5s.
      assert.equal(errorCause(yield* Queue.take(seen)), "connectorDown");
      const first = yield* Queue.take(fetchLog);
      yield* awaitFailureCount(instance.id, 1);

      // The retry's watermark is the schedule proof: t=5s, not "whenever".
      yield* tick(clock, 4_999);
      assert.equal(calls.current, 1);
      yield* tick(clock, 1);
      const second = yield* Queue.take(fetchLog);
      assert.equal(second.at, first.at + 5_000);
      yield* awaitFailureCount(instance.id, 2);
      // Failure #2 doubles the backoff: next run at t=15s, not t=10s.
      yield* tick(clock, 9_999);
      assert.equal(calls.current, 2);
      yield* tick(clock, 1);
      const third = yield* Queue.take(fetchLog);
      assert.equal(third.at, second.at + 10_000);
      yield* awaitFailureCount(instance.id, 3);
      assert.equal(calls.current, 3);

      const row = (yield* svc.list({})).instances.find((entry) => entry.id === instance.id);
      assert.equal(row?.health.status, "unhealthy");
      assert.equal(row?.health.consecutiveFailures, 3);
      assert.isNotNull(row?.health.lastError);
      // The unhealthy notification fires once, on the transition edge.
      assert.equal(yield* Queue.size(emitted), 1);
      const notification = knownNotification(yield* Queue.take(emitted));
      assert.equal(notification.type, "connector.unhealthy");
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("a subscriber join during backoff does not pull the retry deadline forward", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    // Runs 1 and 3 succeed; run 2 fails so a backoff deadline is pending.
    const { impl, calls } = stubFetch(clock, fetchLog, (call) =>
      call === 2 ? Promise.reject(new Error("upstream down")) : okJson({ n: call }),
    );
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });
      const seenA = yield* drain({ instanceId: instance.id });
      assert.deepEqual(snapshotData(yield* Queue.take(seenA)), { n: 1 });

      // Run 2 fires at t=5s and fails → the backoff deadline lands at t=10s.
      yield* tick(clock, 5_000);
      const second = yield* Queue.take(fetchLog);
      assert.equal(errorCause(yield* Queue.take(seenA)), "connectorDown");

      // A second subscriber replays the cache and sends a non-forced wake.
      // lastRunAt still holds run 1's success, so a naive reschedule sets the
      // deadline in the past and retries immediately; honoring backoff keeps
      // the deadline at t=10s — the retry's watermark proves it did not move.
      const seenB = yield* drain({ instanceId: instance.id });
      assert.deepEqual(snapshotData(yield* Queue.take(seenB)), { n: 1 });
      assert.equal(calls.current, 2);

      yield* tick(clock, 5_000); // t=10s — the deadline fires the retry
      const third = yield* Queue.take(fetchLog);
      assert.equal(third.at, second.at + 5_000);
      assert.deepEqual(snapshotData(yield* Queue.take(seenA)), { n: 3 });
      assert.deepEqual(snapshotData(yield* Queue.take(seenB)), { n: 3 });
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("a forced wake during backoff defers the run to the backoff deadline", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    // Run 1 fails (backoff to t=5s); the next run succeeds.
    const { impl, calls } = stubFetch(clock, fetchLog, (call) =>
      call === 1 ? Promise.reject(new Error("upstream down")) : okJson({ n: call }),
    );
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });
      const seenA = yield* drain({ instanceId: instance.id });
      assert.equal(errorCause(yield* Queue.take(seenA)), "connectorDown");
      const first = yield* Queue.take(fetchLog);
      yield* tick(clock, 2_000); // t=2s — mid-backoff

      // A cache-less subscriber sends a forced wake — the same path a
      // debounced fs.watch signal takes for file packs. The retry must wait
      // for the t=5s deadline instead of running immediately.
      const seenB = yield* drain({ instanceId: instance.id });
      assert.equal(calls.current, 1);

      yield* tick(clock, 3_000); // t=5s — the deadline fires the retry
      const second = yield* Queue.take(fetchLog);
      assert.equal(second.at, first.at + 5_000);
      assert.deepEqual(snapshotData(yield* Queue.take(seenB)), { n: 2 });
      assert.deepEqual(snapshotData(yield* Queue.take(seenA)), { n: 2 });
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it("backoffDelayMs doubles per consecutive failure and clamps at the cap", () => {
  assert.equal(ConnectorPoller.backoffDelayMs(5_000, 1), 5_000);
  assert.equal(ConnectorPoller.backoffDelayMs(5_000, 2), 10_000);
  assert.equal(ConnectorPoller.backoffDelayMs(5_000, 3), 20_000);
  assert.equal(ConnectorPoller.backoffDelayMs(5_000, 20), ConnectorPoller.MAX_BACKOFF_MS);
  // A zero-ish interval cannot stay at zero forever either.
  assert.equal(ConnectorPoller.backoffDelayMs(0, 1), 0);
});

it.effect("uses the minimum subscriber interval, clamped up to the instance floor", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl, calls } = stubFetch(clock, fetchLog, (call) => okJson({ n: call }));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });
      const subscribe = (intervalMs: number) =>
        drain({ instanceId: instance.id, refreshPolicy: { intervalMs } });

      // Subscriber A asks for 12s — slower than its own request is honored
      // (floor is 5s): run 2 lands at t=12s.
      const seenA = yield* subscribe(12_000);
      yield* Queue.take(seenA);
      assert.equal(calls.current, 1);
      yield* tick(clock, 11_999);
      assert.equal(calls.current, 1);
      yield* tick(clock, 1);
      yield* Queue.take(seenA);
      assert.equal(calls.current, 2);
      // Subscriber B asks for 8s — the min of {12s, 8s} wins; next run at +8s.
      const seenB = yield* subscribe(8_000);
      yield* Queue.take(seenB); // cached snapshot replay, no fetch
      yield* tick(clock, 7_999);
      assert.equal(calls.current, 2);
      yield* tick(clock, 1);
      yield* Queue.take(seenA);
      yield* Queue.take(seenB);
      assert.equal(calls.current, 3);
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("clamps a subscriber's interval request up to the instance floor", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    // Distinct payload per call — identical snapshots are deduped, not republished.
    const { impl, calls } = stubFetch(clock, fetchLog, (call) => okJson({ n: call }));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({
        packId: packs!.echo,
        config: { pollFloorMs: 6_000 },
      });
      const seen = yield* drain({
        instanceId: instance.id,
        refreshPolicy: { intervalMs: 1_000 },
      });
      yield* Queue.take(seen);
      assert.equal(calls.current, 1);
      // The widget asked for 1s but the instance floor is 6s.
      yield* tick(clock, 5_999);
      assert.equal(calls.current, 1);
      yield* tick(clock, 1);
      yield* Queue.take(seen);
      assert.equal(calls.current, 2);
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("rejects oversized transform output as a typed error — never truncated", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl } = stubFetch(clock, fetchLog, () => okJson({}));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.oversize, config: {} });
      const seen = yield* drain({ instanceId: instance.id });
      assert.equal(errorCause(yield* Queue.take(seen)), "connectorSnapshotTooLarge");
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("declared secrets resolve into pack code; undeclared keys fail the run", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl } = stubFetch(clock, fetchLog, () => okJson({}));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({
        packId: packs!.secrets,
        config: {},
        secrets: { apiKey: "s3cr3t" },
      });
      const seen = yield* drain({ instanceId: instance.id });
      assert.deepEqual(snapshotData(yield* Queue.take(seen)), { keyOk: true });

      // A key the manifest never declared throws inside pack code and
      // surfaces as a configMismatch — the value channel stays closed.
      const { instance: badInstance } = yield* svc.createInstance({
        packId: packs!.undeclaredSecret,
        config: {},
      });
      const badSeen = yield* drain({ instanceId: badInstance.id });
      assert.equal(errorCause(yield* Queue.take(badSeen)), "configMismatch");
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("pack-marked auth expiry becomes credentialsInvalid + an authExpired notification", () =>
  Effect.gen(function* () {
    const emitted = yield* openEmitted;
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl } = stubFetch(clock, fetchLog, () => okJson({}));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.authExpired, config: {} });
      const seen = yield* drain({ instanceId: instance.id });
      assert.equal(errorCause(yield* Queue.take(seen)), "credentialsInvalid");
      const notification = knownNotification(yield* Queue.take(emitted));
      assert.equal(notification.type, "connector.authExpired");
      const row = (yield* svc.list({})).instances.find((entry) => entry.id === instance.id);
      assert.equal(row?.health.status, "authExpired");
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("widget thresholds emit once per false-to-true crossing", () =>
  Effect.gen(function* () {
    const emitted = yield* openEmitted;
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const counts = [12, 13, 1, 12];
    const { impl } = stubFetch(clock, fetchLog, (call) =>
      okJson({ count: counts[Math.min(call - 1, counts.length - 1)] ?? 0 }),
    );
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });
      // No `thresholds` field exists on the wire anymore — the evaluated
      // rules are this widget row's stored `config.settings.thresholds`.
      const widget = yield* addBoundWidget(instance.id, [
        { path: "count", op: "gt", value: 5, summary: "count above 5" },
      ]);
      const seen = yield* drain({ instanceId: instance.id, widgetId: widget.id });

      // Run 1 (count=12): crossing → one notification.
      yield* Queue.take(seen);
      const first = knownNotification(yield* Queue.take(emitted));
      assert.equal(first.type, "widget.threshold");
      if (first.type === "widget.threshold") {
        assert.equal(first.widgetId, widget.id);
        assert.equal(first.summary, "count above 5");
      }
      // Run 2 (count=13): still true but latched — no second emit.
      yield* tick(clock, 5_000);
      yield* Queue.take(seen);
      // Run 3 (count=1): false → latch releases.
      yield* tick(clock, 5_000);
      yield* Queue.take(seen);
      // Run 4 (count=12): a fresh crossing emits again.
      yield* tick(clock, 5_000);
      yield* Queue.take(seen);
      const second = knownNotification(yield* Queue.take(emitted));
      assert.equal(second.type, "widget.threshold");
      assert.equal(yield* Queue.size(emitted), 0);
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("rejects a widgetId that does not exist or binds another instance", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl } = stubFetch(clock, fetchLog, () => okJson({}));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const poller = yield* ConnectorPoller.ConnectorPoller;
      const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });
      const { instance: other } = yield* svc.createInstance({ packId: packs!.echo, config: {} });

      // A widgetId naming no widget row is rejected — no arbitrary
      // attributions or stored rules may be forged through it.
      const missing = yield* poller
        .subscribe({
          instanceId: instance.id,
          widgetId: WatchWidgetId.make("watch-widget:missing"),
        })
        .pipe(Stream.runDrain, Effect.flip);
      assert.instanceOf(missing, WatchConnectorError);
      assert.equal(missing.reason, "configInvalid");

      // A real widget row bound to a different instance is foreign here.
      const foreign = yield* addBoundWidget(other.id);
      const rejected = yield* poller
        .subscribe({ instanceId: instance.id, widgetId: foreign.id })
        .pipe(Stream.runDrain, Effect.flip);
      assert.instanceOf(rejected, WatchConnectorError);
      assert.equal(rejected.reason, "configInvalid");

      // The bound instance still accepts the widget — and a connector widget
      // with no stored `thresholds` declares no rules.
      const seen = yield* drain({ instanceId: other.id, widgetId: foreign.id });
      const item = yield* Queue.take(seen);
      assert.equal("type" in item ? item.type : undefined, "snapshot");
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("file transport delivers collected contents through transform, never raw", () =>
  Effect.gen(function* () {
    const svc = yield* ConnectorService.ConnectorService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "watch-file-pack-" });
    yield* fs.writeFileString(path.join(root, "state.json"), `{"open":3}`);
    const { instance } = yield* svc.createInstance({
      packId: packs!.fileContents,
      config: { watch: { roots: [root], globs: ["*.json"] } },
    });
    const seen = yield* drain({ instanceId: instance.id });
    const item = yield* Queue.take(seen);
    assert.equal("type" in item ? item.type : undefined, "snapshot");
    if ("type" in item && item.type === "snapshot") {
      const data = item.snapshot.data;
      assert.isObject(data);
      const keys = (data as { keys: ReadonlyArray<string> }).keys;
      assert.deepEqual(
        keys.map((key) => key.split("/").pop()),
        ["state.json"],
      );
      assert.equal((data as { open: number }).open, 3);
    }
  }).pipe(Effect.provide(layerPoller())),
);

it.effect("uninstalling the pack publishes connectorMissing and stops polling", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl, calls } = stubFetch(clock, fetchLog, () => okJson({}));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.uninstall, config: {} });
      const seen = yield* drain({ instanceId: instance.id });
      yield* Queue.take(seen); // snapshot
      yield* svc.uninstall({ packId: packs!.uninstall });
      assert.equal(errorCause(yield* Queue.take(seen)), "connectorMissing");
      assert.equal(calls.current, 1);
      // The instance row survives, config retained, but archived.
      const archived = yield* svc.list({ includeArchived: true });
      const row = archived.instances.find((entry) => entry.id === instance.id);
      assert.isNotNull(row?.archivedAt ?? null);
      assert.deepEqual(row?.config, {});
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect(
  "a re-pin without a successful migrateConfig degrades to configMismatch with the field",
  () =>
    Effect.gen(function* () {
      const clock = yield* openClock;
      const fetchLog = yield* Queue.unbounded<FetchEntry>();
      const { impl, calls } = stubFetch(clock, fetchLog, () => okJson({}));
      yield* Effect.gen(function* () {
        const svc = yield* ConnectorService.ConnectorService;
        const { instance } = yield* svc.createInstance({ packId: packs!.repin, config: {} });

        // v2 requires a `region` config field and ships no migrator — the
        // retained config fails the new manifest's schema at run time.
        const { request } = yield* svc.requestUpgrade({
          packId: packs!.repin,
          origin: { kind: "localPath", path: packs!.repinV2Origin },
          instanceId: instance.id,
        });
        const { confirmationToken } = yield* svc.prepareInstallConfirm({ requestId: request.id });
        yield* svc.confirmUpgrade({ requestId: request.id, confirmationToken });

        const seen = yield* drain({ instanceId: instance.id });
        const item = yield* Queue.take(seen);
        assert.equal("type" in item ? item.type : undefined, "error");
        if (
          "type" in item &&
          item.type === "error" &&
          !isUnknownUnionMember(item.error) &&
          item.error.cause === "configMismatch"
        ) {
          assert.equal(item.error.field, "region");
        } else {
          assert.fail("expected a configMismatch error item");
        }
        // No upstream call happened — the run stopped at config validation.
        assert.equal(calls.current, 0);
      }).pipe(
        Effect.provide(layerPoller()),
        Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
      );
    }),
);

it.effect("a subscriber joining while the last subscriber leaves keeps a live stream", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    const { impl } = stubFetch(clock, fetchLog, (call) => okJson({ n: call }));
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });
      const a = yield* drainWithFiber({ instanceId: instance.id });
      assert.deepEqual(snapshotData(yield* Queue.take(a.seen)), { n: 1 });

      // B's subscribe races A's shutdown. Whether B's join lands on the
      // doomed runtime or a fresh one, removal+teardown under one lifecycle
      // permit means B can never attach to a runtime that then dies — every
      // interleaving leaves B with a working stream.
      const joinB = yield* drain({ instanceId: instance.id }).pipe(Effect.forkChild);
      yield* Fiber.interrupt(a.fiber);
      const seenB = yield* Fiber.join(joinB);

      const first = yield* Queue.take(seenB);
      assert.equal("type" in first ? first.type : undefined, "snapshot");

      // The stream is still alive for the next scheduled run — a silently
      // torn-down runtime would leave the poll empty. The scheduled run at
      // the 5s floor crosses on the TestClock; the item is awaited, never raced.
      yield* tick(clock, 30_000);
      const next = yield* Queue.take(seenB).pipe(Effect.asSome);
      assert.isTrue(
        Option.isSome(next),
        "the joined subscriber's stream ended with the old runtime",
      );
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect(
  "a resubscribed widget does not re-fire a still-true threshold; a fresh crossing emits",
  () =>
    Effect.gen(function* () {
      const emitted = yield* openEmitted;
      const clock = yield* openClock;
      const fetchLog = yield* Queue.unbounded<FetchEntry>();
      const counts = [12, 13, 1, 12, 14];
      const { impl } = stubFetch(clock, fetchLog, (call) =>
        okJson({ count: counts[Math.min(call - 1, counts.length - 1)] ?? 0 }),
      );
      yield* Effect.gen(function* () {
        const svc = yield* ConnectorService.ConnectorService;
        const { instance } = yield* svc.createInstance({ packId: packs!.echo, config: {} });
        const widget = yield* addBoundWidget(instance.id, [
          { path: "count", op: "gt", value: 5, summary: "count above 5" },
        ]);
        // A threshold-less subscriber pins the runtime so the widget's leave
        // does not tear it down — the common resubscribe-under-churn case the
        // per-runtime latch is built for.
        const pinned = yield* drain({ instanceId: instance.id });
        const w1 = yield* drainWithFiber({
          instanceId: instance.id,
          widgetId: widget.id,
        });

        // Run 1 (count=12): the crossing emits once.
        yield* Queue.take(pinned);
        yield* Queue.take(w1.seen);
        const first = knownNotification(yield* Queue.take(emitted));
        assert.equal(first.type, "widget.threshold");

        // The widget unsubscribes and resubscribes — the runtime survives via
        // `pinned`, and so does the latch.
        yield* Fiber.interrupt(w1.fiber);
        const w2 = yield* drainWithFiber({
          instanceId: instance.id,
          widgetId: widget.id,
        });
        yield* Queue.take(w2.seen); // cached snapshot replay {count:12}

        // Run 2 (count=13): still true — resubscribe must not re-fire.
        yield* tick(clock, 5_000);
        yield* Queue.take(pinned);
        // Run 3 (count=1): false — the latch releases.
        yield* tick(clock, 5_000);
        yield* Queue.take(pinned);
        // Run 4 (count=12): a genuine new crossing emits exactly once.
        yield* tick(clock, 5_000);
        yield* Queue.take(pinned);
        const second = knownNotification(yield* Queue.take(emitted));
        assert.equal(second.type, "widget.threshold");
        // Run 5 (count=14) stays true: no more emits once the run has settled.
        yield* tick(clock, 5_000);
        yield* Queue.take(pinned);
        assert.equal(yield* Queue.size(emitted), 0);
      }).pipe(
        Effect.provide(layerPoller()),
        Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
      );
    }),
);

it.effect("a flapping source emits at most one health notification per cooldown window", () =>
  Effect.gen(function* () {
    const emitted = yield* openEmitted;
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    // A 100s interval spaces five runs across the 5-minute cooldown window:
    // fail (notify), recover, fail in-window (suppress), recover, fail
    // past-window (notify again).
    const failCalls = new Set([1, 3, 5]);
    const { impl } = stubFetch(clock, fetchLog, (call) =>
      failCalls.has(call) ? Promise.reject(new Error("flapping upstream")) : okJson({ n: call }),
    );
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({
        packId: packs!.echo,
        config: {},
      });
      const seen = yield* drain({
        instanceId: instance.id,
        refreshPolicy: { intervalMs: 100_000 },
      });

      // t=0 run 1 fails — the healthy→unhealthy edge emits.
      assert.equal(errorCause(yield* Queue.take(seen)), "connectorDown");
      const first = knownNotification(yield* Queue.take(emitted));
      assert.equal(first.type, "connector.unhealthy");

      // t=100s run 2 recovers; t=200s run 3 fails — an edge inside the
      // cooldown window is still written to health_json but not re-notified.
      yield* tick(clock, 100_000);
      assert.deepEqual(snapshotData(yield* Queue.take(seen)), { n: 2 });
      yield* tick(clock, 100_000);
      assert.equal(errorCause(yield* Queue.take(seen)), "connectorDown");
      assert.equal(yield* Queue.size(emitted), 0);
      const row = (yield* svc.list({})).instances.find((entry) => entry.id === instance.id);
      assert.equal(row?.health.status, "unhealthy");
      assert.equal(row?.health.consecutiveFailures, 1);

      // t=300s run 4 recovers; t=400s run 5 fails — past the cooldown, the
      // edge notifies again, and nothing after it.
      yield* tick(clock, 100_000);
      assert.deepEqual(snapshotData(yield* Queue.take(seen)), { n: 4 });
      yield* tick(clock, 100_000);
      assert.equal(errorCause(yield* Queue.take(seen)), "connectorDown");
      const second = knownNotification(yield* Queue.take(emitted));
      assert.equal(second.type, "connector.unhealthy");
      assert.equal(yield* Queue.size(emitted), 0);
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect("identical error items are not republished across failed runs", () =>
  Effect.gen(function* () {
    const clock = yield* openClock;
    const fetchLog = yield* Queue.unbounded<FetchEntry>();
    // Calls 1–3 fail identically, call 4 recovers, call 5 fails again — the
    // error payload only changes when a snapshot lands in between.
    const { impl } = stubFetch(clock, fetchLog, (call) =>
      call === 4 ? okJson({ n: call }) : Promise.reject(new Error("upstream down")),
    );
    yield* Effect.gen(function* () {
      const svc = yield* ConnectorService.ConnectorService;
      const { instance } = yield* svc.createInstance({
        packId: packs!.echo,
        config: { pollFloorMs: 1_000 },
      });
      const seen = yield* drain({ instanceId: instance.id });

      // t≈0 run 1 fails — the first error item publishes; the 1s floor puts
      // the backoff retry at t=1s.
      assert.equal(errorCause(yield* Queue.take(seen)), "connectorDown");
      yield* awaitFailureCount(instance.id, 1);
      // t=1s run 2 and t=3s run 3 fail identically — nothing new is pushed,
      // so the health row (not the stream) marks each completed run.
      yield* tick(clock, 1_000);
      yield* awaitFailureCount(instance.id, 2);
      yield* tick(clock, 2_000);
      yield* awaitFailureCount(instance.id, 3);
      // t=7s run 4 recovers — the next queued item must be the snapshot: if
      // identical errors republished, two more error items would front it.
      yield* tick(clock, 4_000);
      const recovered = yield* Queue.take(seen);
      assert.equal("type" in recovered ? recovered.type : undefined, "snapshot");
      // t=8s run 5 fails again — a snapshot intervened, so the failure state
      // pushes once more instead of staying swallowed by the dedupe.
      yield* tick(clock, 1_000);
      assert.equal(errorCause(yield* Queue.take(seen)), "connectorDown");
      assert.isTrue(Option.isNone(yield* Queue.poll(seen)));
    }).pipe(
      Effect.provide(layerPoller()),
      Effect.provideService(HttpTransport.ConnectorEgressFetch, impl),
    );
  }),
);

it.effect(
  "file-watch signals inside the minimum run gap coalesce into one run at the gap deadline",
  () =>
    Effect.gen(function* () {
      const clock = yield* openClock;
      const fs = Context.get(shared!, FileSystem.FileSystem);
      const path = Context.get(shared!, Path.Path);
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "watch-gap-" });
      yield* fs.writeFileString(path.join(root, "state.json"), `{"v":0}`);

      // Fake the watcher at the boundary: the poller's file-watch fiber gets
      // a stream the test feeds by hand, so debounced signals arrive on the
      // TestClock instead of the OS. Everything else on this FileSystem is
      // the real service the run pipeline also relies on.
      const signals = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const watchFs = FileSystem.FileSystem.of({
        ...fs,
        watch: () => Stream.fromQueue(signals),
      });
      const writeAndSignal = (name: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(path.join(root, name), `{"v":1}`);
          yield* Queue.offer(signals, { _tag: "Update" as const, path: path.join(root, name) });
        });

      yield* Effect.gen(function* () {
        const svc = yield* ConnectorService.ConnectorService;
        const { instance } = yield* svc.createInstance({
          packId: packs!.fileGap,
          config: { watch: { roots: [root], globs: ["*.json"] } },
        });
        // A 60s request keeps the scheduled poll out of the test — every
        // post-initial run is watch-signal-forced.
        const seen = yield* drain({
          instanceId: instance.id,
          refreshPolicy: { intervalMs: 60_000 },
        });
        const first = yield* Queue.take(seen);
        assert.deepEqual(fileNames(first).toSorted(), ["state.json"]);
        const firstAt = fetchedAtMs(first);

        // Signal 1 → a forced run inside the gap → deferred to lastRunAt + gap.
        yield* writeAndSignal("a.json");
        yield* tick(clock, ConnectorPoller.MIN_FORCED_RUN_GAP_MS / 4); // debounce window
        yield* tick(clock, (ConnectorPoller.MIN_FORCED_RUN_GAP_MS * 3) / 4); // gap deadline
        const second = yield* Queue.take(seen);
        assert.include(fileNames(second), "a.json");
        assert.equal(fetchedAtMs(second), firstAt + ConnectorPoller.MIN_FORCED_RUN_GAP_MS);

        // Signals 2 and 3 inside the next gap — spaced past the debounce window
        // so they are distinct forced wakes — must coalesce into ONE deferred
        // run that observes both writes. A run per signal would publish an
        // earlier snapshot here; the next item is the gap-deadline run instead.
        yield* writeAndSignal("b.json");
        yield* tick(clock, 300);
        yield* writeAndSignal("c.json");
        yield* tick(clock, 300);
        yield* tick(clock, 400); // t=lastRunAt + gap
        const third = yield* Queue.take(seen);
        assert.include(fileNames(third), "b.json");
        assert.include(fileNames(third), "c.json");
        assert.equal(
          fetchedAtMs(third),
          fetchedAtMs(second) + ConnectorPoller.MIN_FORCED_RUN_GAP_MS,
        );
        // And the coalesced signals did not sneak a second run in.
        assert.isTrue(Option.isNone(yield* Queue.poll(seen)));
      }).pipe(Effect.provide(layerPoller()), Effect.provideService(FileSystem.FileSystem, watchFs));
    }),
);
