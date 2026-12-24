import { assert } from "@effect/vitest";
import type {
  OrchestrationV2ThreadProjection,
  ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  backgroundNotifications,
  projectionFor,
} from "../shared.ts";
import { ZCODE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT } from "./input.ts";

function assistantTexts(projection: OrchestrationV2ThreadProjection): ReadonlyArray<string> {
  return projection.turnItems.flatMap((item) =>
    item.type === "assistant_message" ? [item.text.trim()] : [],
  );
}

/**
 * The codex/claude-shaped background-subagent flow on the zcode wire: the
 * subagent completes after the root turn ends, the CLI wakes the parent with
 * a backgroundResult turn, and the continuation run adopts that turn so the
 * parent's synthesis is the second run's own result.
 */
export function assertZcodeBackgroundSubagentAfterRootOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [ZCODE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT]);

  const parentTexts = assistantTexts(projection);
  assert.includeMembers([...parentTexts], ["ROOT_STARTED", "ROOT_WAKE_DONE"]);
  assert.notInclude(parentTexts, "SUB_FINAL_REPORT", "subagent text leaked into the parent thread");

  assert.lengthOf(projection.subagents, 1);
  const subagent = projection.subagents[0];
  assert.equal(subagent?.status, "completed");
  assert.equal(subagent?.origin, "provider_native");
  assert.equal(subagent?.result, "SUB_FINAL_REPORT");
  assert.equal(subagent?.runId, projection.runs[0]?.id);
  const subagentNode = projection.nodes.find((node) => node.id === subagent?.id);
  assert.equal(subagentNode?.status, "completed");
  assert.equal(subagentNode?.runId, projection.runs[0]?.id);

  // The wake dispatch lands as the continuation run's own user message.
  const wakeMessage = projection.messages.find(
    (message) => message.id === projection.runs[1]?.userMessageId,
  );
  assert.equal(wakeMessage?.text, "Background task completed.");
  assert.equal(wakeMessage?.createdBy, "agent");
  assert.equal(wakeMessage?.creationSource, "provider");

  // The wake turn's synthesis belongs to the continuation run, not to a
  // runless shadow transcript.
  const wakeReply = projection.turnItems.find(
    (item) => item.type === "assistant_message" && item.text.trim() === "ROOT_WAKE_DONE",
  );
  assert.equal(wakeReply?.runId, projection.runs[1]?.id);

  if (subagent?.childThreadId == null) {
    throw new Error("The background subagent is missing its child thread.");
  }
  assert.deepEqual(backgroundNotifications(projection), [
    {
      summary: "Background task finished",
      outcome: "completed",
      source: { kind: "background_task" },
    },
  ]);
  const childProjection = result.projections.get(subagent.childThreadId);
  assert.isDefined(childProjection);
  assert.includeMembers([...assistantTexts(childProjection)], ["SUB_FINAL_REPORT"]);
}
