import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup } from "@testing-library/react";
import { afterAll, afterEach } from "vitest";

// Tests must never touch the real home folder.
const home = mkdtempSync(join(tmpdir(), "tandem-home-"));
process.env.HOME = home;

afterEach(cleanup);

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
