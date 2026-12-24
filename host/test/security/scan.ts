// Source scanner for TDM-SEC-002: only the two provider adapters may open an outbound connection.
// It reads source text and never runs it. It catches the ordinary ways of opening a connection,
// not code written to hide one.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const ADAPTERS = ["adapters/claude/", "adapters/codex/"];
const PROCESS_FOLDERS = [...ADAPTERS, "worktrees/"];

const NETWORK_MODULES = [
  "net",
  "tls",
  "http",
  "https",
  "http2",
  "dgram",
  "dns",
  "undici",
  "ws",
  "axios",
];
const UI_PLUGINS = ["@tauri-apps/plugin-http", "@tauri-apps/plugin-websocket", "@tauri-apps/plugin-upload"];
const VENDOR_SDK = /^(@anthropic-ai\/|@openai\/|openai(\/|$))/;

const HOST_GLOBALS = new Set(["fetch", "WebSocket", "EventSource"]);
const UI_GLOBALS = new Set([...HOST_GLOBALS, "XMLHttpRequest", "sendBeacon"]);
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);

const HTTP_CRATES = [
  "reqwest",
  "hyper",
  "hyper_util",
  "ureq",
  "isahc",
  "surf",
  "attohttpc",
  "curl",
  "awc",
  "minreq",
  "http_req",
  "h2",
  "tungstenite",
  "tokio_tungstenite",
  "tauri_plugin_http",
  "tauri_plugin_websocket",
  "tauri_plugin_upload",
];

interface Rules {
  globals: Set<string>;
  /** Returns why a module may not be imported, or undefined when it may. */
  module: (specifier: string) => string | undefined;
  /** Whether an import whose module name is computed is a violation. */
  literalImportsOnly: boolean;
}

/** The module name without the `node:` prefix or any subpath. */
function baseName(specifier: string): string {
  return specifier.replace(/^node:/, "").split("/")[0] ?? "";
}

/** Scans one host file. `path` is relative to host/src and uses forward slashes. */
export function scanHost(path: string, text: string): string[] {
  if (ADAPTERS.some((folder) => path.startsWith(folder))) return [];
  const mayRunProcesses = PROCESS_FOLDERS.some((folder) => path.startsWith(folder));

  return scanScript(path, text, {
    globals: HOST_GLOBALS,
    literalImportsOnly: true,
    module: (specifier) => {
      if (NETWORK_MODULES.includes(baseName(specifier))) return "network module";
      if (VENDOR_SDK.test(specifier)) return "vendor SDK";
      if (baseName(specifier) === "child_process" && !mayRunProcesses) return "process module";
      return undefined;
    },
  });
}

/** Scans one UI file. `path` is relative to ui/src. */
export function scanUi(path: string, text: string): string[] {
  return scanScript(path, text, {
    globals: UI_GLOBALS,
    literalImportsOnly: false,
    module: (specifier) =>
      NETWORK_MODULES.includes(baseName(specifier)) || UI_PLUGINS.includes(specifier)
        ? "network module"
        : undefined,
  });
}

function unwrap(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

function isGlobalObject(expression: ts.Expression): boolean {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return GLOBAL_OBJECTS.has(node.text);
  return ts.isPropertyAccessExpression(node) && GLOBAL_OBJECTS.has(node.name.text) && isGlobalObject(node.expression);
}

/** Types vanish at run time. A class `extends` clause looks like a type but is a value. */
function isTypeOnly(node: ts.Node): boolean {
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return true;
  if (ts.isExpressionWithTypeArguments(node)) {
    const clause = node.parent;
    return !(
      ts.isHeritageClause(clause) &&
      clause.token === ts.SyntaxKind.ExtendsKeyword &&
      ts.isClassLike(clause.parent)
    );
  }
  return ts.isTypeNode(node);
}

/** Whether an identifier reads a value, as opposed to naming a property or a declaration. */
function isReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isExportSpecifier(parent)) return false;
  const named = parent as { name?: ts.Node; propertyName?: ts.Node };
  return named.name !== node && named.propertyName !== node;
}

