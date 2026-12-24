import { hangLimits } from "../../tooling/repository/scripts/test-limits.mjs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    cloudflareTest({
      miniflare: {
        d1Databases: ["APP_RELEASE_CATALOG"],
      },
    }),
  ],
  test: {
    ...hangLimits,
    include: ["test/cloudflare-transition-storage-boundary.test.mjs"],
  },
});
