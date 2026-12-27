import { describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";

import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import { ZcodeOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/ZcodeAdapterV2.testkit.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "../testkit/fixtures/index.ts";
import { runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

// One fixture per distinct framing class: turn framing (basic_turn), permission
// prompt, model switch, and a background subagent waking after a root turn.
// zcode_ask_user and zcode_prompt_error overlap framing these already replay.
const KEPT_FIXTURES = new Set([
  "zcode_basic_turn",
  "zcode_permission",
  "zcode_model_switch",
  "zcode_background_subagent_after_root",
]);

const zcodeFixtureRows = ORCHESTRATOR_REPLAY_FIXTURES.flatMap((fixture) =>
  fixture.providers
    .filter((provider) => provider.driver === "zcode" && KEPT_FIXTURES.has(fixture.name))
    .map((provider) => [fixture.name, provider.driver, fixture, provider] as const),
);

describe("Zcode replay fixtures", () => {
  it.effect.each(zcodeFixtureRows)(
    "runs %s/%s through OrchestratorV2 using deterministic replay",
    ([, , fixture, provider]) =>
      runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver: provider,
        harness: ZcodeOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});
