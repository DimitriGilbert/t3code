import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ZcodeProviderCapabilitiesV2 } from "@t3tools/provider-zcode/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const instanceId = ProviderInstanceId.make("zcode");
const modelSelection = { instanceId, model: "glm-5.3" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("zcode"),
  getCapabilities: () => Effect.succeed(ZcodeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "provider-session-cwd-isolation" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
);

const createThread = (threadId: ThreadId, projectId: ProjectId, worktreePath: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      createdBy: "user",
      creationSource: "web",
    });
  });

const send = (threadId: ThreadId, label: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${label}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${label}`),
      text: label,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  });

const providerSessionId = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return projection.providerThreads.at(-1)?.providerSessionId ?? null;
  });

it.effect(
  "zcode sessions isolate by worktree cwd while the same cwd still shares one session",
  () =>
    Effect.gen(function* () {
      const dirA = "/tmp/t3-provider-session-cwd/project-a";
      const dirB = "/tmp/t3-provider-session-cwd/project-b";
      const threadA = ThreadId.make("thread:session-cwd:a");
      const threadB = ThreadId.make("thread:session-cwd:b");
      const threadA2 = ThreadId.make("thread:session-cwd:a2");
      yield* createThread(threadA, ProjectId.make("project:session-cwd:a"), dirA);
      yield* createThread(threadB, ProjectId.make("project:session-cwd:b"), dirB);
      yield* createThread(threadA2, ProjectId.make("project:session-cwd:a"), dirA);
      yield* send(threadA, "first in A");
      yield* send(threadB, "first in B");
      yield* send(threadA2, "second thread in A");

      const { derive } = yield* IdAllocator.IdAllocatorV2;
      const sessionA = yield* providerSessionId(threadA);
      const sessionB = yield* providerSessionId(threadB);
      const sessionA2 = yield* providerSessionId(threadA2);
      assert.equal(sessionA, derive.providerSession({ providerInstanceId: instanceId, cwd: dirA }));
      assert.equal(sessionB, derive.providerSession({ providerInstanceId: instanceId, cwd: dirB }));
      assert.notEqual(sessionA, sessionB);
      assert.equal(sessionA2, sessionA);
    }).pipe(Effect.provide(layerTest)),
);
