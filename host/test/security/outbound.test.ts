// TDM-SEC-002: the only outbound connections are from the two adapters to their providers.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanCargo, scanCsp, scanFolder, scanHost, scanRust, scanUi, sourceFiles } from "./scan.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = /\.[cm]?[jt]sx?$/;
const RUST = /\.rs$/;

describe("TDM-SEC-002 the repository", () => {
  it.each([
    ["host/src", SCRIPT, scanHost],
    ["ui/src", SCRIPT, scanUi],
    ["src-tauri/src", RUST, scanRust],
  ])("opens no connection from %s", (folder, extensions, scan) => {
    const root = join(repo, folder);

    expect(sourceFiles(root, extensions)).not.toEqual([]);
    expect(scanFolder(root, extensions, scan)).toEqual([]);
  });

  it("depends on no shell crate outside the allowed list", () => {
    expect(scanCargo(readFileSync(join(repo, "src-tauri/Cargo.toml"), "utf8"))).toEqual([]);
  });

  it("allows no remote origin in the content security policy", () => {
    expect(scanCsp(readFileSync(join(repo, "src-tauri/tauri.conf.json"), "utf8"))).toEqual([]);
  });
});

describe("TDM-SEC-002 host scanner", () => {
  const modules = ["net", "tls", "http", "https", "http2", "dgram", "dns", "undici", "ws", "axios"];

  it.each(modules.flatMap((name) => [name, `node:${name}`]))("catches every import of %s", (name) => {
    for (const sample of [
      `import x from "${name}";`,
      `import { a } from "${name}";`,
      `import type { A } from "${name}";`,
      `import "${name}";`,
      `export * from "${name}";`,
      `const x = await import("${name}");`,
      `const x = require("${name}");`,
      `import x = require("${name}");`,
    ]) {
      expect(scanHost("chat/a.ts", sample), sample).toHaveLength(1);
    }
  });

  it.each([
    `import { lookup } from "node:dns/promises";`,
    `const x = module.require("net");`,
    `const x = process.getBuiltinModule("node:net");`,
    `const load = createRequire(import.meta.url); load("net");`,
    `createRequire(import.meta.url)("net");`,
    `await import(\`node:net\`);`,
    `await import(name);`,
    `require("node:" + name);`,
    `await fetch(url);`,
    `const send = fetch;`,
    `const tools = { fetch };`,
    `globalThis.fetch(url);`,
    `(globalThis as any).fetch(url);`,
    `globalThis["fetch"](url);`,
    `const { fetch: send } = globalThis;`,
    `new WebSocket(url);`,
    `new globalThis.WebSocket(url);`,
    `class Stream extends EventSource {}`,
    `new EventSource(url);`,
    `import { query } from "@anthropic-ai/claude-agent-sdk";`,
    `import Anthropic from "@anthropic-ai/sdk";`,
    `import OpenAI from "openai";`,
    `await import("@openai/codex-sdk");`,
    `import { spawn } from "node:child_process";`,
    `const x = require("child_process");`,
  ])("catches %s", (sample) => {
    expect(scanHost("chat/a.ts", sample)).toHaveLength(1);
  });

  const sdks = ["@google/genai", "@aws-sdk/client-bedrock-runtime", "@mistralai/mistralai", "cohere-ai"];

  it.each(sdks)("catches every import of the vendor SDK %s", (name) => {
    for (const sample of [
      `import { a } from "${name}";`,
      `const x = await import("${name}");`,
      `const x = require("${name}");`,
    ]) {
      expect(scanHost("chat/a.ts", sample), sample).toHaveLength(1);
    }
  });

  it.each([
    `const { client = require("node:https") } = globalThis;`,
    `const { result = fetch(url) } = globalThis;`,
    `const { a: { b } = await import("node:net") } = globalThis;`,
    `const { [fetch(url)]: a } = globalThis;`,
    `{ const fetch = 1; } fetch(url);`,
    `function f(fetch: number) {} fetch(url);`,
    `declare const fetch: (url: string) => void; fetch(url);`,
    `interface WebSocket {} new WebSocket(url);`,
    `function fetch() {} globalThis.fetch(url);`,
    `const self = globalThis; self.fetch(url);`,
    `function load(window = globalThis) { return window.fetch(url); }`,
    `function load(target = window) { return target.fetch(url); }`,
    `const load = (self: any = global) => new self.WebSocket(url);`,
    `function load({ target = globalThis } = {}) { target.fetch(url); }`,
    `function load({ fetch: send } = globalThis) { send(url); }`,
  ])("catches %s", (sample) => {
    expect(scanHost("chat/a.ts", sample)).toHaveLength(1);
  });

  it.each([
    `function fetch(id: number) { return id; } const row = fetch(1);`,
    `function use(fetch: (id: number) => number) { return fetch(1); }`,
    `const WebSocket = makeFake(); new WebSocket();`,
    `class EventSource {} const source = new EventSource();`,
    `function f(fetch: number) { return { fetch }; }`,
    `import { fetch } from "./rows.js"; fetch(1);`,
    `class A { b() { const self = this; return self.fetch(); } }`,
    `function load(window = fakeWindow) { return window.fetch(url); }`,
    `function load(window: Fake) { return window.fetch(url); } load(fake);`,
  ])("accepts the local name in %s", (sample) => {
    expect(scanHost("chat/a.ts", sample)).toEqual([]);
  });

  it.each([
    `import { readFile } from "node:fs/promises"; import { a } from "./http.js";`,
    `const x = await import("./net.js");`,
    `// fetch(url); import "net";\nconst note = "require('net') and new WebSocket(url)";`,
    `store.fetch(id); const api = { fetch: 1 };`,
    `class Cache { fetch() { return 1; } }`,
    `interface A { fetch: typeof fetch; socket: WebSocket }`,
    `function use(send: typeof fetch): WebSocket | undefined { return undefined; }`,
  ])("accepts %s", (sample) => {
    expect(scanHost("chat/a.ts", sample)).toEqual([]);
  });

  it.each(["adapters/claude/a.ts", "adapters/codex/deep/a.ts"])("allows everything in %s", (path) => {
    const sample = `import "node:https"; import "@anthropic-ai/claude-agent-sdk";
      import "node:child_process"; fetch(url);`;

    expect(scanHost(path, sample)).toEqual([]);
  });

  it.each(["adapters/contract.ts", "adapters/claude.ts", "adapters/codex-extra/a.ts"])(
    "does not treat %s as an adapter folder",
    (path) => {
      expect(scanHost(path, `fetch(url);`)).toHaveLength(1);
    },
  );

  it("allows child_process, and nothing else, in worktrees", () => {
    expect(scanHost("worktrees/git.ts", `import { execFile } from "node:child_process";`)).toEqual([]);
    expect(scanHost("worktrees/git.ts", `import "node:net"; fetch(url);`)).toHaveLength(2);
  });

  it("names the file and line", () => {
    expect(scanHost("chat/a.ts", `\n\nimport "node:net";`)).toEqual([
      `chat/a.ts:3 network module "node:net"`,
    ]);
  });
});

