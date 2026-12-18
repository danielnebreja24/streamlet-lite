// Runs one of the extension's classic (non-module) scripts inside a fresh VM context, the way the browser
// would, so tests can hand it fake browser APIs. The real file path is used as the script's name, so
// coverage is reported against the real source file.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// globals: properties of the script's global object (chrome, document, fetch, ...).
// Returns the context, whose properties are the script's top-level functions and var/function bindings.
export function loadScript(relativePath, globals = {}) {
  const context = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, structuredClone,
    URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal, Blob, Response, Request, Headers,
    crypto: globalThis.crypto, atob, btoa, Promise, Error, Map, Set, Date, Math, JSON,
    ...globals,
  });
  context.globalThis = context;
  context.self = context;
  context.importScripts ??= (...paths) => {
    for (const path of paths) runIn(context, path);
  };
  runIn(context, relativePath);
  return context;
}

export function runIn(context, relativePath) {
  const filename = join(ROOT, relativePath);
  vm.runInContext(readFileSync(filename, "utf8"), context, { filename });
}