function isCreateRequire(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text === "createRequire";
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "createRequire";
}

function scanScript(path: string, text: string, rules: Rules): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const loaders = new Set(["require"]);

  function report(node: ts.Node, message: string): void {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    found.push(`${path}:${line} ${message}`);
  }

  function checkModule(node: ts.Node, specifier: ts.Node | undefined): void {
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const reason = rules.module(specifier.text);
      if (reason) report(node, `${reason} "${specifier.text}"`);
    } else if (rules.literalImportsOnly) {
      report(node, "import of a computed module name");
    }
  }

  function checkGlobal(node: ts.Node, name: string): void {
    if (rules.globals.has(name)) report(node, `use of ${name}`);
  }

  function isLoader(callee: ts.Expression): boolean {
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(callee)) return loaders.has(callee.text);
    if (isCreateRequire(callee)) return true;
    return (
      ts.isPropertyAccessExpression(callee) &&
      (callee.name.text === "require" || callee.name.text === "getBuiltinModule")
    );
  }

  function visit(node: ts.Node): void {
    if (isTypeOnly(node)) return;

    if (ts.isImportDeclaration(node)) {
      checkModule(node, node.moduleSpecifier);
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      checkModule(node, node.moduleSpecifier);
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      const reference = node.moduleReference;
      if (ts.isExternalModuleReference(reference)) checkModule(node, reference.expression);
      return;
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && isCreateRequire(node.initializer)) {
        loaders.add(node.name.text);
      }
      // const { fetch: send } = globalThis
      if (ts.isObjectBindingPattern(node.name) && isGlobalObject(node.initializer)) {
        for (const element of node.name.elements) {
          const key = element.propertyName ?? element.name;
          if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) checkGlobal(element, key.text);
        }
        return;
      }
    }

    if (ts.isCallExpression(node) && isLoader(node.expression)) {
      checkModule(node, node.arguments[0]);
    }

    if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text;
      if (name === "sendBeacon" || isGlobalObject(node.expression)) checkGlobal(node, name);
    } else if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression;
      if (ts.isStringLiteralLike(key) && (key.text === "sendBeacon" || isGlobalObject(node.expression))) {
        checkGlobal(node, key.text);
      }
    } else if (ts.isIdentifier(node) && isReference(node)) {
      checkGlobal(node, node.text);
    }

    ts.forEachChild(node, visit);
  }

  visit(source);
  return found;
}