describe("TDM-SEC-002 UI scanner", () => {
  it.each([
    `fetch("/x");`,
    `window.fetch(url);`,
    `new XMLHttpRequest();`,
    `new WebSocket(url);`,
    `new window.EventSource(url);`,
    `navigator.sendBeacon(url, data);`,
    `window.navigator["sendBeacon"](url);`,
    `import axios from "axios";`,
    `await import("@tauri-apps/plugin-http");`,
    `const view = <button onClick={() => fetch(url)}>Send</button>;`,
    `const { result = fetch("/data") } = window;`,
    `function load(window = globalThis) { return window.fetch("/data"); } load();`,
    `function load(target = window) { return target.fetch("/data"); }`,
  ])("catches %s", (sample) => {
    expect(scanUi("a.tsx", sample)).toHaveLength(1);
  });

  it.each([
    `import { invoke } from "@tauri-apps/api/core"; await invoke("send");`,
    `const view = <p title="fetch">fetch WebSocket</p>;`,
    `const Lazy = () => import("./Chat");`,
    `function load(fetch: () => void) { fetch(); }`,
    `function load(window = fakeWindow) { window.fetch("/data"); }`,
  ])("accepts %s", (sample) => {
    expect(scanUi("a.tsx", sample)).toEqual([]);
  });
});

describe("TDM-SEC-002 shell scanner", () => {
  it.each([
    `use std::net::TcpStream;`,
    `use std::{fs, net::TcpStream};`,
    `use std::{io::{self, Read}, net};`,
    `fn f() { std::net::TcpStream::connect(a); }`,
    `fn f() { ::std :: net::UdpSocket::bind(a); }`,
    `use tokio::net::TcpListener;`,
    `use tokio::{net::TcpStream, time};`,
    `use reqwest::Client;`,
    `use reqwest;`,
    `extern crate ureq;`,
    `fn f() { hyper::Client::new(); }`,
    `.plugin(tauri_plugin_http::init())`,
    `use ehttp::Request;`,
    `fn send() { ehttp::fetch(request, |_| {}); }`,
    `use nyquest::blocking::Request;`,
    `fn f() { octocrab::instance(); }`,
    `let quote = '"'; use std::net::TcpStream; let other = "x";`,
  ])("catches %s", (sample) => {
    expect(scanRust("a.rs", sample)).toHaveLength(1);
  });

  it.each([
    `use std::{fs, path::PathBuf};`,
    `// use std::net::TcpStream;`,
    `/* outer /* use reqwest; */ std::net */`,
    `let a = "std::net"; let b = r#"use "reqwest";"#;`,
    `fn f<'a>(x: &'a str) -> &'a str { x }`,
  ])("accepts %s", (sample) => {
    expect(scanRust("a.rs", sample)).toEqual([]);
  });
});

