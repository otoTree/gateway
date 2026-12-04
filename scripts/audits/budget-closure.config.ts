import { defineConfig } from "vitest/config";

// Focused failure-injection run; these tests also belong to the normal suite.
export default defineConfig({
  test: { include: ["tests/budget-closure.test.ts"], maxWorkers: 1 }
});
