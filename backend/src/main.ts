/**
 * Neo's program entry point:
 * 1. Ultra-fast stand-in check when started from `<data>/worker-bin/<cmd>` (zero heavy imports, exit 126).
 * 2. Ultra-fast `agy-hook <url>` relay over loopback TCP_NODELAY (zero heavy imports).
 * 3. Lazy-loaded full CLI (`serve`, `desktop-sidecar`, `doctor`, `version`, `--help`).
 */

import * as path from "node:path";
import { runAgyHook } from "./agent/hook-fast.ts";

const REFUSED_STATUS = 126;
const CRASH_GUARDS_KEY = Symbol.for("neo.agent.crashGuardsInstalled");

export interface CrashErrorInfo {
  name?: string;
  code?: string;
  message: string;
  stack?: string;
}

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ERR_SOCKET_CLOSED",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ENOTCONN",
]);

const FATAL_ERROR_NAMES = new Set([
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
]);

const TRANSIENT_ERROR_PATTERN =
  /\b(ECONNRESET|EPIPE|ERR_SOCKET_CLOSED|ETIMEDOUT|ECONNABORTED|ENOTCONN)\b|socket hang up|WebSocket/i;

let writingCrashLog = false;

export function formatCrashError(value: unknown): CrashErrorInfo {
  try {
    if (value instanceof Error) {
      const info: CrashErrorInfo = { message: "" };
      try {
        if (typeof value.name === "string" && value.name.length > 0) {
          info.name = value.name;
        }
      } catch {
        // ignore throwing getters
      }
      try {
        const code = (value as NodeJS.ErrnoException).code;
        if (typeof code === "string" && code.length > 0) {
          info.code = code;
        }
      } catch {
        // ignore throwing getters
      }
      try {
        info.message = typeof value.message === "string" ? value.message : String(value.message);
      } catch {
        info.message = "[unreadable error message]";
      }
      try {
        if (typeof value.stack === "string" && value.stack.length > 0) {
          info.stack = value.stack.split("\n").slice(0, 6).join(" | ");
        }
      } catch {
        // ignore throwing getters
      }
      return info;
    }
    if (typeof value === "string") {
      return { message: value };
    }
    if (value !== null && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      let name: string | undefined;
      let code: string | undefined;
      let message: string | undefined;
      try {
        if (typeof rec.name === "string" && rec.name.length > 0) name = rec.name;
      } catch {
        // ignore throwing getters
      }
      try {
        if (typeof rec.code === "string" && rec.code.length > 0) code = rec.code;
      } catch {
        // ignore throwing getters
      }
      try {
        if (typeof rec.message === "string") message = rec.message;
      } catch {
        // ignore throwing getters
      }
      if (message === undefined) {
        try {
          const json = JSON.stringify(value);
          if (typeof json === "string") message = json;
        } catch {
          // ignore circular references or throwing toJSON()
        }
      }
      if (message === undefined) {
        try {
          message = Object.prototype.toString.call(value);
        } catch {
          message = "[unformattable object]";
        }
      }
      const info: CrashErrorInfo = { message };
      if (name) info.name = name;
      if (code) info.code = code;
      return info;
    }
    return { message: String(value) };
  } catch {
    try {
      return { message: Object.prototype.toString.call(value) };
    } catch {
      return { message: "[unformattable error]" };
    }
  }
}

export function isTransientUncaughtError(value: unknown): boolean {
  try {
    const info = formatCrashError(value);
    if (info.code && TRANSIENT_ERROR_CODES.has(info.code)) {
      return true;
    }
    if (info.name && FATAL_ERROR_NAMES.has(info.name)) {
      return false;
    }
    if (info.name && /WebSocket/i.test(info.name)) {
      return true;
    }
    return TRANSIENT_ERROR_PATTERN.test(info.message);
  } catch {
    return false;
  }
}

export function writeCrashLog(
  event: string,
  value: unknown,
  extra?: Record<string, unknown>,
  writer: (chunk: string) => unknown = (chunk) => process.stderr.write(chunk),
): boolean {
  if (writingCrashLog) return false;
  writingCrashLog = true;
  try {
    const info = formatCrashError(value);
    const payload = JSON.stringify({
      at: new Date().toISOString(),
      event,
      ...info,
      ...(extra ?? {}),
    });
    writer(`[neo-agent] ${payload}\n`);
    return true;
  } catch {
    return false;
  } finally {
    writingCrashLog = false;
  }
}

