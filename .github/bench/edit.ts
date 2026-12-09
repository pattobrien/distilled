import { appendFileSync } from "node:fs";

const scenario = process.argv[2];

const sourceEdit = (file: string) => () =>
  appendFileSync(file, `\nexport const __benchEdit = ${JSON.stringify(scenario)};\n`);

const edits: Record<string, ReadonlyArray<() => void>> = {
  cold: [],
  "warm-no-change": [],
  "one-sdk": [sourceEdit("packages/neon/src/services/neon.ts")],
  "five-sdks": [
    sourceEdit("packages/neon/src/services/neon.ts"),
    sourceEdit("packages/resend/src/services/resend.ts"),
    sourceEdit("packages/vercel/src/services/projects.ts"),
    sourceEdit("packages/slack/src/services/chat.ts"),
    sourceEdit("packages/posthog/src/services/events.ts"),
  ],
  "shared-half": [sourceEdit("packages/aws4signer/src/index.ts")],
  dev: [sourceEdit("packages/dev/src/codegen/emit.ts")],
  core: [sourceEdit("packages/core/src/retry.ts")],
  "docs-only": [
    () => appendFileSync("packages/neon/README.md", `\nBenchmark edit: ${scenario}.\n`),
  ],
  "test-only": [sourceEdit("packages/neon/test/credentials.test.ts")],
};

const scenarioEdits = edits[scenario];
if (scenarioEdits === undefined) {
  throw new Error(`Unknown scenario: ${scenario}`);
}
for (const edit of scenarioEdits) edit();
console.log(`Applied ${scenarioEdits.length} edit(s) for ${scenario}`);
