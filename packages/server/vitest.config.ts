import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Tests run against TypeScript sources; wrangler.jsonc's main points at the prebuilt bundle.
      main: "./src/index.ts",
      wrangler: { configPath: "./wrangler.jsonc" },
      // TEST-ONLY secrets (never used outside vitest). LOG_SIGNING_KEY: the log refuses to serve unsigned heads.
      miniflare: {
        bindings: {
          ADAPTER: "cloudflare",
          LOG_SIGNING_KEY: "MC4CAQAwBQYDK2VwBCIEIHJIM06jHY_STx7Fc49VsWlXGc_deDbVxNnEvlwcYHTa",
          // Keys the stateless verification challenges (N2).
          VERIFY_CHALLENGE_SECRET: "test-only-verify-challenge-secret-0123456789",
        },
      },
    }),
  ],
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
  },
});
