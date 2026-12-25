// The host's log. It writes to stderr only, and every line goes through the redactor first
// (TDM-SEC-001).
import { inspect } from "node:util";
import type { Redactor } from "./redact.js";

export type Logger = {
  info(message: string): void;
  warn(message: string): void;
  // Adds the error's stack, causes and properties when an error is given.
  error(message: string, error?: unknown): void;
};

export function createLogger(redactor: Redactor): Logger {
  const write = (level: string, text: string): void => {
    process.stderr.write(`${redactor.redact(`${level}: ${text}`)}\n`);
  };
  return {
    info: (message) => write("info", message),
    warn: (message) => write("warn", message),
    error: (message, error) => {
      // The redactor also knows how inspect escapes a string.
      // No length limit: a key cut short would no longer match the redactor.
      const detail = error === undefined ? "" : `\n${inspect(error, { maxStringLength: null })}`;
      write("error", message + detail);
    },
  };
}
