/**
 * Application text generation over `workspace/generateText` on a disposable
 * `zcode app-server --stdio`. Review-guide investigation needs read-only
 * tools the RPC cannot scope, so it stays unsupported.
 *
 * @module provider-zcode/server/zcodeTextGeneration
 */
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ZCodeRpc from "@t3tools/effect-zcode-protocol/rpc";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import type { ZcodeSettings } from "../settings.ts";
import { buildZcodeAppServerSpawnInput, openZcodeAppServerClient } from "./zcodeAppServer.ts";
import { prepareZcodeAppServerConnection } from "./zcodeSessionSetup.ts";
import { zcodeRegistryModelIds, zcodeResolveModelSelection } from "./zcodeRows.ts";
import { ZCODE_DEFAULT_MODEL_SLUG } from "./status.ts";

const ZCODE_TEXT_GENERATION_TIMEOUT_MS = 60_000;
const ZCODE_TEXT_GENERATION_MAX_OUTPUT_TOKENS = 8_192;
const isTextGenerationError = Schema.is(TextGenerationError);

const reasoningEffortOption = (request: TextGenerationOperations.Request<Schema.Top>) => {
  const value = request.modelSelection.options?.find(
    (option) => option.id === "reasoningEffort",
  )?.value;
  return typeof value === "string" ? value : undefined;
};

export const makeZcodeTextGeneration = Effect.fn("makeZcodeTextGeneration")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ZcodeSettings;
  readonly environment: NodeJS.ProcessEnv;
  /** The provider's model list; `default` resolves to the model a new session starts on. */
  readonly models: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const runner: TextGenerationOperations.Runner = (request) =>
    Effect.scoped(
      Effect.gen(function* () {
        const spawnInput = buildZcodeAppServerSpawnInput(
          input.settings,
          request.cwd,
          input.environment,
        );
        const client = yield* openZcodeAppServerClient({
          command: spawnInput.command,
          args: spawnInput.args,
          cwd: spawnInput.cwd,
          env: spawnInput.env,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        yield* prepareZcodeAppServerConnection(client, {
          environment: spawnInput.env,
          fileSystem,
          path,
          revision: `t3-${input.instanceId}-text-generation`,
          refreshReason: "t3-text-generation",
        });
        const models = yield* input.models;
        const slug =
          request.modelSelection.model === ZCODE_DEFAULT_MODEL_SLUG
            ? models.find((model) => model.isDefault && !model.isCustom)?.slug
            : request.modelSelection.model;
        const resolved =
          slug === undefined
            ? undefined
            : zcodeResolveModelSelection({
                model: slug,
                reasoningEffort: reasoningEffortOption(request),
                registryModelIds: zcodeRegistryModelIds(models),
              });
        if (resolved === undefined) {
          return yield* new TextGenerationError({
            operation: request.operation,
            detail:
              "ZCode has no model selection yet. Refresh the ZCode provider, then pick a model for text generation.",
          });
        }
        const result = yield* client.request(ZCodeRpc.LEGACY_METHODS.workspaceGenerateText, {
          workspace: { workspacePath: request.cwd, workspaceKey: request.cwd },
          selection: {
            providerId: resolved.providerId,
            modelId: resolved.modelId,
            options: { reasoningLevel: resolved.reasoningLevel },
          },
          prompt: request.prompt,
          querySource: `t3-${request.operation}`,
          maxOutputTokens: ZCODE_TEXT_GENERATION_MAX_OUTPUT_TOKENS,
        });
        return yield* TextGenerationOperations.decodeJsonReply(request, "ZCode", result.text);
      }).pipe(
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: request.operation,
                detail: `ZCode ${request.operation} failed.`,
                cause,
              }),
        ),
      ),
    );

  return TextGenerationOperations.fromRunner(
    "zcode",
    TextGenerationOperations.withoutInvestigation("ZCode", (request) =>
      runner(request).pipe(
        Effect.timeoutOption(ZCODE_TEXT_GENERATION_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `ZCode ${request.operation} timed out.`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      ),
    ),
  );
});
