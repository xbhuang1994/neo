import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { buildTargetArgs, parseCli, type DaemonConfig } from "../src/config.ts";
import { EntryPointServer, formatUpstreamProxyErrorReason } from "../src/entrypoint.ts";
import {
  formatCrashError,
  handleUncaughtException,
  isTransientUncaughtError,
  writeCrashLog,
} from "../src/main.ts";
import { createRedactor, RecoveryStateStore } from "../src/state.ts";
import { allocateFreePort, isHardUnreachableProxyError } from "../src/supervisor.ts";
import { readRecoveryModeSetting, resolveWorkerConfig } from "../src/worker-config.ts";
import { AgyStreamParser, buildRepairPrompt, describeToolCall } from "../src/worker-runner.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("config parsing and target args", () => {
  test("rejects non-loopback host without valid token", () => {
    const prev = process.env.NEO_TOKEN;
    delete process.env.NEO_TOKEN;
    try {
      const noToken = parseCli(["start", "--host", "0.0.0.0", "--port", "3082"]);
      expect(noToken.ok).toBe(false);

      const shortToken = parseCli(["start", "--host", "0.0.0.0", "--token", "short"]);
      expect(shortToken.ok).toBe(false);

      const valid = parseCli(["start", "--host", "0.0.0.0", "--token", "0123456789abcdef0123"]);
      expect(valid.ok).toBe(true);
      if (valid.ok && valid.value.kind === "start") {
        expect(valid.value.config.host).toBe("0.0.0.0");
        expect(valid.value.config.mode).toBe("proxy");
      }
    } finally {
      if (prev !== undefined) process.env.NEO_TOKEN = prev;
    }
  });

  test("loads JSON config file and lets CLI override", () => {
    const dir = makeTempDir("neo-rec-cfg-");
    const cfgFile = path.join(dir, "recovery.json");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        mode: "takeover",
        port: 4100,
        unhealthyAfterSec: 45,
        maxAttempts: 4,
      }),
    );
    const parsed = parseCli(["start", "--config", cfgFile, "--mode", "proxy", "--port", "4200"]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.kind === "start") {
      expect(parsed.value.config.mode).toBe("proxy");
      expect(parsed.value.config.port).toBe(4200);
      expect(parsed.value.config.unhealthyAfterMs).toBe(45_000);
      expect(parsed.value.config.maxAttempts).toBe(4);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("buildTargetArgs replaces host/port for serve and supports placeholders", () => {
    const serveArgs = buildTargetArgs(
      ["serve", "--host", "0.0.0.0", "--port=3082", "--allow-multiple"],
      "127.0.0.1",
      13082,
      "/tmp/web",
      "/tmp/data",
    );
    expect(serveArgs).toEqual([
      "serve",
      "--allow-multiple",
      "--web-dir",
      "/tmp/web",
      "--data-dir",
      "/tmp/data",
      "--host",
      "127.0.0.1",
      "--port",
      "13082",
    ]);

    const customArgs = buildTargetArgs(
      ["run", "server.ts", "--bind={host}:{port}"],
      "127.0.0.1",
      19999,
    );
    expect(customArgs).toEqual(["run", "server.ts", "--bind=127.0.0.1:19999"]);
  });
});

