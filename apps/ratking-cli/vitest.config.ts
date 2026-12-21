import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      RATKING_NAME: "",
      T3CODE_THREAD_ID: "",
    },
    include: ["apps/ratking-cli/test/**/*.test.ts"],
    testTimeout: 60_000,
  },
});
