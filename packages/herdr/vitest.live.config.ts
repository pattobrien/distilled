import { defineConfig } from "vitest/config";
import repo from "../../vitest.config.ts";

export default defineConfig({
  ...repo,
  test: { include: ["test/live/**/*.live.ts"], testTimeout: 30_000 },
});
