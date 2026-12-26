import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Forked processes, so a changed HOME is also seen by os.homedir().
    pool: "forks",
    include: ["{src,test}/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    // Many tests run real git, which can take seconds on a busy machine. The limits only end a test
    // that hangs, so a poll gets much longer than its default of 1 second, and a test longer still.
    testTimeout: 30_000,
    expect: { poll: { timeout: 15_000 } },
  },
});
