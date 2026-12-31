/**
 * Independent Neo Recovery Daemon CLI entry point.
 * Zero dependency on Neo's application, HTTP, store, or kernel source modules.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { parseCli, USAGE, VERSION, type DaemonConfig } from "./config.ts";
import { RecoverySupervisor } from "./supervisor.ts";
import { resolveWorkerConfig } from "./worker-config.ts";

const CRASH_GUARDS_KEY = Symbol.for("neo.recovery.crashGuardsInstalled");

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
    writer(`[neo-recovery] ${payload}\n`);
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

function isBunVirtualEntry(arg: string | undefined): boolean {
  if (!arg) return false;
  const normalized = arg.replaceAll("\\", "/").toLowerCase();
  return (
    normalized.startsWith("/$bunfs/") ||
    /^(?:\/\/\?\/)?[a-z]:\/~bun\//.test(normalized) ||
    normalized.startsWith("~bun/")
  );
}

function cliArgs(): string[] {
  const argv = process.argv;
  const execBase = path.basename(process.execPath.replaceAll("\\", "/")).toLowerCase();
  if (execBase !== "bun" && execBase !== "bun.exe") {
    if (argv.length >= 2 && isBunVirtualEntry(argv[1])) {
      return argv.slice(2);
    }
    return argv.slice(1);
  }
  return argv.slice(2);
}

function runDoctor(config: DaemonConfig): number {
  const worker = resolveWorkerConfig(config);
  const targetExists = fs.existsSync(config.targetBin);
  const repoExists = fs.existsSync(config.repoDir);
  const webExists = config.webDir ? fs.existsSync(path.join(config.webDir, "index.html")) : false;

  process.stdout.write(`neo-recovery ${VERSION}\n`);
  process.stdout.write(`Mode:             ${config.mode}\n`);
  process.stdout.write(`Entry point:      http://${config.host}:${config.port}/\n`);
  process.stdout.write(`Target binary:    ${config.targetBin} (${targetExists ? "ok" : "missing"})\n`);
  process.stdout.write(`Target args:      ${JSON.stringify(config.targetArgs)}\n`);
  process.stdout.write(`Web dir:          ${config.webDir ?? "(auto)"} (${webExists ? "ok" : "not checked/missing"})\n`);
  process.stdout.write(`Repo dir:         ${config.repoDir} (${repoExists ? "ok" : "missing"})\n`);
  process.stdout.write(`Neo data dir:     ${config.dataDir}\n`);
  process.stdout.write(`Recovery state:   ${config.stateDir}\n`);
  process.stdout.write(`Recovery mode:    ${worker.recoveryMode ? "enabled" : "disabled"} (source: ${worker.recoveryModeSource})\n`);
  process.stdout.write(`Worker kernel:    ${worker.kernel} (source: ${worker.source}${
    worker.settingsRevision !== null ? `, rev ${worker.settingsRevision}` : ""
  })\n`);
  process.stdout.write(`Worker model:     ${worker.model ?? "(runtime default)"}\n`);
  process.stdout.write(`Worker binary:    ${worker.binary ?? "MISSING"}\n`);
  if (worker.warning) {
    process.stdout.write(`Warning:          ${worker.warning}\n`);
  }
  return worker.binary ? 0 : 1;
}

async function runStatus(baseUrl: string, token?: string): Promise<number> {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const target = new URL(`${trimmed}/_recovery/status`);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const result = await new Promise<{ status: number; body: string } | { error: string }>((resolve) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port ? Number(target.port) : 80,
        path: target.pathname + target.search,
        method: "GET",
        headers,
        timeout: 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (err) => resolve({ error: err.message }));
    req.end();
  });

  if ("error" in result) {
    process.stderr.write(`Cannot reach recovery daemon at ${target.href}: ${result.error}\n`);
    return 1;
  }
  process.stdout.write(`${result.body}\n`);
  return result.status === 200 ? 0 : 1;
}

function waitForShutdownSignal(): Promise<string> {
  return new Promise<string>((resolve) => {
    let done = false;
    const finish = (why: string) => {
      if (done) return;
      done = true;
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      if (process.platform !== "win32") process.off("SIGHUP", onHup);
      resolve(why);
    };
    const onInt = () => finish("SIGINT");
    const onTerm = () => finish("SIGTERM");
    const onHup = () => finish("SIGHUP");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    if (process.platform !== "win32") process.on("SIGHUP", onHup);
  });
}

async function runStart(config: DaemonConfig): Promise<number> {
  const supervisor = new RecoverySupervisor(config);
  const started = await supervisor.start();
  if (!started.ok) {
    process.stderr.write(`${started.error}\n`);
    return started.exitCode;
  }

  const shownHost = config.host === "0.0.0.0" ? "127.0.0.1" : config.host;
  process.stdout.write(
    `${JSON.stringify({
      pid: process.pid,
      version: VERSION,
      mode: config.mode,
      entryUrl: `http://${shownHost}:${started.entryPort}/`,
      recoveryUrl: `http://${shownHost}:${started.entryPort}/_recovery`,
      entryPort: started.entryPort,
      targetPort: started.targetPort,
    })}\n`,
  );
  process.stderr.write(
    `[neo-recovery] Ready (${config.mode} mode) on http://${config.host}:${started.entryPort}/ -> target port ${started.targetPort}\n`,
  );

  const why = await waitForShutdownSignal();
  process.stderr.write(`[neo-recovery] Stopping (${why})...\n`);
  await supervisor.stop();
  return 0;
}

async function main(): Promise<void> {
  installCrashGuards();

  const parsed = parseCli(cliArgs());
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    process.exit(2);
  }

  const cmd = parsed.value;
  switch (cmd.kind) {
    case "help":
      process.stdout.write(USAGE);
      process.exit(0);
    case "version":
      process.stdout.write(`neo-recovery ${VERSION}\n`);
      process.exit(0);
    case "doctor":
      process.exit(runDoctor(cmd.config));
    case "status":
      process.exit(await runStatus(cmd.url, cmd.token));
    case "start":
      process.exit(await runStart(cmd.config));
  }
}

if (import.meta.main) {
  void main().catch((err: unknown) => {
    writeCrashLog("fatalMainError", err, { fatal: true, action: "exit" });
    process.exit(1);
  });
}
