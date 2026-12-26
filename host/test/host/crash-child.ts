// A host with fake adapters on this process's own stdin and stdout, for the restart test to kill.
// Its first turn says one thing and then never ends.
import { FakeAdapter, createGate } from "../fakes/fake-adapter.js";
import { FakeKeychain } from "../fakes/fake-keychain.js";
import { createHost } from "../../src/host.js";
import { claimStdout } from "../../src/protocol/server.js";

const claude = new FakeAdapter("claude");
claude.script({
  steps: [
    { emit: { type: "message_done", body: { messageId: "m", text: "before the crash" } } },
    { wait: createGate() },
  ],
});
createHost({
  dataFolder: process.argv[2] ?? "",
  keychain: new FakeKeychain(),
  adapters: () => ({ adapters: new Map([["claude", claude]]), shared: { mcpServers: [] } }),
  input: process.stdin,
  output: claimStdout(process.stdout, process.stderr),
});