describe("TDM-SEC-002 shell dependency scanner", () => {
  it.each([
    `[dependencies]\nehttp = "0.5"`,
    `[dependencies]\nunheard_of_client.workspace = true`,
    `[build-dependencies]\nureq = { version = "2" }`,
    `[dependencies.reqwest]\nversion = "0.12"`,
    `[target.'cfg(target_os = "macos")'.dependencies]\nisahc = "1"`,
    `dependencies.surf = "2"`,
    `[dependencies]\nserde = { package = "reqwest", version = "0.12" }`,
    `dependencies = { tinyget = "1" }\n[package]\nname = "shell"\nversion = "0.1.0"`,
    `build-dependencies = { tinyget = "1" }`,
    `target.'cfg(unix)'.dependencies = { tinyget = "1" }`,
    `[target]\n'cfg(unix)' = { dependencies = { tinyget = "1" } }`,
    `dependencies = { serde = { package = "tinyget", version = "1" } }`,
    `[dependencies.serde]\nversion = "1"\npackage = 'tinyget'`,
    `[workspace.dependencies]\nserde = { package = "tinyget" }\n[dependencies]\nserde.workspace = true`,
    `[workspace.dependencies]\nserde = { package = "tinyget" }\n[build-dependencies]\nserde = { workspace = true }`,
    `[workspace.dependencies]\nserde = { package = "tinyget" }\n[target.'cfg(unix)'.dependencies]\nserde.workspace = true`,
    `[workspace.dependencies]\ntinyget = "1"\n[dependencies]\ntinyget.workspace = true\n[dev-dependencies]\ntinyget.workspace = true`,
    // The entry is in another file, where it could rename the crate.
    `[dependencies]\nserde.workspace = true`,
    `[[bin]]\nname = "a"\n[dependencies] # shell\ntinyget = "1"`,
  ])("catches %j", (manifest) => {
    expect(scanCargo(manifest)).toHaveLength(1);
  });

  it.each([
    `[dev-dependencies]\ntempfile = "3"`,
    `dev-dependencies = { tempfile = "3" }`,
    `[target.'cfg(unix)'.dev-dependencies]\ntempfile = "3"`,
    `[dev-dependencies.web]\npackage = "reqwest"`,
    `[package]\nname = "shell"\nversion = "0.1.0"\n[workspace]\n[workspace.dependencies]\ntempfile = "3"\n[dev-dependencies]\ntempfile.workspace = true`,
    `[workspace.dependencies]\nweb = { package = "reqwest", version = "0.12" }\n[target.'cfg(unix)'.dev-dependencies]\nweb.workspace = true`,
    `[workspace.dependencies]\nserde = "1"\ntempfile = "3"\n[dependencies]\nserde.workspace = true`,
    `[package.metadata]\nnote = """\n[dependencies]\ntinyget = "1"\n"""`,
  ])("accepts %j", (manifest) => {
    expect(scanCargo(manifest)).toEqual([]);
  });

  it("fails on a manifest it cannot read", () => {
    expect(() => scanCargo(`dependencies = {`)).toThrow("Cannot read TOML");
  });

  it("accepts the allowed crates", () => {
    const manifest = `[package]\nname = "tandem"\n[dependencies]\nserde = { version = "1", features = [\n  "derive",\n] }\n# ehttp = "1"\n[dependencies.tauri]\nversion = "2"`;

    expect(scanCargo(manifest)).toEqual([]);
  });
});

describe("TDM-SEC-002 content security policy scanner", () => {
  const config = (security: object) => JSON.stringify({ app: { security } });
  const local = "default-src 'self'; connect-src ipc:; form-action 'none'";

  it.each([
    { csp: `${local}; img-src https://example.com` },
    { csp: `${local}; script-src https:` },
    { csp: `${local}; font-src *` },
    { csp: `${local}; style-src example.com` },
    { csp: `${local}; frame-src wss://example.com` },
    { csp: "default-src 'self'" },
    { csp: "form-action 'none'" },
    { csp: null },
    {},
    { csp: local, devCsp: `${local}; connect-src ws://example.com` },
    { csp: { "default-src": "'self'", "form-action": "'none'", "img-src": ["https://example.com"] } },
  ])("catches %j", (security) => {
    expect(scanCsp(config(security))).toHaveLength(1);
  });

  it.each([{ csp: local }, { csp: { "default-src": "'self'", "form-action": ["'none'"] } }])(
    "accepts %j",
    (security) => {
      expect(scanCsp(config(security))).toEqual([]);
    },
  );
});

describe("TDM-SEC-002 folder scan", () => {
  it("reads nested source files and leaves out test files", () => {
    const root = mkdtempSync(join(tmpdir(), "tandem-scan-"));
    try {
      mkdirSync(join(root, "chat"));
      writeFileSync(join(root, "chat/a.ts"), `fetch(url);`);
      mkdirSync(join(root, "chat/__tests__/deep"), { recursive: true });
      for (const name of ["a.test.ts", "a.spec.ts", "a.spec.tsx", "__tests__/b.ts", "__tests__/deep/c.ts"]) {
        writeFileSync(join(root, "chat", name), `fetch(url);`);
      }

      expect(scanFolder(root, SCRIPT, scanHost)).toEqual(["chat/a.ts:1 use of fetch"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
