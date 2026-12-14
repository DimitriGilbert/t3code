import type { OrchestratorFixtureInput } from "../shared.ts";

export const ZCODE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT = [
  "Launch one background Explore subagent with the task reply-SUB_FINAL_REPORT,",
  "then reply with exactly ROOT_STARTED and stop. When its result is delivered,",
  "reply with exactly ROOT_WAKE_DONE and stop.",
].join(" ");

/** Root turn spawns a subagent that finishes after the root ends; the CLI wakes the parent with a backgroundResult turn. */
export function zcodeBackgroundSubagentAfterRootInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: ZCODE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT },
      // Run 2 is the continuation the adapter's wake offer dispatches; the
      // message step cannot await idle first or the wake would deadlock.
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
    ],
  };
}
