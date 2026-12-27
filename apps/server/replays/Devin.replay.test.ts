import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";

import { DevinOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/DevinAdapterV2.testkit.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "../testkit/fixtures/index.ts";
import { runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

// One fixture per distinct framing class: turn framing (basic_turn), permission
// prompt, model switch, and prompt error. devin_ask_user overlaps the mid-turn
// client-answered request framing that model_switch already replays.
const KEPT_FIXTURES = new Set([
  "devin_basic_turn",
  "devin_permission",
  "devin_model_switch",
  "devin_prompt_error",
]);

const devinFixtureRows = ORCHESTRATOR_REPLAY_FIXTURES.flatMap((fixture) =>
  fixture.providers
    .filter((provider) => provider.driver === "devin" && KEPT_FIXTURES.has(fixture.name))
    .map((provider) => [fixture.name, provider.driver, fixture, provider] as const),
);

const INSTRUCTIONS_FIRST_PROMPT =
  /^<t3_code_instructions>\n([\s\S]*?)\n<\/t3_code_instructions>\n\n(<user_request>[\s\S]*<\/user_request>)$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const promptText = (part: unknown): string | undefined =>
  isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : undefined;

/** These recordings predate the ACP prompt flip that puts the user request before the instructions, and pin the `<runtime_info>` notes as recorded then; reorder the envelope and drop the stale notes so the replay testkit re-appends the current ones. */
const updateStalePromptOrder = (
  transcript: ProviderReplayTranscript,
): ProviderReplayTranscript => ({
  ...transcript,
  entries: transcript.entries.map((entry) => {
    if (entry.type !== "expect_outbound" || !isRecord(entry.frame)) return entry;
    const frame = entry.frame;
    const params = isRecord(frame.params) ? frame.params : undefined;
    const prompt = params !== undefined && Array.isArray(params.prompt) ? params.prompt : undefined;
    if (frame.method !== "session/prompt" || prompt === undefined) return entry;
    const stale = INSTRUCTIONS_FIRST_PROMPT.exec(promptText(prompt[0]) ?? "");
    if (stale === null) return entry;
    const rest = prompt
      .slice(1)
      .filter((part) => promptText(part)?.startsWith("<runtime_info>") !== true);
    return {
      ...entry,
      frame: {
        ...frame,
        params: {
          ...params,
          prompt: [
            {
              type: "text",
              text: `${stale[2]}\n\n<t3_code_instructions>\n${stale[1]}\n</t3_code_instructions>`,
            },
            ...rest,
          ],
        },
      },
    };
  }),
});

describe("Devin replay fixtures", () => {
  it.effect.each(devinFixtureRows)(
    "runs %s/%s through OrchestratorV2 using deterministic replay",
    ([, , fixture, provider]) =>
      runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver: provider,
        harness: DevinOrchestratorReplayHarness,
        transformTranscript: updateStalePromptOrder,
      }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});
