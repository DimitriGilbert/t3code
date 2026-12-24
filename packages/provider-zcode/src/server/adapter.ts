// oxlint-disable effecttsgo/node-builtin-import -- session and request ids are randomUUIDs minted outside an Effect runtime
/**
 * ZCode's orchestration-v2 adapter: `ProviderAdapter` over
 * `zcode app-server --stdio` (Protocol v4). One process per provider session;
 * conversations multiplex via `conversation/<sessionId>` subscriptions.
 *
 * @module provider-zcode/server/adapter
 */
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { NodeId, ProviderTurnId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
} from "@t3tools/contracts/providerPolicy";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as ZCodeError from "@t3tools/effect-zcode-protocol/errors";
import * as ZCodeRpc from "@t3tools/effect-zcode-protocol/rpc";
import * as ZCodeSchema from "@t3tools/effect-zcode-protocol/schema";
import * as ZCodeWire from "@t3tools/effect-zcode-protocol/wire";
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { ZcodeSettings } from "../settings.ts";
import { ZCODE_PROVIDER } from "./driverKind.ts";
import {
  buildZcodeAppServerSpawnInput,
  openZcodeAppServerClient,
  type ZcodeAppServerClientOpener,
} from "./zcodeAppServer.ts";
import { prepareZcodeAppServerConnection } from "./zcodeSessionSetup.ts";
import {
  zcodeApprovalOptions,
  zcodeExecutionStateForRuntimePolicy,
  zcodeHookReviewPrompt,
  zcodeHookReviewTrustItemIds,
  zcodeNativeItemId,
  zcodePermissionAnswer,
  zcodePermissionDeniedReason,
  zcodePermissionRpcResponse,
  zcodeProjectedQuestions,
  zcodeProviderGoal,
  zcodeProviderTurnStatus,
  zcodeRegistryModelIds,
  zcodeReportedModelSelection,
  zcodeResolveModelSelection,
  zcodeRequestKindForTool,
  zcodeSessionModeForRuntimeMode,
  zcodeTimelineMarkerText,
  zcodeToolCallItemStatus,
  zcodeToolCommandText,
  zcodeToolFilePath,
  zcodeToolItemKind,
  zcodeToolOutputText,
  zcodeTurnItemStatusForText,
  zcodeUserInputAnswer,
  type ZcodeProjectedQuestion,
} from "./zcodeRows.ts";

const ZCODE_CLIENT_MODE = "desktop-continuous" as const;
/** toolName upstream stamps on synthesized MCP elicitation interactions. */
const ZCODE_MCP_ELICITATION_TOOL_NAME = "McpElicitation";
/** The name ZCode lists t3's own MCP endpoint under; tools appear as mcp__t3-code__*. */
const ZCODE_T3_MCP_SERVER = "t3-code";

/** Variables as ZCode's protocol wants them; a redacted value that never materialized is dropped. */
function zcodeMcpVariables(
  variables: ReadonlyArray<{ name: string; value: string; valueRedacted?: boolean }>,
): Array<{ name: string; value: string }> {
  return variables.flatMap((variable) =>
    variable.valueRedacted === true && variable.value.length === 0
      ? []
      : [{ name: variable.name, value: variable.value }],
  );
}

function zcodeUserMcpServer(server: ResolvedMcpServer): ZCodeSchema.ZCodeProtocolMcpServer {
  return server.transport.type === "stdio"
    ? {
        name: server.name,
        command: server.transport.command,
        args: [...server.transport.args],
        env: zcodeMcpVariables(server.transport.env),
      }
    : {
        name: server.name,
        type: "http",
        url: server.transport.url,
        headers: zcodeMcpVariables(server.transport.headers),
      };
}

/**
 * ZCode's `createSession` takes the MCP servers the session may load: t3's own
 * endpoint with the thread's bearer, and the user's resolved servers alongside.
 */
function zcodeSessionMcpServers(
  session: McpProviderSessionConfig,
): ReadonlyArray<ZCodeSchema.ZCodeProtocolMcpServer> {
  const tools = session.tools ?? EMPTY_MCP_PROVIDER_SESSION_TOOLS;
  return [
    {
      name: ZCODE_T3_MCP_SERVER,
      type: "http",
      url: session.endpoint,
      headers: [{ name: "Authorization", value: session.authorizationHeader }],
      isolation: "session",
    },
    ...tools.servers.map(zcodeUserMcpServer),
  ];
}
const INTERRUPT_GRACE = Duration.seconds(15);
const ASSISTANT_FLUSH_MS = 50;

export const ZcodeProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
    // The app-server process and its workspace id are fixed at openSession, so
    // threads in another directory must not reuse this session.
    bindsSessionToCwd: true,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: true,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: true,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: { enforcement: "native" },
} satisfies OrchestrationV2ProviderCapabilities;

function protocolError(
  detail: string,
  payload?: unknown,
): ProviderAdapter.ProviderAdapterProtocolError {
  return new ProviderAdapter.ProviderAdapterProtocolError({
    driver: ZCODE_PROVIDER,
    detail,
    ...(payload === undefined ? {} : { payload }),
  });
}

const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isRuntimeRequestResponseError = Schema.is(
  ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
);
const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);

interface ActiveZcodeTurn {
  // `null` for observed turns — turns upstream started without a T3 input
  // (provider-native subagent child sessions). They project onto the child
  // thread with runId:null and never emit the run-scoped `turn.terminal`.
  readonly input: ProviderAdapter.ProviderAdapterTurnInput | null;
  readonly nativeTurnId: string;
  readonly providerTurnId: ProviderTurnId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnOrdinal: number;
  readonly projectionThreadId: ThreadId;
  readonly projectionRunId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
  readonly rootNodeId: NodeId;
  // The sendText/compact commandId that admitted this turn — matches
  // `control.activeWorks[].sourceCommandId`, which is how a late stop
  // names the execution it means (expectedForegroundExecutionId).
  readonly sourceCommandId: string | undefined;
  // Observed turns only: nativeItemId the root_turn node was derived from.
  readonly rootNativeItemId?: string;
  readonly startedAt: DateTime.Utc;
  readonly settled: Deferred.Deferred<void>;
  itemPositions: Map<string, number>;
  nextOrdinal: number;
  terminalEmitted: boolean;
  interrupted: boolean;
}

interface PendingInteractionRecord {
  readonly requestId: OrchestrationV2RuntimeRequest["id"];
  readonly nativeItemId: string;
  readonly turn: ActiveZcodeTurn | undefined;
  readonly createdAt: DateTime.Utc;
  interaction: ZCodeSchema.PendingInteraction;
  questions: ReadonlyArray<ZcodeProjectedQuestion> | undefined;
  /** Locally resolved; kept until upstream drops it so resyncs don't re-emit. */
  settled: boolean;
}

interface HeldInteractionLeg {
  readonly sessionId: string;
  /** Deny/decline response sent if the session is released before settling. */
  readonly expiredResponse: unknown;
  readonly deferred: Deferred.Deferred<unknown>;
}

/** Bounded so an abandoned interaction can't grow it without limit. */
const SETTLED_RESPONSE_CACHE_LIMIT = 256;

// The app-server can be mid-teardown while these requests are in flight;
// bound them under the caller's unload budget so unloadThread never stalls.
const ZCODE_RELEASE_REQUEST_TIMEOUT = "2 seconds" as const;

interface ZcodeConversation {
  readonly sessionId: string;
  readonly topic: string;
  readonly providerThread: OrchestrationV2ProviderThread;
  // Known T3 thread for this conversation: seeded for eager children,
  // stashed from T3 turn inputs, or lazily rebuilt for cold-restored
  // children — used as the parent when a `subagent` row needs a thread.
  appThread?: OrchestrationV2AppThread | undefined;
  // `${subagent nativeItemId}:thread-root` for child conversations —
  // anchors the ordinal-1 observed turn's root node (Codex parity).
  observedRootNativeItemId?: string | undefined;
  nextProviderTurnOrdinal: number;
  subscriptionId: string | null;
  logEpoch: string | null;
  revision: number;
  rows: Map<number, ZCodeSchema.ConversationRow>;
  control: ZCodeSchema.SessionControl | null;
  config: ZCodeSchema.SessionConfigState | null;
  inputRouting: ZCodeSchema.InputRouting | null;
  queue: ZCodeSchema.QueueState | null;
  usage: ZCodeSchema.SessionUsageState | null;
  rowsTotalCount: number;
  rowsFirstRowId: number | null;
  pendingInteractions: ReadonlyArray<ZCodeSchema.PendingInteraction>;
  backgroundWorks: ReadonlyArray<ZCodeSchema.BackgroundWorkSummary>;
  subagents: ZCodeSchema.SubagentProjectionState | undefined;
  goal: ZCodeSchema.GoalState | null;
  readonly firstSnapshot: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterError>;
  readonly turns: Map<string, ActiveZcodeTurn>;
  readonly pendingInputs: Map<string, ProviderAdapter.ProviderAdapterTurnInput>;
  readonly pendingRows: Map<string, Array<ZCodeSchema.ConversationRow>>;
  readonly interactions: Map<string, PendingInteractionRecord>;
  // sendText guide commands whose ACK admitted "queue" are ambiguous: the
  // queue patch that follows says whether it guided (admitted:"guide") or
  // fell back to the deferred FIFO (admitted:"queue", retracted below).
  readonly steerDeliveryWatch: Map<string, ActiveZcodeTurn>;
  // A guide admitted "startNow" means the session went idle mid-flight and a
  // turn we cannot attach to a T3 run started; it is cancelled on sight.
  readonly foreignStartCancels: Set<string>;
  // turnHeader(failed) can arrive before the state.updated patch carrying
  // control.lastError; failure finalization is deferred to end of frame.
  readonly deferredFailures: Array<{ turn: ActiveZcodeTurn; completedAt: DateTime.Utc }>;
  // Provider-initiated wake turns (background results, goal continuations)
  // the CLI started on an idle session, waiting for the continuation run that
  // will own them. Claude-shaped wake buffering: the latch retires when the
  // offered continuation can no longer start.
  readonly wakeTurns: Map<string, { readonly origin: string; readonly latchedAt: DateTime.Utc }>;
}

const conversationRef = (sessionId: string) => ({
  driver: ZCODE_PROVIDER,
  nativeId: sessionId,
  strength: "strong" as const,
});

// Work the provider still owes this thread: an in-flight T3-owned turn, an
// executing child session, running background work or subagents, an active
// goal, an owed interaction answer, or an unstarted command. A wake turn on
// an idle root conversation is not pending work — the continuation owns it.
const zcodeConversationHasPendingWork = (conversation: ZcodeConversation): boolean =>
  conversation.pendingInputs.size > 0 ||
  conversation.pendingInteractions.length > 0 ||
  conversation.backgroundWorks.some(
    (work) => work.status === "running" || work.status === "resultPending",
  ) ||
  (conversation.subagents?.running.length ?? 0) > 0 ||
  (conversation.goal !== null &&
    (conversation.goal.status === "active" ||
      conversation.goal.status === "verifying" ||
      conversation.goal.status === "notSatisfied")) ||
  [...conversation.turns.values()].some(
    (turn) =>
      !turn.terminalEmitted &&
      (turn.input !== null || conversation.providerThread.ownerNodeId !== null),
  );

const rowStatusToNodeStatus = (
  status: OrchestrationV2TurnItem["status"],
): OrchestrationV2ExecutionNode["status"] => (status === "waiting" ? "waiting" : status);

// Origins the CLI uses to continue a thread on its own while the session is
// idle. Claude-shaped wakes: hold them for a continuation run.
const ZCODE_WAKE_TURN_ORIGINS: ReadonlySet<string> = new Set([
  "backgroundResult",
  "goalContinuation",
]);

// A subagent child session: its turns have no T3 input, so they project
// runless into the child thread the way codex/claude project native
// subagent transcripts.
const isZcodeChildConversation = (conversation: ZcodeConversation): boolean =>
  conversation.providerThread.ownerNodeId !== null;

const isZcodeProviderContinuationTurn = (
  input: ProviderAdapter.ProviderAdapterTurnInput,
): boolean => input.message.createdBy === "agent" && input.message.creationSource === "provider";

/**
 * Latest assistant row eligible as a fork boundary (`actions.canFork` is the
 * projection's own authority for "last assistant segment of its turn"). With
 * `nativeTurnId` the search is scoped to that turn.
 */
const findZcodeForkBoundaryRow = (
  conversation: ZcodeConversation,
  nativeTurnId?: string,
): ZCodeSchema.AssistantTextRow | undefined => {
  let boundary: ZCodeSchema.AssistantTextRow | undefined;
  for (const row of conversation.rows.values()) {
    if (
      row.kind === "assistantText" &&
      row.entityId !== undefined &&
      row.actions?.canFork === true &&
      (nativeTurnId === undefined || row.turnId === nativeTurnId) &&
      (boundary === undefined || row.rowId > boundary.rowId)
    ) {
      boundary = row;
    }
  }
  return boundary;
};

export interface ZcodeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ZcodeSettings;
  readonly environment: NodeJS.ProcessEnv;
  /** Test seam: replaces the spawned `zcode app-server --stdio` process. */
  readonly openClient?: ZcodeAppServerClientOpener;
  /**
   * The provider's current model list, as the registry reported it. Lets a
   * stored slug adopt the registry's spelling of its model id.
   */
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  /**
   * Receives the live `workspace-config/<workspaceId>` catalog (mode options
   * + slash commands) once a session in this process seeds it. The driver
   * caches it per cwd for `snapshotForCwd`.
   */
  readonly onWorkspaceConfig?: (
    workspaceId: string,
    state: ZCodeSchema.WorkspaceConfigState,
  ) => Effect.Effect<void>;
  /** Resolves a chat attachment to its stored path (ProviderHost seam). */
  readonly resolveAttachmentPath?: (attachment: ChatAttachment) => string | null;
  readonly resolveExtractedTextPath?:
    | ((path: string) => Effect.Effect<string | undefined>)
    | undefined;
  /** Wakes the parent thread when a provider-initiated turn starts on an idle session. */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