describe("worker-config SQLite discovery", () => {
  test("reads kernel and executor model from Neo orchestrator.sqlite", () => {
    const dir = makeTempDir("neo-rec-db-");
    const dbPath = path.join(dir, "orchestrator.sqlite");
    const db = new Database(dbPath, { create: true });
    db.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.query("INSERT INTO kv VALUES (?1, ?2)").run("settings-revision", "12");
    db.query("INSERT INTO kv VALUES (?1, ?2)").run(
      "settings-version:12",
      JSON.stringify({
        revision: 12,
        settings: {
          kernel: "antigravity",
          models: {
            antigravity: {
              eval: { provider: "antigravity", model: "gemini-eval-fast" },
              executor: { provider: "antigravity", model: "gemini-worker-pro" },
            },
          },
          executor: { blockedCommands: ["rm"] },
        },
      }),
    );
    db.close();

    const parsed = parseCli(["start", "--data-dir", dir]);
    expect(parsed.ok).toBe(true);
    const cfg = (parsed as { ok: true; value: { kind: "start"; config: DaemonConfig } }).value.config;
    const resolved = resolveWorkerConfig(cfg);
    expect(resolved.source).toBe("sqlite");
    expect(resolved.kernel).toBe("antigravity");
    expect(resolved.model).toBe("gemini-worker-pro");
    expect(resolved.settingsRevision).toBe(12);
    expect(resolved.blockedCommands).toEqual(["rm"]);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("falls back gracefully when orchestrator.sqlite is corrupt or missing", () => {
    const dir = makeTempDir("neo-rec-corrupt-");
    fs.writeFileSync(path.join(dir, "orchestrator.sqlite"), "not a valid sqlite file");

    const parsed = parseCli(["start", "--data-dir", dir]);
    expect(parsed.ok).toBe(true);
    const cfg = (parsed as { ok: true; value: { kind: "start"; config: DaemonConfig } }).value.config;
    const resolved = resolveWorkerConfig(cfg);
    expect(resolved.source).toBe("fallback");
    expect(resolved.kernel).toBe("antigravity");
    expect(resolved.model).toBeNull();
    expect(resolved.recoveryMode).toBe(true);
    expect(resolved.recoveryModeSource).toBe("default");
    expect(resolved.warning).toBeDefined();

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("readRecoveryModeSetting reflects Neo settings.recoveryMode live", () => {
    const dir = makeTempDir("neo-rec-toggle-db-");
    const dbPath = path.join(dir, "orchestrator.sqlite");
    const db = new Database(dbPath, { create: true });
    db.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.query("INSERT INTO kv VALUES (?1, ?2)").run("settings-revision", "1");
    db.query("INSERT INTO kv VALUES (?1, ?2)").run(
      "settings-version:1",
      JSON.stringify({ revision: 1, settings: { kernel: "antigravity", recoveryMode: false } }),
    );
    db.close();

    const off = readRecoveryModeSetting(dir);
    expect(off.enabled).toBe(false);
    expect(off.source).toBe("sqlite");
    expect(off.revision).toBe(1);

    const db2 = new Database(dbPath, { readwrite: true });
    db2.query("UPDATE kv SET value = ?1 WHERE key = 'settings-revision'").run("2");
    db2.query("INSERT INTO kv VALUES (?1, ?2)").run(
      "settings-version:2",
      JSON.stringify({ revision: 2, settings: { kernel: "antigravity", recoveryMode: true } }),
    );
    db2.close();

    const on = readRecoveryModeSetting(dir);
    expect(on.enabled).toBe(true);
    expect(on.source).toBe("sqlite");
    expect(on.revision).toBe(2);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("readRecoveryModeSetting waits for transient SQLITE_BUSY lock instead of failing open", async () => {
    const dir = makeTempDir("neo-rec-busy-db-");
    const dbPath = path.join(dir, "orchestrator.sqlite");
    const lockReadyFile = path.join(dir, "LOCK_HELD");
    const lockerScript = path.join(dir, "hold-lock.ts");
    const db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode = DELETE;");
    db.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.query("INSERT INTO kv VALUES (?1, ?2)").run("settings-revision", "3");
    db.query("INSERT INTO kv VALUES (?1, ?2)").run(
      "settings-version:3",
      JSON.stringify({ revision: 3, settings: { kernel: "antigravity", recoveryMode: false } }),
    );
    db.close();

    fs.writeFileSync(
      lockerScript,
      `
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
const db = new Database(${JSON.stringify(dbPath)}, { readwrite: true });
db.exec("BEGIN EXCLUSIVE;");
db.query("UPDATE kv SET value = value WHERE key = 'settings-revision'").run();
fs.writeFileSync(${JSON.stringify(lockReadyFile)}, "locked", "utf8");
await Bun.sleep(250);
db.exec("COMMIT;");
db.close();
`,
      "utf8",
    );

    const proc = Bun.spawn([process.execPath, "run", lockerScript], {
      stdout: "ignore",
      stderr: "pipe",
    });

    try {
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(lockReadyFile) && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      expect(fs.existsSync(lockReadyFile)).toBe(true);

      const setting = readRecoveryModeSetting(dir);
      expect(setting.enabled).toBe(false);
      expect(setting.source).toBe("sqlite");
      expect(setting.revision).toBe(3);
      expect(setting.warning).toBeUndefined();
      await proc.exited;
    } finally {
      try {
        proc.kill();
      } catch {
        // already exited
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("EntryPointServer proxy resilience", () => {
  test("client-aborted requests do not invoke onProxyError or flip proxy into degraded state", async () => {
    const stateDir = makeTempDir("neo-rec-ep-abort-");
    let slowStarted = 0;
    const upstream = http.createServer((req, res) => {
      if (req.url === "/api/slow") {
        slowStarted += 1;
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          }
        }, 2_000);
        res.once("close", () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const store = new RecoveryStateStore({
      version: "0.1.0",
      mode: "proxy",
      entryHost: "127.0.0.1",
      entryPort: 0,
      targetPort: upstreamPort,
      targetCommand: "mock",
      dataDir: stateDir,
      repoDir: stateDir,
      stateDir,
      unhealthyThresholdMs: 60_000,
      minFailedProbes: 3,
      maxAttempts: 3,
    });
    store.setPhase("healthy");

    const proxyErrors: string[] = [];
    const entry = new EntryPointServer({
      host: "127.0.0.1",
      port: 0,
      mode: "proxy",
      store,
      hooks: {
        onAction: () => {},
        onProxyError: (reason) => {
          proxyErrors.push(reason);
          store.setPhase("degraded", reason);
        },
      },
    });
    const entryPort = await entry.start();

    try {
      // 1. Abort an in-flight GET request from the client side
      const abortGet = http.request({
        host: "127.0.0.1",
        port: entryPort,
        path: "/api/slow",
        method: "GET",
      });
      abortGet.on("error", () => {});
      abortGet.end();

      const waitGet = Date.now() + 2_000;
      while (slowStarted < 1 && Date.now() < waitGet) {
        await Bun.sleep(10);
      }
      expect(slowStarted).toBe(1);
      abortGet.destroy();
      await Bun.sleep(80);

      // 2. Abort a mid-body POST request from the client side
      const abortPost = http.request({
        host: "127.0.0.1",
        port: entryPort,
        path: "/api/slow",
        method: "POST",
        headers: { "Content-Length": "200", "Content-Type": "text/plain" },
      });
      abortPost.on("error", () => {});
      abortPost.write("partial-body");
      await Bun.sleep(40);
      abortPost.destroy();
      await Bun.sleep(100);

      expect(proxyErrors).toEqual([]);
      expect(store.getPhase()).toBe("healthy");

      // Subsequent request succeeds immediately
      const okRes = await fetch(`http://127.0.0.1:${entryPort}/api/ok`);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true });
    } finally {
      await entry.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("loopback proxy disables upstream keep-alive pooling and avoids stale-socket hang up errors", async () => {
    const stateDir = makeTempDir("neo-rec-ep-nokeepalive-");
    let tcpConnections = 0;
    const seenConnHeaders: Array<string | undefined> = [];

    const upstream = http.createServer((req, res) => {
      seenConnHeaders.push(req.headers.connection);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, conn: tcpConnections }));
    });
    // Simulate Neo's idle keep-alive close window aggressively (40ms): any pooled keep-alive socket would race and reset!
    upstream.keepAliveTimeout = 40;
    upstream.on("connection", (socket) => {
      tcpConnections += 1;
      socket.setTimeout(40, () => socket.destroy());
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const store = new RecoveryStateStore({
      version: "0.1.0",
      mode: "proxy",
      entryHost: "127.0.0.1",
      entryPort: 0,
      targetPort: upstreamPort,
      targetCommand: "mock",
      dataDir: stateDir,
      repoDir: stateDir,
      stateDir,
      unhealthyThresholdMs: 60_000,
      minFailedProbes: 3,
      maxAttempts: 3,
    });
    store.setPhase("healthy");

    const proxyErrors: string[] = [];
    const entry = new EntryPointServer({
      host: "127.0.0.1",
      port: 0,
      mode: "proxy",
      store,
      hooks: {
        onAction: () => {},
        onProxyError: (reason) => proxyErrors.push(reason),
      },
    });
    const entryPort = await entry.start();

    try {
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`http://127.0.0.1:${entryPort}/api/ping?i=${i}`);
        expect(res.status).toBe(200);
        const json = (await res.json()) as { ok: boolean };
        expect(json.ok).toBe(true);
        await Bun.sleep(55);
      }
      expect(proxyErrors).toEqual([]);
      expect(tcpConnections).toBe(5);
      expect(seenConnHeaders.every((h) => h?.toLowerCase() === "close")).toBe(true);
    } finally {
      await entry.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("transient proxy error while phase === 'healthy' returns 502 (not Recovery Console HTML or degraded 503) and keeps healthy", async () => {
    const stateDir = makeTempDir("neo-rec-ep-502-");
    const upstream = http.createServer((req, res) => {
      if (req.url === "/hangup-page" || req.url === "/api/hangup") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const store = new RecoveryStateStore({
      version: "0.1.0",
      mode: "proxy",
      entryHost: "127.0.0.1",
      entryPort: 0,
      targetPort: upstreamPort,
      targetCommand: "mock",
      dataDir: stateDir,
      repoDir: stateDir,
      stateDir,
      unhealthyThresholdMs: 60_000,
      minFailedProbes: 3,
      maxAttempts: 3,
    });
    store.setPhase("healthy");

    const proxyErrors: string[] = [];
    const entry = new EntryPointServer({
      host: "127.0.0.1",
      port: 0,
      mode: "proxy",
      store,
      hooks: {
        onAction: () => {},
        onProxyError: (reason) => {
          // Simulate supervisor leaving phase === "healthy" while async health probe confirms transient error
          proxyErrors.push(reason);
        },
      },
    });
    const entryPort = await entry.start();

    try {
      const pageRes = await fetch(`http://127.0.0.1:${entryPort}/hangup-page`);
      expect(pageRes.status).toBe(502);
      expect(pageRes.headers.get("content-type")).toContain("text/plain");
      const pageText = await pageRes.text();
      expect(pageText).toContain("502 Bad Gateway");
      expect(pageText).not.toContain("Neo 独立守护与自动恢复");

      const headRes = await fetch(`http://127.0.0.1:${entryPort}/hangup-page`, { method: "HEAD" });
      expect(headRes.status).toBe(502);
      expect(await headRes.text()).toBe("");

      const apiRes = await fetch(`http://127.0.0.1:${entryPort}/api/hangup`);
      expect(apiRes.status).toBe(502);
      expect(apiRes.headers.get("content-type")).toContain("application/json");
      const apiJson = (await apiRes.json()) as { error: string; phase: string; transient: boolean };
      expect(apiJson.phase).toBe("healthy");
      expect(apiJson.transient).toBe(true);
      expect(apiJson.error).not.toContain("Neo 服务当前不可用");

      expect(proxyErrors.length).toBe(3);
      expect(store.getPhase()).toBe("healthy");

      // Subsequent request succeeds immediately without blackout
      const okRes = await fetch(`http://127.0.0.1:${entryPort}/api/ok`);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true });
    } finally {
      await entry.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("post-response upstream EPIPE/ECONNRESET does not trigger onProxyError", async () => {
    const stateDir = makeTempDir("neo-rec-ep-post-resp-");
    const upstream = http.createServer((req, res) => {
      if (req.url === "/api/early-reject") {
        // Immediately reply 413 and tear down the socket before the client finishes streaming the body.
        // This causes upstreamReq to encounter EPIPE/ECONNRESET after the response is sent (done = true).
        res.writeHead(413, {
          "Content-Type": "application/json",
          Connection: "close",
        });
        res.end(JSON.stringify({ error: "Payload too large" }), () => {
          req.socket.destroy();
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const store = new RecoveryStateStore({
      version: "0.1.0",
      mode: "proxy",
      entryHost: "127.0.0.1",
      entryPort: 0,
      targetPort: upstreamPort,
      targetCommand: "mock",
      dataDir: stateDir,
      repoDir: stateDir,
      stateDir,
      unhealthyThresholdMs: 60_000,
      minFailedProbes: 3,
      maxAttempts: 3,
    });
    store.setPhase("healthy");

    const proxyErrors: string[] = [];
    const entry = new EntryPointServer({
      host: "127.0.0.1",
      port: 0,
      mode: "proxy",
      store,
      hooks: {
        onAction: () => {},
        onProxyError: (reason) => {
          proxyErrors.push(reason);
          store.setPhase("degraded", reason);
        },
      },
    });
    const entryPort = await entry.start();

    try {
      const totalBytes = 128 * 1024;
      const chunk = Buffer.alloc(32 * 1024, 0x61);
      const reply = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: entryPort,
            path: "/api/early-reject",
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(totalBytes),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              // Write remaining body after response ended to force post-response write error on upstreamReq
              try {
                req.write(chunk);
                req.end();
              } catch {
                // ignore client-side socket close
              }
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
            });
          },
        );
        req.on("error", () => {});
        req.write(chunk);
        setTimeout(() => {
          try {
            if (!req.destroyed) {
              req.write(chunk);
              req.write(chunk);
              req.end(chunk);
            }
          } catch {
            // ignore
          }
        }, 40);
        setTimeout(() => reject(new Error("timed out waiting for early 413 response")), 4_000);
      });

      await Bun.sleep(100);
      expect(reply.status).toBe(413);
      expect(JSON.parse(reply.body)).toEqual({ error: "Payload too large" });
      expect(proxyErrors).toEqual([]);
      expect(store.getPhase()).toBe("healthy");
    } finally {
      await entry.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("hard ECONNREFUSED includes err.code, immediately enters degraded, and serves 503 / Recovery Console", async () => {
    const genericRefused = Object.assign(new Error("Connection failed"), { code: "ECONNREFUSED" });
    const formatted = formatUpstreamProxyErrorReason(genericRefused);
    expect(formatted).toContain("ECONNREFUSED");
    expect(isHardUnreachableProxyError(formatted)).toBe(true);

    const genericHostUnreach = Object.assign(new Error("Network error"), { code: "EHOSTUNREACH" });
    expect(isHardUnreachableProxyError(formatUpstreamProxyErrorReason(genericHostUnreach))).toBe(true);

    const stateDir = makeTempDir("neo-rec-ep-refused-");
    const closedPort = await allocateFreePort("127.0.0.1");

    const store = new RecoveryStateStore({
      version: "0.1.0",
      mode: "proxy",
      entryHost: "127.0.0.1",
      entryPort: 0,
      targetPort: closedPort,
      targetCommand: "mock",
      dataDir: stateDir,
      repoDir: stateDir,
      stateDir,
      unhealthyThresholdMs: 60_000,
      minFailedProbes: 3,
      maxAttempts: 3,
    });
    store.setPhase("healthy");

    const proxyErrors: string[] = [];
    const entry = new EntryPointServer({
      host: "127.0.0.1",
      port: 0,
      mode: "proxy",
      store,
      hooks: {
        onAction: () => {},
        onProxyError: (reason) => {
          proxyErrors.push(reason);
          if (isHardUnreachableProxyError(reason)) {
            store.markUnavailableNow(reason);
            store.setPhase("degraded", reason);
          }
        },
      },
    });
    const entryPort = await entry.start();

    try {
      // 1. API route hits ECONNREFUSED -> immediately enters degraded and serves 503 JSON
      const apiRes = await fetch(`http://127.0.0.1:${entryPort}/api/ping`);
      expect(apiRes.status).toBe(503);
      expect(store.getPhase()).toBe("degraded");
      const apiJson = (await apiRes.json()) as { phase: string; ready: boolean };
      expect(apiJson.phase).toBe("degraded");
      expect(apiJson.ready).toBe(false);
      expect(proxyErrors.length).toBe(1);
      expect(proxyErrors[0]).toMatch(/ECONNREFUSED|Unable to connect/i);

      // 2. Reset to healthy and hit HTML entry route -> immediately enters degraded and serves Recovery Console HTML
      store.setPhase("healthy");
      const pageRes = await fetch(`http://127.0.0.1:${entryPort}/`);
      expect(pageRes.status).toBe(200);
      expect(store.getPhase()).toBe("degraded");
      const html = await pageRes.text();
      expect(html).toContain("Neo 独立守护与自动恢复");
    } finally {
      await entry.stop();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("crash guards safety and classification", () => {
  test("formatCrashError never throws on null-prototype, throwing toString/toJSON, or hostile Proxy objects", () => {
    const nullProto = Object.create(null);
    expect(() => formatCrashError(nullProto)).not.toThrow();
    expect(formatCrashError(nullProto).message).toBe("{}");

    const circularNullProto = Object.create(null);
    circularNullProto.self = circularNullProto;
    expect(() => formatCrashError(circularNullProto)).not.toThrow();
    expect(formatCrashError(circularNullProto).message).toBe("[object Object]");

    const throwingToString = {
      toJSON() {
        throw new Error("toJSON boom");
      },
      toString() {
        throw new Error("toString boom");
      },
    };
    expect(() => formatCrashError(throwingToString)).not.toThrow();
    expect(formatCrashError(throwingToString).message).toBe("[object Object]");

    const totallyHostile = new Proxy(
      {},
      {
        get() {
          throw new Error("trap boom");
        },
        getPrototypeOf() {
          throw new Error("proto boom");
        },
      },
    );
    expect(() => formatCrashError(totallyHostile)).not.toThrow();
    expect(formatCrashError(totallyHostile).message.length).toBeGreaterThan(0);

    const errnoErr = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const formatted = formatCrashError(errnoErr);
    expect(formatted.name).toBe("Error");
    expect(formatted.code).toBe("ECONNRESET");
    expect(formatted.message).toBe("read ECONNRESET");
  });

  test("isTransientUncaughtError distinguishes transient network/socket errors from fatal runtime errors", () => {
    for (const code of ["ECONNRESET", "EPIPE", "ERR_SOCKET_CLOSED", "ETIMEDOUT", "ECONNABORTED", "ENOTCONN"]) {
      const byCode = Object.assign(new Error("generic socket failure"), { code });
      expect(isTransientUncaughtError(byCode)).toBe(true);
      const byMessage = new Error(`stream failed: ${code}`);
      expect(isTransientUncaughtError(byMessage)).toBe(true);
    }
    expect(isTransientUncaughtError(new Error("socket hang up"))).toBe(true);
    expect(isTransientUncaughtError(new Error("WebSocket is not open"))).toBe(true);

    // Fatal runtime / corruption / unknown errors must NOT be swallowed
    expect(isTransientUncaughtError(new RangeError("Maximum call stack size exceeded"))).toBe(false);
    expect(isTransientUncaughtError(new TypeError("Cannot read properties of undefined (reading 'foo')"))).toBe(false);
    expect(isTransientUncaughtError(new TypeError("Cannot read properties of undefined (reading 'WebSocket')"))).toBe(false);
    expect(isTransientUncaughtError(new ReferenceError("x is not defined"))).toBe(false);
    expect(isTransientUncaughtError(new Error("JavaScript heap out of memory"))).toBe(false);
    expect(isTransientUncaughtError(Object.create(null))).toBe(false);
  });

  test("writeCrashLog guards EPIPE and re-entrancy, and handleUncaughtException exits on fatal errors only", () => {
    // 1. EPIPE thrown by writer is caught safely
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(
      writeCrashLog("uncaughtException", new Error("boom"), undefined, () => {
        throw epipe;
      }),
    ).toBe(false);

    // 2. Re-entrant writeCrashLog call inside writer is suppressed (no infinite recursion)
    let nestedResult: boolean | null = null;
    let writeCalls = 0;
    const outerResult = writeCrashLog("uncaughtException", new Error("outer"), undefined, () => {
      writeCalls += 1;
      nestedResult = writeCrashLog("uncaughtException", epipe, undefined, () => {
        writeCalls += 1;
      });
    });
    expect(outerResult).toBe(true);
    expect(nestedResult === false).toBe(true);
    expect(writeCalls).toBe(1);

    // 3. Transient uncaughtException continues without exiting
    const logs: string[] = [];
    const exits: number[] = [];
    const survived = handleUncaughtException(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }), {
      writer: (s) => logs.push(s),
      exit: (code) => exits.push(code),
    });
    expect(survived).toBe(true);
    expect(exits).toEqual([]);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain('"transient":true');

    // 4. Fatal uncaughtException logs clearly and exits 1
    const survivedFatal = handleUncaughtException(new RangeError("Maximum call stack size exceeded"), {
      writer: (s) => logs.push(s),
      exit: (code) => exits.push(code),
    });
    expect(survivedFatal).toBe(false);
    expect(exits).toEqual([1]);
    expect(logs.length).toBe(2);
    expect(logs[1]).toContain('"transient":false');
    expect(logs[1]).toContain('"action":"exit"');
  });
});

describe("AgyStreamParser, redaction, and state persistence", () => {
  test("parses stream-json init, streaming text, tool lifecycle, and result", () => {
    const stateDir = makeTempDir("neo-rec-state-");
    const secret = "super-secret-token-value-12345";
    const store = new RecoveryStateStore({
      version: "0.1.0",
      mode: "proxy",
      entryHost: "127.0.0.1",
      entryPort: 3082,
      targetPort: 13082,
      targetCommand: "neo-agent serve",
      dataDir: stateDir,
      repoDir: stateDir,
      stateDir,
      unhealthyThresholdMs: 60_000,
      minFailedProbes: 3,
      maxAttempts: 3,
      token: secret,
    });

    const parser = new AgyStreamParser(1, store);
    parser.feedLine(JSON.stringify({ event: "init", conversation_id: "conv-abc-123" }));
    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, step_type: "agent_response", state: "RUNNING", text_delta: "Diagnosing " },
      }),
    );
    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          step_type: "agent_response",
          state: "DONE",
          text_delta: `crash with token ${secret}`,
        },
      }),
    );
    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          step_type: "tool",
          state: "RUNNING",
          tool_name: "run_command",
          tool_info: { parameters: { CommandLine: "bun run build" } },
        },
      }),
    );
    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          step_type: "tool",
          state: "DONE",
          tool_name: "run_command",
          tool_info: { output: "Compiled successfully" },
        },
      }),
    );
    parser.feedLine(JSON.stringify({ event: "result", result: { status: "SUCCESS" } }));

    expect(parser.getConversationId()).toBe("conv-abc-123");
    expect(parser.getResult().status).toBe("SUCCESS");

    const snap = store.snapshot();
    // Same step_index updates in place rather than duplicating cards
    const textEvents = snap.events.filter((e) => e.kind === "worker_text");
    expect(textEvents.length).toBe(1);
    expect(textEvents[0].detail).toContain("[REDACTED]");
    expect(textEvents[0].detail).not.toContain(secret);

    const toolEvents = snap.events.filter((e) => e.kind === "tool_end");
    expect(toolEvents.length).toBe(1);
    expect(toolEvents[0].title).toBe("run_command: bun run build");
    expect(toolEvents[0].detail).toContain("Compiled successfully");

    expect(describeToolCall("read_file", { Path: "/a/b.ts" })).toBe("read_file: /a/b.ts");
    expect(createRedactor(secret)(`Bearer ${secret}`)).toBe("Bearer [REDACTED]");

    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  test("buildRepairPrompt omits token and includes diagnostics", () => {
    const parsed = parseCli(["start", "--token", "very-secret-token-999999"]);
    expect(parsed.ok).toBe(true);
    const cfg = (parsed as { ok: true; value: { kind: "start"; config: DaemonConfig } }).value.config;
    const prompt = buildRepairPrompt(
      cfg,
      {
        kernel: "antigravity",
        provider: "antigravity",
        model: "gemini-worker-pro",
        binary: "/usr/bin/agy",
        customArgs: [],
        settingsRevision: 7,
        source: "sqlite",
        dbPath: "/tmp/orchestrator.sqlite",
        blockedCommands: [],
        recoveryMode: true,
        recoveryModeSource: "sqlite",
      },
      {
        attemptId: 2,
        triggerReason: "Down for 65s",
        downDurationSec: 65,
        consecutiveFailures: 6,
        lastProbeReason: "ECONNREFUSED",
        lastTargetExit: "code=1",
        recentLogs: [{ id: 1, at: "2026-01-01T00:00:00Z", stream: "stderr", text: "SyntaxError: broken" }],
        externalLogTail: [],
        previousAttemptSummary: "Attempt 1 missed rebuild",
      },
      "/tmp/diag.json",
    );
    expect(prompt).toContain("gemini-worker-pro");
    expect(prompt).toContain("SyntaxError: broken");
    expect(prompt).toContain("Attempt 1 missed rebuild");
    expect(prompt).not.toContain("very-secret-token-999999");
  });
});