/** Blanks Rust comments and string and character literals, so only code is left. */
function rustCode(text: string): string {
  const skip = /\/\/[^\n]*|\/\*|\bb?r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[^\n]+?|[^\\'\n])'/gu;
  let code = "";
  let end = 0;
  for (let match = skip.exec(text); match; match = skip.exec(text)) {
    code += `${text.slice(end, match.index)} `;
    if (match[0] === "/*") {
      // Rust block comments nest.
      const marker = /\/\*|\*\//g;
      marker.lastIndex = skip.lastIndex;
      let depth = 1;
      while (depth > 0) {
        const next = marker.exec(text);
        if (!next) return code;
        depth += next[0] === "/*" ? 1 : -1;
      }
      skip.lastIndex = marker.lastIndex;
    }
    end = skip.lastIndex;
  }
  return code + text.slice(end);
}

/** Expands a use tree, so `std::{fs, net::TcpStream}` gives `std::fs` and `std::net::TcpStream`. */
function expandUse(tree: string): string[] {
  const open = tree.indexOf("{");
  if (open < 0) return [tree.replace(/\s+as\s+\w+/, "").replace(/\s+/g, "")];

  const prefix = tree.slice(0, open).replace(/\s+/g, "");
  const items: string[] = [];
  let depth = 0;
  let item = "";
  for (const char of tree.slice(open + 1, tree.lastIndexOf("}"))) {
    if (char === "{") depth++;
    if (char === "}") depth--;
    if (char === "," && depth === 0) {
      items.push(item);
      item = "";
    } else {
      item += char;
    }
  }
  items.push(item);
  return items.filter((part) => part.trim()).flatMap((part) => expandUse(part.trim()).map((rest) => prefix + rest));
}

/** Scans one shell file. `path` is relative to src-tauri/src. */
export function scanRust(path: string, text: string): string[] {
  const code = rustCode(text);
  const uses = [...code.matchAll(/\buse\s+([^;]+);/g)].flatMap((match) => expandUse(match[1] ?? ""));
  // Paths written in place, such as std::net::TcpStream::connect.
  const inline = code.replace(/\s*::\s*/g, "::");
  const paths = [...uses, ...(inline.match(/\b\w+(?:::\w+)+/g) ?? [])];
  const externs = [...code.matchAll(/\bextern\s+crate\s+(\w+)/g)].map((match) => match[1] ?? "");

  const found = new Set<string>();
  for (const full of [...paths, ...externs]) {
    const parts = full.replace(/^::/, "").split("::");
    const [root = "", second] = parts;
    if ((root === "std" || root === "tokio") && second === "net") {
      found.add(`${path} use of ${root}::net`);
    }
    if (HTTP_CRATES.includes(root)) found.add(`${path} HTTP client crate ${root}`);
  }
  // A bare `use reqwest;` has no `::` but is still caught, because `uses` holds it.
  return [...found];
}

/** Sources that stay inside the app. Any host name, scheme, or wildcard beyond these is remote. */
function isLocalSource(source: string): boolean {
  if (source === "'strict-dynamic'") return false;
  return /^'[^']+'$/.test(source) || ["ipc:", "data:", "blob:", "asset:"].includes(source);
}

function scanPolicy(name: string, policy: unknown): string[] {
  if (typeof policy !== "string" && (typeof policy !== "object" || policy === null)) {
    return [`${name} is not set, so any origin is allowed`];
  }
  const directives: [string, string[]][] =
    typeof policy === "string"
      ? policy
          .split(";")
          .map((directive) => directive.trim().split(/\s+/))
          .filter(([directive]) => directive)
          .map(([directive = "", ...sources]) => [directive.toLowerCase(), sources])
      : Object.entries(policy).map(([directive, sources]) => [
          directive,
          (Array.isArray(sources) ? sources.join(" ") : String(sources)).split(/\s+/).filter(Boolean),
        ]);

  const found: string[] = [];
  // Without default-src, unlisted fetches are open. form-action never falls back to it.
  for (const required of ["default-src", "form-action"]) {
    if (!directives.some(([directive]) => directive === required)) {
      found.push(`${name} has no ${required}`);
    }
  }
  for (const [directive, sources] of directives) {
    for (const source of sources) {
      if (!isLocalSource(source)) found.push(`${name} ${directive} allows ${source}`);
    }
  }
  return found;
}

/** Scans the text of tauri.conf.json. */
export function scanCsp(text: string): string[] {
  const config = JSON.parse(text) as { app?: { security?: { csp?: unknown; devCsp?: unknown } } };
  const { csp, devCsp } = config.app?.security ?? {};
  return [...scanPolicy("csp", csp), ...(devCsp == null ? [] : scanPolicy("devCsp", devCsp))];
}

/** Lists the source files under a folder, as paths relative to it. Test files are left out. */
export function sourceFiles(root: string, extensions: RegExp): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && extensions.test(entry.name) && !/\.test\.\w+$/.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

export function scanFolder(
  root: string,
  extensions: RegExp,
  scan: (path: string, text: string) => string[],
): string[] {
  return sourceFiles(root, extensions).flatMap((path) => scan(path, readFileSync(join(root, path), "utf8")));
}