export const makeZcodeAdapterV2 = Effect.fn("makeZcodeAdapterV2")(function* (
  adapterOptions: ZcodeAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const settings = adapterOptions.settings;
  const continuationRequests = adapterOptions.continuationRequests ?? {
    offer: () => Effect.void,
  };

  const openClient: ZcodeAppServerClientOpener =
    adapterOptions.openClient ?? openZcodeAppServerClient;
  const resolveModelSelection = Effect.fnUntraced(function* (
    input: Omit<Parameters<typeof zcodeResolveModelSelection>[0], "registryModelIds">,
  ) {
    if (adapterOptions.models === undefined) return zcodeResolveModelSelection(input);
    return zcodeResolveModelSelection({
      ...input,
      registryModelIds: zcodeRegistryModelIds(yield* adapterOptions.models),
    });
  });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: adapterOptions.instanceId,
    driver: ZCODE_PROVIDER,
    getCapabilities: Effect.fn("ProviderAdapter.ProviderAdapter.getCapabilities")(() =>
      Effect.succeed(ZcodeProviderCapabilitiesV2),
    ),
    planSelectionTransition: Effect.fn("ProviderAdapter.ProviderAdapter.planSelectionTransition")(
      () => Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession: Effect.fn("ZcodeAdapterV2.openSession")(
      function* (input) {
        const scope = yield* Scope.Scope;
        const hostCwd = yield* HostProcess.WorkingDirectory;
        const workspaceId = input.runtimePolicy.cwd ?? hostCwd;
        const spawnInput = buildZcodeAppServerSpawnInput(
          settings,
          workspaceId,
          adapterOptions.environment,
        );
        const client = yield* openClient({
          command: spawnInput.command,
          args: spawnInput.args,
          cwd: spawnInput.cwd,
          env: spawnInput.env,
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const clientId = `t3-${input.providerSessionId}`;

        // Drain latch for every wire call. The process-kill finalizer
        // registered first inside openClient, so the scope's sequential LIFO
        // close runs this drain — transport and process still live — before
        // the kill; calls starting after `draining` get a local verdict.
        const wireDrain = yield* Ref.make({ draining: false, inFlight: 0 });
        const wireDrained = yield* Deferred.make<void>();
        const enterWire = Ref.modify(wireDrain, (state) =>
          state.draining
            ? ([false, state] as const)
            : ([true, { ...state, inFlight: state.inFlight + 1 }] as const),
        );
        const exitWire = Ref.modify(wireDrain, (state) => {
          const inFlight = state.inFlight - 1;
          return [inFlight === 0 && state.draining, { ...state, inFlight }] as const;
        }).pipe(
          Effect.flatMap((drained) =>
            drained ? Deferred.succeed(wireDrained, undefined) : Effect.void,
          ),
          Effect.asVoid,
        );
        // Post-`draining` verdicts: load ops fail fast (a createSession can't
        // "skip"), best-effort sends drop — the wire never sees either.
        const wireFail = <A, E, R>(
          op: Effect.Effect<A, E, R>,
        ): Effect.Effect<A, E | ProviderAdapter.ProviderAdapterProtocolError, R> =>
          Effect.acquireUseRelease(
            enterWire,
            (entered): Effect.Effect<A, E | ProviderAdapter.ProviderAdapterProtocolError, R> =>
              entered ? op : Effect.fail(protocolError("ZCode provider session is closing.")),
            (entered) => (entered ? exitWire : Effect.void),
          );
        const wireSkip = <A, E, R>(op: Effect.Effect<A, E, R>): Effect.Effect<A | void, E, R> =>
          Effect.acquireUseRelease(
            enterWire,
            (entered): Effect.Effect<A | void, E, R> => (entered ? op : Effect.void),
            (entered) => (entered ? exitWire : Effect.void),
          );
        const conversations = new Map<string, ZcodeConversation>();
        yield* Scope.addFinalizer(
          scope,
          Ref.modify(wireDrain, (state) => [
            state.inFlight === 0,
            { ...state, draining: true },
          ]).pipe(
            // firstSnapshot awaits hold no latch entry; fail their deferreds
            // in the drain so waiters settle here instead of riding their own
            // timeouts out to a dead process.
            Effect.tap(() =>
              Effect.forEach(
                conversations.values(),
                (conversation) =>
                  Deferred.fail(
                    conversation.firstSnapshot,
                    protocolError("ZCode provider session is closing."),
                  ),
                { discard: true },
              ),
            ),
            Effect.flatMap((drained) => (drained ? Effect.void : Deferred.await(wireDrained))),
          ),
        );

        // The CLI races each permission/userInput's legacy reverse request
        // against our resolveInteraction; an error response kills the race, so
        // hold each leg on a Deferred until the interaction settles.
        const heldInteractionLegs = new Map<string, Array<HeldInteractionLeg>>();
        const settledInteractionResponses = new Map<string, unknown>();
        const rememberSettledResponse = (interactionId: string, response: unknown) => {
          if (settledInteractionResponses.size >= SETTLED_RESPONSE_CACHE_LIMIT) {
            const oldest = settledInteractionResponses.keys().next().value;
            if (oldest !== undefined) settledInteractionResponses.delete(oldest);
          }
          settledInteractionResponses.set(interactionId, response);
        };
        const settleInteractionLegs = Effect.fnUntraced(function* (
          interactionId: string,
          response: unknown,
        ) {
          rememberSettledResponse(interactionId, response);
          const legs = heldInteractionLegs.get(interactionId) ?? [];
          heldInteractionLegs.delete(interactionId);
          for (const leg of legs) yield* Deferred.succeed(leg.deferred, response);
        });
        // A released session can never resolve its interactions; free the
        // held handler fibers (and the CLI's pending legs) instead of
        // parking them for the connection's lifetime.
        const settleSessionInteractionLegs = Effect.fnUntraced(function* (sessionId: string) {
          const released: Array<[HeldInteractionLeg, string]> = [];
          for (const [interactionId, legs] of heldInteractionLegs) {
            const owned = legs.filter((leg) => leg.sessionId === sessionId);
            if (owned.length === 0) continue;
            const remaining = legs.filter((leg) => leg.sessionId !== sessionId);
            if (remaining.length === 0) heldInteractionLegs.delete(interactionId);
            else heldInteractionLegs.set(interactionId, remaining);
            for (const leg of owned) released.push([leg, interactionId]);
          }
          for (const [leg, interactionId] of released) {
            rememberSettledResponse(interactionId, leg.expiredResponse);
            yield* Deferred.succeed(leg.deferred, leg.expiredResponse).pipe(Effect.ignore);
          }
        });
        const holdInteractionLeg = Effect.fnUntraced(function* <A>(
          interactionId: string,
          sessionId: string,
          expiredResponse: unknown,
        ) {
          const settled = settledInteractionResponses.get(interactionId) as A | undefined;
          if (settled !== undefined) return settled;
          const deferred = yield* Deferred.make<unknown>();
          const legs = heldInteractionLegs.get(interactionId) ?? [];
          legs.push({ sessionId, expiredResponse, deferred });
          heldInteractionLegs.set(interactionId, legs);
          return (yield* Deferred.await(deferred)) as A;
        });
        // params.requestId is the pending interaction's interactionId.
        yield* client.handleServerRequest(
          ZCodeRpc.SERVER_REQUEST_METHODS.interactionRequestPermission,
          (params) =>
            holdInteractionLeg<ZCodeSchema.ZCodePermissionResponse>(
              params.requestId,
              params.sessionId,
              { decision: "deny", reason: zcodePermissionDeniedReason() },
            ),
        );
        yield* client.handleServerRequest(
          ZCodeRpc.SERVER_REQUEST_METHODS.interactionRequestUserInput,
          (params) =>
            holdInteractionLeg<ZCodeSchema.ZCodeUserInputResponse>(
              params.requestId,
              params.sessionId,
              { action: "decline" },
            ),
        );

        // Without the account overlay the registry publishes zero executable
        // models and every sendText fails modelUnavailable. Push once per
        // process; requests self-gate on storage-ready.
        yield* wireFail(
          prepareZcodeAppServerConnection(client, {
            environment: spawnInput.env,
            fileSystem,
            path,
            revision: `t3-${input.providerSessionId}`,
            refreshReason: "t3-session-open",
          }),
        );
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: input.providerSessionId,
          driver: ZCODE_PROVIDER,
          providerInstanceId: adapterOptions.instanceId,
          status: "ready",
          cwd: workspaceId,
          model: input.modelSelection.model,
          capabilities: ZcodeProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
          Queue.offer(events, event).pipe(Effect.asVoid);
        // childSessionIds already given a T3 thread/provider thread pair.
        // The stored handles let a released child re-subscribe when the
        // parent still reports it running — a lost subscription is the
        // class of bug that leaves "running" zombies behind.
        const projectedChildren = new Map<
          string,
          {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly appThread: OrchestrationV2AppThread;
            readonly observedRootNativeItemId: string;
          }
        >();
        // Anchors recorded when a subagent row first projects under its
        // turn — enough to re-emit the same node/item/subagent ids when the
        // spawning turnHeader has fallen out of a resubscribed window.
        const subagentAnchors = new Map<
          NodeId,
          {
            readonly threadId: ThreadId;
            readonly runId: ActiveZcodeTurn["projectionRunId"];
            readonly rootNodeId: NodeId;
            readonly startedAt: DateTime.Utc;
            readonly ordinal: number;
            readonly nativeTurnId: string;
            readonly childSessionId: string | undefined;
            readonly subagentType: string;
          }
        >();
        // Children T3 knows are running, keyed by the session whose transcript
        // owns the `subagent` row: `subagents` state is per-conversation, and a
        // child session's own snapshot carries an empty running list.
        const runningSubagentChildren = new Map<string, string>();
        // T3 threads this session has seen by id — lets cold-restored
        // conversations recover their appThread without a new lookup.
        const knownAppThreads = new Map<ThreadId, OrchestrationV2AppThread>();
        const wire = new ZCodeWire.TopicWireFrameAssembler<unknown>(Schema.Unknown);
        // workspace-config seeds its publisher from a live session on first
        // subscribe, so subscribe only after a conversation exists — an early
        // subscribe would pin the empty catalog for the process lifetime.
        let workspaceConfigSubscribed = false;
        const ensureWorkspaceConfigSubscription = Effect.fnUntraced(function* () {
          if (adapterOptions.onWorkspaceConfig === undefined || workspaceConfigSubscribed) return;
          workspaceConfigSubscribed = true;
          yield* wireSkip(
            client
              .request(ZCodeRpc.V4_METHODS.conversationSubscribe, {
                topic: ZCodeSchema.workspaceConfigTopic(workspaceId),
                connectionId: clientId,
                clientMode: ZCODE_CLIENT_MODE,
              })
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("ZCode workspace-config subscribe failed", { cause }),
                ),
              ),
          );
        });

        const sendCommand = Effect.fn("ZcodeAdapterV2.sendCommand")(function* <
          T extends ZCodeSchema.CommandType,
        >(input: {
          readonly sessionId: string | null;
          readonly type: T;
          readonly payload: ZCodeSchema.CommandPayloadFor<T>;
        }): Effect.fn.Return<
          {
            readonly ack: ZCodeSchema.CommandAck;
            readonly envelope: ZCodeSchema.CommandEnvelopeFor<T>;
          },
          | ZCodeError.ZCodeAppServerError
          | Schema.SchemaError
          | ProviderAdapter.ProviderAdapterProtocolError
        > {
          const conversation =
            input.sessionId === null ? undefined : conversations.get(input.sessionId);
          const envelope = ZCodeSchema.makeCommandEnvelope({
            commandId: NodeCrypto.randomUUID(),
            clientId,
            sessionId: input.sessionId,
            ...(conversation !== undefined &&
            ZCodeSchema.COMMANDS_REQUIRING_BASE_REVISION.has(input.type)
              ? { baseRevision: conversation.revision }
              : {}),
            ...(conversation?.logEpoch != null && ZCodeSchema.ROW_TARGETING_COMMANDS.has(input.type)
              ? { baseLogEpoch: conversation.logEpoch }
              : {}),
            issuedAt: DateTime.toEpochMillis(yield* DateTime.now),
            type: input.type,
            payload: input.payload,
          } as ZCodeSchema.CommandEnvelopeFor<T>);
          const ack = yield* wireFail(
            client.request(ZCodeRpc.V4_METHODS.command, envelope as ZCodeSchema.CommandEnvelope),
          );
          return { ack, envelope };
        });

        const itemOrdinal = (turn: ActiveZcodeTurn, nativeItemId: string) => {
          const existing = turn.itemPositions.get(nativeItemId);
          if (existing !== undefined) return existing;
          const ordinal = turn.nextOrdinal++;
          turn.itemPositions.set(nativeItemId, ordinal);
          return ordinal;
        };

        const nodeFor = (
          turn: ActiveZcodeTurn,
          nativeItemId: string,
          kind: OrchestrationV2ExecutionNode["kind"],
          status: OrchestrationV2ExecutionNode["status"],
          completedAt: DateTime.Utc | null,
          runtimeRequestId?: OrchestrationV2RuntimeRequest["id"],
        ): OrchestrationV2ExecutionNode => ({
          id: idAllocator.derive.nodeFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId,
          }),
          threadId: turn.projectionThreadId,
          runId: turn.projectionRunId,
          parentNodeId: turn.rootNodeId,
          rootNodeId: turn.rootNodeId,
          kind,
          status,
          countsForRun: false,
          providerThreadId: turn.providerThread.id,
          providerTurnId: turn.providerTurnId,
          nativeItemRef: conversationRef(nativeItemId),
          runtimeRequestId: runtimeRequestId ?? null,
          checkpointScopeId: null,
          startedAt: turn.startedAt,
          completedAt,
        });

        const flushTextRow = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          row: ZCodeSchema.AssistantTextRow | ZCodeSchema.ReasoningRow,
        ) {
          const turn = conversation.turns.get(row.turnId);
          if (turn === undefined) return;
          const status = zcodeTurnItemStatusForText(row.state);
          const completed = status !== "running";
          const at = yield* DateTime.now;
          const nativeItemId = zcodeNativeItemId(row.turnId, row.rowId);
          const node = nodeFor(
            turn,
            zcodeNativeItemId(row.turnId, row.rowId),
            row.kind === "reasoning" ? "reasoning" : "assistant_message",
            rowStatusToNodeStatus(status),
            completed ? at : null,
          );
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId,
          });
          yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
          if (row.kind === "assistantText") {
            const message: OrchestrationV2ConversationMessage = {
              createdBy: "agent",
              creationSource: "provider",
              id: messageId,
              threadId: turn.projectionThreadId,
              runId: turn.projectionRunId,
              nodeId: node.id,
              role: "assistant",
              text: row.text,
              attachments: [],
              streaming: !completed,
              createdAt: turn.startedAt,
              updatedAt: at,
            };
            yield* emit({ type: "message.updated", driver: ZCODE_PROVIDER, message });
          }
          const turnItem: OrchestrationV2TurnItem =
            row.kind === "reasoning"
              ? {
                  id: turnItemId,
                  threadId: turn.projectionThreadId,
                  runId: turn.projectionRunId,
                  nodeId: node.id,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  nativeItemRef: node.nativeItemRef,
                  parentItemId: null,
                  ordinal: itemOrdinal(turn, nativeItemId),
                  status,
                  title: null,
                  startedAt: turn.startedAt,
                  completedAt: completed ? at : null,
                  updatedAt: at,
                  type: "reasoning",
                  text: row.text,
                  streaming: !completed,
                }
              : {
                  id: turnItemId,
                  threadId: turn.projectionThreadId,
                  runId: turn.projectionRunId,
                  nodeId: node.id,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  nativeItemRef: node.nativeItemRef,
                  parentItemId: null,
                  ordinal: itemOrdinal(turn, nativeItemId),
                  status,
                  title: null,
                  startedAt: turn.startedAt,
                  completedAt: completed ? at : null,
                  updatedAt: at,
                  type: "assistant_message",
                  messageId,
                  text: row.text,
                  streaming: !completed,
                };
          yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem });
        });

        // Buffered text flushes: row.delta mutates the model immediately;
        // turn_item.updated republishes on the codex cadence.
        const textFlushScheduled = new Set<string>();
        const scheduleTextFlush = (
          conversation: ZcodeConversation,
          rowId: number,
        ): Effect.Effect<void> => {
          const key = `${conversation.sessionId}:${rowId}`;
          if (textFlushScheduled.has(key)) return Effect.void;
          textFlushScheduled.add(key);
          return Effect.sleep(Duration.millis(ASSISTANT_FLUSH_MS)).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                textFlushScheduled.delete(key);
                const row = conversation.rows.get(rowId);
                if (row?.kind === "assistantText" || row?.kind === "reasoning") {
                  yield* flushTextRow(conversation, row);
                }
              }),
            ),
            Effect.forkIn(scope),
            Effect.asVoid,
          );
        };

        const emitProviderTurn = Effect.fnUntraced(function* (
          turn: ActiveZcodeTurn,
          status: OrchestrationV2ProviderTurn["status"],
          completedAt: DateTime.Utc | null,
        ) {
          yield* emit({
            type: "provider_turn.updated",
            driver: ZCODE_PROVIDER,
            threadId: turn.projectionThreadId,
            providerTurn: {
              id: turn.providerTurnId,
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.input?.attemptId ?? null,
              nativeTurnRef: {
                driver: ZCODE_PROVIDER,
                nativeId: turn.nativeTurnId,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: turn.startedAt,
              completedAt,
            },
          });
        });

        const finalizeInterruptedTurn = Effect.fn("ZcodeAdapterV2.finalizeInterruptedTurn")(
          function* (conversation: ZcodeConversation, turn: ActiveZcodeTurn) {
            const at = yield* DateTime.now;
            yield* finalizeTurn(conversation, turn, "interrupted", at);
          },
        );

        const finalizeTurn = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          turn: ActiveZcodeTurn,
          status: "completed" | "interrupted" | "failed",
          completedAt: DateTime.Utc,
          failureDetail?: string,
        ) {
          if (turn.terminalEmitted) return;
          turn.terminalEmitted = true;
          for (const row of conversation.rows.values()) {
            if (
              row.turnId === turn.nativeTurnId &&
              (row.kind === "assistantText" || row.kind === "reasoning")
            ) {
              yield* flushTextRow(conversation, row);
            }
          }
          yield* emitProviderTurn(turn, status, completedAt);
          if (turn.input === null) {
            // Observed (provider-native) turn: no T3 run owns it, so there is
            // no run-scoped `turn.terminal`. Settle the root_turn node instead.
            yield* emit({
              type: "node.updated",
              driver: ZCODE_PROVIDER,
              node: {
                id: turn.rootNodeId,
                threadId: turn.projectionThreadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: turn.rootNodeId,
                kind: "root_turn",
                status: turn.interrupted ? "interrupted" : status,
                countsForRun: false,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
                nativeItemRef:
                  turn.rootNativeItemId === undefined
                    ? null
                    : conversationRef(turn.rootNativeItemId),
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: turn.startedAt,
                completedAt,
              },
            });
          } else if (status === "failed") {
            yield* emit({
              type: "turn.terminal",
              driver: ZCODE_PROVIDER,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turn.providerTurnId,
              runOrdinal: turn.input.runOrdinal,
              failureItemOrdinal: itemOrdinal(turn, `terminal-failure:${turn.providerTurnId}`),
              status: "failed",
              failure: makeProviderFailure({
                message: failureDetail ?? "ZCode turn failed.",
                class: "provider_error",
              }),
              threadDisposition: "reusable",
            });
          } else {
            yield* emit({
              type: "turn.terminal",
              driver: ZCODE_PROVIDER,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turn.providerTurnId,
              runOrdinal: turn.input.runOrdinal,
              status: turn.interrupted ? "interrupted" : status,
              failure: null,
              threadDisposition: "reusable",
            });
          }
          yield* Deferred.succeed(turn.settled, undefined);
        });

        const adoptTurn = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          nativeTurnId: string,
          startedAt: DateTime.Utc,
          sourceCommandId?: string,
        ) {
          const existing = conversation.turns.get(nativeTurnId);
          if (existing !== undefined) return existing;
          const turn: ActiveZcodeTurn = {
            input: turnInput,
            nativeTurnId,
            sourceCommandId,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: ZCODE_PROVIDER,
              nativeTurnId,
            }),
            providerThread: turnInput.providerThread,
            providerTurnOrdinal: turnInput.providerTurnOrdinal,
            projectionThreadId: turnInput.threadId,
            projectionRunId: turnInput.runId,
            rootNodeId: turnInput.rootNodeId,
            startedAt,
            settled: yield* Deferred.make<void>(),
            itemPositions: new Map(),
            nextOrdinal: 0,
            terminalEmitted: false,
            interrupted: false,
          };
          conversation.turns.set(nativeTurnId, turn);
          conversation.nextProviderTurnOrdinal = Math.max(
            conversation.nextProviderTurnOrdinal,
            turnInput.providerTurnOrdinal + 1,
          );
          yield* emitProviderTurn(turn, "running", null);
          const queued = conversation.pendingRows.get(nativeTurnId) ?? [];
          conversation.pendingRows.delete(nativeTurnId);
          // Replay from the live row store: streaming deltas kept appending
          // to conversation.rows while the turn waited for adoption.
          for (const row of queued) {
            yield* projectRow(conversation, conversation.rows.get(row.rowId) ?? row);
          }
          return turn;
        });

        // A subagent child session's turns have no T3 input; they project
        // runless (runId null) into the child thread, the same shape codex
        // and claude use for native subagent transcripts.
        const adoptObservedTurn = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          nativeTurnId: string,
          startedAt: DateTime.Utc,
        ) {
          const existing = conversation.turns.get(nativeTurnId);
          if (existing !== undefined) return existing;
          const ordinal = conversation.nextProviderTurnOrdinal++;
          const rootNativeItemId =
            ordinal === 1
              ? (conversation.observedRootNativeItemId ?? `${conversation.sessionId}:thread-root`)
              : `${nativeTurnId}:thread-root`;
          const rootNodeId = idAllocator.derive.nodeFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId: rootNativeItemId,
          });
          const turn: ActiveZcodeTurn = {
            input: null,
            nativeTurnId,
            sourceCommandId: undefined,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: ZCODE_PROVIDER,
              nativeTurnId,
            }),
            providerThread: conversation.providerThread,
            providerTurnOrdinal: ordinal,
            projectionThreadId: conversation.providerThread.appThreadId!,
            projectionRunId: null,
            rootNodeId,
            rootNativeItemId,
            startedAt,
            settled: yield* Deferred.make<void>(),
            itemPositions: new Map(),
            nextOrdinal: 0,
            terminalEmitted: false,
            interrupted: false,
          };
          conversation.turns.set(nativeTurnId, turn);
          yield* emit({
            type: "node.updated",
            driver: ZCODE_PROVIDER,
            node: {
              id: rootNodeId,
              threadId: turn.projectionThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId,
              kind: "root_turn",
              status: "running",
              countsForRun: false,
              providerThreadId: conversation.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: conversationRef(rootNativeItemId),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt: null,
            },
          });
          yield* emitProviderTurn(turn, "running", null);
          const queued = conversation.pendingRows.get(nativeTurnId) ?? [];
          conversation.pendingRows.delete(nativeTurnId);
          for (const row of queued) yield* projectRow(conversation, row);
          return turn;
        });

        // Claude-shaped wake delivery: the CLI started a turn on an idle
        // session; hold it and offer a continuation so the parent thread gets
        // a real run that adopts the turn, instead of projecting it runless
        // against whatever run happens to still be subscribed.
        const retireWakeTurn = (
          conversation: ZcodeConversation,
          nativeTurnId: string,
        ): Effect.Effect<void> =>
          Effect.sync(() => {
            conversation.wakeTurns.delete(nativeTurnId);
            conversation.pendingRows.delete(nativeTurnId);
          });

        const latchWakeTurn = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          row: ZCodeSchema.TurnHeaderRow,
        ) {
          const threadId = conversation.providerThread.appThreadId;
          if (threadId === null || conversation.wakeTurns.has(row.turnId)) return;
          const latchedAt = DateTime.makeUnsafe(row.startedAt);
          conversation.wakeTurns.set(row.turnId, { origin: row.origin, latchedAt });
          yield* continuationRequests.offer({
            threadId,
            providerThreadId: conversation.providerThread.id,
            driver: ZCODE_PROVIDER,
            detail: null,
            notification: backgroundWorkNotification([
              { kind: "background_task", outcome: "completed" },
            ]),
            clearIfCurrent: () => retireWakeTurn(conversation, row.turnId),
            onRunEndedWithoutStarting: () => retireWakeTurn(conversation, row.turnId),
          });
        });

        // The continuation run claimed a latched wake: attribute the native
        // turn to that run, replaying its buffered rows under the run's ids.
        const adoptWakeTurn = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          nativeTurnId: string,
        ) {
          const latchedAt =
            conversation.wakeTurns.get(nativeTurnId)?.latchedAt ?? (yield* DateTime.now);
          conversation.wakeTurns.delete(nativeTurnId);
          const turn = yield* adoptTurn(conversation, turnInput, nativeTurnId, latchedAt);
          // A wake latched across a session-end patch never sees a later one.
          if (conversation.control?.sessionEnded === true && !turn.terminalEmitted) {
            yield* finalizeTurn(conversation, turn, "completed", yield* DateTime.now);
          }
          return turn;
        });

        const queuePendingRow = (
          conversation: ZcodeConversation,
          row: ZCodeSchema.ConversationRow,
        ) => {
          // Bounded: rows for a turnId that never gets adopted must not grow
          // without limit across a long-lived subscription.
          if (!conversation.pendingRows.has(row.turnId) && conversation.pendingRows.size >= 64) {
            const oldest = conversation.pendingRows.keys().next().value;
            if (oldest !== undefined) conversation.pendingRows.delete(oldest);
          }
          const pending = conversation.pendingRows.get(row.turnId) ?? [];
          if (pending.length === 0) conversation.pendingRows.set(row.turnId, pending);
          pending.push(row);
        };

        const applyToolCallRow = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          row: ZCodeSchema.ToolCallRow,
        ) {
          const turn = conversation.turns.get(row.turnId);
          if (turn === undefined) {
            queuePendingRow(conversation, row);
            return;
          }
          const at = yield* DateTime.now;
          const status = zcodeToolCallItemStatus(row.status);
          const completed = status !== "running" && status !== "waiting";
          const itemKind = zcodeToolItemKind(row.toolName);
          const approvalRequestId =
            row.approvalInteractionId === undefined
              ? undefined
              : conversation.interactions.get(row.approvalInteractionId)?.requestId;
          const node = nodeFor(
            turn,
            zcodeNativeItemId(row.turnId, row.rowId),
            "tool_call",
            rowStatusToNodeStatus(status),
            completed ? at : null,
            ...(approvalRequestId === undefined ? [] : [approvalRequestId]),
          );
          const nativeItemId = zcodeNativeItemId(row.turnId, row.rowId);
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId,
          });
          const base = {
            id: turnItemId,
            threadId: turn.projectionThreadId,
            runId: turn.projectionRunId,
            nodeId: node.id,
            providerThreadId: turn.providerThread.id,
            providerTurnId: turn.providerTurnId,
            nativeItemRef: node.nativeItemRef,
            parentItemId: null,
            ordinal: itemOrdinal(turn, nativeItemId),
            status,
            title: row.toolName,
            startedAt: turn.startedAt,
            completedAt: completed ? at : null,
            updatedAt: at,
          } as const;
          const turnItem: OrchestrationV2TurnItem =
            itemKind === "command_execution"
              ? {
                  ...base,
                  type: "command_execution",
                  input: zcodeToolCommandText(row),
                  ...(zcodeToolOutputText(row) === undefined
                    ? {}
                    : { output: zcodeToolOutputText(row) }),
                  ...(row.error === undefined ? {} : { outputIndicatesFailure: true }),
                }
              : itemKind === "file_change"
                ? {
                    ...base,
                    type: "file_change",
                    fileName: zcodeToolFilePath(row),
                  }
                : {
                    ...base,
                    type: "dynamic_tool",
                    toolName: row.toolName,
                    input: row.input ?? row.inputText,
                    ...(row.output === undefined ? {} : { output: row.output }),
                  };
          yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem });
        });

        const emitSystemNoticeForItem = Effect.fnUntraced(function* (
          turn: ActiveZcodeTurn,
          nativeItemId: string,
          text: string,
        ) {
          const at = yield* DateTime.now;
          const node = nodeFor(turn, nativeItemId, "system", "completed", at);
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: ZCODE_PROVIDER,
              nativeItemId,
            }),
            threadId: turn.projectionThreadId,
            runId: turn.projectionRunId,
            nodeId: node.id,
            providerThreadId: turn.providerThread.id,
            providerTurnId: turn.providerTurnId,
            nativeItemRef: node.nativeItemRef,
            parentItemId: null,
            ordinal: itemOrdinal(turn, nativeItemId),
            status: "completed",
            title: null,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "system_notice",
            message: text,
          };
          yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem });
        });

        const emitSystemNotice = (
          turn: ActiveZcodeTurn,
          row: ZCodeSchema.ConversationRow,
          text: string,
        ) => emitSystemNoticeForItem(turn, zcodeNativeItemId(row.turnId, row.rowId), text);

        const projectSubagentRow = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          row: ZCodeSchema.SubagentRow,
        ) {
          const at = yield* DateTime.now;
          const nativeItemId = zcodeNativeItemId(row.turnId, row.rowId);
          const subagentNodeId = idAllocator.derive.nodeFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId,
          });
          const turn = conversation.turns.get(row.turnId);
          // Resubscribed windows can drop the spawning turnHeader; the
          // anchor recorded at first projection replays the update under
          // the same ids instead of queueing forever (the zombie path).
          const projection =
            turn !== undefined
              ? {
                  threadId: turn.projectionThreadId,
                  runId: turn.projectionRunId,
                  rootNodeId: turn.rootNodeId,
                  startedAt: turn.startedAt,
                  ordinal: itemOrdinal(turn, nativeItemId),
                  nativeTurnId: row.turnId,
                  childSessionId: row.childSessionId,
                  subagentType: row.subagentType,
                }
              : subagentAnchors.get(subagentNodeId);
          if (projection === undefined) {
            queuePendingRow(conversation, row);
            return;
          }
          if (turn !== undefined) {
            subagentAnchors.set(subagentNodeId, projection);
          }
          const {
            threadId: projectionThreadId,
            runId: projectionRunId,
            rootNodeId,
            startedAt: turnStartedAt,
            ordinal,
          } = projection;
          const status =
            row.status === "running"
              ? "running"
              : row.status === "success"
                ? "completed"
                : row.status === "failed"
                  ? "failed"
                  : "cancelled";
          const completed = status !== "running";
          const childSessionId = row.childSessionId;
          if (childSessionId !== undefined) {
            if (status === "running") {
              runningSubagentChildren.set(childSessionId, conversation.sessionId);
            } else {
              runningSubagentChildren.delete(childSessionId);
            }
          }
          const childThreadId =
            childSessionId === undefined
              ? null
              : idAllocator.derive.threadFromProviderThread({
                  driver: ZCODE_PROVIDER,
                  nativeThreadId: childSessionId,
                  providerInstanceId: adapterOptions.instanceId,
                });
          const childProviderThreadId =
            childSessionId === undefined
              ? null
              : idAllocator.derive.providerThread({
                  driver: ZCODE_PROVIDER,
                  nativeThreadId: childSessionId,
                  providerInstanceId: adapterOptions.instanceId,
                });
          // A ZCode subagent is a real session: give it a T3 thread + provider
          // thread once, and subscribe while it runs so its status stays live.
          // For nested subagent rows under an observed turn there is no T3
          // input; the child's own thread + reported model stand in as parent.
          const parentThread =
            turn?.input?.appThread ?? (yield* resolveConversationAppThread(conversation));
          const childModelSelection =
            turn?.input?.modelSelection ??
            zcodeReportedModelSelection({
              config: conversation.config,
              instanceId: adapterOptions.instanceId,
            });
          let childProviderThread: OrchestrationV2ProviderThread | undefined;
          if (
            childSessionId !== undefined &&
            childThreadId !== null &&
            childProviderThreadId !== null &&
            parentThread !== undefined &&
            childModelSelection !== undefined &&
            !projectedChildren.has(childSessionId)
          ) {
            childProviderThread = {
              id: childProviderThreadId,
              driver: ZCODE_PROVIDER,
              providerInstanceId: adapterOptions.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: childThreadId,
              ownerNodeId: subagentNodeId,
              nativeThreadRef: conversationRef(childSessionId),
              nativeConversationHeadRef: null,
              status: status === "running" ? "active" : "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: {
                providerThreadId: conversation.providerThread.id,
                providerTurnId: idAllocator.derive.providerTurn({
                  driver: ZCODE_PROVIDER,
                  nativeTurnId: row.turnId,
                }),
              },
              pendingBackgroundTasks: [],
              contextUsage: null,
              nativeMetadata: null,
              goal: null,
              createdAt: at,
              updatedAt: at,
            };
            const childAppThread = makeSubagentChildThread({
              parentThread,
              childThreadId,
              parentNodeId: subagentNodeId,
              activeProviderThreadId: childProviderThread.id,
              providerInstanceId: adapterOptions.instanceId,
              modelSelection: childModelSelection,
              title: subagentThreadTitle({
                parentTitle: parentThread.title,
                title: row.subagentType,
                prompt: "",
                ordinal: turn?.providerTurnOrdinal ?? 1,
              }),
              now: at,
              createdBy: "agent",
              creationSource: "provider",
            });
            projectedChildren.set(childSessionId, {
              providerThread: childProviderThread,
              appThread: childAppThread,
              observedRootNativeItemId: `${nativeItemId}:thread-root`,
            });
            knownAppThreads.set(childThreadId, childAppThread);
            yield* emit({
              type: "app_thread.created",
              driver: ZCODE_PROVIDER,
              appThread: childAppThread,
            });
            yield* emit({
              type: "provider_thread.updated",
              driver: ZCODE_PROVIDER,
              providerThread: childProviderThread,
            });
          }
          // While the parent reports the child running it must stay
          // subscribed: a released-then-resumed child would otherwise lose
          // its frame stream and its terminal state would never arrive.
          if (
            row.status === "running" &&
            childSessionId !== undefined &&
            !conversations.has(childSessionId)
          ) {
            const projected = projectedChildren.get(childSessionId);
            if (projected !== undefined) {
              yield* ensureConversation(childSessionId, projected.providerThread, {
                appThread: projected.appThread,
                observedRootNativeItemId: projected.observedRootNativeItemId,
              }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("ZCode child session subscribe failed", {
                    cause,
                    sessionId: childSessionId,
                  }),
                ),
              );
            }
          }
          const subagent: OrchestrationV2Subagent = {
            id: subagentNodeId,
            threadId: projectionThreadId,
            runId: projectionRunId,
            parentNodeId: rootNodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: ZCODE_PROVIDER,
            providerInstanceId: adapterOptions.instanceId,
            providerThreadId: childProviderThreadId ?? conversation.providerThread.id,
            childThreadId,
            nativeTaskRef: conversationRef(nativeItemId),
            prompt: "",
            title: row.subagentType,
            model: null,
            status,
            result: row.summaryText.length > 0 ? row.summaryText : null,
            startedAt: turnStartedAt,
            completedAt: completed ? at : null,
            updatedAt: at,
          };
          yield* emit({ type: "subagent.updated", driver: ZCODE_PROVIDER, subagent });
          const node: OrchestrationV2ExecutionNode = {
            id: subagentNodeId,
            threadId: projectionThreadId,
            runId: projectionRunId,
            parentNodeId: rootNodeId,
            rootNodeId,
            kind: "subagent",
            status: rowStatusToNodeStatus(status),
            countsForRun: false,
            providerThreadId: conversation.providerThread.id,
            providerTurnId:
              turn?.providerTurnId ??
              idAllocator.derive.providerTurn({
                driver: ZCODE_PROVIDER,
                nativeTurnId: row.turnId,
              }),
            nativeItemRef: conversationRef(nativeItemId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: turnStartedAt,
            completedAt: completed ? at : null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: ZCODE_PROVIDER,
              nativeItemId,
            }),
            threadId: projectionThreadId,
            runId: projectionRunId,
            nodeId: node.id,
            providerThreadId: conversation.providerThread.id,
            providerTurnId:
              turn?.providerTurnId ??
              idAllocator.derive.providerTurn({
                driver: ZCODE_PROVIDER,
                nativeTurnId: row.turnId,
              }),
            nativeItemRef: node.nativeItemRef,
            parentItemId: null,
            ordinal,
            status,
            title: row.subagentType,
            startedAt: turnStartedAt,
            completedAt: completed ? at : null,
            updatedAt: at,
            type: "subagent",
            subagentId: subagentNodeId,
            origin: "provider_native",
            driver: ZCODE_PROVIDER,
            providerInstanceId: adapterOptions.instanceId,
            childThreadId,
            prompt: "",
            result: row.summaryText.length > 0 ? row.summaryText : null,
          };
          yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem });
        });

        // Completion rides the `subagents` state, not always a terminal
        // row: an ended child simply leaves the running list. Reconcile
        // that into a terminal projection — the zombies otherwise stick.
        const reconcileEndedSubagents = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
        ) {
          const subagents = conversation.subagents;
          if (subagents === undefined || runningSubagentChildren.size === 0) return;
          const runningIds = new Set(subagents.running.map((summary) => summary.childSessionId));
          for (const [childSessionId, ownerSessionId] of runningSubagentChildren) {
            if (ownerSessionId !== conversation.sessionId) continue;
            if (runningIds.has(childSessionId)) continue;
            runningSubagentChildren.delete(childSessionId);
            const projected = projectedChildren.get(childSessionId);
            if (projected === undefined) continue;
            const nativeItemId = projected.observedRootNativeItemId.replace(/:thread-root$/, "");
            const subagentNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: ZCODE_PROVIDER,
              nativeItemId,
            });
            const anchor = subagentAnchors.get(subagentNodeId);
            if (anchor === undefined) continue;
            const at = yield* DateTime.now;
            const phase = conversations.get(childSessionId)?.control?.phase;
            const status =
              phase === "error"
                ? "failed"
                : phase === "completedInterrupted"
                  ? "cancelled"
                  : "completed";
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ZCODE_PROVIDER,
              nativeTurnId: anchor.nativeTurnId,
            });
            const childThreadId = projected.providerThread.appThreadId;
            const subagent: OrchestrationV2Subagent = {
              id: subagentNodeId,
              threadId: anchor.threadId,
              runId: anchor.runId,
              parentNodeId: anchor.rootNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: ZCODE_PROVIDER,
              providerInstanceId: adapterOptions.instanceId,
              providerThreadId: projected.providerThread.id,
              childThreadId,
              nativeTaskRef: conversationRef(nativeItemId),
              prompt: "",
              title: anchor.subagentType,
              model: null,
              status,
              result: null,
              startedAt: anchor.startedAt,
              completedAt: at,
              updatedAt: at,
            };
            yield* emit({ type: "subagent.updated", driver: ZCODE_PROVIDER, subagent });
            const node: OrchestrationV2ExecutionNode = {
              id: subagentNodeId,
              threadId: anchor.threadId,
              runId: anchor.runId,
              parentNodeId: anchor.rootNodeId,
              rootNodeId: anchor.rootNodeId,
              kind: "subagent",
              status: rowStatusToNodeStatus(status),
              countsForRun: false,
              providerThreadId: conversation.providerThread.id,
              providerTurnId,
              nativeItemRef: conversationRef(nativeItemId),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: anchor.startedAt,
              completedAt: at,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: ZCODE_PROVIDER,
                nativeItemId,
              }),
              threadId: anchor.threadId,
              runId: anchor.runId,
              nodeId: node.id,
              providerThreadId: conversation.providerThread.id,
              providerTurnId,
              nativeItemRef: node.nativeItemRef,
              parentItemId: null,
              ordinal: anchor.ordinal,
              status,
              title: anchor.subagentType,
              startedAt: anchor.startedAt,
              completedAt: at,
              updatedAt: at,
              type: "subagent",
              subagentId: subagentNodeId,
              origin: "provider_native",
              driver: ZCODE_PROVIDER,
              providerInstanceId: adapterOptions.instanceId,
              childThreadId,
              prompt: "",
              result: null,
            };
            yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
            yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem });
          }
        });

        const projectRow = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          row: ZCodeSchema.ConversationRow,
          deliveredLive?: boolean,
        ): Effect.fn.Return<void> {
          if (row.kind === "turnHeader") {
            const status = zcodeProviderTurnStatus(row.state);
            const sourceCommandId = row.sourceCommandId;
            const pending =
              sourceCommandId === undefined || sourceCommandId === null
                ? undefined
                : conversation.pendingInputs.get(sourceCommandId);
            let turn = conversation.turns.get(row.turnId);
            if (turn === undefined && pending !== undefined && sourceCommandId != null) {
              conversation.pendingInputs.delete(sourceCommandId);
              turn = yield* adoptTurn(
                conversation,
                pending,
                row.turnId,
                DateTime.makeUnsafe(row.startedAt),
                sourceCommandId,
              );
            }
            if (turn === undefined && isZcodeChildConversation(conversation)) {
              turn = yield* adoptObservedTurn(
                conversation,
                row.turnId,
                DateTime.makeUnsafe(row.startedAt),
              );
            }
            if (turn === undefined && ZCODE_WAKE_TURN_ORIGINS.has(row.origin)) {
              // A wake on a root conversation latches for the continuation
              // run and buffers its rows, terminal header included. Terminal
              // headers with no latch are history: re-projecting them runless
              // would strip the run attribution the original turn recorded.
              if (
                !conversation.wakeTurns.has(row.turnId) &&
                row.executionKind !== "controlOnly" &&
                // A coalesced wake can first appear as a terminal header on
                // the live stream; only snapshot history is skipped.
                (row.state === "running" || deliveredLive === true)
              ) {
                yield* latchWakeTurn(conversation, row);
              }
              if (conversation.wakeTurns.has(row.turnId)) {
                queuePendingRow(conversation, row);
              }
              return;
            }
            if (turn === undefined) return;
            if (status === "running") {
              yield* emitProviderTurn(turn, "running", null);
              return;
            }
            const completedAt = DateTime.makeUnsafe(row.endedAt ?? row.startedAt);
            // control.lastError lands in a state.updated patch that can follow
            // the failed turnHeader in the same frame; defer so the failure
            // text is read after the whole payload applied.
            if (status === "failed") {
              conversation.deferredFailures.push({ turn, completedAt });
              return;
            }
            yield* finalizeTurn(conversation, turn, status, completedAt);
            return;
          }

          if (row.kind === "assistantText" || row.kind === "reasoning") {
            yield* flushTextRow(conversation, row);
            return;
          }
          if (row.kind === "toolCall") {
            yield* applyToolCallRow(conversation, row);
            return;
          }
          if (row.kind === "subagent") {
            yield* projectSubagentRow(conversation, row);
            return;
          }

          const turn = conversation.turns.get(row.turnId);
          if (row.kind === "userInput") {
            // T3-owned inputs already live in the transcript; foreign-origin
            // inputs (background results, goals, mailbox) project as notices.
            const ours =
              row.clientId === clientId ||
              (row.sourceCommandId !== undefined &&
                conversation.pendingInputs.has(row.sourceCommandId));
            if (ours || turn === undefined) return;
            if (turn.input === null) {
              // Observed child turn: the upstream-injected prompt is the
              // child's own user message, not a notice.
              const nativeItemId = zcodeNativeItemId(row.turnId, row.rowId);
              const artifacts = makeSubagentConversationArtifacts({
                messageId: idAllocator.derive.messageFromProviderItem({
                  driver: ZCODE_PROVIDER,
                  nativeItemId,
                }),
                turnItemId: idAllocator.derive.turnItemFromProviderItem({
                  driver: ZCODE_PROVIDER,
                  nativeItemId,
                }),
                threadId: turn.projectionThreadId,
                rootNodeId: turn.rootNodeId,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
                nativeItemRef: conversationRef(nativeItemId),
                role: "user",
                text: row.text,
                ordinal: itemOrdinal(turn, nativeItemId),
                now: DateTime.makeUnsafe(row.createdAt),
              });
              yield* emit({
                type: "message.updated",
                driver: ZCODE_PROVIDER,
                message: artifacts.message,
              });
              yield* emit({
                type: "turn_item.updated",
                driver: ZCODE_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              return;
            }
            yield* emitSystemNotice(turn, row, row.text);
            return;
          }
          if (row.kind === "timelineMarker") {
            if (turn === undefined || row.marker.type === "compact") {
              if (turn === undefined) return;
            }
            if (row.marker.type === "compact") {
              const at = yield* DateTime.now;
              const nativeItemId = zcodeNativeItemId(row.turnId, row.rowId);
              const status =
                row.marker.status === "running"
                  ? ("running" as const)
                  : row.marker.status === "failed" || row.marker.status === "cancelled"
                    ? ("failed" as const)
                    : ("completed" as const);
              const node = nodeFor(
                turn,
                zcodeNativeItemId(row.turnId, row.rowId),
                "system",
                status === "running" ? "running" : status === "completed" ? "completed" : "failed",
                status === "running" ? null : at,
              );
              const turnItem: OrchestrationV2TurnItem = {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: ZCODE_PROVIDER,
                  nativeItemId,
                }),
                threadId: turn.projectionThreadId,
                runId: turn.projectionRunId,
                nodeId: node.id,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
                nativeItemRef: node.nativeItemRef,
                parentItemId: null,
                ordinal: itemOrdinal(turn, nativeItemId),
                status,
                title: "Compaction",
                startedAt: turn.startedAt,
                completedAt: status === "running" ? null : at,
                updatedAt: at,
                type: "compaction",
                driver: ZCODE_PROVIDER,
                ...(row.marker.tokensBefore === undefined
                  ? {}
                  : { beforeTokenCount: row.marker.tokensBefore }),
                ...(row.marker.tokensAfter === undefined
                  ? {}
                  : { afterTokenCount: row.marker.tokensAfter }),
              };
              yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
              yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem });
              return;
            }
            yield* emitSystemNotice(turn, row, zcodeTimelineMarkerText(row.marker));
            return;
          }
          if (row.kind === "hookInvocation") {
            if (turn === undefined) return;
            const at = yield* DateTime.now;
            const nativeItemId = zcodeNativeItemId(row.turnId, row.rowId);
            const status =
              row.state === "running" ? "running" : row.state === "failed" ? "failed" : "completed";
            const node = nodeFor(
              turn,
              zcodeNativeItemId(row.turnId, row.rowId),
              "hook",
              status,
              status === "running" ? null : at,
            );
            const turnItem: OrchestrationV2TurnItem = {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: ZCODE_PROVIDER,
                nativeItemId,
              }),
              threadId: turn.projectionThreadId,
              runId: turn.projectionRunId,
              nodeId: node.id,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: node.nativeItemRef,
              parentItemId: null,
              ordinal: itemOrdinal(turn, nativeItemId),
              status,
              title: `Hook ${row.hookEventName}`,
              startedAt: turn.startedAt,
              completedAt: status === "running" ? null : at,
              updatedAt: at,
              type: "dynamic_tool",
              toolName: `hook:${row.hookEventName}`,
              input: { executions: row.executions.length },
            };
            yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
            yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem });
            return;
          }
          if (row.kind === "artifact" && turn !== undefined) {
            yield* emitSystemNotice(turn, row, `Created artifact ${row.displayName}.`);
          }
        });

        const requestKindForInteraction = (
          interaction: ZCodeSchema.PendingInteraction,
        ): OrchestrationV2RuntimeRequest["kind"] =>
          interaction.kind === "userInput"
            ? interaction.payload.kind === "userInput" &&
              interaction.payload.toolName === ZCODE_MCP_ELICITATION_TOOL_NAME
              ? "mcp-elicitation"
              : "user_input"
            : interaction.payload.kind === "permission"
              ? zcodeRequestKindForTool(interaction.payload.toolName)
              : "permission";

        const interactionThreadId = (
          conversation: ZcodeConversation,
          turn: ActiveZcodeTurn | undefined,
        ) => turn?.projectionThreadId ?? conversation.providerThread.appThreadId;

        const userInputItemQuestions = (
          payload: ZCodeSchema.UserInputRequestPayload,
          projected: ReadonlyArray<ZcodeProjectedQuestion>,
        ): ReadonlyArray<OrchestrationV2UserInputQuestion> =>
          payload.questions !== undefined && payload.questions.length > 0
            ? payload.questions.map((question, index) => {
                const draft =
                  payload.answerDrafts?.[`answer_${index}`] ??
                  payload.answerDrafts?.[String(index)];
                return {
                  id: projected[index]?.id ?? `question-${index + 1}`,
                  header: question.header || `Question ${index + 1}`,
                  question: question.question,
                  options: question.options.map((option, optionIndex) => ({
                    label: option.label || `Option ${optionIndex + 1}`,
                    description: option.description ?? option.label,
                    value: option.value,
                    ...(option.preview === undefined ? {} : { preview: option.preview }),
                  })),
                  ...(question.multiSelect === undefined
                    ? {}
                    : { multiSelect: question.multiSelect }),
                  allowCustomAnswer: payload.freeText,
                  ...(draft !== undefined && draft.length > 0
                    ? { initialAnswer: draft.join(", ") }
                    : {}),
                };
              })
            : [
                {
                  id: "answer",
                  header: payload.toolName ?? "Input",
                  question: payload.prompt,
                  options: (payload.options ?? []).map((option) => ({
                    label: option.label,
                    description: option.label,
                    value: option.optionId,
                  })),
                  allowCustomAnswer: payload.freeText,
                },
              ];

        const interactionTurnItem = (
          conversation: ZcodeConversation,
          record: PendingInteractionRecord,
          turn: ActiveZcodeTurn,
          status: OrchestrationV2TurnItem["status"],
          at: DateTime.Utc,
        ): OrchestrationV2TurnItem => {
          const interaction = record.interaction;
          const base = {
            id: idAllocator.derive.approvalTurnItem({ requestId: record.requestId }),
            threadId: turn.projectionThreadId,
            runId: turn.projectionRunId,
            nodeId: idAllocator.derive.approvalNode({ requestId: record.requestId }),
            providerThreadId: turn.providerThread.id,
            providerTurnId: turn.providerTurnId,
            nativeItemRef: conversationRef(record.nativeItemId),
            parentItemId: null,
            ordinal: itemOrdinal(turn, record.nativeItemId),
            status,
            title: null,
            startedAt: record.createdAt,
            completedAt: status === "waiting" ? null : at,
            updatedAt: at,
          } as const;
          if (interaction.kind === "userInput" && interaction.payload.kind === "userInput") {
            return {
              ...base,
              type: "user_input_request",
              requestId: record.requestId,
              questions: [...userInputItemQuestions(interaction.payload, record.questions ?? [])],
            };
          }
          const prompt =
            interaction.payload.kind === "permission"
              ? interaction.payload.summary
              : interaction.payload.kind === "workspaceHookReview"
                ? zcodeHookReviewPrompt(interaction.payload)
                : "ZCode requests approval.";
          const options: Array<ProviderApprovalOption> =
            interaction.payload.kind === "permission"
              ? [...zcodeApprovalOptions(interaction.payload)]
              : [
                  { decision: "accept", label: "Trust hooks" },
                  { decision: "decline", label: "Not now" },
                ];
          const requestKind: ProviderRequestKind =
            interaction.payload.kind === "permission"
              ? zcodeRequestKindForTool(interaction.payload.toolName)
              : "permission";
          return {
            ...base,
            type: "approval_request",
            requestId: record.requestId,
            requestKind,
            prompt,
            options,
            // The wire can still surface a prompt in yolo (ask rules, provider
            // checks); flag it rather than pretending the mode asked.
            ...(conversation.config?.mode === "yolo"
              ? { fullAccessOverride: "provider_check" as const }
              : {}),
          };
        };

        const interactionNode = (
          record: PendingInteractionRecord,
          turn: ActiveZcodeTurn,
          status: OrchestrationV2ExecutionNode["status"],
          completedAt: DateTime.Utc | null,
        ): OrchestrationV2ExecutionNode => ({
          id: idAllocator.derive.approvalNode({ requestId: record.requestId }),
          threadId: turn.projectionThreadId,
          runId: turn.projectionRunId,
          parentNodeId: turn.rootNodeId,
          rootNodeId: turn.rootNodeId,
          kind: record.interaction.kind === "userInput" ? "user_input_request" : "approval_request",
          status,
          countsForRun: false,
          providerThreadId: turn.providerThread.id,
          providerTurnId: turn.providerTurnId,
          nativeItemRef: conversationRef(record.nativeItemId),
          runtimeRequestId: record.requestId,
          checkpointScopeId: null,
          startedAt: record.createdAt,
          completedAt,
        });

        const emitInteractionItems = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          record: PendingInteractionRecord,
          turn: ActiveZcodeTurn,
          status: "waiting" | "completed",
          at: DateTime.Utc,
        ) {
          yield* emit({
            type: "node.updated",
            driver: ZCODE_PROVIDER,
            node: interactionNode(record, turn, status, status === "waiting" ? null : at),
          });
          yield* emit({
            type: "turn_item.updated",
            driver: ZCODE_PROVIDER,
            turnItem: interactionTurnItem(conversation, record, turn, status, at),
          });
        });

        const emitInteractionRequest = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          record: PendingInteractionRecord,
          status: "pending" | "resolved",
          at: DateTime.Utc,
          extras?: {
            readonly decision?: ProviderApprovalDecision;
            readonly answers?: Record<string, unknown>;
          },
        ) {
          const threadId = interactionThreadId(conversation, record.turn);
          yield* emit({
            type: "runtime_request.updated",
            driver: ZCODE_PROVIDER,
            ...(threadId === null ? {} : { threadId }),
            runtimeRequest: {
              id: record.requestId,
              nodeId: idAllocator.derive.approvalNode({ requestId: record.requestId }),
              providerTurnId: record.turn?.providerTurnId ?? null,
              nativeRequestRef: {
                driver: ZCODE_PROVIDER,
                nativeId: record.interaction.interactionId,
                strength: "strong",
              },
              kind: requestKindForInteraction(record.interaction),
              status,
              responseCapability:
                status === "pending"
                  ? {
                      type: "live",
                      providerSessionId: input.providerSessionId,
                      ...(record.interaction.payload.kind === "permission" &&
                      record.interaction.payload.freeText === true
                        ? { supportsFeedback: true }
                        : {}),
                    }
                  : { type: "not_resumable", reason: "Resolved." },
              createdAt: record.createdAt,
              resolvedAt: status === "pending" ? null : at,
              ...(extras?.decision === undefined ? {} : { decision: extras.decision }),
              ...(extras?.answers === undefined ? {} : { answers: extras.answers }),
            },
          });
        });

        // Held legacy legs of an interaction that vanished upstream get a
        // decline-equivalent response; the CLI already settled the request and
        // drops the late frame, so this only frees our handler fibers.
        const interactionExpiredResponse = (interaction: ZCodeSchema.PendingInteraction): unknown =>
          interaction.payload.kind === "permission"
            ? { decision: "deny", reason: zcodePermissionDeniedReason() }
            : { action: "decline" };

        const settleInteraction = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          record: PendingInteractionRecord,
          response: unknown,
          extras?: {
            readonly decision?: ProviderApprovalDecision;
            readonly answers?: Record<string, unknown>;
          },
        ) {
          if (record.settled) return;
          record.settled = true;
          yield* settleInteractionLegs(record.interaction.interactionId, response);
          const at = yield* DateTime.now;
          if (record.turn !== undefined) {
            yield* emitInteractionItems(conversation, record, record.turn, "completed", at);
          }
          yield* emitInteractionRequest(
            conversation,
            record,
            "resolved",
            at,
            ...(extras === undefined ? [] : [extras]),
          );
        });

        const syncInteractions = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          next: ReadonlyArray<ZCodeSchema.PendingInteraction>,
        ): Effect.fn.Return<void, IdAllocator.IdAllocatorV2AllocationError> {
          const previous = new Set(conversation.interactions.keys());
          conversation.pendingInteractions = next;
          for (const interaction of next) {
            previous.delete(interaction.interactionId);
            const existing = conversation.interactions.get(interaction.interactionId);
            if (existing !== undefined) {
              // Whole-array patches rebuild entries only on change; a payload
              // change (hook generations, answer drafts) refreshes the card.
              if (existing.interaction.payload !== interaction.payload) {
                existing.interaction = interaction;
                existing.questions =
                  interaction.payload.kind === "userInput"
                    ? zcodeProjectedQuestions(interaction.payload)
                    : undefined;
                if (!existing.settled && existing.turn !== undefined) {
                  const at = yield* DateTime.now;
                  yield* emitInteractionItems(conversation, existing, existing.turn, "waiting", at);
                }
              } else {
                existing.interaction = interaction;
              }
              continue;
            }
            // Sessions can raise interactions outside any turn (hook reviews at
            // session start); those still need a T3 card, just no turn items.
            const anchorTurn =
              interaction.anchorRowId === null
                ? undefined
                : (conversation.rows.get(interaction.anchorRowId)?.turnId ?? undefined);
            const turn =
              anchorTurn === undefined
                ? [...conversation.turns.values()].at(-1)
                : conversation.turns.get(anchorTurn);
            const requestId = yield* idAllocator.allocate.runtimeRequest({
              driver: ZCODE_PROVIDER,
              ...(turn === undefined ? {} : { providerTurnId: turn.providerTurnId }),
              nativeRequestId: interaction.interactionId,
            });
            const record: PendingInteractionRecord = {
              requestId,
              nativeItemId: `interaction:${interaction.interactionId}`,
              turn,
              interaction,
              questions:
                interaction.payload.kind === "userInput"
                  ? zcodeProjectedQuestions(interaction.payload)
                  : undefined,
              settled: false,
              createdAt: yield* DateTime.now,
            };
            conversation.interactions.set(interaction.interactionId, record);
            if (turn !== undefined) {
              yield* emitInteractionItems(conversation, record, turn, "waiting", record.createdAt);
            }
            yield* emitInteractionRequest(conversation, record, "pending", record.createdAt);
          }
          // Interactions that left the pending set resolved or expired upstream
          // (another client answered, auto-resolution fired, the flow ended).
          for (const gone of previous) {
            const record = conversation.interactions.get(gone);
            if (record === undefined) continue;
            conversation.interactions.delete(gone);
            yield* settleInteraction(
              conversation,
              record,
              interactionExpiredResponse(record.interaction),
            );
          }
        });

        const emitProviderThread = Effect.fnUntraced(function* (conversation: ZcodeConversation) {
          const control = conversation.control;
          const status: OrchestrationV2ProviderThread["status"] =
            control === null || control.sessionEnded
              ? "idle"
              : control.phase === "error"
                ? "error"
                : control.phase === "running" || control.phase === "prewarming"
                  ? "active"
                  : "idle";
          const usage = conversation.usage;
          const reportedModel = zcodeReportedModelSelection({
            config: conversation.config,
            instanceId: adapterOptions.instanceId,
          });
          const updatedAt = yield* DateTime.now;
          yield* emit({
            type: "provider_thread.updated",
            driver: ZCODE_PROVIDER,
            providerThread: {
              ...conversation.providerThread,
              status,
              updatedAt,
              // Codex parity: the wire `goal` state surface drives the
              // thread's goal card; it rides patches, not rows.
              goal: zcodeProviderGoal(conversation.goal),
              ...(reportedModel === undefined
                ? {}
                : {
                    nativeMetadata: {
                      ...conversation.providerThread.nativeMetadata,
                      modelSelection: reportedModel,
                    },
                  }),
              ...(usage === null
                ? {}
                : {
                    contextUsage: {
                      usedTokens: usage.contextWindow?.usedTokens ?? 0,
                      ...(usage.contextWindow === null
                        ? {}
                        : { maxTokens: usage.contextWindow.maxTokens }),
                      inputTokens: usage.cumulative.inputTokens,
                      outputTokens: usage.cumulative.outputTokens,
                      cachedInputTokens: usage.cumulative.cacheReadTokens,
                    },
                  }),
            },
          });
        });

        // A guide that fell back to the deferred FIFO runs as a new turn T3
        // cannot attach to a run; retract it and say so on the steered turn.
        const inspectQueueForSteerFallback = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          queue: ZCodeSchema.QueueState,
        ) {
          conversation.queue = queue;
          if (conversation.steerDeliveryWatch.size === 0) return;
          for (const item of queue.items) {
            const turn = conversation.steerDeliveryWatch.get(item.sourceCommandId);
            if (turn === undefined || item.delivery.admitted !== "queue") continue;
            conversation.steerDeliveryWatch.delete(item.sourceCommandId);
            yield* sendCommand({
              sessionId: conversation.sessionId,
              type: "deleteQueueItem",
              payload: { queueItemId: item.queueItemId },
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("ZCode queue retract after steer fallback failed", { cause }),
              ),
            );
            yield* emitSystemNoticeForItem(
              turn,
              `${turn.nativeTurnId}:queue:${item.queueItemId}`,
              "Steering input fell back to the queue and was removed; resend it as a new message.",
            );
          }
        });

        // A guide admitted startNow began a turn T3 cannot attach; cancel the
        // foreign execution once its activeWorks entry publishes the id.
        const inspectActiveWorksForForeignStart = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          control: ZCodeSchema.SessionControl,
        ) {
          conversation.control = control;
          if (conversation.foreignStartCancels.size === 0) return;
          for (const work of control.activeWorks) {
            const commandId = work.sourceCommandId;
            const executionId = work.foregroundExecutionId;
            if (
              commandId === undefined ||
              executionId === undefined ||
              !conversation.foreignStartCancels.has(commandId)
            )
              continue;
            conversation.foreignStartCancels.delete(commandId);
            yield* sendCommand({
              sessionId: conversation.sessionId,
              type: "stop",
              payload: { expectedForegroundExecutionId: executionId },
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("ZCode foreign-turn stop after late steer failed", { cause }),
              ),
            );
          }
        });

        // `sessionEnded` is a state truth, not a row: turns whose terminal
        // turnHeader never arrives (recovery after missed frames) stay open
        // otherwise — the same zombie class as dropped subagents.
        const finalizeEndedSessionTurns = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
        ) {
          if (conversation.control?.sessionEnded !== true) return;
          for (const turn of conversation.turns.values()) {
            if (!turn.terminalEmitted) {
              const at = yield* DateTime.now;
              yield* finalizeTurn(conversation, turn, "completed", at);
            }
          }
        });

        const applySnapshot = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          snapshot: ZCodeSchema.ConversationSnapshot,
        ): Effect.fn.Return<void, IdAllocator.IdAllocatorV2AllocationError> {
          conversation.revision = snapshot.revision;
          conversation.logEpoch = snapshot.logEpoch;
          conversation.control = snapshot.control;
          conversation.config = snapshot.config;
          conversation.inputRouting = snapshot.inputRouting;
          conversation.usage = snapshot.usage;
          conversation.rowsTotalCount = snapshot.rows.totalCount;
          conversation.rowsFirstRowId = snapshot.rows.firstRowId;
          conversation.backgroundWorks = snapshot.backgroundWorks;
          conversation.subagents = snapshot.subagents;
          conversation.goal = snapshot.goal;
          for (const row of snapshot.rows.window) {
            conversation.rows.set(row.rowId, row);
          }
          yield* inspectQueueForSteerFallback(conversation, snapshot.queue);
          yield* inspectActiveWorksForForeignStart(conversation, snapshot.control);
          yield* syncInteractions(conversation, snapshot.pendingInteractions);
          for (const row of snapshot.rows.window) {
            if (
              conversation.wakeTurns.has(row.turnId) &&
              !conversation.turns.has(row.turnId) &&
              row.kind !== "turnHeader"
            ) {
              queuePendingRow(conversation, row);
              continue;
            }
            yield* projectRow(conversation, row);
          }
          yield* finalizeEndedSessionTurns(conversation);
          yield* reconcileEndedSubagents(conversation);
          yield* emitProviderThread(conversation);
          yield* Deferred.succeed(conversation.firstSnapshot, undefined).pipe(Effect.ignore);
        });

        const applyDelta = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          delta: ZCodeSchema.ConversationDelta,
        ): Effect.fn.Return<void, IdAllocator.IdAllocatorV2AllocationError> {
          if (delta.op === "row.appended" || delta.op === "row.upserted") {
            conversation.rows.set(delta.row.rowId, delta.row);
            // Same interval accounting as upstream apply.ts: appends grow
            // the total row count and seed the first-row anchor once.
            if (delta.op === "row.appended") {
              conversation.rowsTotalCount += 1;
              conversation.rowsFirstRowId ??= delta.row.rowId;
            }
            if (
              conversation.wakeTurns.has(delta.row.turnId) &&
              !conversation.turns.has(delta.row.turnId)
            ) {
              queuePendingRow(conversation, delta.row);
              return;
            }
            // Claude-shaped idle buffering: with no turn of ours in flight,
            // rows of a turn whose header has not arrived yet (a coalesced
            // wake) wait for the latch instead of projecting against nothing.
            if (
              delta.row.kind !== "turnHeader" &&
              conversation.providerThread.ownerNodeId === null &&
              conversation.pendingInputs.size === 0 &&
              !conversation.turns.has(delta.row.turnId) &&
              ![...conversation.turns.values()].some((turn) => !turn.terminalEmitted)
            ) {
              queuePendingRow(conversation, delta.row);
              return;
            }
            yield* projectRow(conversation, delta.row, true);
            return;
          }
          if (delta.op === "row.removed") {
            let removedTurnBoundary = false;
            let removedCount = 0;
            for (const [rowId, row] of conversation.rows) {
              if (rowId >= delta.fromRowId) {
                if (row.kind === "turnHeader") removedTurnBoundary = true;
                conversation.rows.delete(rowId);
                removedCount += 1;
              }
            }
            // Upstream apply.ts keeps the paging anchor honest: a rewind
            // that cuts the entire active branch resets count + firstRowId
            // (old firstRowId would read as a loadable gap); a partial
            // trim only shrinks the count.
            const removesEntireActiveBranch =
              conversation.rowsFirstRowId !== null &&
              delta.fromRowId <= conversation.rowsFirstRowId;
            conversation.rowsTotalCount = removesEntireActiveBranch
              ? 0
              : Math.max(0, conversation.rowsTotalCount - removedCount);
            if (removesEntireActiveBranch) conversation.rowsFirstRowId = null;
            // Upstream only truncates on a committed conversation rewind
            // (edit/retry/fork-cut); report the surviving turn ids so T3
            // retires the rewound runs (rollBackRewoundRuns).
            if (removedTurnBoundary && conversation.providerThread.appThreadId !== null) {
              const retainedNativeTurnIds = [...conversation.rows.values()]
                .filter((row) => row.kind === "turnHeader")
                .map((row) => row.turnId);
              yield* emit({
                type: "provider_thread.updated",
                driver: ZCODE_PROVIDER,
                providerThread: {
                  ...conversation.providerThread,
                  updatedAt: yield* DateTime.now,
                },
                retainedNativeTurnIds,
              });
            }
            return;
          }
          if (delta.op === "row.delta") {
            const row = conversation.rows.get(delta.rowId);
            if (row === undefined) return;
            if (
              delta.path === "text" &&
              (row.kind === "assistantText" || row.kind === "reasoning")
            ) {
              conversation.rows.set(delta.rowId, { ...row, text: row.text + delta.append });
              yield* scheduleTextFlush(conversation, delta.rowId);
            } else if (delta.path === "inputText" && row.kind === "toolCall") {
              conversation.rows.set(delta.rowId, {
                ...row,
                inputText: row.inputText + delta.append,
              });
            } else if (delta.path === "output.text" && row.kind === "toolCall") {
              const output = row.output ?? { text: "" };
              conversation.rows.set(delta.rowId, {
                ...row,
                output: { ...output, text: output.text + delta.append },
              });
              const turn = conversation.turns.get(row.turnId);
              if (turn !== undefined) {
                yield* emit({
                  type: "command_output.delta",
                  driver: ZCODE_PROVIDER,
                  threadId: turn.projectionThreadId,
                  itemId: idAllocator.derive.turnItemFromProviderItem({
                    driver: ZCODE_PROVIDER,
                    nativeItemId: zcodeNativeItemId(row.turnId, row.rowId),
                  }),
                  chunk: delta.append,
                });
              }
            }
            return;
          }
          if (delta.op === "state.updated") {
            const patch = delta.patch;
            if (patch.revision !== undefined) conversation.revision = patch.revision;
            if (patch.control !== undefined) {
              yield* inspectActiveWorksForForeignStart(conversation, patch.control);
              yield* finalizeEndedSessionTurns(conversation);
            }
            if (patch.inputRouting !== undefined) conversation.inputRouting = patch.inputRouting;
            if (patch.queue !== undefined) {
              yield* inspectQueueForSteerFallback(conversation, patch.queue);
            }
            if (patch.config !== undefined) conversation.config = patch.config;
            if (patch.usage !== undefined) conversation.usage = patch.usage;
            if (patch.backgroundWorks !== undefined) {
              conversation.backgroundWorks = patch.backgroundWorks;
            }
            if (patch.subagents !== undefined) {
              conversation.subagents = patch.subagents;
              yield* reconcileEndedSubagents(conversation);
            }
            if (patch.goal !== undefined) {
              conversation.goal = patch.goal;
            }
            if (
              patch.control !== undefined ||
              patch.usage !== undefined ||
              patch.config !== undefined ||
              patch.goal !== undefined
            ) {
              yield* emitProviderThread(conversation);
            }
            if (patch.pendingInteractions !== undefined) {
              yield* syncInteractions(conversation, patch.pendingInteractions);
            }
          }
        });

        const routeFrame = Effect.fnUntraced(function* (
          frame: unknown,
          deliveryKind: unknown,
        ): Effect.fn.Return<void, IdAllocator.IdAllocatorV2AllocationError> {
          const topic = (frame as { topic?: unknown }).topic;
          if (typeof topic !== "string") return;
          if (topic.startsWith("conversation/")) {
            const conversation = conversations.get(topic.slice("conversation/".length));
            if (conversation === undefined) return;
            const decoded = yield* Schema.decodeUnknownEffect(conversationFrameCodec)(frame).pipe(
              Effect.option,
            );
            if (Option.isNone(decoded)) {
              yield* Effect.logWarning("ZCode conversation frame failed to decode", {
                sessionId: conversation.sessionId,
                deliveryKind,
              });
              return;
            }
            if (decoded.value.payload.kind === "snapshot") {
              yield* applySnapshot(conversation, decoded.value.payload.snapshot);
            } else {
              for (const delta of decoded.value.payload.deltas) {
                yield* applyDelta(conversation, delta);
              }
            }
            const deferred = conversation.deferredFailures.splice(0);
            for (const { turn, completedAt } of deferred) {
              yield* finalizeTurn(
                conversation,
                turn,
                "failed",
                completedAt,
                ...(conversation.control?.lastError === null ||
                conversation.control?.lastError === undefined
                  ? []
                  : [conversation.control.lastError.message]),
              );
            }
            return;
          }
          if (topic.startsWith("workspace-config/")) {
            const decoded = yield* Schema.decodeUnknownEffect(workspaceConfigFrameCodec)(
              frame,
            ).pipe(Effect.option);
            if (Option.isNone(decoded)) {
              yield* Effect.logWarning("ZCode workspace-config frame failed to decode", {
                deliveryKind,
              });
              return;
            }
            const payload = decoded.value.payload;
            const config =
              payload.kind === "snapshot"
                ? payload.snapshot.config
                : payload.deltas[payload.deltas.length - 1]?.config;
            if (config === undefined || adapterOptions.onWorkspaceConfig === undefined) return;
            yield* adapterOptions.onWorkspaceConfig(
              topic.slice("workspace-config/".length),
              config,
            );
            return;
          }
          // sessions-index frames land here in later phases.
        });

        // DecodingServices is `unknown` for schemas containing Unknown fields;
        // it is a phantom for these decodes (no service is actually required).
        const wireCandidateCodec = ZCodeWire.TopicWireFrameCandidate as unknown as Schema.Codec<
          ZCodeWire.TopicWireFrameCandidate,
          unknown,
          never,
          never
        >;
        const conversationFrameCodec =
          ZCodeSchema.ConversationTopicFrame as unknown as Schema.Codec<
            ZCodeSchema.ConversationTopicFrame,
            unknown,
            never,
            never
          >;
        const workspaceConfigFrameCodec =
          ZCodeSchema.WorkspaceConfigTopicFrame as unknown as Schema.Codec<
            ZCodeSchema.WorkspaceConfigTopicFrame,
            unknown,
            never,
            never
          >;
        const decodeWireCandidate = Schema.decodeUnknownEffect(wireCandidateCodec);

        yield* client.handleServerNotification(
          ZCodeRpc.SERVER_NOTIFICATION_METHODS.conversationFrame,
          (params: unknown) =>
            Effect.gen(function* () {
              const candidate = yield* decodeWireCandidate(params).pipe(Effect.option);
              if (Option.isNone(candidate)) return;
              const at = DateTime.toEpochMillis(yield* DateTime.now);
              for (const event of wire.accept(candidate.value, at)) {
                if (event.kind === "fault") {
                  yield* Effect.logWarning("ZCode wire frame assembly fault", {
                    reasonCode: event.fault.reasonCode,
                    topic: event.fault.topic,
                  });
                  continue;
                }
                yield* routeFrame(event.frame, event.deliveryKind);
              }
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("ZCode conversation frame handling failed", { cause }),
              ),
            ),
        );

        // §2.6: unknown reverse requests must never hang the caller.
        yield* client.handleUnknownServerRequest((method: string) =>
          Effect.fail(ZCodeError.ZCodeAppServerRequestError.methodNotFound(method)),
        );

        // 修复：冷恢复/懒订阅的子会话没有 appThread 种子，孙级 subagent
        // 行无法建线程。按 providerThread.forkedFrom 找回父会话的
        // appThread 并重建子线程（createOnly，已持久化的记录不动），
        // 递归解析使任意深度的嵌套一致。
        const resolveConversationAppThread = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          seen: Set<string> = new Set(),
        ): Effect.fn.Return<OrchestrationV2AppThread | undefined> {
          if (conversation.appThread !== undefined) return conversation.appThread;
          const appThreadId = conversation.providerThread.appThreadId;
          if (appThreadId !== null) {
            const known = knownAppThreads.get(appThreadId);
            if (known !== undefined) {
              conversation.appThread = known;
              return known;
            }
          }
          if (seen.has(conversation.sessionId)) return undefined;
          seen.add(conversation.sessionId);
          const ownerNodeId = conversation.providerThread.ownerNodeId;
          const parentProviderThreadId = conversation.providerThread.forkedFrom?.providerThreadId;
          const isDerivedChild =
            appThreadId !== null &&
            appThreadId ===
              idAllocator.derive.threadFromProviderThread({
                driver: ZCODE_PROVIDER,
                nativeThreadId: conversation.sessionId,
                providerInstanceId: adapterOptions.instanceId,
              });
          if (
            appThreadId === null ||
            ownerNodeId === null ||
            parentProviderThreadId === undefined ||
            !isDerivedChild
          ) {
            return undefined;
          }
          const parent = [...conversations.values()].find(
            (candidate) => candidate.providerThread.id === parentProviderThreadId,
          );
          if (parent === undefined) return undefined;
          const parentThread =
            (yield* resolveConversationAppThread(parent, seen)) ??
            [...parent.turns.values()]
              .map((turn) => turn.input?.appThread)
              .find((appThread) => appThread !== undefined);
          if (parentThread === undefined) return undefined;
          // The parent's subagent row names this child and anchors its
          // first observed turn's root node — same ids as the warm path.
          let subagentTitle: string | null = null;
          for (const parentRow of parent.rows.values()) {
            if (
              parentRow.kind === "subagent" &&
              parentRow.childSessionId === conversation.sessionId
            ) {
              subagentTitle = parentRow.subagentType;
              conversation.observedRootNativeItemId ??= `${zcodeNativeItemId(parentRow.turnId, parentRow.rowId)}:thread-root`;
              break;
            }
          }
          const parentTurnOrdinal =
            [...parent.turns.values()].find(
              (turn) =>
                turn.providerTurnId === conversation.providerThread.forkedFrom?.providerTurnId,
            )?.providerTurnOrdinal ?? 1;
          const childAppThread = makeSubagentChildThread({
            parentThread,
            childThreadId: appThreadId,
            parentNodeId: ownerNodeId,
            activeProviderThreadId: conversation.providerThread.id,
            providerInstanceId: adapterOptions.instanceId,
            modelSelection:
              zcodeReportedModelSelection({
                config: conversation.config,
                instanceId: adapterOptions.instanceId,
              }) ?? parentThread.modelSelection,
            title: subagentThreadTitle({
              parentTitle: parentThread.title,
              title: subagentTitle,
              prompt: "",
              ordinal: parentTurnOrdinal,
            }),
            now: yield* DateTime.now,
            createdBy: "agent",
            creationSource: "provider",
          });
          // 恢复路径无法分辨子线程是否已持久化；createOnly 让既有记录胜出。
          yield* emit({
            type: "app_thread.created",
            driver: ZCODE_PROVIDER,
            appThread: childAppThread,
            createOnly: true,
          });
          knownAppThreads.set(appThreadId, childAppThread);
          conversation.appThread = childAppThread;
          return childAppThread;
        });

        const ensureConversation = Effect.fn("ZcodeAdapterV2.ensureConversation")(function* (
          sessionId: string,
          providerThread: OrchestrationV2ProviderThread,
          seed?: {
            readonly appThread?: OrchestrationV2AppThread;
            readonly observedRootNativeItemId?: string;
          },
        ) {
          const existing = conversations.get(sessionId);
          if (existing !== undefined) return existing;
          const conversation: ZcodeConversation = {
            sessionId,
            topic: ZCodeSchema.conversationTopic(sessionId),
            providerThread,
            appThread: seed?.appThread,
            observedRootNativeItemId: seed?.observedRootNativeItemId,
            nextProviderTurnOrdinal: 1,
            subscriptionId: null,
            logEpoch: null,
            revision: 0,
            rows: new Map(),
            control: null,
            config: null,
            usage: null,
            rowsTotalCount: 0,
            rowsFirstRowId: null,
            inputRouting: null,
            queue: null,
            pendingInteractions: [],
            backgroundWorks: [],
            subagents: undefined,
            goal: null,
            steerDeliveryWatch: new Map(),
            foreignStartCancels: new Set(),
            firstSnapshot: yield* Deferred.make<void, ProviderAdapter.ProviderAdapterError>(),
            turns: new Map(),
            pendingInputs: new Map(),
            pendingRows: new Map(),
            interactions: new Map(),
            deferredFailures: [],
            wakeTurns: new Map(),
          };
          conversations.set(sessionId, conversation);
          const subscribed = yield* wireFail(
            client.request(ZCodeRpc.V4_METHODS.conversationSubscribe, {
              topic: conversation.topic,
              connectionId: clientId,
              clientMode: ZCODE_CLIENT_MODE,
            }),
          ).pipe(
            // A half-initialized entry would wedge every later call path;
            // failed subscribes must leave no conversation behind.
            Effect.tapError(() => Effect.sync(() => conversations.delete(sessionId))),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: ZCODE_PROVIDER,
                  detail: `Failed to subscribe ${conversation.topic}.`,
                  cause,
                }),
            ),
          );
          conversation.subscriptionId = subscribed.ack.subscriptionId;
          conversation.logEpoch = subscribed.ack.logEpoch;
          // 冷恢复的子会话在首帧到达前尽量补回 appThread/锚点，使快照中的
          // turn 与嵌套 subagent 行按原样投影。
          yield* resolveConversationAppThread(conversation);
          // The session is live now; the workspace-config publisher can seed
          // a real catalog (slash commands + mode options) for this workspace.
          yield* ensureWorkspaceConfigSubscription();
          return conversation;
        });

        // Release our subscription + evict the resident runtime; the durable
        // session record stays (session/close is not deleteSession).
        const releaseConversation = Effect.fnUntraced(function* (conversation: ZcodeConversation) {
          // Evict first: a hung or dead release must not leave a stale
          // subscribed entry behind (same wedge class as the subscribe
          // failure path in ensureConversation). Unblock firstSnapshot
          // waiters and free held interaction legs for this session.
          conversations.delete(conversation.sessionId);
          yield* Deferred.succeed(conversation.firstSnapshot, undefined).pipe(Effect.ignore);
          yield* settleSessionInteractionLegs(conversation.sessionId);
          // Teardown already closed the gate: the process's own death cleans
          // sessions server-side, so post-drain releases skip the wire.
          yield* wireSkip(
            Effect.gen(function* () {
              if (conversation.subscriptionId !== null) {
                yield* client
                  .request(ZCodeRpc.V4_METHODS.conversationUnsubscribe, {
                    topic: conversation.topic,
                    subscriptionId: conversation.subscriptionId,
                    connectionId: clientId,
                  })
                  .pipe(Effect.timeoutOption(ZCODE_RELEASE_REQUEST_TIMEOUT), Effect.ignore);
              }
              yield* client
                .request(ZCodeRpc.LEGACY_METHODS.sessionClose, {
                  sessionId: conversation.sessionId,
                })
                .pipe(Effect.timeoutOption(ZCODE_RELEASE_REQUEST_TIMEOUT), Effect.ignore);
            }),
          );
        });

        const nativeSessionId = (
          providerThread: OrchestrationV2ProviderThread,
        ): Effect.Effect<string, ProviderAdapter.ProviderAdapterProtocolError> => {
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          return nativeId === undefined || nativeId === null || nativeId === ""
            ? Effect.fail(
                protocolError(`Provider thread ${providerThread.id} has no ZCode session id.`),
              )
            : Effect.succeed(nativeId);
        };

        const zcodeModelSelectionPayload = (
          resolved: ReturnType<typeof zcodeResolveModelSelection>,
        ) =>
          resolved === undefined
            ? {}
            : {
                modelSelection: {
                  providerId: resolved.providerId,
                  modelId: resolved.modelId,
                  options: { reasoningLevel: resolved.reasoningLevel },
                },
              };

        const ackRejectedDetail = (ack: ZCodeSchema.CommandAck) =>
          `${ack.status}${ack.reasonCode === undefined ? "" : ` ${ack.reasonCode}`}${ack.message === undefined ? "" : ` (${ack.message})`}`;

        const isAckOk = (ack: ZCodeSchema.CommandAck) =>
          ack.status === "accepted" || ack.status === "duplicate";

        const ZCODE_ATTACHMENT_CHUNK_BYTES = 512 * 1024;
        /** Upload one saved image through the v4 attachment transaction. */
        const uploadZcodeAttachment = Effect.fnUntraced(function* (
          sessionId: string,
          attachment: ChatImageAttachment,
        ) {
          const resolvePath = adapterOptions.resolveAttachmentPath;
          const filePath = resolvePath === undefined ? null : resolvePath(attachment);
          if (filePath === null) {
            return yield* protocolError(`Invalid attachment id '${attachment.id}'.`);
          }
          const bytes = yield* fileSystem
            .readFile(filePath)
            .pipe(
              Effect.mapError((cause) =>
                protocolError(`Failed to read attachment '${attachment.id}'.`, cause),
              ),
            );
          const uploadId = NodeCrypto.randomUUID();
          const digest = NodeCrypto.createHash("sha256").update(bytes).digest();
          const upload = {
            connectionId: clientId,
            uploadId,
            sessionId,
          } as const;
          const totalChunks = Math.ceil(bytes.length / ZCODE_ATTACHMENT_CHUNK_BYTES);
          const transfer = Effect.gen(function* () {
            const begun = yield* client.request(ZCodeRpc.V4_METHODS.attachmentBegin, {
              ...upload,
              fileName: attachment.name,
              mime: attachment.mimeType,
              totalBytes: bytes.length,
              totalChunks,
              checksum: `sha256:${digest.toString("hex")}`,
            });
            // begin replays an interrupted upload: "committed" resumes with its ref.
            if (begun.state === "committed") {
              return begun.ref;
            }
            for (let chunkIndex = begun.nextChunkIndex; chunkIndex < totalChunks; chunkIndex += 1) {
              const chunk = bytes.subarray(
                chunkIndex * ZCODE_ATTACHMENT_CHUNK_BYTES,
                (chunkIndex + 1) * ZCODE_ATTACHMENT_CHUNK_BYTES,
              );
              yield* client.request(ZCodeRpc.V4_METHODS.attachmentChunk, {
                ...upload,
                chunkIndex,
                dataBase64: Buffer.from(chunk).toString("base64"),
              });
            }
            const committed = yield* client.request(ZCodeRpc.V4_METHODS.attachmentCommit, upload);
            return committed.ref;
          });
          const ref = yield* wireFail(transfer).pipe(
            // A half-finished transaction must not stage forever on the CLI.
            Effect.onError(() =>
              wireSkip(client.request(ZCodeRpc.V4_METHODS.attachmentAbort, upload)).pipe(
                Effect.ignore,
              ),
            ),
          );
          return {
            ref,
            fileName: attachment.name,
            mime: attachment.mimeType,
            bytes: bytes.length,
          } satisfies ZCodeSchema.AttachmentRef;
        });

        // Text attachments always fold into the prompt as saved paths; images
        // additionally upload through the attachment transaction for the
        // model's native image input.
        const prepareSendTextInput = Effect.fnUntraced(function* (
          conversation: ZcodeConversation,
          message: ProviderAdapter.ProviderAdapterTurnMessage,
        ) {
          if (message.attachments.length === 0) {
            return { text: message.text, attachments: [] };
          }
          const text = yield* providerMessageTextWithAttachmentPaths({
            text: message.text,
            attachments: message.attachments,
            resolveAttachmentPath: adapterOptions.resolveAttachmentPath ?? (() => null),
            ...(adapterOptions.resolveExtractedTextPath === undefined
              ? {}
              : { resolveExtractedTextPath: adapterOptions.resolveExtractedTextPath }),
          });
          const attachments = yield* Effect.forEach(
            message.attachments.filter((attachment): attachment is ChatImageAttachment =>
              isProviderNativeImageAttachment(attachment),
            ),
            (attachment) => uploadZcodeAttachment(conversation.sessionId, attachment),
            { concurrency: 1 },
          );
          return { text, attachments };
        });

        const sendTextCommand = Effect.fn("ZcodeAdapterV2.sendTextCommand")(function* (
          conversation: ZcodeConversation,
          options: {
            readonly text: string;
            readonly attachments?: ReadonlyArray<ZCodeSchema.AttachmentRef>;
            readonly requestedDelivery: "startNow" | "queue" | "guide";
            readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
            readonly resolved?: ReturnType<typeof zcodeResolveModelSelection>;
            readonly heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend";
          },
        ) {
          const execution =
            options.runtimePolicy === undefined
              ? {}
              : zcodeExecutionStateForRuntimePolicy(options.runtimePolicy);
          const { ack, envelope } = yield* sendCommand({
            sessionId: conversation.sessionId,
            type: "sendText",
            payload: {
              text: options.text,
              ...(options.attachments === undefined || options.attachments.length === 0
                ? {}
                : { attachments: options.attachments }),
              requestedDelivery: options.requestedDelivery,
              ...(options.heldQueueDisposition === undefined
                ? {}
                : { heldQueueDisposition: options.heldQueueDisposition }),
              ...execution,
              ...zcodeModelSelectionPayload(options.resolved),
            },
          });
          return { ack, envelope };
        });

        // Session-resident config converges at turn boundaries so the
        // projection (config → reported model/mode) and queue-item fallbacks
        // see T3's current selection; per-input intent pins each turn anyway.
        // noop/stale ACKs are benign: concurrent frames refresh the config.
        const syncSessionConfig = Effect.fn("ZcodeAdapterV2.syncSessionConfig")(function* (
          conversation: ZcodeConversation,
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
          resolved: ReturnType<typeof zcodeResolveModelSelection>,
        ) {
          const config = conversation.config;
          if (config === null) return;
          const desired = zcodeExecutionStateForRuntimePolicy(runtimePolicy);
          const modeDrifted = config.mode !== desired.mode;
          const planDrifted = (config.planEnabled ?? false) !== desired.planEnabled;
          if (modeDrifted || (!desired.planEnabled && planDrifted)) {
            // A permission-mode switch also clears planEnabled; the plan leg
            // below re-enables it when needed.
            const { ack } = yield* sendCommand({
              sessionId: conversation.sessionId,
              type: "switchCollaborationMode",
              payload: { mode: desired.mode },
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("ZCode switchCollaborationMode failed", { cause }).pipe(
                  Effect.as({ ack: undefined }),
                ),
              ),
            );
            if (
              ack !== undefined &&
              !isAckOk(ack) &&
              ack.status !== "noop" &&
              ack.status !== "stale"
            ) {
              yield* Effect.logWarning("ZCode switchCollaborationMode not applied", {
                status: ack.status,
                reasonCode: ack.reasonCode,
              });
            }
          }
          if (desired.planEnabled && (modeDrifted || planDrifted)) {
            const { ack } = yield* sendCommand({
              sessionId: conversation.sessionId,
              type: "switchCollaborationMode",
              payload: { mode: "plan" },
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("ZCode plan-mode switch failed", { cause }).pipe(
                  Effect.as({ ack: undefined }),
                ),
              ),
            );
            if (
              ack !== undefined &&
              !isAckOk(ack) &&
              ack.status !== "noop" &&
              ack.status !== "stale"
            ) {
              yield* Effect.logWarning("ZCode plan-mode switch not applied", {
                status: ack.status,
                reasonCode: ack.reasonCode,
              });
            }
          }
          if (
            resolved !== undefined &&
            (resolved.providerId !== config.provider ||
              resolved.modelId !== config.model ||
              (config.thought !== "" && resolved.reasoningLevel !== config.thought))
          ) {
            const { ack } = yield* sendCommand({
              sessionId: conversation.sessionId,
              type: "switchModelConfig",
              payload: {
                provider: resolved.providerId,
                model: resolved.modelId,
                thought: resolved.reasoningLevel,
              },
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("ZCode switchModelConfig failed", { cause }).pipe(
                  Effect.as({ ack: undefined }),
                ),
              ),
            );
            if (
              ack !== undefined &&
              !isAckOk(ack) &&
              ack.status !== "noop" &&
              ack.status !== "stale"
            ) {
              yield* Effect.logWarning("ZCode switchModelConfig not applied", {
                status: ack.status,
                reasonCode: ack.reasonCode,
              });
            }
          }
        });

        // CAS commands need the current revision/logEpoch; wait for the first
        // snapshot rather than issuing a stale baseRevision upstream rejects.
        const awaitSnapshotBaseline = Effect.fn("ZcodeAdapterV2.awaitSnapshotBaseline")(function* (
          conversation: ZcodeConversation,
        ) {
          const ready = yield* Deferred.await(conversation.firstSnapshot).pipe(
            Effect.timeoutOption("10 seconds"),
          );
          if (ready._tag === "None") {
            return yield* protocolError(
              `ZCode session ${conversation.sessionId} did not publish a snapshot within 10s; cannot issue a revision-checked command.`,
            );
          }
        });

        // ZCode's only truncate-without-resend: the forked session carries
        // history through the boundary message; the source keeps everything.
        const forkSessionAtBoundary = Effect.fn("ZcodeAdapterV2.forkSessionAtBoundary")(function* (
          conversation: ZcodeConversation,
          nativeTurnId: string | undefined,
        ) {
          yield* awaitSnapshotBaseline(conversation);
          const boundary = findZcodeForkBoundaryRow(conversation, nativeTurnId);
          if (boundary === undefined || boundary.entityId === undefined) {
            return yield* protocolError(
              nativeTurnId === undefined
                ? `ZCode session ${conversation.sessionId} has no forkable turn boundary.`
                : `ZCode turn ${nativeTurnId} on session ${conversation.sessionId} has no forkable assistant boundary.`,
            );
          }
          const { ack } = yield* sendCommand({
            sessionId: conversation.sessionId,
            type: "forkAssistant",
            payload: { target: { rowId: boundary.rowId, entityId: boundary.entityId } },
          });
          if (!isAckOk(ack)) {
            return yield* protocolError(`ZCode rejected forkAssistant: ${ackRejectedDetail(ack)}`);
          }
          const result = ack.result;
          if (result === undefined || result.type !== "forkAssistant") {
            return yield* protocolError("ZCode forkAssistant returned no session id.");
          }
          return result.sessionId;
        });

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: ZCODE_PROVIDER,
          providerSessionId: input.providerSessionId,
          providerSession,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          hasPendingBackgroundWork: Effect.sync(() =>
            [...conversations.values()].some(zcodeConversationHasPendingWork),
          ),
          hasPendingBackgroundWorkForThread: Effect.fn(
            "ZcodeAdapterV2.hasPendingBackgroundWorkForThread",
          )((providerThread) => {
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            if (nativeId === undefined || nativeId === null) return Effect.succeed(false);
            const conversation = conversations.get(nativeId);
            return Effect.succeed(
              conversation !== undefined && zcodeConversationHasPendingWork(conversation),
            );
          }),
          ensureThread: Effect.fn("ZcodeAdapterV2.ensureThread")(function* (threadInput) {
            // No conversation exists yet: resolve the selection against the
            // T3 slug alone; the session snapshot carries it from then on.
            const resolved = yield* resolveModelSelection({
              model: threadInput.modelSelection.model,
              reasoningEffort: getModelSelectionStringOptionValue(
                threadInput.modelSelection,
                "reasoningEffort",
              ),
              config: null,
            });
            const mcpSession = yield* mcpSessions.read(threadInput.threadId);
            const { ack } = yield* sendCommand({
              sessionId: null,
              type: "createSession",
              payload: {
                workspaceId,
                config: {
                  mode: zcodeSessionModeForRuntimeMode(threadInput.runtimePolicy.runtimeMode),
                  planEnabled: threadInput.runtimePolicy.interactionMode === "plan",
                  ...(resolved === undefined
                    ? {}
                    : {
                        provider: resolved.providerId,
                        model: resolved.modelId,
                        thought: resolved.reasoningLevel,
                        ...zcodeModelSelectionPayload(resolved),
                      }),
                },
                ...(mcpSession === undefined
                  ? {}
                  : { mcpServers: zcodeSessionMcpServers(mcpSession) }),
              },
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: ZCODE_PROVIDER,
                    threadId: threadInput.threadId,
                    cause,
                  }),
              ),
            );
            if (ack.status !== "accepted" && ack.status !== "duplicate") {
              return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
                driver: ZCODE_PROVIDER,
                threadId: threadInput.threadId,
                cause: `ZCode rejected createSession: ${ackRejectedDetail(ack)}`,
              });
            }
            const result = ack.result;
            if (result === undefined || result.type !== "createSession") {
              return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
                driver: ZCODE_PROVIDER,
                threadId: threadInput.threadId,
                cause: "ZCode createSession returned no session id.",
              });
            }
            const sessionId = result.sessionId;
            const createdAt = yield* DateTime.now;
            const providerThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver: ZCODE_PROVIDER,
                nativeThreadId: sessionId,
                providerInstanceId: adapterOptions.instanceId,
              }),
              driver: ZCODE_PROVIDER,
              providerInstanceId: adapterOptions.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              nativeThreadRef: conversationRef(sessionId),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [],
              contextUsage: null,
              nativeMetadata: null,
              goal: null,
              createdAt,
              updatedAt: createdAt,
            };
            yield* ensureConversation(sessionId, providerThread).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: ZCODE_PROVIDER,
                    threadId: threadInput.threadId,
                    cause,
                  }),
              ),
            );
            return providerThread;
          }),
          resumeThread: Effect.fn("ZcodeAdapterV2.resumeThread")(
            function* (threadInput) {
              const sessionId = yield* nativeSessionId(threadInput.providerThread);
              yield* ensureConversation(sessionId, threadInput.providerThread);
              const updatedAt = yield* DateTime.now;
              return {
                ...threadInput.providerThread,
                providerSessionId: input.providerSessionId,
                providerInstanceId: adapterOptions.instanceId,
                status: "idle" as const,
                updatedAt,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: ZCODE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          startTurn: Effect.fn("ZcodeAdapterV2.startTurn")(
            function* (turnInput) {
              const sessionId = yield* nativeSessionId(turnInput.providerThread);
              const conversation = yield* ensureConversation(sessionId, turnInput.providerThread);
              // Seed the T3 thread record: child-session subagent projection
              // needs it as the parent thread.
              conversation.appThread = turnInput.appThread;
              knownAppThreads.set(turnInput.threadId, turnInput.appThread);
              if (isZcodeProviderContinuationTurn(turnInput)) {
                // Claude-shaped continuation: the CLI already started (or
                // finished) the provider-initiated turn; claiming the latched
                // wake attributes its rows to this run without prompting.
                const latched = conversation.wakeTurns.keys().next().value;
                if (latched === undefined) {
                  return yield* protocolError(
                    `ZCode session ${sessionId} has no provider-initiated turn waiting for this continuation.`,
                  );
                }
                yield* adoptWakeTurn(conversation, turnInput, latched);
                return;
              }
              const commandId = NodeCrypto.randomUUID();
              if (conversation.pendingInputs.size >= 256) {
                const oldest = conversation.pendingInputs.keys().next().value;
                if (oldest !== undefined) conversation.pendingInputs.delete(oldest);
              }
              conversation.pendingInputs.set(commandId, turnInput);
              // sendText.modelSelection requires options.reasoningLevel — an
              // accepted command without it still fails invalid_model_request.
              const resolved = yield* resolveModelSelection({
                model: turnInput.modelSelection.model,
                reasoningEffort: getModelSelectionStringOptionValue(
                  turnInput.modelSelection,
                  "reasoningEffort",
                ),
                config: conversation.config,
              });
              yield* syncSessionConfig(conversation, turnInput.runtimePolicy, resolved);
              const prepared = yield* prepareSendTextInput(conversation, turnInput.message);
              const execution = zcodeExecutionStateForRuntimePolicy(turnInput.runtimePolicy);
              const envelope = ZCodeSchema.makeCommandEnvelope({
                commandId,
                clientId,
                sessionId,
                issuedAt: DateTime.toEpochMillis(yield* DateTime.now),
                type: "sendText" as const,
                payload: {
                  text: prepared.text,
                  ...(prepared.attachments.length === 0
                    ? {}
                    : { attachments: prepared.attachments }),
                  requestedDelivery: "startNow" as const,
                  // A paused (held) queue would reject a bare startNow; keep
                  // foreign queue items instead of clearing them.
                  heldQueueDisposition: "keepQueueAndSend" as const,
                  ...execution,
                  ...zcodeModelSelectionPayload(resolved),
                },
              });
              const ack = yield* wireFail(
                client.request(ZCodeRpc.V4_METHODS.command, envelope),
              ).pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    conversation.pendingInputs.delete(commandId);
                  }),
                ),
              );
              if (ack.status !== "accepted" && ack.status !== "duplicate") {
                conversation.pendingInputs.delete(commandId);
                return yield* protocolError(`ZCode rejected sendText: ${ackRejectedDetail(ack)}`);
              }
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProtocolError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: ZCODE_PROVIDER,
                        threadId: turnInput.threadId,
                        providerThreadId: turnInput.providerThread.id,
                        runId: turnInput.runId,
                        cause,
                      }),
                ),
              ),
          ),
          steerTurn: Effect.fn("ZcodeAdapterV2.steerTurn")(
            function* (steerInput) {
              const sessionId = yield* nativeSessionId(steerInput.providerThread);
              const conversation = yield* ensureConversation(sessionId, steerInput.providerThread);
              const target = [...conversation.turns.values()].find(
                (candidate) =>
                  candidate.providerTurnId === steerInput.providerTurnId &&
                  !candidate.terminalEmitted,
              );
              if (target === undefined) {
                return yield* protocolError(
                  `Provider turn ${steerInput.providerTurnId} is not active on ZCode session ${sessionId} and cannot be steered.`,
                );
              }
              const prepared = yield* prepareSendTextInput(conversation, steerInput.message);
              const { ack, envelope } = yield* sendTextCommand(conversation, {
                text: prepared.text,
                attachments: prepared.attachments,
                requestedDelivery: "guide",
              });
              if (!isAckOk(ack)) {
                return yield* protocolError(`ZCode rejected steer: ${ackRejectedDetail(ack)}`);
              }
              // ACK delivery:"queue" is ambiguous (guide lane and deferred
              // FIFO both report it); the queue patch disambiguates and a
              // fell-back item is retracted in inspectQueueForSteerFallback.
              const delivery =
                ack.result !== undefined && "delivery" in ack.result
                  ? ack.result.delivery
                  : undefined;
              if (delivery === "queue") {
                conversation.steerDeliveryWatch.set(envelope.commandId, target);
                // The queue patch can land before the ACK returns.
                if (conversation.queue !== null) {
                  yield* inspectQueueForSteerFallback(conversation, conversation.queue);
                }
              } else if (delivery === "startNow") {
                conversation.foreignStartCancels.add(envelope.commandId);
                if (conversation.control !== null) {
                  yield* inspectActiveWorksForForeignStart(conversation, conversation.control);
                }
                return yield* protocolError(
                  `ZCode session ${sessionId} went idle before the steer arrived; the turn could not be guided.`,
                );
              }
            },
            (effect, steerInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProtocolError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver: ZCODE_PROVIDER,
                        providerThreadId: steerInput.providerThread.id,
                        providerTurnId: steerInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          compactThread: Effect.fn("ZcodeAdapterV2.compactThread")(
            function* (compactInput) {
              const sessionId = yield* nativeSessionId(compactInput.providerThread);
              const conversation = yield* ensureConversation(
                sessionId,
                compactInput.providerThread,
              );
              conversation.appThread = compactInput.appThread;
              knownAppThreads.set(compactInput.threadId, compactInput.appThread);
              // compact is an input-type maintenance command: idle → immediate
              // compact turn, busy/held → queued FIFO (dedup'd by the CLI).
              const { ack, envelope } = yield* sendCommand({
                sessionId,
                type: "compact",
                payload: {},
              });
              // The compact turnHeader carries this commandId; registering it
              // keeps the turn attributed to the requesting run.
              conversation.pendingInputs.set(envelope.commandId, compactInput);
              if (!isAckOk(ack) && ack.status !== "noop") {
                conversation.pendingInputs.delete(envelope.commandId);
                return yield* protocolError(`ZCode rejected compact: ${ackRejectedDetail(ack)}`);
              }
            },
            (effect, compactInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProtocolError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: ZCODE_PROVIDER,
                        threadId: compactInput.threadId,
                        providerThreadId: compactInput.providerThread.id,
                        runId: compactInput.runId,
                        cause,
                      }),
                ),
              ),
          ),
          unloadThread: Effect.fn("ZcodeAdapterV2.unloadThread")(
            function* (unloadInput) {
              const sessionId = yield* nativeSessionId(unloadInput.providerThread);
              const conversation = conversations.get(sessionId);
              if (conversation !== undefined) {
                yield* releaseConversation(conversation);
              }
            },
            (effect, unloadInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProtocolError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: ZCODE_PROVIDER,
                        detail: `Failed to unload ZCode thread for provider thread ${unloadInput.providerThread.id}`,
                        cause,
                      }),
                ),
              ),
          ),
          interruptTurn: Effect.fn("ZcodeAdapterV2.interruptTurn")(
            function* (interruptInput) {
              const sessionId = yield* nativeSessionId(interruptInput.providerThread);
              const conversation = conversations.get(sessionId);
              if (conversation === undefined) {
                return yield* protocolError(
                  `ZCode session ${sessionId} is not subscribed on this provider session.`,
                );
              }
              const turn = [...conversation.turns.values()].find(
                (candidate) => candidate.providerTurnId === interruptInput.providerTurnId,
              );
              if (turn === undefined) {
                return yield* protocolError(
                  `Provider turn ${interruptInput.providerTurnId} is not active on ZCode session ${sessionId}.`,
                );
              }
              // expectedForegroundExecutionId guards the renderer→host async
              // window: without it a late stop aborts whatever newer
              // execution replaced ours. activeWorks attributes it by our
              // sendText commandId (transcript 04).
              const expectedExecutionId =
                turn.sourceCommandId === undefined
                  ? undefined
                  : conversation.control?.activeWorks.find(
                      (work) => work.sourceCommandId === turn.sourceCommandId,
                    )?.foregroundExecutionId;
              const { ack } = yield* sendCommand({
                sessionId,
                type: "stop",
                payload:
                  expectedExecutionId === undefined
                    ? {}
                    : { expectedForegroundExecutionId: expectedExecutionId },
              });
              // noop (guard.stopTargetChanged): the execution we meant is
              // already gone upstream — the interrupt is moot, not failed.
              if (ack.status === "noop") return;
              if (ack.status !== "accepted" && ack.status !== "duplicate") {
                return yield* protocolError(`ZCode rejected stop: ${ackRejectedDetail(ack)}`);
              }
              turn.interrupted = true;
              yield* Deferred.await(turn.settled).pipe(
                Effect.timeoutOrElse({
                  duration: INTERRUPT_GRACE,
                  orElse: () => finalizeInterruptedTurn(conversation, turn),
                }),
              );
            },
            (effect, interruptInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProtocolError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterInterruptError({
                        driver: ZCODE_PROVIDER,
                        providerThreadId: interruptInput.providerThread.id,
                        providerTurnId: interruptInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          respondToRuntimeRequest: Effect.fn("ZcodeAdapterV2.respondToRuntimeRequest")(
            function* (requestInput) {
              for (const conversation of conversations.values()) {
                const record = [...conversation.interactions.values()].find(
                  (entry) => entry.requestId === requestInput.requestId,
                );
                if (record === undefined) continue;
                // A duplicate answer is an upstream no-op; keep it idempotent.
                if (record.settled) return;
                const interaction = record.interaction;
                const interactionId = interaction.interactionId;
                const responseError = (cause: string) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: ZCODE_PROVIDER,
                    requestId: requestInput.requestId,
                    cause,
                  });
                let answer: ReturnType<typeof zcodePermissionAnswer>;
                let legResponse: unknown = { action: "decline" };
                let grantReview = false;
                if (interaction.payload.kind === "permission") {
                  if (requestInput.decision === undefined) {
                    return yield* responseError(
                      "ZCode permission requests require an approval decision.",
                    );
                  }
                  answer = zcodePermissionAnswer({
                    payload: interaction.payload,
                    decision: requestInput.decision,
                    ...(requestInput.feedback === undefined
                      ? {}
                      : { feedback: requestInput.feedback }),
                  });
                  legResponse = zcodePermissionRpcResponse({
                    payload: interaction.payload,
                    decision: requestInput.decision,
                    ...(requestInput.feedback === undefined
                      ? {}
                      : { feedback: requestInput.feedback }),
                  });
                } else if (interaction.payload.kind === "userInput") {
                  if (requestInput.answers === undefined && requestInput.decision === undefined) {
                    return yield* responseError(
                      "ZCode user-input requests require answers or a decision.",
                    );
                  }
                  answer = zcodeUserInputAnswer({
                    questions: record.questions ?? zcodeProjectedQuestions(interaction.payload),
                    ...(requestInput.decision === undefined
                      ? {}
                      : { decision: requestInput.decision }),
                    ...(requestInput.answers === undefined
                      ? {}
                      : { answers: requestInput.answers }),
                  });
                  legResponse = answer;
                } else {
                  grantReview =
                    requestInput.decision === "accept" ||
                    requestInput.decision === "acceptAlways" ||
                    requestInput.decision === "acceptForSession";
                  // The review flow honors only trust_selected; a decline is a
                  // no-op upstream, so the card dismisses while the review
                  // stays pending until its deadline.
                  answer = { action: grantReview ? "accept" : "decline" };
                }
                const hookReview =
                  interaction.payload.kind === "workspaceHookReview" && grantReview
                    ? interaction.payload
                    : undefined;
                const reviewItemIds =
                  hookReview === undefined ? [] : [...zcodeHookReviewTrustItemIds(hookReview)];
                // Hook trust goes through the dedicated review command; when
                // nothing is trustable the review settles locally instead.
                const ack =
                  hookReview === undefined || reviewItemIds.length === 0
                    ? hookReview === undefined
                      ? (yield* sendCommand({
                          sessionId: conversation.sessionId,
                          type: "resolveInteraction",
                          payload: { interactionId, answer },
                        })).ack
                      : undefined
                    : (yield* sendCommand({
                        sessionId: conversation.sessionId,
                        type: "respondWorkspaceHookReview",
                        payload: {
                          sessionId: hookReview.sessionId,
                          taskId: hookReview.taskId,
                          runId: hookReview.runId,
                          workspaceIdentity: hookReview.workspaceIdentity,
                          bundleDigest: hookReview.bundleDigest,
                          reviewFlowId: hookReview.reviewFlowId,
                          generation: hookReview.generation,
                          interactionId: hookReview.interactionId,
                          ...(hookReview.remoteSessionId === undefined
                            ? {}
                            : { remoteSessionId: hookReview.remoteSessionId }),
                          decision: {
                            action: "trust_selected" as const,
                            reviewItemIds,
                          },
                        },
                      })).ack;
                if (ack !== undefined && !isAckOk(ack) && ack.status !== "noop") {
                  return yield* protocolError(
                    `ZCode rejected interaction resolution: ${ackRejectedDetail(ack)}`,
                  );
                }
                yield* settleInteraction(conversation, record, legResponse, {
                  ...(requestInput.decision === undefined
                    ? {}
                    : { decision: requestInput.decision }),
                  ...(requestInput.answers === undefined ? {} : { answers: requestInput.answers }),
                });
                return;
              }
              return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver: ZCODE_PROVIDER,
                requestId: requestInput.requestId,
                cause: protocolError(`No pending ZCode runtime request ${requestInput.requestId}.`),
              });
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isRuntimeRequestResponseError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                        driver: ZCODE_PROVIDER,
                        requestId: requestInput.requestId,
                        cause,
                      }),
                ),
              ),
          ),
          readThreadSnapshot: Effect.fn("ZcodeAdapterV2.readThreadSnapshot")(
            function* (snapshotInput) {
              const sessionId = yield* nativeSessionId(snapshotInput.providerThread);
              const conversation = yield* ensureConversation(
                sessionId,
                snapshotInput.providerThread,
              );
              const snapshotReady = yield* Deferred.await(conversation.firstSnapshot).pipe(
                Effect.timeoutOption("10 seconds"),
              );
              if (snapshotReady._tag === "None") {
                // Best-effort: project whatever has arrived so far rather than
                // failing the read on a slow cold restore.
                yield* Effect.logWarning(
                  "ZCode conversation snapshot did not arrive within 10s; reading partial rows.",
                  { sessionId },
                );
              }
              // The snapshot only carries the recent rows window; page
              // rowsRange backwards for earlier history.
              const allRows = new Map(conversation.rows);
              let beforeRowId = conversation.rowsFirstRowId ?? undefined;
              while (
                beforeRowId !== undefined &&
                allRows.size < conversation.rowsTotalCount &&
                allRows.size < 10_000
              ) {
                const page = yield* wireSkip(
                  client
                    .request(ZCodeRpc.V4_METHODS.conversationRowsRange, {
                      sessionId,
                      clientMode: ZCODE_CLIENT_MODE,
                      beforeRowId,
                      limit: 500,
                    })
                    .pipe(
                      Effect.catch((cause) =>
                        Effect.logWarning("ZCode rowsRange paging failed", {
                          cause,
                          sessionId,
                        }).pipe(Effect.as(undefined)),
                      ),
                    ),
                );
                if (page === undefined || page.rows.length === 0) break;
                let oldest = beforeRowId;
                for (const row of page.rows) {
                  allRows.set(row.rowId, row);
                  if (row.rowId < oldest) oldest = row.rowId;
                }
                if (!page.hasMore || oldest >= beforeRowId) break;
                beforeRowId = oldest;
              }
              const projectedRows = [...allRows.values()].sort(
                (left, right) => left.rowId - right.rowId,
              );
              const messages: Array<OrchestrationV2ConversationMessage> = [];
              const runtimeRequests: Array<OrchestrationV2RuntimeRequest> = [];
              const threadId = snapshotInput.providerThread.appThreadId;
              for (const row of projectedRows) {
                if (
                  threadId !== null &&
                  (row.kind === "userInput" || row.kind === "assistantText")
                ) {
                  const nativeItemId = zcodeNativeItemId(row.turnId, row.rowId);
                  const at = DateTime.makeUnsafe(row.createdAt);
                  messages.push({
                    createdBy: row.kind === "userInput" ? "user" : "agent",
                    creationSource: "provider",
                    id: idAllocator.derive.messageFromProviderItem({
                      driver: ZCODE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId,
                    runId: null,
                    nodeId: idAllocator.derive.nodeFromProviderItem({
                      driver: ZCODE_PROVIDER,
                      nativeItemId,
                    }),
                    role: row.kind === "userInput" ? "user" : "assistant",
                    text: row.text,
                    attachments: [],
                    streaming: row.kind === "assistantText" && row.state === "streaming",
                    createdAt: at,
                    updatedAt: at,
                  });
                }
              }
              for (const record of conversation.interactions.values()) {
                if (record.settled) continue;
                runtimeRequests.push({
                  id: record.requestId,
                  nodeId: idAllocator.derive.approvalNode({ requestId: record.requestId }),
                  providerTurnId: record.turn?.providerTurnId ?? null,
                  nativeRequestRef: {
                    driver: ZCODE_PROVIDER,
                    nativeId: record.interaction.interactionId,
                    strength: "strong",
                  },
                  kind: requestKindForInteraction(record.interaction),
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: input.providerSessionId,
                  },
                  createdAt: record.createdAt,
                  resolvedAt: null,
                });
              }
              return {
                providerThread: {
                  ...snapshotInput.providerThread,
                  providerSessionId: input.providerSessionId,
                  nativeThreadRef: conversationRef(sessionId),
                  updatedAt: yield* DateTime.now,
                },
                messages,
                runtimeRequests,
              };
            },
            (effect, snapshotInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: ZCODE_PROVIDER,
                      providerThreadId: snapshotInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: Effect.fn("ZcodeAdapterV2.rollbackThread")(
            function* (rollbackInput) {
              const sessionId = yield* nativeSessionId(rollbackInput.providerThread);
              const conversation = yield* ensureConversation(
                sessionId,
                rollbackInput.providerThread,
              );
              // A live execution on the source session would keep mutating the
              // workspace after the provider thread is re-pointed; refuse.
              for (const turn of conversation.turns.values()) {
                if (!turn.terminalEmitted) {
                  return yield* protocolError(
                    `Cannot roll back ZCode session ${sessionId} while turn ${turn.nativeTurnId} is still running.`,
                  );
                }
              }
              if (
                conversation.control !== null &&
                (conversation.control.phase === "running" ||
                  conversation.control.activeWorks.length > 0)
              ) {
                return yield* protocolError(
                  `Cannot roll back ZCode session ${sessionId} while executions are in flight.`,
                );
              }
              // ZCode never truncates in place; rollback = adopt a truncated
              // copy (fork at the boundary turn, or a fresh session for
              // thread_start) as the provider thread's native session. File
              // restore stays with T3 checkpoints — applyFileRewind is not used.
              const newSessionId =
                rollbackInput.target.type === "thread_start"
                  ? yield* sendCommand({
                      sessionId: null,
                      type: "createSession",
                      payload: {
                        workspaceId,
                        ...(conversation.config === null
                          ? {}
                          : {
                              config: {
                                provider: conversation.config.provider,
                                model: conversation.config.model,
                                thought: conversation.config.thought,
                                ...(conversation.config.mode === undefined
                                  ? {}
                                  : { mode: conversation.config.mode }),
                                ...(conversation.config.planEnabled === undefined
                                  ? {}
                                  : { planEnabled: conversation.config.planEnabled }),
                              },
                            }),
                      },
                    }).pipe(
                      Effect.flatMap(({ ack }) => {
                        if (!isAckOk(ack)) {
                          return Effect.fail(
                            protocolError(
                              `ZCode rejected createSession for rollback: ${ackRejectedDetail(ack)}`,
                            ),
                          );
                        }
                        const result = ack.result;
                        if (result === undefined || result.type !== "createSession") {
                          return Effect.fail(
                            protocolError(
                              "ZCode createSession for rollback returned no session id.",
                            ),
                          );
                        }
                        return Effect.succeed(result.sessionId);
                      }),
                    )
                  : rollbackInput.target.providerTurn.nativeTurnRef?.nativeId == null
                    ? yield* protocolError(
                        `Provider turn ${rollbackInput.target.providerTurn.id} has no native turn reference; cannot find a ZCode rewind boundary.`,
                      )
                    : yield* forkSessionAtBoundary(
                        conversation,
                        rollbackInput.target.providerTurn.nativeTurnRef.nativeId,
                      );
              const updatedAt = yield* DateTime.now;
              const providerThread: OrchestrationV2ProviderThread = {
                ...rollbackInput.providerThread,
                nativeThreadRef: conversationRef(newSessionId),
                nativeConversationHeadRef:
                  rollbackInput.target.type === "provider_turn"
                    ? rollbackInput.target.providerTurn.nativeTurnRef
                    : null,
                status: "idle",
                updatedAt,
              };
              // The old session keeps the rewound history; only our
              // subscription + resident runtime are released.
              yield* releaseConversation(conversation);
              yield* ensureConversation(newSessionId, providerThread);
              return {
                providerThread,
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: ZCODE_PROVIDER,
                      providerThreadId: rollbackInput.providerThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              ),
          ),
          forkThread: Effect.fn("ZcodeAdapterV2.forkThread")(
            function* (forkInput) {
              const sessionId = yield* nativeSessionId(forkInput.sourceProviderThread);
              const conversation = yield* ensureConversation(
                sessionId,
                forkInput.sourceProviderThread,
              );
              let nativeTurnId: string | undefined;
              if (forkInput.providerTurnId !== undefined) {
                const boundaryTurn = (forkInput.sourceProviderTurns ?? []).find(
                  (turn) =>
                    turn.id === forkInput.providerTurnId &&
                    turn.providerThreadId === forkInput.sourceProviderThread.id,
                );
                nativeTurnId = boundaryTurn?.nativeTurnRef?.nativeId ?? undefined;
                if (nativeTurnId === undefined) {
                  return yield* protocolError(
                    `Provider turn ${forkInput.providerTurnId} is not on ZCode session ${sessionId}; cannot fork from it.`,
                  );
                }
              }
              const newSessionId = yield* forkSessionAtBoundary(conversation, nativeTurnId);
              const createdAt = yield* DateTime.now;
              const providerThread: OrchestrationV2ProviderThread = {
                id: idAllocator.derive.providerThread({
                  driver: ZCODE_PROVIDER,
                  nativeThreadId: newSessionId,
                  providerInstanceId: adapterOptions.instanceId,
                }),
                driver: ZCODE_PROVIDER,
                providerInstanceId: adapterOptions.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: forkInput.targetThreadId,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                nativeThreadRef: conversationRef(newSessionId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: {
                  providerThreadId: forkInput.sourceProviderThread.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                pendingBackgroundTasks: [],
                contextUsage: null,
                nativeMetadata: null,
                goal: null,
                createdAt,
                updatedAt: createdAt,
              };
              yield* ensureConversation(newSessionId, providerThread);
              return providerThread;
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: ZCODE_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };
        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isOpenSessionError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: ZCODE_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  cause,
                }),
          ),
        ),
    ),
  });
});

export type ZcodeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path;

export const ZcodeAdapterV2Driver: ProviderAdapterDriver<ZcodeSettings, ZcodeAdapterV2DriverEnv> = {
  create: Effect.fn("ZcodeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<ZcodeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      return yield* makeZcodeAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        continuationRequests,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: ZCODE_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create the ZCode adapter.",
              cause,
            }),
        ),
      ),
  ),
};
