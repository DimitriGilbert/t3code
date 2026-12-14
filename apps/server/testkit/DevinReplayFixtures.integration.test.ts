import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { DevinOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/DevinAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Devin replay fixtures", () => {
  itRunsReplayFixtures("devin", (input) =>
    runReplayFixture({ ...input, harness: DevinOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
