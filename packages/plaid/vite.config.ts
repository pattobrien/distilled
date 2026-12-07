import { sdkConfig } from "@distilled.cloud/vite-configs/pack";
import { defineConfig } from "vite-plus";

export default defineConfig(sdkConfig({ generate: "node --conditions=bun scripts/generate.ts" }));