export function handleUncaughtException(
  err: unknown,
  options?: {
    writer?: (chunk: string) => unknown;
    exit?: (code: number) => void;
  },
): boolean {
  const transient = isTransientUncaughtError(err);
  writeCrashLog(
    "uncaughtException",
    err,
    { transient, action: transient ? "continue" : "exit" },
    options?.writer,
  );
  if (!transient) {
    (options?.exit ?? ((code: number) => process.exit(code)))(1);
    return false;
  }
  return true;
}

function installCrashGuards(): void {
  const globals = globalThis as Record<symbol, boolean | undefined>;
  if (globals[CRASH_GUARDS_KEY]) return;
  globals[CRASH_GUARDS_KEY] = true;

  // Prevent broken stderr pipes (EPIPE) from escalating into recursive uncaughtException loops.
  try {
    process.stderr.on("error", () => {});
  } catch {
    // ignore if stderr cannot attach error listeners
  }

  process.on("unhandledRejection", (reason: unknown) => {
    writeCrashLog("unhandledRejection", reason, { action: "continue" });
  });

  process.on("uncaughtException", (err: Error) => {
    handleUncaughtException(err);
  });
}

function isWorkerBinStandIn(programPath: string): boolean {
  if (!programPath) return false;
  return path.basename(path.dirname(programPath)) === "worker-bin";
}

function invokedAs(programPath: string): string {
  let name = path.basename(programPath);
  const lower = name.toLowerCase();
  if (lower.endsWith(".exe") || lower.endsWith(".cmd")) {
    name = name.slice(0, -4);
  }
  return name.length > 0 ? name : "this command";
}

function refusalMessage(command: string): string {
  return `${command} is blocked in this installation by the Neo settings; do the work without it.`;
}

export function isBunVirtualEntry(arg: string | undefined): boolean {
  if (!arg) return false;
  const normalized = arg.replaceAll("\\", "/").toLowerCase();
  return (
    normalized.startsWith("/$bunfs/") ||
    /^(?:\/\/\?\/)?[a-z]:\/~bun\//.test(normalized) ||
    normalized.startsWith("~bun/")
  );
}

export function extractCliArgs(argv: readonly string[], execPath: string): string[] {
  const execBase = path.basename(execPath.replaceAll("\\", "/")).toLowerCase();
  // Compiled Bun binary: argv = [exe|"bun", "/$bunfs/..."|"B:/~BUN/...", ...userArgs] or [exe, ...userArgs]
  if (execBase !== "bun" && execBase !== "bun.exe") {
    if (argv.length >= 2 && isBunVirtualEntry(argv[1])) {
      return argv.slice(2);
    }
    return argv.slice(1);
  }
  // `bun run src/main.ts ...`: argv = [bun, script, ...userArgs]
  return argv.slice(2);
}

function cliArgs(): string[] {
  return extractCliArgs(process.argv, process.execPath);
}

async function main(): Promise<void> {
  const program = process.argv[0] ?? process.execPath;
  if (isWorkerBinStandIn(program)) {
    process.stderr.write(`${refusalMessage(invokedAs(program))}\n`);
    process.exit(REFUSED_STATUS);
  }

  const args = cliArgs();
  if (args[0] === "agy-hook") {
    const code = await runAgyHook(args[1] ?? "");
    process.exit(code);
  }

  if (isWorkerBinStandIn(process.execPath)) {
    process.stderr.write(`${refusalMessage(invokedAs(process.execPath))}\n`);
    process.exit(REFUSED_STATUS);
  }

  installCrashGuards();

  const { runCli } = await import("./agent/runner.ts");
  const code = await runCli(args);
  process.exit(code);
}

if (import.meta.main) {
  void main().catch((err: unknown) => {
    writeCrashLog("fatalMainError", err, { fatal: true, action: "exit" });
    process.exit(1);
  });
}
