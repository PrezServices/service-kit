import { defineConfig } from "vitest/config";

const shared = {
  globals: false,
  restoreMocks: true,
  unstubEnvs: true,
  unstubGlobals: true,
  // A test that builds a git repo runs dozens of git commands, so it takes seconds when the
  // machine is busy. Vitest's 5 s default fails it for the load, not for a bug.
  testTimeout: 30_000,
} as const;

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          ...shared,
          name: "node",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/workers/**", "**/node_modules/**"],
        },
      },
    ],
  },
});
