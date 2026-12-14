import { describe } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";

import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import { ZcodeOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/ZcodeAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Zcode replay fixtures", () => {
  itRunsReplayFixtures("zcode", (input) =>
    runReplayFixture({
      ...input,
      harness: ZcodeOrchestratorReplayHarness,
      materializeWorkspace: (transcript, workspace) =>
        Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});
