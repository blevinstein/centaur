import { defineConfig } from "vitest/config";

const DYNAMO_TESTS = "test/**/*.dynamo.test.ts";

export default defineConfig({
  test: {
    testTimeout: 15_000,
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [DYNAMO_TESTS] },
      },
      {
        extends: true,
        test: {
          name: "dynamo",
          include: [DYNAMO_TESTS],
          globalSetup: ["test/global-setup.ts"],
        },
      },
    ],
  },
});
