import { globSync } from "node:fs";
import path from "node:path";

// Keep the existing --spec names of the original journey suites.
export const integrationPatterns = [
  "apps/*/src/**/*.postgres.test.ts",
  "packages/*/src/**/*.postgres.test.ts",
  "packages/testkit/src/attachments.test.ts",
  "packages/testkit/src/authorization.test.ts",
  "packages/testkit/src/bot-secrets.test.ts",
  "packages/testkit/src/connections.test.ts",
  "packages/testkit/src/executor-lifecycle.test.ts",
  "packages/testkit/src/journeys.test.ts",
  "packages/testkit/src/mention-targets.test.ts",
  "packages/testkit/src/messaging.test.ts",
  "packages/testkit/src/runs-list.test.ts",
  "packages/testkit/src/search.test.ts",
  "packages/testkit/src/voice.test.ts",
];

export function integrationSuites() {
  // Shards and spec filters must see the same order and separators on every host.
  return globSync(integrationPatterns)
    .map((file) => file.split(path.sep).join("/"))
    .sort();
}
