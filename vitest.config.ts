import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
      "packages/*/tests/**/*.test.ts",
      "scripts/**/*.test.{ts,mjs}",
    ],
    environment: "node",
  },
});
