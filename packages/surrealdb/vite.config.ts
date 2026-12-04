import { defineConfig } from "vite-plus";
import { sdkConfig } from "../../scripts/pack-config.ts";

export default defineConfig(sdkConfig({ generate: "node --conditions=bun scripts/generate.ts" }));
