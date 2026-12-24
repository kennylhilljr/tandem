import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Forked processes, so a changed HOME is also seen by os.homedir().
    pool: "forks",
    include: ["{src,test}/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
  },
});
