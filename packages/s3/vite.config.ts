import { sdkConfig } from "@distilled.cloud/vite-configs/pack";
import { defineConfig } from "vite-plus";

export default defineConfig(sdkConfig(import.meta.dirname));
