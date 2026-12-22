import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@cm/client-core": resolve(import.meta.dirname, "../../packages/client-core/src/index.ts"),
      "@cm/shared": resolve(import.meta.dirname, "../../packages/shared/src/index.ts"),
    },
  },
});
