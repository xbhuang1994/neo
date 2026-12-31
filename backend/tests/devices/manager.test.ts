import { describe, expect, test } from "bun:test";
import { App, defaultTimings, mainSpecs, workerSpecs } from "../../src/app/index.ts";
import {
  DeviceManager,
  FLAG_DATA,
  FLAG_ERR_OFFLINE,
  FLAG_ERR_RATE,
  FLAG_ERR_SPOOFED,
  FLAG_PING,
  FLAG_PONG,
  RelayClient,
  compareSemver,
  decodeCbor,
  decodeRelayFrame,
  encodeCbor,
  encodeRelayFrame,
  inferSandboxLevel,
  isVersionOlder,
  normalizeDeviceCustomName,
  openDeviceMessage,
  openRelayEnvelope,
  renderDirectInstallPs1,
  renderDirectInstallSh,
  sealDeviceMessage,
  sealRelayEnvelope,
  type RelaySocket,
} from "../../src/devices/index.ts";
import { VERSION } from "../../src/version.ts";
import { Request, handle } from "../../src/http/index.ts";
import { Store } from "../../src/store/index.ts";
import { TempDir } from "../../src/testkit/index.ts";
import { Scripted, ScriptedKernels } from "../app/common.ts";
import { Protocol } from "../../src/app/wechat_protocol.ts";

class MockRelaySocket implements RelaySocket {
  readyState = 0; // CONNECTING
  binaryType = "arraybuffer";
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
  closed = false;

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.closed = true;
    this.onclose?.({ code, reason });
  }
}

function makeMockSockets() {
  const sockets: MockRelaySocket[] = [];
  const wsFactory = (url: string, headers: Record<string, string>) => {
    const ws = new MockRelaySocket(url, headers);
    sockets.push(ws);
    queueMicrotask(() => {
      if (!ws.closed) ws.open();
    });
    return ws;
  };
  return { sockets, wsFactory };
}

function makeRequest(
  method: string,
  reqPath: string,
  body?: unknown,
): Request {
  const headers = new Map<string, string>([["host", "127.0.0.1:3082"]]);
  let bytes = new Uint8Array(0);
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    bytes = new TextEncoder().encode(JSON.stringify(body));
  }
  return new Request({ method, path: reqPath, headers, body: bytes });
}

describe("devices/relay-client & manager", () => {
  test("RelayClient connects bootstrap/signal/relay, replies Ping->Pong, handles 0x81..0x83 errors and reconnects", async () => {
    const { sockets, wsFactory } = makeMockSockets();
    const signals: string[] = [];
    const errors: number[] = [];
    const frames: string[] = [];

    const client = new RelayClient({
      relayUrl: "https://relay.example.test:18443",
      clusterId: "c1",
      nodeId: "master-1",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            cluster_id: "c1",
            node_id: "master-1",
            signal_url: "wss://relay.example.test:18443/v1/signal",
            relay_url: "wss://relay.example.test:18443/v1/relay",
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
      wsFactory,
      pingIntervalMs: 0,
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
      onSignal: (m) => signals.push(m.type),
      onRelayError: (e) => errors.push(e.code),
      onFrame: (f) => frames.push(f.src),
    });

    await client.connect();
    expect(client.isRelayConnected()).toBe(true);
    expect(sockets.length).toBe(2);

    const relaySock = sockets.find((s) => s.url.endsWith("/v1/relay"))!;
    const signalSock = sockets.find((s) => s.url.endsWith("/v1/signal"))!;
    expect(relaySock.headers.Authorization).toBe("Bearer neo1.tok.sig");

    // Signal events
    signalSock.emitMessage(JSON.stringify({ type: "registered", ok: true }));
    signalSock.emitMessage(JSON.stringify({ type: "p2p_punch", from: "os-1" }));
    expect(client.getPeerRouteHint("os-1")).toBe("p2p");
    signalSock.emitMessage(JSON.stringify({ type: "relay_fallback", from: "os-1" }));
    expect(client.getPeerRouteHint("os-1")).toBe("relay");
    expect(signals).toEqual(["registered", "p2p_punch", "relay_fallback"]);

    // Ping -> auto Pong
    const pingWire = encodeRelayFrame({
      flags: FLAG_PING,
      src: "relay",
      dst: "master-1",
      payload: new Uint8Array([1, 2]),
    });
    relaySock.emitMessage(pingWire);
    await new Promise((r) => setTimeout(r, 10));
    expect(relaySock.sent.length).toBe(1);
    const pong = decodeRelayFrame(relaySock.sent[0] as Uint8Array);
    expect(pong.flags).toBe(FLAG_PONG);
    expect(pong.dst).toBe("relay");
    expect(pong.payload).toEqual(new Uint8Array([1, 2]));

    // Error frames 0x81 / 0x82 / 0x83
    relaySock.emitMessage(
      encodeRelayFrame({ flags: FLAG_ERR_OFFLINE, src: "os-1", dst: "master-1", payload: new Uint8Array(0) }),
    );
    relaySock.emitMessage(
      encodeRelayFrame({ flags: FLAG_ERR_SPOOFED, src: "relay", dst: "master-1", payload: new Uint8Array(0) }),
    );
    relaySock.emitMessage(
      encodeRelayFrame({ flags: FLAG_ERR_RATE, src: "relay", dst: "master-1", payload: new Uint8Array(0) }),
    );
    // Data frame
    relaySock.emitMessage(
      encodeRelayFrame({ flags: FLAG_DATA, src: "os-1", dst: "master-1", payload: new Uint8Array([9]) }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(errors).toEqual([FLAG_ERR_OFFLINE, FLAG_ERR_SPOOFED, FLAG_ERR_RATE]);
    expect(frames).toEqual(["os-1"]);

    // Auto-reconnect on close
    relaySock.close(1006, "drop");
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets.length).toBeGreaterThan(2);

    client.close();
  });

  test("DeviceManager handles Tier 1 RPC, Tier 2 MCU proxy, approvals, Deep Sleep queue, and Tier 1 disconnect failover/suppression", async () => {
    const store = Store.memory();
    const { sockets, wsFactory } = makeMockSockets();
    const clusterId = "cluster-a";
    const e2eKey = "test-e2e-key";

    const manager = new DeviceManager({
      store,
      masterId: "m1",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: clusterId }), { status: 200 })) as unknown as typeof fetch,
      wsFactory,
      pingIntervalMs: 0,
    });

    await manager.configure(
      {
        clusterId,
        masterNodeId: "master-m1",
        relayUrl: "https://relay.local:18443",
        relaySecret: "relay-root-secret",
        e2eKey,
      },
      { persist: true, connect: true },
    );

    const relaySock = sockets.find((s) => s.url.endsWith("/v1/relay"))!;

    // 1. Tier 1 OS Agent manifest arrival over E2E relay frame
    const manifestWire = sealDeviceMessage(
      {
        v: 1,
        kind: "manifest",
        req_id: "m-1",
        cluster_id: clusterId,
        device_id: "os-1",
        ts_ms: Date.now(),
        body: {
          device_id: "os-1",
          tier: "os",
          os: "linux",
          arch: "x86_64",
          capabilities: ["exec", "fs", "relay"],
        },
      },
      e2eKey,
      "os-1",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "os-1", dst: "master-m1", payload: manifestWire });

    const osTwin = manager.getDevice("os-1");
    expect(osTwin).not.toBeNull();
    expect(osTwin!.status).toBe("online");
    expect(osTwin!.route).toBe("relay");

    // 2. Tier 1 safe_auto exec RPC
    const execPromise = manager.invoke("os-1", { action: "exec", params: { program: "echo", args: ["hi"] } });
    await new Promise((r) => setTimeout(r, 10));
    expect(relaySock.sent.length).toBe(1);
    const outFrame = decodeRelayFrame(relaySock.sent[0] as Uint8Array);
    expect(outFrame.dst).toBe("os-1");
    const outMsg = openDeviceMessage(outFrame.payload, e2eKey, clusterId, "master-m1", "os-1");
    expect(outMsg.kind).toBe("rpc_req");
    expect(outMsg.body.method).toBe("exec");

    // Simulate Tier 1 rpc_resp
    const respWire = sealDeviceMessage(
      {
        v: 1,
        kind: "rpc_resp",
        req_id: outMsg.req_id,
        cluster_id: clusterId,
        device_id: "os-1",
        ts_ms: Date.now(),
        body: { ok: true, result: { stdout: "hi\n", exit_code: 0 } },
      },
      e2eKey,
      "os-1",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "os-1", dst: "master-m1", payload: respWire });
    const execRes = await execPromise;
    expect(execRes).toEqual({
      status: "ok",
      deviceId: "os-1",
      action: "exec",
      reqId: outMsg.req_id,
      result: { stdout: "hi\n", exit_code: 0 },
    });

    // 3. Tier 2 MCU hello arrival via Tier 1 relay_envelope
    const helloEnv = sealRelayEnvelope({
      clusterId,
      relayNodeId: "os-1",
      targetMcuId: "mcu-1",
      direction: "uplink",
      seqId: 0,
      payload: { t: "hello", chip: "esp32s3", fw: "1.0.0", acts: ["read_dht22", "set_fan_pwm"] },
      e2eMasterSecret: e2eKey,
    });
    const helloWire = sealDeviceMessage(
      {
        v: 1,
        kind: "relay_envelope",
        req_id: "h-1",
        cluster_id: clusterId,
        device_id: "os-1",
        ts_ms: Date.now(),
        body: helloEnv as unknown as Record<string, unknown>,
      },
      e2eKey,
      "os-1",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "os-1", dst: "master-m1", payload: helloWire });

    const mcuTwin = manager.getDevice("mcu-1");
    expect(mcuTwin).not.toBeNull();
    expect(mcuTwin!.tier).toBe("mcu");
    expect(mcuTwin!.route).toBe("via_tier1");
    expect(mcuTwin!.relayNodeId).toBe("os-1");

    // 4. Risk gate: forbidden -> rejected; confirm_required -> pending_approval -> approve by shortCode
    const forbiddenRes = await manager.invoke("mcu-1", { action: "factory_reset" });
    expect(forbiddenRes.status).toBe("rejected");

    const pendingRes = await manager.invoke("mcu-1", { action: "set_fan_pwm", params: { duty: 85 } });
    expect(pendingRes.status).toBe("pending_approval");
    if (pendingRes.status !== "pending_approval") throw new Error("unreachable");

    const approvePromise = manager.approve(pendingRes.shortCode, "tester");
    await new Promise((r) => setTimeout(r, 10));
    expect(relaySock.sent.length).toBe(2);
    const mcuOutFrame = decodeRelayFrame(relaySock.sent[1] as Uint8Array);
    const mcuOutMsg = openDeviceMessage(mcuOutFrame.payload, e2eKey, clusterId, "master-m1", "os-1");
    expect(mcuOutMsg.kind).toBe("relay_envelope");
    const openedEnv = openRelayEnvelope<{ t: string; a: string; p: { duty: number } }>(
      mcuOutMsg.body as never,
      e2eKey,
      clusterId,
    );
    expect(openedEnv.payload).toEqual({ t: "cmd", a: "set_fan_pwm", p: { duty: 85 } });
    expect(openedEnv.envelope.seq_id).toBe(1);

    // Reply from MCU
    const mcuResEnv = sealRelayEnvelope({
      clusterId,
      relayNodeId: "os-1",
      targetMcuId: "mcu-1",
      direction: "uplink",
      seqId: 1,
      payload: { t: "res", ok: true, a: "set_fan_pwm", d: { duty: 85 }, e: "" },
      e2eMasterSecret: e2eKey,
    });
    manager.handleRelayFrame({
      flags: FLAG_DATA,
      src: "os-1",
      dst: "master-m1",
      payload: sealDeviceMessage(
        {
          v: 1,
          kind: "relay_envelope",
          req_id: "r-mcu-1",
          cluster_id: clusterId,
          device_id: "os-1",
          ts_ms: Date.now(),
          body: mcuResEnv as unknown as Record<string, unknown>,
        },
        e2eKey,
        "os-1",
        "master-m1",
      ),
    });

    const approved = await approvePromise;
    expect(approved.approval.status).toBe("approved");
    expect(approved.result).toEqual({
      status: "ok",
      deviceId: "mcu-1",
      action: "set_fan_pwm",
      reqId: mcuOutMsg.req_id,
      seqId: 1,
      result: { duty: 85 },
    });

    // 5. Deep Sleep desired-state queue + wake flush + seq_id idempotency
    manager.setDeviceStatus("mcu-1", "sleeping");
    const queued = await manager.invoke("mcu-1", { action: "read_dht22", params: {} });
    expect(queued.status).toBe("queued");
    if (queued.status !== "queued") throw new Error("unreachable");
    expect(queued.seqId).toBe(2);
    expect(manager.getDevice("mcu-1")!.pendingQueue.length).toBe(1);

    // Wake up via MCU hello -> flushes queued seqId=2
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "os-1", dst: "master-m1", payload: helloWire });
    await new Promise((r) => setTimeout(r, 10));
    expect(relaySock.sent.length).toBe(3);
    const wakeFrame = decodeRelayFrame(relaySock.sent[2] as Uint8Array);
    const wakeMsg = openDeviceMessage(wakeFrame.payload, e2eKey, clusterId, "master-m1", "os-1");
    const wakeEnv = openRelayEnvelope(wakeMsg.body as never, e2eKey, clusterId);
    expect(wakeEnv.envelope.seq_id).toBe(2);

    // Acknowledge seqId=2
    const mcuRes2 = sealRelayEnvelope({
      clusterId,
      relayNodeId: "os-1",
      targetMcuId: "mcu-1",
      direction: "uplink",
      seqId: 2,
      payload: { t: "res", ok: true, a: "read_dht22", d: { temp: 25 }, e: "" },
      e2eMasterSecret: e2eKey,
    });
    const mcuRes2Wire = sealDeviceMessage(
      {
        v: 1,
        kind: "relay_envelope",
        req_id: "r-mcu-2",
        cluster_id: clusterId,
        device_id: "os-1",
        ts_ms: Date.now(),
        body: mcuRes2 as unknown as Record<string, unknown>,
      },
      e2eKey,
      "os-1",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "os-1", dst: "master-m1", payload: mcuRes2Wire });
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.getDevice("mcu-1")!.pendingQueue.length).toBe(0);
    expect(manager.getDevice("mcu-1")!.lastAckedSeqId).toBe(2);

    // 6. Tier 1 disconnect -> marks child MCU unreachable_via_relay with alertSuppressed
    const disconnectOutcome = manager.handleTier1Disconnect("os-1");
    expect(disconnectOutcome.unreachable).toEqual(["mcu-1"]);
    expect(manager.getDevice("os-1")!.status).toBe("offline");
    expect(manager.getDevice("mcu-1")!.status).toBe("unreachable_via_relay");
    expect(manager.getDevice("mcu-1")!.alertSuppressed).toBe(true);

    // 7. Failover to backup Tier 1 relay when available
    manager.upsertDeviceManifest({ device_id: "os-1", tier: "os", capabilities: ["relay"] }, { status: "online" });
    manager.upsertDeviceManifest({ device_id: "os-backup", tier: "os", capabilities: ["relay"] }, { status: "online" });
    manager.upsertDeviceManifest(
      { device_id: "mcu-1", tier: "mcu", acts: ["read_dht22"] },
      { route: "via_tier1", status: "online", relayNodeId: "os-1", backupRelayNodeIds: ["os-backup"] },
    );
    const failoverOutcome = manager.handleTier1Disconnect("os-1");
    expect(failoverOutcome.failedOver).toEqual(["mcu-1"]);
    expect(manager.getDevice("mcu-1")!.relayNodeId).toBe("os-backup");
    expect(manager.getDevice("mcu-1")!.status).toBe("online");
    expect(manager.getDevice("mcu-1")!.alertSuppressed).toBe(false);

    // 7b. Live neo-relay FLAG_ERR_OFFLINE (0x81) frame: src="neo-relay", dst=master, payload=UTF8(offlinePeer)
    manager.upsertDeviceManifest({ device_id: "os-live", tier: "os", capabilities: ["exec", "relay"] }, { status: "online" });
    manager.upsertDeviceManifest(
      { device_id: "mcu-live", tier: "mcu", acts: ["read_dht22"] },
      { route: "via_tier1", status: "online", relayNodeId: "os-live" },
    );
    relaySock.emitMessage(
      encodeRelayFrame({
        flags: FLAG_ERR_OFFLINE,
        src: "neo-relay",
        dst: "master-m1",
        payload: new TextEncoder().encode("os-live"),
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.getDevice("os-live")!.status).toBe("offline");
    expect(manager.getDevice("mcu-live")!.status).toBe("unreachable_via_relay");
    expect(manager.getDevice("mcu-live")!.alertSuppressed).toBe(true);

    // 8. Verify persistence on reload with same Store
    const manager2 = new DeviceManager({ store, masterId: "m1" });
    expect(manager2.initFromEnv({})?.clusterId).toBe(clusterId);
    expect(manager2.getDevice("mcu-1")?.relayNodeId).toBe("os-backup");

    // Verify CBOR encode/decode sanity for downstream payload
    expect(decodeCbor(encodeCbor({ ok: true }))).toEqual({ ok: true });

    await manager.stop();
    await manager2.stop();
    store.close();
  });

  test("App wiring, tools (device_list/device_invoke/device_approve), and HTTP API device routes", async () => {
    const dir = new TempDir("neo-devices-api");
    try {
      const scripted = new Scripted();
      scripted.model = async () => "ok";
      const app = App.open(
        { stateDir: dir.path, wechat: new Protocol() },
        new ScriptedKernels(scripted),
        defaultTimings(),
      );
      // Disabled/idle by default when env unconfigured
      expect(app.devices.isEnabled()).toBe(false);
      await app.start();

      // Configure at runtime without relayUrl
      await app.devices.configure(
        {
          clusterId: "cluster-http",
          masterNodeId: "master-http",
          relaySecret: "http-relay-secret",
          e2eKey: "http-e2e-key",
        },
        { connect: false },
      );

      app.devices.upsertDeviceManifest(
        { device_id: "os-http", tier: "os", capabilities: ["exec", "relay"] },
        { status: "online" },
      );
      app.devices.upsertDeviceManifest(
        { device_id: "mcu-http", tier: "mcu", acts: ["set_fan_pwm"] },
        { status: "sleeping", relayNodeId: "os-http" },
      );

      // Tools check
      const listResult = (await app.mainTool("device_list", {})) as {
        devices: Array<{ deviceId: string }>;
      };
      expect(listResult.devices.map((d) => d.deviceId).sort()).toEqual(["mcu-http", "os-http"]);

      const workerInvoke = (await app.workerTool("t-1", "device_invoke", {
        device_id: "mcu-http",
        action: "set_fan_pwm",
        params: { duty: 70 },
      })) as { status: string; shortCode: string; approvalId: string };
      expect(workerInvoke.status).toBe("pending_approval");

      const workerApprove = (await app.workerTool("t-1", "device_approve", {
        approval_id: workerInvoke.shortCode,
        decision: "approve",
      })) as { approval: { status: string }; result: { status: string } };
      expect(workerApprove.approval.status).toBe("approved");
      expect(workerApprove.result.status).toBe("queued");

      // HTTP API routes check
      const peer = { host: "127.0.0.1", port: 50001 };
      const access = {};

      const listRes = await handle(app, access, makeRequest("GET", "/api/devices"), peer);
      expect(listRes.status).toBe(200);
      const listJson = JSON.parse(new TextDecoder().decode(listRes.body)) as {
        devices: Array<{ deviceId: string }>;
      };
      expect(listJson.devices.length).toBe(2);

      const getRes = await handle(app, access, makeRequest("GET", "/api/devices/mcu-http"), peer);
      expect(getRes.status).toBe(200);

      const missingRes = await handle(app, access, makeRequest("GET", "/api/devices/nope"), peer);
      expect(missingRes.status).toBe(404);

      const tokRes = await handle(
        app,
        access,
        makeRequest("POST", "/api/devices/token", { nodeId: "os-http", tier: "os", ttlSec: 120 }),
        peer,
      );
      expect(tokRes.status).toBe(200);
      const tokJson = JSON.parse(new TextDecoder().decode(tokRes.body)) as { token: string };
      expect(tokJson.token.startsWith("neo1.")).toBe(true);

      const invokeRes = await handle(
        app,
        access,
        makeRequest("POST", "/api/devices/mcu-http/invoke", {
          action: "set_fan_pwm",
          params: { duty: 60 },
        }),
        peer,
      );
      expect(invokeRes.status).toBe(202);
      const invokeJson = JSON.parse(new TextDecoder().decode(invokeRes.body)) as {
        status: string;
        approvalId: string;
      };
      expect(invokeJson.status).toBe("pending_approval");

      const approvalsRes = await handle(app, access, makeRequest("GET", "/api/devices/approvals"), peer);
      expect(approvalsRes.status).toBe(200);

      const rejectRes = await handle(
        app,
        access,
        makeRequest("POST", `/api/devices/approvals/${invokeJson.approvalId}/reject`, {
          reason: "too loud",
        }),
        peer,
      );
      expect(rejectRes.status).toBe(200);
      const rejectJson = JSON.parse(new TextDecoder().decode(rejectRes.body)) as {
        approval: { status: string; error: string };
      };
      expect(rejectJson.approval.status).toBe("rejected");
      expect(rejectJson.approval.error).toBe("too loud");

      await app.stop();
      app.close();
    } finally {
      dir.cleanup();
    }
  });

  test("DeviceManager connects using pre-minted token or tokenProvider without relaySecret/clusterSecret", async () => {
    const store = Store.memory();
    const { sockets, wsFactory } = makeMockSockets();
    const manager = new DeviceManager({
      store,
      masterId: "tok",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-tok" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory,
      pingIntervalMs: 0,
    });

    await manager.configure(
      {
        clusterId: "c-tok",
        masterNodeId: "master-tok",
        relayUrl: "https://relay.local:18443",
        token: "neo1.preminted.sig",
        e2eKey: "tok-e2e-key",
      },
      { connect: true },
    );

    expect(manager.getRelayClient()?.isRelayConnected()).toBe(true);
    expect(manager.configView().hasToken).toBe(true);
    expect(JSON.stringify(manager.configView())).not.toContain("neo1.preminted.sig");
    expect(sockets.every((s) => s.headers.Authorization === "Bearer neo1.preminted.sig")).toBe(true);

    await manager.stop();
    store.close();
  });

  test("DeviceManager remote updates Tier 1 & Tier 2 devices strictly matching Master Neo version and never exceeding it", async () => {
    // Semver ordering checks
    expect(compareSemver("0.8.0", "0.9.1")).toBe(-1);
    expect(compareSemver("0.9.1", "0.10.0")).toBe(-1);
    expect(compareSemver("0.9.1-rc.1", "0.9.1")).toBe(-1);
    expect(compareSemver("v0.9.1", "0.9.1")).toBe(0);
    expect(compareSemver("0.10.0", "0.9.1")).toBe(1);
    expect(isVersionOlder("0.9.0", "0.9.1")).toBe(true);
    expect(isVersionOlder("0.9.1", "0.9.1")).toBe(false);
    expect(isVersionOlder("0.10.0", "0.9.1")).toBe(false);

    // Direct install scripts include --upgrade / -Upgrade mode
    const sh = renderDirectInstallSh({ origin: "http://127.0.0.1:3082", agentVersion: VERSION });
    expect(sh).toContain("--upgrade");
    const ps1 = renderDirectInstallPs1({ origin: "http://127.0.0.1:3082", agentVersion: VERSION });
    expect(ps1).toContain("[switch]$Upgrade");

    const store = Store.memory();
    const { sockets, wsFactory } = makeMockSockets();
    const clusterId = "cluster-upd";
    const e2eKey = "upd-e2e-key";

    // Even if agentVersion override is higher, auto-update strictly pins to masterVersion!
    const manager = new DeviceManager({
      store,
      masterId: "m1",
      masterVersion: "0.9.1",
      agentVersion: "0.9.9",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: clusterId }), { status: 200 })) as unknown as typeof fetch,
      wsFactory,
      pingIntervalMs: 0,
    });

    await manager.configure(
      {
        clusterId,
        masterNodeId: "master-m1",
        relayUrl: "https://relay.local:18443",
        relaySecret: "relay-root-secret",
        e2eKey,
      },
      { persist: true, connect: true },
    );
    expect(manager.configView().masterVersion).toBe("0.9.1");
    const relaySock = sockets.find((s) => s.url.endsWith("/v1/relay"))!;

    // 1. Register outdated Tier 1 device (v0.8.0) via manifest
    const oldManifest = sealDeviceMessage(
      {
        v: 1,
        kind: "manifest",
        req_id: "m-old",
        cluster_id: clusterId,
        device_id: "mac-01",
        ts_ms: Date.now(),
        body: {
          device_id: "mac-01",
          tier: "os",
          version: "0.8.0",
          os: "macos",
          arch: "aarch64",
          capabilities: ["exec", "fs", "self_update"],
        },
      },
      e2eKey,
      "mac-01",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "mac-01", dst: "master-m1", payload: oldManifest });
    expect(manager.getDevice("mac-01")?.manifest?.version).toBe("0.8.0");

    // 2. Reject any explicit targetVersion higher than Master Neo version (0.9.2 > 0.9.1)
    await expect(manager.updateDevice("mac-01", { targetVersion: "0.9.2" })).rejects.toThrow(
      /exceeds Master Neo version/,
    );
    // Also reject any targetVersion that does not match Master Neo version (0.9.0 != 0.9.1)
    await expect(manager.updateDevice("mac-01", { targetVersion: "0.9.0" })).rejects.toThrow(
      /must match Master Neo version/,
    );

    // 3. Default update targets exact Master Neo version (0.9.1), NOT agentVersion (0.9.9)
    const updPromise = manager.updateDevice("mac-01");
    await new Promise((r) => setTimeout(r, 10));
    expect(relaySock.sent.length).toBe(1);
    const outFrame = decodeRelayFrame(relaySock.sent[0] as Uint8Array);
    const outMsg = openDeviceMessage(outFrame.payload, e2eKey, clusterId, "master-m1", "mac-01");
    expect(outMsg.kind).toBe("rpc_req");
    expect(outMsg.body.method).toBe("self_update");
    const outParams = outMsg.body.params as Record<string, unknown>;
    expect(outParams.target_version).toBe("0.9.1");
    expect(outParams.master_version).toBe("0.9.1");
    expect(outParams.asset).toBe("neo-agent-os-0.9.1-macos-arm64.tar.gz");
    expect(outParams.mirrors).toEqual([
      "https://relay.local:18443/dl/v0.9.1",
      "https://github.com/xbhuang1994/neo/releases/download/v0.9.1",
    ]);

    // Simulate Tier 1 agent rpc_resp
    const respWire = sealDeviceMessage(
      {
        v: 1,
        kind: "rpc_resp",
        req_id: outMsg.req_id,
        cluster_id: clusterId,
        device_id: "mac-01",
        ts_ms: Date.now(),
        body: {
          ok: true,
          result: {
            status: "restarting",
            previous_version: "0.8.0",
            target_version: "0.9.1",
            installed_path: "/Users/test/.local/bin/neo-agent-os",
            sha256: "abc123",
            mirror: "https://relay.local:18443/dl/v0.9.1",
          },
        },
      },
      e2eKey,
      "mac-01",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "mac-01", dst: "master-m1", payload: respWire });
    const updRes = await updPromise;
    expect(updRes.ok).toBe(true);
    expect(updRes.status).toBe("restarting");
    expect(updRes.targetVersion).toBe("0.9.1");
    expect(updRes.currentVersion).toBe("0.8.0");
    expect(updRes.installedPath).toBe("/Users/test/.local/bin/neo-agent-os");

    // 4. After agent reconnects with heartbeat/manifest v0.9.1, updateDevice returns up_to_date
    const hbWire = sealDeviceMessage(
      {
        v: 1,
        kind: "heartbeat",
        req_id: "hb-1",
        cluster_id: clusterId,
        device_id: "mac-01",
        ts_ms: Date.now(),
        body: { status: "online", version: "0.9.1" },
      },
      e2eKey,
      "mac-01",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "mac-01", dst: "master-m1", payload: hbWire });
    expect(manager.getDevice("mac-01")?.manifest?.version).toBe("0.9.1");
    const upToDate = await manager.updateDevice("mac-01");
    expect(upToDate.ok).toBe(true);
    expect(upToDate.status).toBe("up_to_date");

    // 5. Legacy Tier 1 device returning unsupported RPC method -> manual_upgrade_required with exact masterVersion pinned
    manager.upsertDeviceManifest({
      device_id: "win-legacy",
      tier: "os",
      os: "windows",
      arch: "x86_64",
      capabilities: ["exec", "fs"],
    });
    const legacyPromise = manager.updateDevice("win-legacy");
    await new Promise((r) => setTimeout(r, 10));
    const legacyFrame = decodeRelayFrame(relaySock.sent[relaySock.sent.length - 1] as Uint8Array);
    const legacyMsg = openDeviceMessage(legacyFrame.payload, e2eKey, clusterId, "master-m1", "win-legacy");
    const legacyResp = sealDeviceMessage(
      {
        v: 1,
        kind: "rpc_resp",
        req_id: legacyMsg.req_id,
        cluster_id: clusterId,
        device_id: "win-legacy",
        ts_ms: Date.now(),
        body: { ok: false, error: "unsupported RPC method: self_update" },
      },
      e2eKey,
      "win-legacy",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "win-legacy", dst: "master-m1", payload: legacyResp });
    const legacyRes = await legacyPromise;
    expect(legacyRes.ok).toBe(false);
    expect(legacyRes.status).toBe("manual_upgrade_required");
    expect(legacyRes.upgradeCommand).toContain('Install-NeoAgent -Upgrade -Version "0.9.1"');

    // 6. Tier 2 MCU sleeping with ota_apply -> queued in pendingQueue targeting exact masterVersion
    manager.upsertDeviceManifest(
      {
        device_id: "esp32-01",
        tier: "mcu",
        chip: "ESP32-S3",
        fw: "0.1.0",
        acts: ["get_temp", "ota_apply"],
        capabilities: ["get_temp", "ota_apply"],
      },
      { status: "sleeping", route: "via_tier1", relayNodeId: "mac-01" },
    );
    const mcuQueued = await manager.updateDevice("esp32-01");
    expect(mcuQueued.ok).toBe(true);
    expect(mcuQueued.status).toBe("queued");
    expect(mcuQueued.targetVersion).toBe("0.9.1");
    expect(manager.getDevice("esp32-01")?.pendingQueue.length).toBe(1);
    expect(manager.getDevice("esp32-01")?.pendingQueue[0]?.action).toBe("ota_apply");
    expect(manager.getDevice("esp32-01")?.pendingQueue[0]?.params).toEqual({
      version: "0.9.1",
      master_version: "0.9.1",
    });

    // 7. Tier 2 MCU without native OTA action -> stages mcu-update.json on online Tier 1 relay
    manager.upsertDeviceManifest(
      {
        device_id: "stm32-02",
        tier: "mcu",
        chip: "STM32",
        fw: "0.2.0",
        acts: ["read_sensor"],
        capabilities: ["read_sensor"],
      },
      { status: "online", route: "via_tier1", relayNodeId: "mac-01" },
    );
    const stagePromise = manager.updateDevice("stm32-02");
    await new Promise((r) => setTimeout(r, 10));
    const stageFrame = decodeRelayFrame(relaySock.sent[relaySock.sent.length - 1] as Uint8Array);
    const stageMsg = openDeviceMessage(stageFrame.payload, e2eKey, clusterId, "master-m1", "mac-01");
    expect(stageMsg.body.method).toBe("fs_write");
    const stageParams = stageMsg.body.params as Record<string, unknown>;
    expect(stageParams.path).toBe("neo-mcu/stm32-02/mcu-update.json");
    expect(String(stageParams.content)).toContain('"target_version": "0.9.1"');
    const stageResp = sealDeviceMessage(
      {
        v: 1,
        kind: "rpc_resp",
        req_id: stageMsg.req_id,
        cluster_id: clusterId,
        device_id: "mac-01",
        ts_ms: Date.now(),
        body: { ok: true, result: { path: "neo-mcu/stm32-02/mcu-update.json", bytes_written: 120 } },
      },
      e2eKey,
      "mac-01",
      "master-m1",
    );
    manager.handleRelayFrame({ flags: FLAG_DATA, src: "mac-01", dst: "master-m1", payload: stageResp });
    const stageRes = await stagePromise;
    expect(stageRes.ok).toBe(true);
    expect(stageRes.status).toBe("staged");

    // 8. HTTP API POST /api/devices/:id/update validation & 404/400/200 behavior
    const dir = new TempDir("neo-device-update-http-");
    try {
      const scripted = new Scripted();
      scripted.model = async () => "ok";
      const app = App.open(
        { stateDir: dir.path, wechat: new Protocol() },
        new ScriptedKernels(scripted),
        defaultTimings(),
      );
      await app.start();
      await app.devices.configure(
        { clusterId: "http-upd", masterNodeId: "master-1", e2eKey: "k1" },
        { connect: false },
      );
      app.devices.upsertDeviceManifest({
        device_id: "edge-http-1",
        tier: "os",
        version: VERSION,
        os: "linux",
        arch: "x86_64",
      });

      const access = {};
      const peer = { host: "127.0.0.1", port: 50000 };

      const notFound = await handle(app, access, makeRequest("POST", "/api/devices/missing/update", {}), peer);
      expect(notFound.status).toBe(404);

      const higherReject = await handle(
        app,
        access,
        makeRequest("POST", "/api/devices/edge-http-1/update", { targetVersion: "99.0.0" }),
        peer,
      );
      expect(higherReject.status).toBe(400);
      expect(new TextDecoder().decode(higherReject.body)).toContain("exceeds Master Neo version");

      const okRes = await handle(app, access, makeRequest("POST", "/api/devices/edge-http-1/update", {}), peer);
      expect(okRes.status).toBe(200);
      const okJson = JSON.parse(new TextDecoder().decode(okRes.body)) as { ok: boolean; status: string; targetVersion: string };
      expect(okJson.ok).toBe(true);
      expect(okJson.status).toBe("up_to_date");
      expect(okJson.targetVersion).toBe(VERSION);

      await app.stop();
      app.close();
    } finally {
      dir.cleanup();
    }

    await manager.stop();
    store.close();
  });

  test("DeviceManager tracks agentVersion and publicIp from manifest, heartbeat, MCU hello, and relay /v1/peers sync", async () => {
    const store = Store.memory();
    const { wsFactory } = makeMockSockets();
    const clusterId = "cluster-meta";
    const e2eKey = "meta-e2e-key";

    let peersPayload: unknown = {
      cluster_id: clusterId,
      count: 2,
      peers: [
        {
          cluster_id: clusterId,
          node_id: "os-legacy",
          tier: "os",
          observed_ip: "113.87.160.22",
          relay_online: true,
        },
        {
          cluster_id: clusterId,
          node_id: "os-stun-only",
          tier: "os",
          reflexive_udp: "58.248.102.18:54321",
          relay_online: true,
        },
      ],
    };

    const geoByIp: Record<string, string> = {
      "203.0.113.45": "美国 加利福尼亚 圣何塞",
      "198.51.100.77": "新加坡",
      "113.87.160.22": "中国 广东 深圳",
      "58.248.102.18": "中国 广东 广州",
      "120.24.10.5": "中国 浙江 杭州",
    };

    const manager = new DeviceManager({
      store,
      masterId: "meta",
      peerSyncIntervalMs: 0,
      geoLookupFn: async (ip) => geoByIp[ip] ?? null,
      fetchFn: (async (url: string | URL) => {
        const s = String(url);
        if (s.endsWith("/v1/peers")) {
          return new Response(JSON.stringify(peersPayload), { status: 200 });
        }
        return new Response(JSON.stringify({ cluster_id: clusterId }), { status: 200 });
      }) as unknown as typeof fetch,
      wsFactory,
      pingIntervalMs: 0,
    });

    await manager.configure(
      {
        clusterId,
        masterNodeId: "master-meta",
        relayUrl: "https://relay.meta.test:18443",
        relaySecret: "meta-relay-secret",
        e2eKey,
      },
      { persist: true, connect: true },
    );

    // 1. New agent reports agent_version and public_ip in manifest
    const newManifestWire = sealDeviceMessage(
      {
        v: 1,
        kind: "manifest",
        req_id: "m-new",
        cluster_id: clusterId,
        device_id: "os-modern",
        ts_ms: Date.now(),
        body: {
          device_id: "os-modern",
          tier: "os",
          agent_version: "v0.9.2",
          os: "macos",
          arch: "aarch64",
          hostname: "m3pro.local",
          public_ip: "203.0.113.45",
          capabilities: ["exec", "fs"],
        },
      },
      e2eKey,
      "os-modern",
      "master-meta",
    );
    manager.handleRelayFrame({
      flags: FLAG_DATA,
      src: "os-modern",
      dst: "master-meta",
      payload: newManifestWire,
    });

    const modern = manager.getDevice("os-modern");
    expect(modern?.agentVersion).toBe("0.9.2");
    expect(modern?.publicIp).toBe("203.0.113.45");
    expect(modern?.manifest?.agent_version).toBe("0.9.2");
    expect(modern?.manifest?.public_ip).toBe("203.0.113.45");
    expect(await manager.resolveDeviceLocation("os-modern")).toBe("美国 加利福尼亚 圣何塞");
    expect(manager.getDevice("os-modern")?.location).toBe("美国 加利福尼亚 圣何塞");
    expect(manager.getDevice("os-modern")?.locationIp).toBe("203.0.113.45");

    // 2. Heartbeat updates version and IP dynamically and re-resolves physical location
    const hbWire = sealDeviceMessage(
      {
        v: 1,
        kind: "heartbeat",
        req_id: "hb-1",
        cluster_id: clusterId,
        device_id: "os-modern",
        ts_ms: Date.now(),
        body: {
          status: "online",
          agent_version: "0.9.3",
          public_ip: "198.51.100.77",
        },
      },
      e2eKey,
      "os-modern",
      "master-meta",
    );
    manager.handleRelayFrame({
      flags: FLAG_DATA,
      src: "os-modern",
      dst: "master-meta",
      payload: hbWire,
    });
    expect(manager.getDevice("os-modern")?.agentVersion).toBe("0.9.3");
    expect(manager.getDevice("os-modern")?.publicIp).toBe("198.51.100.77");
    expect(await manager.resolveDeviceLocation("os-modern")).toBe("新加坡");
    expect(manager.getDevice("os-modern")?.location).toBe("新加坡");
    expect(manager.getDevice("os-modern")?.locationIp).toBe("198.51.100.77");

    // 3. Legacy agents without public_ip in manifest get enriched via /v1/peers observed_ip & reflexive_udp + GeoIP
    manager.upsertDeviceManifest({ device_id: "os-legacy", tier: "os", os: "windows" });
    manager.upsertDeviceManifest({ device_id: "os-stun-only", tier: "os", os: "linux" });
    const synced = await manager.syncRelayPeers({ force: true });
    expect(synced).toBe(2);
    expect(manager.getDevice("os-legacy")?.publicIp).toBe("113.87.160.22");
    expect(manager.getDevice("os-legacy")?.location).toBe("中国 广东 深圳");
    expect(manager.getDevice("os-stun-only")?.publicIp).toBe("58.248.102.18");
    expect(manager.getDevice("os-stun-only")?.location).toBe("中国 广东 广州");

    // 4. MCU hello populates agentVersion from fw
    const mcuHello = sealRelayEnvelope({
      clusterId,
      relayNodeId: "os-modern",
      targetMcuId: "mcu-meta-1",
      direction: "uplink",
      seqId: 0,
      payload: { t: "hello", chip: "esp32s3", fw: "1.2.3", acts: ["ping"] },
      e2eMasterSecret: e2eKey,
    });
    manager.handleRelayFrame({
      flags: FLAG_DATA,
      src: "os-modern",
      dst: "master-meta",
      payload: sealDeviceMessage(
        {
          v: 1,
          kind: "relay_envelope",
          req_id: "mcu-h",
          cluster_id: clusterId,
          device_id: "os-modern",
          ts_ms: Date.now(),
          body: mcuHello as unknown as Record<string, unknown>,
        },
        e2eKey,
        "os-modern",
        "master-meta",
      ),
    });
    expect(manager.getDevice("mcu-meta-1")?.agentVersion).toBe("1.2.3");

    // Verify peer IP & location update on subsequent sync
    peersPayload = {
      cluster_id: clusterId,
      count: 1,
      peers: [{ cluster_id: clusterId, node_id: "os-legacy", observed_ip: "::ffff:120.24.10.5" }],
    };
    expect(await manager.syncRelayPeers({ force: true })).toBe(1);
    expect(manager.getDevice("os-legacy")?.publicIp).toBe("120.24.10.5");
    expect(manager.getDevice("os-legacy")?.location).toBe("中国 浙江 杭州");

    await manager.stop();
    store.close();
  });

  test("inferSandboxLevel handles explicit levels, boolean flags, fallback, and legacy mem/timeout heuristics", () => {
    expect(inferSandboxLevel({ level: "unrestricted", read_only: true }, "corp")).toBe("unrestricted");
    expect(inferSandboxLevel({ level: "desktop" })).toBe("desktop");
    expect(inferSandboxLevel({ unrestricted: true }, "personal")).toBe("unrestricted");
    expect(inferSandboxLevel({ read_only: true }, "personal")).toBe("readonly");
    expect(inferSandboxLevel({ max_child_mem_mb: 1024, max_exec_timeout_sec: 60 }, "corp")).toBe("corp");
    expect(inferSandboxLevel({ max_child_mem_mb: 0, max_exec_timeout_sec: 0 })).toBe("unrestricted");
    expect(inferSandboxLevel({ max_child_mem_mb: 1024, max_exec_timeout_sec: 60 })).toBe("readonly");
    expect(inferSandboxLevel({ max_child_mem_mb: 4096, max_exec_timeout_sec: 90 })).toBe("corp");
    expect(inferSandboxLevel({ max_child_mem_mb: 4096, max_exec_timeout_sec: 180 })).toBe("desktop");
    expect(inferSandboxLevel({ max_child_mem_mb: 2048, max_exec_timeout_sec: 120 })).toBe("personal");
    expect(inferSandboxLevel({ allowed_workspaces: ["/work"] })).toBe("personal");
    expect(inferSandboxLevel(undefined, "desktop")).toBe("desktop");
    expect(inferSandboxLevel(undefined, undefined)).toBeUndefined();
  });

  test("setDeviceSandboxLevel online E2E RPC sync, offline desired-state sync-on-reconnect, older agent unsupported, locked agent, and risk gate", async () => {
    const store = Store.memory();
    const { sockets, wsFactory } = makeMockSockets();
    const clusterId = "cluster-sbx";
    const e2eKey = "sandbox-e2e-secret";

    const manager = new DeviceManager({
      store,
      masterId: "sbx",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: clusterId }), { status: 200 })) as unknown as typeof fetch,
      wsFactory,
      pingIntervalMs: 0,
    });

    try {
      await manager.configure(
        {
          clusterId,
          masterNodeId: "master-sbx",
          relayUrl: "https://relay.local:18443",
          relaySecret: "sbx-relay-secret",
          e2eKey,
        },
        { persist: true, connect: true },
      );

      const relaySock = sockets.find((s) => s.url.endsWith("/v1/relay"))!;

      const emitManifest = (deviceId: string, sandbox: Record<string, unknown>) => {
        const wire = sealDeviceMessage(
          {
            v: 1,
            kind: "manifest",
            req_id: `man-${Date.now()}-${Math.random()}`,
            cluster_id: clusterId,
            device_id: deviceId,
            ts_ms: Date.now(),
            body: {
              device_id: deviceId,
              tier: "os",
              os: "linux",
              arch: "x86_64",
              capabilities: ["exec", "fs"],
              sandbox,
            },
          },
          e2eKey,
          deviceId,
          "master-sbx",
        );
        manager.handleRelayFrame({ flags: FLAG_DATA, src: deviceId, dst: "master-sbx", payload: wire });
      };

      const emitRpcResp = (deviceId: string, reqId: string, body: Record<string, unknown>) => {
        const wire = sealDeviceMessage(
          {
            v: 1,
            kind: "rpc_resp",
            req_id: reqId,
            cluster_id: clusterId,
            device_id: deviceId,
            ts_ms: Date.now(),
            body,
          },
          e2eKey,
          deviceId,
          "master-sbx",
        );
        manager.handleRelayFrame({ flags: FLAG_DATA, src: deviceId, dst: "master-sbx", payload: wire });
      };

      // 1. Online Tier 1 OS agent registers with personal sandbox
      emitManifest("os-1", {
        level: "personal",
        unrestricted: false,
        read_only: false,
        locked: false,
        allowed_workspaces: ["/home/neo/work"],
        max_child_mem_mb: 2048,
        max_exec_timeout_sec: 120,
      });

      const initialTwin = manager.getDevice("os-1")!;
      expect(initialTwin.sandboxLevel).toBe("personal");
      expect(initialTwin.sandboxSyncState).toBe("synced");

      // 2. Online setDeviceSandboxLevel -> E2E set_sandbox RPC -> synced + updated manifest.sandbox
      const updatePromise = manager.setDeviceSandboxLevel("os-1", "unrestricted", {
        workspaces: ["/srv/work"],
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(relaySock.sent.length).toBe(1);
      const outFrame1 = decodeRelayFrame(relaySock.sent[0] as Uint8Array);
      expect(outFrame1.dst).toBe("os-1");
      const outMsg1 = openDeviceMessage(outFrame1.payload, e2eKey, clusterId, "master-sbx", "os-1");
      expect(outMsg1.kind).toBe("rpc_req");
      expect(outMsg1.body.method).toBe("set_sandbox");
      expect(outMsg1.body.params).toEqual({ level: "unrestricted", workspaces: ["/srv/work"] });

      emitRpcResp("os-1", outMsg1.req_id, {
        ok: true,
        result: {
          persisted: false,
          persist_warning: "policy file is read-only; applied in memory only",
          sandbox: {
            level: "unrestricted",
            unrestricted: true,
            read_only: false,
            locked: false,
            allowed_workspaces: ["/srv/work"],
            max_child_mem_mb: 0,
            max_exec_timeout_sec: 0,
          },
        },
      });

      const updateRes = await updatePromise;
      expect(updateRes.applied).toBe(true);
      expect(updateRes.pending).toBe(false);
      expect(updateRes.level).toBe("unrestricted");
      expect(updateRes.persisted).toBe(false);
      expect(updateRes.warning).toBe("policy file is read-only; applied in memory only");
      expect(updateRes.device.sandboxLevel).toBe("unrestricted");
      expect(updateRes.device.desiredSandboxLevel).toBe("unrestricted");
      expect(updateRes.device.sandboxSyncState).toBe("synced");
      expect(updateRes.device.sandboxSyncError).toBeUndefined();
      expect(updateRes.device.manifest?.sandbox?.unrestricted).toBe(true);
      expect(updateRes.device.manifest?.sandbox?.allowed_workspaces).toEqual(["/srv/work"]);
      expect(updateRes.device.reportedState.sandboxLevel).toBe("unrestricted");

      // 3. Offline desired-state persistence & automatic sync on reconnect (with duplicate manifest guard)
      manager.handleTier1Disconnect("os-1");
      expect(manager.getDevice("os-1")!.status).toBe("offline");

      const offlineRes = await manager.setDeviceSandboxLevel("os-1", "readonly");
      expect(offlineRes.applied).toBe(false);
      expect(offlineRes.pending).toBe(true);
      expect(offlineRes.level).toBe("readonly");
      expect(offlineRes.warning).toContain("offline");
      expect(offlineRes.device.desiredSandboxLevel).toBe("readonly");
      expect(offlineRes.device.sandboxLevel).toBe("unrestricted");
      expect(offlineRes.device.sandboxSyncState).toBe("pending");
      expect(offlineRes.device.desiredState.sandboxLevel).toBe("readonly");
      expect(relaySock.sent.length).toBe(1); // no RPC sent while offline

      // Device reconnects and emits TWO back-to-back manifests reporting old level ("unrestricted")
      emitManifest("os-1", {
        level: "unrestricted",
        unrestricted: true,
        read_only: false,
        locked: false,
      });
      emitManifest("os-1", {
        level: "unrestricted",
        unrestricted: true,
        read_only: false,
        locked: false,
      });
      await new Promise((r) => setTimeout(r, 15));

      // Exactly ONE auto-sync set_sandbox RPC dispatched (re-entrancy guard blocks duplicate)
      expect(relaySock.sent.length).toBe(2);
      const syncFrame = decodeRelayFrame(relaySock.sent[1] as Uint8Array);
      const syncMsg = openDeviceMessage(syncFrame.payload, e2eKey, clusterId, "master-sbx", "os-1");
      expect(syncMsg.body.method).toBe("set_sandbox");
      expect(syncMsg.body.params).toEqual({ level: "readonly" });

      emitRpcResp("os-1", syncMsg.req_id, {
        ok: true,
        result: {
          persisted: true,
          sandbox: {
            level: "readonly",
            unrestricted: false,
            read_only: true,
            locked: false,
            max_child_mem_mb: 1024,
            max_exec_timeout_sec: 60,
          },
        },
      });
      await new Promise((r) => setTimeout(r, 15));

      const syncedTwin = manager.getDevice("os-1")!;
      expect(syncedTwin.sandboxLevel).toBe("readonly");
      expect(syncedTwin.desiredSandboxLevel).toBe("readonly");
      expect(syncedTwin.sandboxSyncState).toBe("synced");
      expect(syncedTwin.manifest?.sandbox?.read_only).toBe(true);

      // 3b. Offline desired level already matching when device reconnects -> synced immediately without RPC
      manager.handleTier1Disconnect("os-1");
      await manager.setDeviceSandboxLevel("os-1", "corp");
      emitManifest("os-1", { level: "corp", unrestricted: false, read_only: false, locked: false });
      await new Promise((r) => setTimeout(r, 15));
      expect(relaySock.sent.length).toBe(2); // no extra RPC
      expect(manager.getDevice("os-1")!.sandboxSyncState).toBe("synced");
      expect(manager.getDevice("os-1")!.sandboxLevel).toBe("corp");

      // 3c. Offline desired level when reconnecting manifest reports locked: true -> locked without RPC
      manager.handleTier1Disconnect("os-1");
      await manager.setDeviceSandboxLevel("os-1", "desktop");
      emitManifest("os-1", { level: "corp", unrestricted: false, read_only: false, locked: true });
      await new Promise((r) => setTimeout(r, 15));
      expect(relaySock.sent.length).toBe(2); // no RPC sent to locked agent
      expect(manager.getDevice("os-1")!.sandboxSyncState).toBe("locked");
      expect(manager.getDevice("os-1")!.sandboxSyncError).toContain("locked");

      // 4. Older agent returning "unsupported RPC method: set_sandbox"
      emitManifest("os-old", {
        allowed_workspaces: ["/work"],
        max_child_mem_mb: 4096,
        max_exec_timeout_sec: 90,
      });
      expect(manager.getDevice("os-old")!.sandboxLevel).toBe("corp");

      const unsupPromise = manager.setDeviceSandboxLevel("os-old", "desktop");
      await new Promise((r) => setTimeout(r, 10));
      expect(relaySock.sent.length).toBe(3);
      const unsupMsg = openDeviceMessage(
        decodeRelayFrame(relaySock.sent[2] as Uint8Array).payload,
        e2eKey,
        clusterId,
        "master-sbx",
        "os-old",
      );
      emitRpcResp("os-old", unsupMsg.req_id, {
        ok: false,
        error: "unsupported RPC method: set_sandbox",
      });
      const unsupRes = await unsupPromise;
      expect(unsupRes.applied).toBe(false);
      expect(unsupRes.pending).toBe(true);
      expect(unsupRes.error).toContain("unsupported RPC method");
      expect(unsupRes.warning).toContain("upgrade neo-agent-os");
      expect(unsupRes.device.sandboxSyncState).toBe("unsupported");
      expect(unsupRes.device.desiredSandboxLevel).toBe("desktop");

      // 5. Locally locked agent returning locked error
      emitManifest("os-locked", {
        level: "corp",
        locked: true,
      });
      const lockedPromise = manager.setDeviceSandboxLevel("os-locked", "unrestricted");
      await new Promise((r) => setTimeout(r, 10));
      expect(relaySock.sent.length).toBe(4);
      const lockedMsg = openDeviceMessage(
        decodeRelayFrame(relaySock.sent[3] as Uint8Array).payload,
        e2eKey,
        clusterId,
        "master-sbx",
        "os-locked",
      );
      emitRpcResp("os-locked", lockedMsg.req_id, {
        ok: false,
        error: "Sandbox level is locked by local policy (lock_sandbox = true)",
      });
      const lockedRes = await lockedPromise;
      expect(lockedRes.applied).toBe(false);
      expect(lockedRes.pending).toBe(false);
      expect(lockedRes.error).toContain("locked");
      expect(lockedRes.device.sandboxSyncState).toBe("locked");
      expect(lockedRes.device.sandboxLevel).toBe("corp");
      expect(lockedRes.device.desiredSandboxLevel).toBe("corp");

      // 6. Transient RPC error keeps desired state pending for retry
      const errPromise = manager.setDeviceSandboxLevel("os-1", "personal");
      await new Promise((r) => setTimeout(r, 10));
      expect(relaySock.sent.length).toBe(5);
      const errMsg = openDeviceMessage(
        decodeRelayFrame(relaySock.sent[4] as Uint8Array).payload,
        e2eKey,
        clusterId,
        "master-sbx",
        "os-1",
      );
      emitRpcResp("os-1", errMsg.req_id, {
        ok: false,
        error: "temporary disk busy",
      });
      const errRes = await errPromise;
      expect(errRes.applied).toBe(false);
      expect(errRes.pending).toBe(true);
      expect(errRes.error).toBe("temporary disk busy");
      expect(errRes.device.sandboxSyncState).toBe("pending");
      expect(errRes.device.desiredSandboxLevel).toBe("personal");

      // 7. Autonomous LLM device_invoke risk gate for set_sandbox & sandbox.set
      const gate1 = await manager.invoke("os-1", {
        action: "set_sandbox",
        params: { level: "unrestricted" },
      });
      expect(gate1.status).toBe("pending_approval");
      const gate2 = await manager.invoke("os-1", {
        action: "sandbox.set",
        params: { level: "unrestricted" },
      });
      expect(gate2.status).toBe("pending_approval");
    } finally {
      await manager.stop();
      store.close();
    }
  });

  test("HTTP PUT /api/devices/:id/sandbox handles online LAN, offline pending, locked 403, MCU 400, invalid level/workspaces 400, unknown 404, cross-cluster 403, and device_invoke risk gate", async () => {
    const dir = new TempDir("neo-sandbox-http");
    try {
      let lanResponse: Record<string, unknown> = { ok: true, result: { persisted: true } };
      const mockedFetch = (async () =>
        new Response(JSON.stringify(lanResponse), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;

      const scripted = new Scripted();
      scripted.model = async () => "ok";
      const app = App.open(
        { stateDir: dir.path, wechat: new Protocol() },
        new ScriptedKernels(scripted),
        defaultTimings(),
      );

      // Inject mock fetchFn onto DeviceManager via configure + LAN route for deterministic HTTP E2E test
      (app.devices as unknown as { fetchFn: typeof fetch }).fetchFn = mockedFetch;

      await app.devices.configure(
        {
          clusterId: "cluster-sbx-http",
          masterNodeId: "master-sbx-http",
          clusterSecret: "sbx-http-secret",
          e2eKey: "sbx-http-e2e",
        },
        { connect: false },
      );

      app.devices.upsertDeviceManifest(
        {
          device_id: "os-lan",
          tier: "os",
          capabilities: ["exec", "fs"],
          sandbox: { level: "personal", locked: false },
        },
        { status: "online", route: "lan", lanUrl: "http://127.0.0.1:9999" },
      );
      app.devices.upsertDeviceManifest(
        {
          device_id: "os-offline",
          tier: "os",
          capabilities: ["exec", "fs"],
          sandbox: { level: "personal", locked: false },
        },
        { status: "offline" },
      );
      app.devices.upsertDeviceManifest(
        { device_id: "mcu-esp", tier: "mcu", acts: ["read_dht22"] },
        { status: "sleeping", relayNodeId: "os-lan" },
      );
      // Cross-cluster twin directly saved in store
      const crossClusterTwin = app.devices.upsertDeviceManifest(
        { device_id: "os-foreign", tier: "os", capabilities: ["exec"] },
        { status: "online" },
      );
      app.devices.saveDevice({ ...crossClusterTwin, clusterId: "other-cluster" });

      const peer = { host: "127.0.0.1", port: 51234 };
      const access = {};

      // 1. Online LAN Tier 1 -> 200 applied
      lanResponse = {
        ok: true,
        result: {
          persisted: true,
          sandbox: {
            level: "desktop",
            unrestricted: false,
            read_only: false,
            locked: false,
            allowed_workspaces: ["/home/dev/work"],
            max_child_mem_mb: 4096,
            max_exec_timeout_sec: 180,
          },
        },
      };
      const okRes = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-lan/sandbox", {
          level: "desktop",
          workspaces: ["/home/dev/work"],
          timeoutMs: 5000,
        }),
        peer,
      );
      expect(okRes.status).toBe(200);
      const okJson = JSON.parse(new TextDecoder().decode(okRes.body)) as {
        applied: boolean;
        pending: boolean;
        persisted: boolean;
        level: string;
        device: { sandboxLevel: string; sandboxSyncState: string };
      };
      expect(okJson.applied).toBe(true);
      expect(okJson.pending).toBe(false);
      expect(okJson.persisted).toBe(true);
      expect(okJson.level).toBe("desktop");
      expect(okJson.device.sandboxLevel).toBe("desktop");
      expect(okJson.device.sandboxSyncState).toBe("synced");

      // 2. Locked agent -> HTTP 403
      lanResponse = {
        ok: false,
        error: "Sandbox is locked by local policy (lock_sandbox = true)",
      };
      const lockedRes = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-lan/sandbox", { level: "unrestricted" }),
        peer,
      );
      expect(lockedRes.status).toBe(403);
      const lockedJson = JSON.parse(new TextDecoder().decode(lockedRes.body)) as {
        error: string;
        applied: boolean;
        pending: boolean;
        device: { sandboxSyncState: string; desiredSandboxLevel: string };
      };
      expect(lockedJson.error).toContain("locked");
      expect(lockedJson.applied).toBe(false);
      expect(lockedJson.pending).toBe(false);
      expect(lockedJson.device.sandboxSyncState).toBe("locked");
      expect(lockedJson.device.desiredSandboxLevel).toBe("desktop");

      // 3. Offline Tier 1 -> HTTP 200 with pending: true
      const offlineRes = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-offline/sandbox", { level: "unrestricted" }),
        peer,
      );
      expect(offlineRes.status).toBe(200);
      const offlineJson = JSON.parse(new TextDecoder().decode(offlineRes.body)) as {
        applied: boolean;
        pending: boolean;
        device: { desiredSandboxLevel: string; sandboxSyncState: string };
      };
      expect(offlineJson.applied).toBe(false);
      expect(offlineJson.pending).toBe(true);
      expect(offlineJson.device.desiredSandboxLevel).toBe("unrestricted");
      expect(offlineJson.device.sandboxSyncState).toBe("pending");

      // 4. Tier 2 MCU -> HTTP 400
      const mcuRes = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/mcu-esp/sandbox", { level: "readonly" }),
        peer,
      );
      expect(mcuRes.status).toBe(400);

      // 5. Invalid level -> HTTP 400
      const badLevelRes = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-lan/sandbox", { level: "godmode" }),
        peer,
      );
      expect(badLevelRes.status).toBe(400);

      // 6. Invalid workspaces (path traversal / wrong type) -> HTTP 400
      const badWsTraversal = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-lan/sandbox", {
          level: "personal",
          workspaces: ["/work/../etc"],
        }),
        peer,
      );
      expect(badWsTraversal.status).toBe(400);

      const badWsType = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-lan/sandbox", {
          level: "personal",
          workspaces: [123],
        }),
        peer,
      );
      expect(badWsType.status).toBe(400);

      // 7. Invalid timeoutMs -> HTTP 400
      const badTimeout = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-lan/sandbox", {
          level: "personal",
          timeoutMs: 0,
        }),
        peer,
      );
      expect(badTimeout.status).toBe(400);

      // 8. Unknown device -> HTTP 404
      const missingRes = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/no-such-device/sandbox", { level: "personal" }),
        peer,
      );
      expect(missingRes.status).toBe(404);

      // 9. Cross-cluster device -> HTTP 403
      const crossRes = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-foreign/sandbox", { level: "personal" }),
        peer,
      );
      expect(crossRes.status).toBe(403);

      // 10. Autonomous LLM workerTool device_invoke("set_sandbox") -> pending_approval
      const llmGate = (await app.workerTool("t-sbx", "device_invoke", {
        device_id: "os-lan",
        action: "set_sandbox",
        params: { level: "unrestricted" },
      })) as { status: string; action: string };
      expect(llmGate.status).toBe("pending_approval");
      expect(llmGate.action).toBe("set_sandbox");

      await app.stop();
      app.close();
    } finally {
      dir.cleanup();
    }
  });

  test("custom device names: validation, persistence across manifests/heartbeats, resolution, HTTP PATCH/PUT, and device_rename/device_invoke tools", async () => {
    // 1. Validation unit checks
    expect(normalizeDeviceCustomName(undefined)).toBeUndefined();
    expect(normalizeDeviceCustomName(null)).toBeUndefined();
    expect(normalizeDeviceCustomName("   ")).toBeUndefined();
    expect(normalizeDeviceCustomName("  客厅树莓派 🍓  ")).toBe("客厅树莓派 🍓");
    expect(normalizeDeviceCustomName("🚀".repeat(64))).toBe("🚀".repeat(64));
    expect(() => normalizeDeviceCustomName("🚀".repeat(65))).toThrow("at most 64 characters");
    expect(() => normalizeDeviceCustomName("bad\nname")).toThrow("control characters");
    expect(() => normalizeDeviceCustomName("bad\u0000name")).toThrow("control characters");

    // 2. DeviceManager persistence, manifest/heartbeat preservation, and resolveDevice
    const dir = new TempDir("neo-device-custom-names");
    try {
      const scripted = new Scripted();
      scripted.model = async () => "ok";
      const app = App.open(
        { stateDir: dir.path, wechat: new Protocol() },
        new ScriptedKernels(scripted),
        defaultTimings(),
      );
      await app.devices.configure(
        {
          clusterId: "cluster-names",
          masterNodeId: "master-names",
          relaySecret: "names-secret",
          e2eKey: "names-e2e-key",
        },
        { persist: true, connect: false },
      );

      app.devices.upsertDeviceManifest(
        { device_id: "os-gpu-01", tier: "os", hostname: "ubuntu-gpu", capabilities: ["exec", "relay"] },
        { status: "online" },
      );
      app.devices.upsertDeviceManifest(
        { device_id: "mcu-temp-01", tier: "mcu", chip: "esp32", acts: ["set_fan_pwm"] },
        { status: "sleeping", relayNodeId: "os-gpu-01" },
      );

      // Set custom name via DeviceManager
      const renamed = app.devices.setDeviceName("os-gpu-01", "  实验室 GPU 主机  ");
      expect(renamed.customName).toBe("实验室 GPU 主机");
      expect(renamed.deviceId).toBe("os-gpu-01");

      // Subsequent manifest & heartbeat & disconnect preserve customName
      app.devices.upsertDeviceManifest(
        { device_id: "os-gpu-01", tier: "os", hostname: "ubuntu-gpu-v2", capabilities: ["exec", "relay"] },
        { status: "online" },
      );
      expect(app.devices.getDevice("os-gpu-01")?.customName).toBe("实验室 GPU 主机");

      app.devices.handleDeviceMessage("os-gpu-01", {
        v: 1,
        kind: "heartbeat",
        req_id: "hb-1",
        cluster_id: "cluster-names",
        device_id: "os-gpu-01",
        ts_ms: Date.now(),
        body: { load: 0.5 },
      });
      expect(app.devices.getDevice("os-gpu-01")?.customName).toBe("实验室 GPU 主机");

      app.devices.handleTier1Disconnect("os-gpu-01");
      expect(app.devices.getDevice("os-gpu-01")?.customName).toBe("实验室 GPU 主机");
      app.devices.setDeviceStatus("os-gpu-01", "online");

      // resolveDevice: exact ID priority, exact customName, case-insensitive customName, ambiguity error
      expect(app.devices.resolveDevice("os-gpu-01")?.deviceId).toBe("os-gpu-01");
      expect(app.devices.resolveDevice("实验室 GPU 主机")?.deviceId).toBe("os-gpu-01");
      expect(app.devices.resolveDevice("实验室 gpu 主机")?.deviceId).toBe("os-gpu-01");
      expect(app.devices.resolveDevice("unknown-name")).toBeNull();

      // Exact deviceId wins even if another device's customName equals it
      app.devices.setDeviceName("mcu-temp-01", "os-gpu-01");
      expect(app.devices.resolveDevice("os-gpu-01")?.deviceId).toBe("os-gpu-01");

      // Ambiguous custom name throws descriptive error
      app.devices.setDeviceName("mcu-temp-01", "实验室 GPU 主机");
      expect(() => app.devices.resolveDevice("实验室 GPU 主机")).toThrow("Ambiguous device name");

      // Tool schemas include device_rename in both mainSpecs and workerSpecs
      expect(mainSpecs().some((s) => s.name === "device_rename")).toBe(true);
      expect(workerSpecs().some((s) => s.name === "device_rename")).toBe(true);

      // device_invoke returns rejected error on ambiguous custom name
      const ambigInvoke = (await app.mainTool("device_invoke", {
        device_id: "实验室 GPU 主机",
        action: "set_fan_pwm",
        params: { duty: 50 },
      })) as { status: string; error: string };
      expect(ambigInvoke.status).toBe("rejected");
      expect(ambigInvoke.error).toContain("Ambiguous device name");

      // Rename MCU via device_rename tool and invoke it by customName!
      const renameToolRes = (await app.workerTool("t-rename", "device_rename", {
        device_id: "mcu-temp-01",
        name: "机房温湿度传感器",
      })) as { device: { deviceId: string; customName?: string } };
      expect(renameToolRes.device.deviceId).toBe("mcu-temp-01");
      expect(renameToolRes.device.customName).toBe("机房温湿度传感器");

      // Rename again referencing its current customName
      const renameByNameRes = (await app.mainTool("device_rename", {
        device_id: "机房温湿度传感器",
        name: "机房主传感器",
      })) as { device: { deviceId: string; customName?: string } };
      expect(renameByNameRes.device.deviceId).toBe("mcu-temp-01");
      expect(renameByNameRes.device.customName).toBe("机房主传感器");

      // device_list exposes customName
      const listed = (await app.mainTool("device_list", {})) as {
        devices: Array<{ deviceId: string; customName?: string }>;
      };
      expect(listed.devices.find((d) => d.deviceId === "mcu-temp-01")?.customName).toBe("机房主传感器");

      // device_invoke resolves unique customName -> targets canonical deviceId
      const byNameInvoke = (await app.mainTool("device_invoke", {
        device_id: "机房主传感器",
        action: "set_fan_pwm",
        params: { duty: 65 },
      })) as { status: string; deviceId: string };
      expect(byNameInvoke.status).toBe("pending_approval");
      expect(byNameInvoke.deviceId).toBe("mcu-temp-01");

      // HTTP API PATCH / PUT /api/devices/:id
      const peer = { host: "127.0.0.1", port: 50011 };
      const access = {};

      const patchRes = await handle(
        app,
        access,
        makeRequest("PATCH", "/api/devices/os-gpu-01", { customName: "主训练节点 A100" }),
        peer,
      );
      expect(patchRes.status).toBe(200);
      const patchJson = JSON.parse(new TextDecoder().decode(patchRes.body)) as {
        deviceId: string;
        customName?: string;
      };
      expect(patchJson.deviceId).toBe("os-gpu-01");
      expect(patchJson.customName).toBe("主训练节点 A100");

      // PUT with `name` alias also works
      const putRes = await handle(
        app,
        access,
        makeRequest("PUT", "/api/devices/os-gpu-01", { name: "办公台式机" }),
        peer,
      );
      expect(putRes.status).toBe(200);
      expect(JSON.parse(new TextDecoder().decode(putRes.body)).customName).toBe("办公台式机");

      // Clearing via null removes customName property
      const clearRes = await handle(
        app,
        access,
        makeRequest("PATCH", "/api/devices/os-gpu-01", { customName: null }),
        peer,
      );
      expect(clearRes.status).toBe(200);
      const clearJson = JSON.parse(new TextDecoder().decode(clearRes.body)) as Record<string, unknown>;
      expect("customName" in clearJson).toBe(false);

      // Error responses: 400 invalid payload / too long / control chars, 404 unknown device or /config
      expect(
        (await handle(app, access, makeRequest("PATCH", "/api/devices/os-gpu-01", {}), peer)).status,
      ).toBe(400);
      expect(
        (await handle(app, access, makeRequest("PATCH", "/api/devices/os-gpu-01", { customName: 123 }), peer)).status,
      ).toBe(400);
      expect(
        (
          await handle(
            app,
            access,
            makeRequest("PATCH", "/api/devices/os-gpu-01", { customName: "a".repeat(65) }),
            peer,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await handle(
            app,
            access,
            makeRequest("PATCH", "/api/devices/os-gpu-01", { customName: "bad\tname" }),
            peer,
          )
        ).status,
      ).toBe(400);
      expect(
        (await handle(app, access, makeRequest("PATCH", "/api/devices/nonexistent", { customName: "X" }), peer)).status,
      ).toBe(404);
      expect(
        (await handle(app, access, makeRequest("PATCH", "/api/devices/config", { customName: "X" }), peer)).status,
      ).toBe(404);

      // Verify persistence across App reopen (SQLite)
      await handle(app, access, makeRequest("PATCH", "/api/devices/os-gpu-01", { customName: "持久化测试主机" }), peer);
      await app.stop();
      app.close();

      const app2 = App.open(
        { stateDir: dir.path, wechat: new Protocol() },
        new ScriptedKernels(scripted),
        defaultTimings(),
      );
      app2.devices.initFromEnv({});
      expect(app2.devices.getDevice("os-gpu-01")?.customName).toBe("持久化测试主机");
      expect(app2.devices.getDevice("mcu-temp-01")?.customName).toBe("机房主传感器");
      await app2.stop();
      app2.close();
    } finally {
      dir.cleanup();
    }
  });

  test("RelayClient: async close() stale onclose does NOT trigger reconnect storm or kill new socket ping loop", async () => {
    class AsyncCloseSocket implements RelaySocket {
      readyState = 0;
      binaryType = "arraybuffer";
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
      readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
      closed = false;
      onSend?: (data: string | Uint8Array | ArrayBuffer) => void;

      constructor(
        readonly url: string,
        readonly headers: Record<string, string>,
        private readonly closeDelayMs: number,
      ) {}

      open(): void {
        if (this.closed) return;
        this.readyState = 1;
        this.onopen?.({});
      }

      emitMessage(data: unknown): void {
        this.onmessage?.({ data });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        this.sent.push(data);
        this.onSend?.(data);
      }

      close(code = 1000, reason = ""): void {
        if (this.closed) return;
        this.readyState = 3;
        this.closed = true;
        // Simulate real browser/Bun WebSocket async close event firing after replacement socket is already open!
        setTimeout(() => {
          this.onclose?.({ code, reason });
        }, this.closeDelayMs);
      }
    }

    const relaySockets: AsyncCloseSocket[] = [];
    const signalSockets: AsyncCloseSocket[] = [];
    const states: string[] = [];

    const client = new RelayClient({
      relayUrl: "https://relay.storm.test:18443",
      clusterId: "c-storm",
      nodeId: "master-storm",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-storm" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new AsyncCloseSocket(url, headers, 15);
        if (url.endsWith("/v1/relay")) {
          relaySockets.push(ws);
          ws.onSend = (raw) => {
            if (raw instanceof Uint8Array) {
              const f = decodeRelayFrame(raw);
              if (f.flags === FLAG_PING) {
                queueMicrotask(() => {
                  if (!ws.closed) {
                    ws.emitMessage(
                      encodeRelayFrame({
                        flags: FLAG_PONG,
                        src: "neo-relay",
                        dst: "master-storm",
                        payload: f.payload,
                      }),
                    );
                  }
                });
              }
            }
          };
        } else {
          signalSockets.push(ws);
          ws.onSend = (raw) => {
            if (typeof raw === "string") {
              const msg = JSON.parse(raw) as { type?: string };
              if (msg.type === "heartbeat") {
                queueMicrotask(() => {
                  if (!ws.closed) {
                    ws.emitMessage(JSON.stringify({ type: "heartbeat_ack", ok: true }));
                  }
                });
              }
            }
          };
        }
        queueMicrotask(() => ws.open());
        return ws;
      },
      pingIntervalMs: 30,
      reconnectBaseMs: 25,
      reconnectMaxMs: 100,
      stabilityWindowMs: 200,
      onStateChange: (s) => states.push(s),
    });

    try {
      await client.connect();
      expect(relaySockets.length).toBe(1);
      expect(signalSockets.length).toBe(1);
      const firstRelay = relaySockets[0]!;
      const firstSignal = signalSockets[0]!;

      // Replace sockets via explicit reconnect while old sockets emit delayed async onclose!
      await client.connect();
      expect(relaySockets.length).toBe(2);
      const secondRelay = relaySockets[1]!;
      expect(firstRelay.closed).toBe(true);
      expect(firstSignal.closed).toBe(false); // Healthy signal socket stays untouched!

      // Wait well past old socket's delayed async onclose (15ms) and multiple ping ticks (30ms each)
      await Bun.sleep(110);

      // Zero extra reconnect storm; new relay socket stays connected and actively pinging!
      expect(relaySockets.length).toBe(2);
      expect(signalSockets.length).toBe(1);
      expect(client.getState()).toBe("connected");
      expect(client.isRelayConnected()).toBe(true);
      expect(secondRelay.sent.length).toBeGreaterThanOrEqual(2);
      expect(client.getLastPongAtMs()).toBeGreaterThan(0);
      expect(states.at(-1)).toBe("connected");
    } finally {
      client.close();
    }
  });

  test("RelayClient: signal WS drop reconnects signal ONLY without tearing down healthy relay WS, prevents loopback hairpinning, guards concurrent connect(), and survives send() throws", async () => {
    const relaySockets: MockRelaySocket[] = [];
    const signalSockets: MockRelaySocket[] = [];
    const stateChanges: string[] = [];
    const errors: string[] = [];
    let bootstrapCalls = 0;

    const client = new RelayClient({
      relayUrl: "http://127.0.0.1:18443",
      clusterId: "c-decouple",
      nodeId: "master-decouple",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () => {
        bootstrapCalls += 1;
        await Bun.sleep(15);
        // Simulate co-located relay returning public NAT/Caddy URLs in /v1/bootstrap
        return new Response(
          JSON.stringify({
            cluster_id: "c-decouple",
            relay_ws_url: "wss://neo.1inch.cn:18443/v1/relay",
            signal_ws_url: "wss://neo.1inch.cn:18443/v1/signal",
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new MockRelaySocket(url, headers);
        if (url.includes("/v1/relay")) {
          relaySockets.push(ws);
        } else {
          signalSockets.push(ws);
        }
        queueMicrotask(() => {
          if (!ws.closed) ws.open();
        });
        return ws;
      },
      pingIntervalMs: 0,
      reconnectBaseMs: 20,
      reconnectMaxMs: 50,
      onStateChange: (s) => stateChanges.push(s),
      onLogError: (m) => errors.push(m),
    });

    try {
      // Overlapping concurrent connect() calls must coalesce and never open duplicate sockets
      await Promise.all([client.connect(), client.connect(), client.connect()]);
      expect(bootstrapCalls).toBe(1);
      expect(relaySockets.length).toBe(1);
      expect(signalSockets.length).toBe(1);

      // Loopback hairpinning prevented: stays on ws://127.0.0.1:18443 instead of wss://neo.1inch.cn:18443
      expect(relaySockets[0]!.url).toBe("ws://127.0.0.1:18443/v1/relay");
      expect(signalSockets[0]!.url).toBe("ws://127.0.0.1:18443/v1/signal");

      const healthyRelay = relaySockets[0]!;
      const firstSignal = signalSockets[0]!;
      const stateCountBeforeSignalDrop = stateChanges.length;

      // Drop /v1/signal -> ONLY /v1/signal reconnects; /v1/relay stays healthy and uninterrupted!
      firstSignal.close(1006, "signal flap");
      await Bun.sleep(60);

      expect(signalSockets.length).toBe(2);
      expect(relaySockets.length).toBe(1);
      expect(healthyRelay.closed).toBe(false);
      expect(client.isRelayConnected()).toBe(true);
      expect(client.isSignalConnected()).toBe(true);
      expect(client.getState()).toBe("connected");
      expect(stateChanges.length).toBe(stateCountBeforeSignalDrop);

      // Crash-proof sendRawFrame: throwing ws.send returns false and triggers reconnect instead of crashing
      healthyRelay.send = () => {
        throw new Error("socket write EPIPE");
      };
      expect(client.sendData("os-1", new Uint8Array([1, 2, 3]))).toBe(false);
      expect(errors.some((e) => e.includes("EPIPE"))).toBe(true);
      await Bun.sleep(60);
      expect(relaySockets.length).toBe(2);
      expect(client.isRelayConnected()).toBe(true);
    } finally {
      client.close();
    }
  });

  test("RelayClient: missed Pong watchdog force-closes and reconnects half-open Relay WS", async () => {
    const relaySockets: MockRelaySocket[] = [];
    const logs: string[] = [];
    const states: string[] = [];

    const client = new RelayClient({
      relayUrl: "https://relay.pong.test:18443",
      clusterId: "c-pong",
      nodeId: "master-pong",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-pong" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new MockRelaySocket(url, headers);
        if (url.endsWith("/v1/relay")) {
          const idx = relaySockets.length;
          relaySockets.push(ws);
          if (idx >= 1) {
            // Second (recovered) relay socket answers pings with FLAG_PONG
            const origSend = ws.send.bind(ws);
            ws.send = (data) => {
              origSend(data);
              if (data instanceof Uint8Array) {
                const frame = decodeRelayFrame(data);
                if (frame.flags === FLAG_PING) {
                  queueMicrotask(() => {
                    if (!ws.closed) {
                      ws.emitMessage(
                        encodeRelayFrame({
                          flags: FLAG_PONG,
                          src: "neo-relay",
                          dst: "master-pong",
                          payload: frame.payload,
                        }),
                      );
                    }
                  });
                }
              }
            };
          }
          // First socket (idx === 0) silently blackholes pings (half-open TCP)
        } else {
          // Signal socket replies heartbeat_ack normally
          const origSend = ws.send.bind(ws);
          ws.send = (data) => {
            origSend(data);
            if (typeof data === "string") {
              queueMicrotask(() => {
                if (!ws.closed) {
                  ws.emitMessage(JSON.stringify({ type: "heartbeat_ack", ok: true }));
                }
              });
            }
          };
        }
        queueMicrotask(() => {
          if (!ws.closed) ws.open();
        });
        return ws;
      },
      pingIntervalMs: 25,
      reconnectBaseMs: 20,
      reconnectMaxMs: 50,
      onLogError: (m) => logs.push(m),
      onStateChange: (s) => states.push(s),
    });

    try {
      await client.connect();
      expect(relaySockets.length).toBe(1);
      const halfOpenRelay = relaySockets[0]!;

      // Wait for 3 ping intervals (~75ms) + reconnect (~25ms) + healthy pongs (~75ms)
      await Bun.sleep(210);

      expect(halfOpenRelay.closed).toBe(true);
      expect(logs.some((m) => m.includes("liveness timeout"))).toBe(true);
      expect(states).toContain("reconnecting");
      expect(relaySockets.length).toBe(2);
      expect(client.isRelayConnected()).toBe(true);
      expect(client.getMissedPongs()).toBe(0);
      expect(client.getLastPongAtMs()).toBeGreaterThan(0);
      expect(client.getLastRelayRxAtMs()).toBeGreaterThan(0);
    } finally {
      client.close();
    }
  });

  test("RelayClient: stability window preserves backoff on short-lived connections, resets after stable uptime, and elevates backoff on close code 4001", async () => {
    const relaySockets: MockRelaySocket[] = [];
    const logs: string[] = [];

    const client = new RelayClient({
      relayUrl: "https://relay.backoff.test:18443",
      clusterId: "c-backoff",
      nodeId: "master-backoff",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-backoff" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new MockRelaySocket(url, headers);
        if (url.endsWith("/v1/relay")) {
          relaySockets.push(ws);
        }
        queueMicrotask(() => {
          if (!ws.closed) ws.open();
        });
        return ws;
      },
      pingIntervalMs: 0,
      reconnectBaseMs: 25,
      reconnectMaxMs: 400,
      stabilityWindowMs: 120,
      onLogError: (m) => logs.push(m),
    });

    try {
      await client.connect();
      expect(relaySockets.length).toBe(1);

      // Record a peer route hint to verify clearing on relay disconnect
      // (simulate via direct signal message)
      expect(client.getReconnectAttempt()).toBe(0);

      // Short-lived drop #1 (< stabilityWindowMs): reconnectAttempt -> 1
      relaySockets[0]!.close(1006, "short drop 1");
      expect(client.getReconnectAttempt()).toBe(1);
      const delay1 = client.getLastScheduledReconnectDelayMs();
      expect(delay1).toBeGreaterThanOrEqual(18); // 25 * 0.75 = 18.75 -> 19
      expect(delay1).toBeLessThanOrEqual(32); // 25 * 1.25 = 31.25 -> 31

      // Wait for reconnect #1
      await Bun.sleep(50);
      expect(relaySockets.length).toBe(2);
      expect(client.isRelayConnected()).toBe(true);
      // Still within stabilityWindowMs: reconnectAttempt MUST NOT have been reset in onopen!
      expect(client.getReconnectAttempt()).toBe(1);

      // Short-lived drop #2 (< stabilityWindowMs): reconnectAttempt -> 2 (exponential backoff!)
      relaySockets[1]!.close(1006, "short drop 2");
      expect(client.getReconnectAttempt()).toBe(2);
      const delay2 = client.getLastScheduledReconnectDelayMs();
      expect(delay2).toBeGreaterThanOrEqual(37); // 50 * 0.75 = 37.5 -> 38
      expect(delay2).toBeLessThanOrEqual(63); // 50 * 1.25 = 62.5 -> 63

      // Wait for reconnect #2 and let it stay open past stabilityWindowMs (120ms)
      await Bun.sleep(220);
      expect(relaySockets.length).toBe(3);
      expect(client.isRelayConnected()).toBe(true);
      expect(client.getReconnectAttempt()).toBe(0);
    } finally {
      client.close();
    }

    // Separate client with default reconnectMaxMs (30s) to verify close code 4001 elevated >= 10_000ms backoff + warning
    const dupSockets: MockRelaySocket[] = [];
    const dupLogs: string[] = [];
    const dupClient = new RelayClient({
      relayUrl: "https://relay.dup.test:18443",
      clusterId: "c-dup",
      nodeId: "master-dup",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-dup" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new MockRelaySocket(url, headers);
        if (url.endsWith("/v1/relay")) dupSockets.push(ws);
        queueMicrotask(() => {
          if (!ws.closed) ws.open();
        });
        return ws;
      },
      pingIntervalMs: 0,
      reconnectBaseMs: 1_000,
      reconnectMaxMs: 30_000,
      onLogError: (m) => dupLogs.push(m),
    });

    try {
      await dupClient.connect();
      expect(dupSockets.length).toBe(1);
      dupSockets[0]!.close(4001, "replaced by newer connection");
      expect(dupLogs.some((m) => m.includes("4001") && /duplicate/i.test(m))).toBe(true);
      const firstDupDelay = dupClient.getLastScheduledReconnectDelayMs();
      // 10_000ms elevated base with full ±25% jitter (unclamped lower half) -> [7_500, 12_500]
      expect(firstDupDelay).toBeGreaterThanOrEqual(7_500);
      expect(firstDupDelay).toBeLessThanOrEqual(12_500);

      // Simulate second consecutive 4001 eviction -> escalates from 10s base to 20s base ([15_000, 25_000])
      await dupClient.connect();
      expect(dupSockets.length).toBe(2);
      dupSockets[1]!.close(4001, "replaced again");
      const secondDupDelay = dupClient.getLastScheduledReconnectDelayMs();
      expect(secondDupDelay).toBeGreaterThanOrEqual(15_000);
      expect(secondDupDelay).toBeLessThanOrEqual(25_000);
    } finally {
      dupClient.close();
    }

    // Small custom reconnectMaxMs (unit-test friendly) must NOT wait 10s on 4001
    const smallDupSockets: MockRelaySocket[] = [];
    const smallDupClient = new RelayClient({
      relayUrl: "https://relay.smalldup.test:18443",
      clusterId: "c-smalldup",
      nodeId: "master-smalldup",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-smalldup" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new MockRelaySocket(url, headers);
        if (url.endsWith("/v1/relay")) smallDupSockets.push(ws);
        queueMicrotask(() => {
          if (!ws.closed) ws.open();
        });
        return ws;
      },
      pingIntervalMs: 0,
      reconnectBaseMs: 25,
      reconnectMaxMs: 200,
    });
    try {
      await smallDupClient.connect();
      smallDupSockets[0]!.close(4001, "dup");
      const smallDelay = smallDupClient.getLastScheduledReconnectDelayMs();
      expect(smallDelay).toBeGreaterThanOrEqual(150);
      expect(smallDelay).toBeLessThanOrEqual(200);
    } finally {
      smallDupClient.close();
    }
  });

  test("DeviceManager: unidentified 0x81 ErrOffline does NOT fail healthy devices' pending RPCs, LAN non-2xx falls back safely, and sendData throw cancels waiter", async () => {
    const store = Store.memory();
    const { sockets, wsFactory } = makeMockSockets();
    const clusterId = "cluster-err81";
    const e2eKey = "err81-e2e-key";
    let now = 1_700_000_000_000;
    let lanStatus = 503;

    const manager = new DeviceManager({
      store,
      masterId: "err81",
      nowMs: () => now,
      staleSweepIntervalMs: 0,
      fetchFn: (async (url: string | URL) => {
        if (String(url).endsWith("/rpc")) {
          return new Response("service unavailable", { status: lanStatus });
        }
        return new Response(JSON.stringify({ cluster_id: clusterId }), { status: 200 });
      }) as unknown as typeof fetch,
      wsFactory,
      pingIntervalMs: 0,
    });

    try {
      await manager.configure(
        {
          clusterId,
          masterNodeId: "master-err81",
          relayUrl: "https://relay.err81.test:18443",
          relaySecret: "err81-secret",
          e2eKey,
        },
        { connect: true },
      );
      const relaySock = sockets.find((s) => s.url.endsWith("/v1/relay"))!;

      manager.upsertDeviceManifest(
        { device_id: "os-healthy", tier: "os", capabilities: ["exec"] },
        { status: "online" },
      );
      manager.upsertDeviceManifest(
        { device_id: "os-lan-fb", tier: "os", capabilities: ["exec"] },
        { status: "online", route: "lan", lanUrl: "http://192.168.1.50:8787", customName: "LAN主机" },
      );

      // 1. Start in-flight RPC on os-healthy
      const rpcPromise = manager.invoke("os-healthy", { action: "exec", params: { program: "uname" } });
      await Bun.sleep(10);
      expect(relaySock.sent.length).toBe(1);
      const reqMsg = openDeviceMessage(
        decodeRelayFrame(relaySock.sent[0] as Uint8Array).payload,
        e2eKey,
        clusterId,
        "master-err81",
        "os-healthy",
      );

      // Emit unidentified 0x81 ErrOffline (src="neo-relay", dst=master, empty payload -> reason="Peer offline")
      relaySock.emitMessage(
        encodeRelayFrame({
          flags: FLAG_ERR_OFFLINE,
          src: "neo-relay",
          dst: "master-err81",
          payload: new Uint8Array(0),
        }),
      );
      await Bun.sleep(10);

      // os-healthy MUST remain online and its pending RPC MUST NOT be failed!
      expect(manager.getDevice("os-healthy")?.status).toBe("online");

      // Advance clock and deliver rpc_resp -> resolves ok AND updates lastSeenMs!
      now += 25_000;
      const respWire = sealDeviceMessage(
        {
          v: 1,
          kind: "rpc_resp",
          req_id: reqMsg.req_id,
          cluster_id: clusterId,
          device_id: "os-healthy",
          ts_ms: now,
          body: { ok: true, result: { stdout: "Linux\n" } },
        },
        e2eKey,
        "os-healthy",
        "master-err81",
      );
      manager.handleRelayFrame({ flags: FLAG_DATA, src: "os-healthy", dst: "master-err81", payload: respWire });
      const rpcRes = await rpcPromise;
      expect(rpcRes.status).toBe("ok");
      expect(manager.getDevice("os-healthy")?.lastSeenMs).toBe(now);

      // 2. LAN non-2xx HTTP 503 downgrades route to "relay" while preserving customName and completes via relay
      const lanFallbackPromise = manager.invoke("os-lan-fb", { action: "exec", params: { program: "id" } });
      await Bun.sleep(15);
      expect(manager.getDevice("os-lan-fb")?.route).toBe("relay");
      expect(manager.getDevice("os-lan-fb")?.customName).toBe("LAN主机");
      const fbMsg = openDeviceMessage(
        decodeRelayFrame(relaySock.sent[relaySock.sent.length - 1] as Uint8Array).payload,
        e2eKey,
        clusterId,
        "master-err81",
        "os-lan-fb",
      );
      manager.handleRelayFrame({
        flags: FLAG_DATA,
        src: "os-lan-fb",
        dst: "master-err81",
        payload: sealDeviceMessage(
          {
            v: 1,
            kind: "rpc_resp",
            req_id: fbMsg.req_id,
            cluster_id: clusterId,
            device_id: "os-lan-fb",
            ts_ms: now,
            body: { ok: true, result: { stdout: "uid=1000\n" } },
          },
          e2eKey,
          "os-lan-fb",
          "master-err81",
        ),
      });
      expect((await lanFallbackPromise).status).toBe("ok");

      // 3. Synchronous sendData throw inside dispatchTier1Rpc cancels waiter and returns rejected cleanly
      const client = manager.getRelayClient()!;
      const origSendData = client.sendData.bind(client);
      client.sendData = () => {
        throw new Error("sync send boom");
      };
      const sendThrowRes = await manager.invoke("os-healthy", {
        action: "exec",
        params: { program: "date" },
      });
      expect(sendThrowRes).toEqual({
        status: "rejected",
        deviceId: "os-healthy",
        action: "exec",
        error: "sync send boom",
      });
      expect((manager as unknown as { pendingTier1Rpcs: Map<string, unknown> }).pendingTier1Rpcs.size).toBe(0);
      client.sendData = origSendData;
    } finally {
      await manager.stop();
      store.close();
    }
  });

  test("DeviceManager: unknown peer heartbeat & /v1/peers reconciliation trigger probe discovery, stale sweep marks absent offline, and child MCUs + sandbox recover on reconnect", async () => {
    const store = Store.memory();
    const clusterId = "cluster-reconcile";
    const masterId = "master-reconcile";
    const e2eKey = "reconcile-e2e-key";
    let now = 1_700_000_000_000;

    const probedTargets: string[] = [];
    const sandboxSyncTargets: string[] = [];
    let managerRef: DeviceManager | null = null;
    let peersPayload: { peers: Array<Record<string, unknown>> } = { peers: [] };

    const { wsFactory } = makeMockSockets();
    const wrappedWsFactory = (url: string, headers: Record<string, string>) => {
      const ws = wsFactory(url, headers);
      if (url.endsWith("/v1/relay")) {
        const origSend = ws.send.bind(ws);
        ws.send = (raw) => {
          origSend(raw);
          if (!(raw instanceof Uint8Array)) return;
          const frame = decodeRelayFrame(raw);
          if (frame.flags !== FLAG_DATA) return;
          const msg = openDeviceMessage(frame.payload, e2eKey, clusterId, masterId, frame.dst);
          if (msg.kind !== "rpc_req") return;
          const method = String(msg.body.method ?? "");
          if (method === "probe") {
            probedTargets.push(frame.dst);
            const respWire = sealDeviceMessage(
              {
                v: 1,
                kind: "rpc_resp",
                req_id: msg.req_id,
                cluster_id: clusterId,
                device_id: frame.dst,
                ts_ms: now,
                body: {
                  ok: true,
                  result: {
                    device_id: frame.dst,
                    tier: "os",
                    os: "linux",
                    arch: "x86_64",
                    version: "0.11.1",
                    capabilities: ["exec", "fs", "relay"],
                    sandbox: { level: "personal", locked: false },
                  },
                },
              },
              e2eKey,
              frame.dst,
              masterId,
            );
            queueMicrotask(() => {
              managerRef?.handleRelayFrame({
                flags: FLAG_DATA,
                src: frame.dst,
                dst: masterId,
                payload: respWire,
              });
            });
          } else if (method === "set_sandbox") {
            sandboxSyncTargets.push(frame.dst);
            const params = (msg.body.params ?? {}) as Record<string, unknown>;
            const level = typeof params.level === "string" ? params.level : "personal";
            const respWire = sealDeviceMessage(
              {
                v: 1,
                kind: "rpc_resp",
                req_id: msg.req_id,
                cluster_id: clusterId,
                device_id: frame.dst,
                ts_ms: now,
                body: {
                  ok: true,
                  result: {
                    persisted: true,
                    sandbox: { level, locked: false },
                  },
                },
              },
              e2eKey,
              frame.dst,
              masterId,
            );
            queueMicrotask(() => {
              managerRef?.handleRelayFrame({
                flags: FLAG_DATA,
                src: frame.dst,
                dst: masterId,
                payload: respWire,
              });
            });
          }
        };
      }
      return ws;
    };

    const manager = new DeviceManager({
      store,
      masterId: "reconcile",
      nowMs: () => now,
      peerSyncIntervalMs: 0,
      staleSweepIntervalMs: 0,
      staleOfflineMs: 95_000,
      probeCooldownMs: 15_000,
      fetchFn: (async (url: string | URL) => {
        if (String(url).endsWith("/v1/peers")) {
          return new Response(JSON.stringify(peersPayload), { status: 200 });
        }
        return new Response(JSON.stringify({ cluster_id: clusterId }), { status: 200 });
      }) as unknown as typeof fetch,
      wsFactory: wrappedWsFactory,
      pingIntervalMs: 0,
    });
    managerRef = manager;

    try {
      await manager.configure(
        {
          clusterId,
          masterNodeId: masterId,
          relayUrl: "https://relay.reconcile.test:18443",
          relaySecret: "reconcile-secret",
          e2eKey,
        },
        { connect: true },
      );

      // 1. Unknown Tier 1 peer heartbeat triggers rate-limited "probe" discovery!
      const ghostHb = {
        v: 1 as const,
        kind: "heartbeat" as const,
        req_id: "hb-ghost-1",
        cluster_id: clusterId,
        device_id: "os-ghost",
        ts_ms: now,
        body: { status: "online" },
      };
      manager.handleDeviceMessage("os-ghost", ghostHb);
      // Rapid second heartbeat within probeCooldownMs must NOT trigger duplicate probe
      manager.handleDeviceMessage("os-ghost", { ...ghostHb, req_id: "hb-ghost-2" });
      await Bun.sleep(20);

      expect(probedTargets.filter((id) => id === "os-ghost").length).toBe(1);
      const ghostTwin = manager.getDevice("os-ghost");
      expect(ghostTwin).not.toBeNull();
      expect(ghostTwin!.status).toBe("online");
      expect(ghostTwin!.capabilities).toEqual(["exec", "fs", "relay"]);

      // 2. Prepare devices for /v1/peers reconciliation:
      //    - os-offline-live: locally offline with unreachable child MCU + pending sandbox, but relay_online=true
      //    - os-stale: locally online with stale lastSeenMs (> 95s) and absent from /v1/peers, plus child MCU
      //    - os-unknown-peer: unknown in KV, present in /v1/peers with tier="os", relay_online=true
      manager.upsertDeviceManifest(
        {
          device_id: "os-offline-live",
          tier: "os",
          capabilities: ["exec", "relay"],
          sandbox: { level: "personal", locked: false },
        },
        { status: "online" },
      );
      manager.upsertDeviceManifest(
        { device_id: "mcu-recover", tier: "mcu", acts: ["read_temp"] },
        { status: "online", route: "via_tier1", relayNodeId: "os-offline-live" },
      );
      manager.handleTier1Disconnect("os-offline-live");
      await manager.setDeviceSandboxLevel("os-offline-live", "readonly");
      expect(manager.getDevice("os-offline-live")?.status).toBe("offline");
      expect(manager.getDevice("mcu-recover")?.status).toBe("unreachable_via_relay");
      expect(manager.getDevice("mcu-recover")?.alertSuppressed).toBe(true);

      manager.upsertDeviceManifest(
        {
          device_id: "os-stale",
          tier: "os",
          capabilities: ["exec", "relay"],
          sandbox: { level: "personal", locked: false },
        },
        { status: "online" },
      );
      manager.upsertDeviceManifest(
        { device_id: "mcu-stale-child", tier: "mcu", acts: ["read_temp"] },
        { status: "online", route: "via_tier1", relayNodeId: "os-stale" },
      );

      // Advance clock past staleOfflineMs (95s)
      now += 100_000;
      peersPayload = {
        peers: [
          { cluster_id: clusterId, node_id: "os-ghost", tier: "os", relay_online: true },
          { cluster_id: clusterId, node_id: "os-offline-live", tier: "os", relay_online: true },
          { cluster_id: clusterId, node_id: "os-unknown-peer", tier: "os", relay_online: true },
          { cluster_id: clusterId, node_id: "os-stale", tier: "os", relay_online: false },
        ],
      };

      await manager.syncRelayPeers({ force: true });
      await Bun.sleep(30);

      // Unknown peer discovered via probe
      expect(probedTargets).toContain("os-unknown-peer");
      expect(manager.getDevice("os-unknown-peer")?.status).toBe("online");

      // Offline-but-relay-online peer recovered via probe, child MCU restored, AND pending sandbox synced!
      expect(probedTargets).toContain("os-offline-live");
      expect(manager.getDevice("os-offline-live")?.status).toBe("online");
      expect(manager.getDevice("mcu-recover")?.status).toBe("online");
      expect(manager.getDevice("mcu-recover")?.alertSuppressed).toBe(false);
      expect(sandboxSyncTargets).toContain("os-offline-live");
      expect(manager.getDevice("os-offline-live")?.sandboxLevel).toBe("readonly");
      expect(manager.getDevice("os-offline-live")?.sandboxSyncState).toBe("synced");

      // Stale absent peer transitioned to offline & child MCU marked unreachable_via_relay
      expect(manager.getDevice("os-stale")?.status).toBe("offline");
      expect(manager.getDevice("mcu-stale-child")?.status).toBe("unreachable_via_relay");
      expect(manager.getDevice("mcu-stale-child")?.alertSuppressed).toBe(true);

      // 3. Heartbeat recovery restores child MCUs AND triggers pending sandbox sync!
      await manager.setDeviceSandboxLevel("os-stale", "corp");
      expect(manager.getDevice("os-stale")?.sandboxSyncState).toBe("pending");
      manager.handleDeviceMessage("os-stale", {
        v: 1,
        kind: "heartbeat",
        req_id: "hb-recover",
        cluster_id: clusterId,
        device_id: "os-stale",
        ts_ms: now,
        body: { status: "online" },
      });
      await Bun.sleep(30);

      expect(manager.getDevice("os-stale")?.status).toBe("online");
      expect(manager.getDevice("mcu-stale-child")?.status).toBe("online");
      expect(manager.getDevice("mcu-stale-child")?.alertSuppressed).toBe(false);
      expect(manager.getDevice("os-stale")?.sandboxLevel).toBe("corp");
      expect(manager.getDevice("os-stale")?.sandboxSyncState).toBe("synced");

      // 4. pingDevice() on an offline Tier 1 OS device while relay is connected sends a live probe and recovers it!
      manager.handleTier1Disconnect("os-stale");
      expect(manager.getDevice("os-stale")?.status).toBe("offline");
      expect(manager.getDevice("mcu-stale-child")?.status).toBe("unreachable_via_relay");
      const pingRes = await manager.pingDevice("os-stale");
      expect(pingRes.ok).toBe(true);
      expect(pingRes.status).toBe("online");
      expect(manager.getDevice("os-stale")?.status).toBe("online");
      expect(manager.getDevice("mcu-stale-child")?.status).toBe("online");
      expect(manager.getDevice("mcu-stale-child")?.alertSuppressed).toBe(false);
    } finally {
      await manager.stop();
      store.close();
    }
  });

  test("RelayClient: close() during pending handshake settles connect() & clears timers, re-entrant close in onopen starts no timers, and loopback resolveEndpointUrl strips proxy subpaths & bare root", async () => {
    // 1. Socket that never opens and whose close() does NOT emit onclose
    class HangingSocket implements RelaySocket {
      readyState = 0;
      binaryType = "arraybuffer";
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
      closed = false;

      constructor(
        readonly url: string,
        readonly headers: Record<string, string>,
      ) {}

      send(): void {}

      close(): void {
        this.readyState = 3;
        this.closed = true;
        // Deliberately do NOT invoke onclose to prove close() settles connect() itself!
      }
    }

    const hangingSockets: HangingSocket[] = [];
    const client = new RelayClient({
      relayUrl: "https://relay.hang.test:18443",
      clusterId: "c-hang",
      nodeId: "master-hang",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-hang" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new HangingSocket(url, headers);
        hangingSockets.push(ws);
        return ws;
      },
      connectTimeoutMs: 60_000,
      pingIntervalMs: 50,
    });

    const connectPromise = client.connect();
    await Bun.sleep(15);
    expect(hangingSockets.length).toBe(2);
    const internals = client as unknown as {
      relayConnectTimer: unknown;
      signalConnectTimer: unknown;
      connectInFlight: unknown;
    };
    expect(internals.relayConnectTimer).not.toBeNull();
    expect(internals.signalConnectTimer).not.toBeNull();

    client.close();
    await expect(connectPromise).rejects.toThrow("RelayClient closed");
    expect(internals.relayConnectTimer).toBeNull();
    expect(internals.signalConnectTimer).toBeNull();
    expect(internals.connectInFlight).toBeNull();
    expect(client.getState()).toBe("closed");
    expect(hangingSockets.every((s) => s.closed)).toBe(true);

    // 2. ws.onerror during handshake clears relayConnectTimer immediately
    let errSocket: HangingSocket | null = null;
    const errClient = new RelayClient({
      relayUrl: "https://relay.err.test:18443",
      clusterId: "c-err",
      nodeId: "master-err",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-err" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new HangingSocket(url, headers);
        if (url.endsWith("/v1/relay")) {
          errSocket = ws;
        }
        return ws;
      },
      connectTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });
    const errConnect = errClient.connect();
    await Bun.sleep(15);
    const errInternals = errClient as unknown as { relayConnectTimer: unknown };
    expect(errInternals.relayConnectTimer).not.toBeNull();
    errSocket!.onerror?.({});
    await expect(errConnect).rejects.toThrow("Relay WebSocket connection failed");
    expect(errInternals.relayConnectTimer).toBeNull();
    errClient.close();

    // 3. Re-entrant close() inside onStateChange("connected") starts NO ping or stability timers
    let reentrantClient!: RelayClient;
    reentrantClient = new RelayClient({
      relayUrl: "https://relay.reentrant.test:18443",
      clusterId: "c-reentrant",
      nodeId: "master-reentrant",
      tokenProvider: () => "neo1.tok.sig",
      fetchFn: (async () =>
        new Response(JSON.stringify({ cluster_id: "c-reentrant" }), { status: 200 })) as unknown as typeof fetch,
      wsFactory: (url, headers) => {
        const ws = new MockRelaySocket(url, headers);
        queueMicrotask(() => {
          if (!ws.closed) ws.open();
        });
        return ws;
      },
      pingIntervalMs: 20,
      stabilityWindowMs: 5_000,
      onStateChange: (state) => {
        if (state === "connected") {
          reentrantClient.close();
        }
      },
    });
    await expect(reentrantClient.connect()).rejects.toThrow("RelayClient closed");
    const reInternals = reentrantClient as unknown as {
      pingTimer: unknown;
      relayStabilityTimer: unknown;
      signalPingTimer: unknown;
    };
    expect(reInternals.pingTimer).toBeNull();
    expect(reInternals.relayStabilityTimer).toBeNull();
    expect(reInternals.signalPingTimer).toBeNull();

    // 4. Loopback resolveEndpointUrl ignores reverse-proxy subpath (/relay/v1/relay) and bare "/" across 127.0.0.0/8, localhost, [::1]
    const loopbackCases = [
      {
        base: "http://127.0.0.1:18443",
        bootstrap: {
          relay_ws_url: "wss://neo.1inch.cn/relay/v1/relay",
          signal_ws_url: "wss://neo.1inch.cn/relay/v1/signal",
        },
        expectRelay: "ws://127.0.0.1:18443/v1/relay",
        expectSignal: "ws://127.0.0.1:18443/v1/signal",
      },
      {
        base: "http://127.0.0.2:18443",
        bootstrap: {
          relay_ws_url: "wss://neo.1inch.cn/",
          signal_ws_url: "/",
        },
        expectRelay: "ws://127.0.0.2:18443/v1/relay",
        expectSignal: "ws://127.0.0.2:18443/v1/signal",
      },
      {
        base: "http://[::1]:18443",
        bootstrap: {
          relay_ws_url: "/proxy/v1/relay",
          signal_ws_url: "/proxy/v1/signal",
        },
        expectRelay: "ws://[::1]:18443/v1/relay",
        expectSignal: "ws://[::1]:18443/v1/signal",
      },
    ];

    for (const tc of loopbackCases) {
      const seenUrls: string[] = [];
      const lbClient = new RelayClient({
        relayUrl: tc.base,
        clusterId: "c-lb",
        nodeId: "master-lb",
        tokenProvider: () => "neo1.tok.sig",
        fetchFn: (async () =>
          new Response(JSON.stringify({ cluster_id: "c-lb", ...tc.bootstrap }), {
            status: 200,
          })) as unknown as typeof fetch,
        wsFactory: (url, headers) => {
          seenUrls.push(url);
          const ws = new MockRelaySocket(url, headers);
          queueMicrotask(() => {
            if (!ws.closed) ws.open();
          });
          return ws;
        },
        pingIntervalMs: 0,
      });
      try {
        await lbClient.connect();
        expect(seenUrls).toContain(tc.expectRelay);
        expect(seenUrls).toContain(tc.expectSignal);
      } finally {
        lbClient.close();
      }
    }
  });

  test("DeviceManager: LAN devices are NOT swept offline by syncRelayPeers, reconnect grace window prevents mass flaps, forced syncs coalesce, and offline LAN pingDevice recovers child MCUs", async () => {
    const store = Store.memory();
    const clusterId = "cluster-lan-guard";
    const masterId = "master-lan-guard";
    const e2eKey = "lan-guard-e2e-key";
    let now = 1_700_000_000_000;
    let peersFetchCount = 0;
    let lanRpcCalls = 0;

    const { wsFactory } = makeMockSockets();
    const manager = new DeviceManager({
      store,
      masterId: "lan-guard",
      nowMs: () => now,
      peerSyncIntervalMs: 15_000,
      staleSweepIntervalMs: 0,
      staleOfflineMs: 95_000,
      reconnectGraceMs: 30_000,
      fetchFn: (async (url: string | URL) => {
        const u = String(url);
        if (u.endsWith("/v1/peers")) {
          peersFetchCount += 1;
          await Bun.sleep(15);
          return new Response(JSON.stringify({ peers: [] }), { status: 200 });
        }
        if (u.endsWith("/rpc")) {
          lanRpcCalls += 1;
          return new Response(JSON.stringify({ ok: true, result: { entries: [] } }), { status: 200 });
        }
        return new Response(JSON.stringify({ cluster_id: clusterId }), { status: 200 });
      }) as unknown as typeof fetch,
      wsFactory,
      pingIntervalMs: 0,
    });

    try {
      await manager.configure(
        {
          clusterId,
          masterNodeId: masterId,
          relayUrl: "https://relay.lan-guard.test:18443",
          relaySecret: "lan-guard-secret",
          e2eKey,
        },
        { connect: true },
      );

      // Register both a LAN-routed Tier 1 and a relay-routed Tier 1 with old lastSeenMs (> 95s ago)
      const oldMs = now - 120_000;
      const lanTwin = manager.upsertDeviceManifest(
        { device_id: "os-lan-only", tier: "os", capabilities: ["exec", "fs", "relay"] },
        { status: "online", route: "lan", lanUrl: "http://192.168.1.99:8787" },
      );
      manager.saveDevice({ ...lanTwin, lastSeenMs: oldMs, lastSeenAt: new Date(oldMs).toISOString() });

      const relayTwin = manager.upsertDeviceManifest(
        { device_id: "os-relay-stale", tier: "os", capabilities: ["exec"] },
        { status: "online", route: "relay" },
      );
      manager.saveDevice({ ...relayTwin, lastSeenMs: oldMs, lastSeenAt: new Date(oldMs).toISOString() });

      // 1. Within reconnectGraceMs (30s after relay connect): stale sweep is skipped!
      await Bun.sleep(25); // let initial onStateChange("connected") forced sync settle
      peersFetchCount = 0;
      await Promise.all([
        manager.syncRelayPeers({ force: true }),
        manager.syncRelayPeers({ force: true }),
        manager.syncRelayPeers({ force: true }),
        manager.syncRelayPeers({ force: true }),
      ]);
      // Forced sync coalescing: 4 parallel forced calls issue ONLY 1 /v1/peers request!
      expect(peersFetchCount).toBe(1);
      // Both devices remain online during grace window
      expect(manager.getDevice("os-lan-only")?.status).toBe("online");
      expect(manager.getDevice("os-relay-stale")?.status).toBe("online");

      // 2. Advance past reconnectGraceMs (30s): relay-routed stale device IS swept offline,
      //    but LAN-routed Tier 1 device MUST NOT be swept offline!
      now += 35_000;
      await manager.syncRelayPeers({ force: true });
      expect(manager.getDevice("os-relay-stale")?.status).toBe("offline");
      expect(manager.getDevice("os-lan-only")?.status).toBe("online");

      // 3. Successful LAN RPC updates lastSeenMs
      const rpcRes = await manager.invoke("os-lan-only", { action: "fs_list", params: {} });
      expect(rpcRes.status).toBe("ok");
      expect(manager.getDevice("os-lan-only")?.lastSeenMs).toBe(now);

      // 4. Offline LAN recovery via pingDevice even when relay client is disconnected
      manager.upsertDeviceManifest(
        { device_id: "mcu-lan-child", tier: "mcu", acts: ["read_temp"] },
        { status: "online", route: "via_tier1", relayNodeId: "os-lan-only" },
      );
      manager.handleTier1Disconnect("os-lan-only");
      expect(manager.getDevice("os-lan-only")?.status).toBe("offline");
      expect(manager.getDevice("mcu-lan-child")?.status).toBe("unreachable_via_relay");

      // Disconnect relay completely so only LAN path is available
      manager.getRelayClient()?.close();
      expect(manager.getRelayClient()?.isRelayConnected()).toBe(false);

      now += 5_000;
      const beforeLanCalls = lanRpcCalls;
      const pingRes = await manager.pingDevice("os-lan-only");
      expect(pingRes.ok).toBe(true);
      expect(pingRes.status).toBe("online");
      expect(lanRpcCalls).toBe(beforeLanCalls + 1);
      expect(manager.getDevice("os-lan-only")?.status).toBe("online");
      expect(manager.getDevice("os-lan-only")?.lastSeenMs).toBe(now);
      expect(manager.getDevice("mcu-lan-child")?.status).toBe("online");
      expect(manager.getDevice("mcu-lan-child")?.alertSuppressed).toBe(false);
    } finally {
      await manager.stop();
      store.close();
    }
  });

  test("DeviceManager: restoreChildMcusForParent enforces cluster isolation, restores via backup & re-enrolled parent, preserves sleeping MCU without flushing queue, and backs off unsupported probes", async () => {
    const store = Store.memory();
    const clusterId = "cluster-mcu-edge";
    const masterId = "master-mcu-edge";
    const e2eKey = "mcu-edge-e2e-key";
    let now = 1_700_000_000_000;
    const probedTargets: string[] = [];
    const sentMcuDownlinks: string[] = [];
    let managerRef: DeviceManager | null = null;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const { wsFactory } = makeMockSockets();
    const wrappedWsFactory = (url: string, headers: Record<string, string>) => {
      const ws = wsFactory(url, headers);
      if (url.endsWith("/v1/relay")) {
        const origSend = ws.send.bind(ws);
        ws.send = (raw) => {
          origSend(raw);
          if (!(raw instanceof Uint8Array)) return;
          const frame = decodeRelayFrame(raw);
          if (frame.flags !== FLAG_DATA) return;
          const msg = openDeviceMessage(frame.payload, e2eKey, clusterId, masterId, frame.dst);
          if (msg.kind === "relay_envelope") {
            sentMcuDownlinks.push(String(msg.body.target_mcu_id ?? ""));
            return;
          }
          if (msg.kind === "rpc_req" && msg.body.method === "probe") {
            probedTargets.push(frame.dst);
            if (frame.dst === "os-legacy-noprobe") {
              const respWire = sealDeviceMessage(
                {
                  v: 1,
                  kind: "rpc_resp",
                  req_id: msg.req_id,
                  cluster_id: clusterId,
                  device_id: frame.dst,
                  ts_ms: now,
                  body: { ok: false, error: "unsupported RPC method: probe" },
                },
                e2eKey,
                frame.dst,
                masterId,
              );
              queueMicrotask(() => {
                managerRef?.handleRelayFrame({
                  flags: FLAG_DATA,
                  src: frame.dst,
                  dst: masterId,
                  payload: respWire,
                });
              });
            }
          }
        };
      }
      return ws;
    };

    const manager = new DeviceManager({
      store,
      masterId: "mcu-edge",
      nowMs: () => now,
      peerSyncIntervalMs: 0,
      staleSweepIntervalMs: 0,
      reconnectGraceMs: 0,
      probeCooldownMs: 15_000,
      fetchFn: (async (url: string | URL) => {
        if (String(url).endsWith("/v1/peers")) {
          return new Response(
            JSON.stringify({
              peers: [
                { cluster_id: clusterId, node_id: "os-legacy-noprobe", tier: "os", relay_online: true },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ cluster_id: clusterId }), { status: 200 });
      }) as unknown as typeof fetch,
      wsFactory: wrappedWsFactory,
      pingIntervalMs: 0,
    });
    managerRef = manager;

    try {
      await manager.configure(
        {
          clusterId,
          masterNodeId: masterId,
          relayUrl: "https://relay.mcu-edge.test:18443",
          relaySecret: "mcu-edge-secret",
          e2eKey,
        },
        { connect: true },
      );

      // 1. Sleeping MCU with queued command preserves "sleeping" across parent disconnect/reconnect without flushing!
      manager.upsertDeviceManifest({ device_id: "os-primary", tier: "os", capabilities: ["relay"] }, { status: "online" });
      manager.upsertDeviceManifest({ device_id: "os-backup", tier: "os", capabilities: ["relay"] }, { status: "offline" });
      manager.upsertDeviceManifest(
        { device_id: "mcu-sleep", tier: "mcu", acts: ["read_temp"] },
        { status: "sleeping", route: "via_tier1", relayNodeId: "os-primary", backupRelayNodeIds: ["os-backup"] },
      );
      const qRes = await manager.invoke("mcu-sleep", { action: "read_temp", params: {} });
      expect(qRes.status).toBe("queued");
      expect(manager.getDevice("mcu-sleep")?.pendingQueue.length).toBe(1);

      // Cross-cluster MCU with same relayNodeId MUST NOT be restored by clusterId's Tier 1 reconnect
      const foreignMcu = manager.upsertDeviceManifest(
        { device_id: "mcu-foreign", tier: "mcu", acts: ["read_temp"] },
        { status: "unreachable_via_relay", route: "via_tier1", relayNodeId: "os-primary" },
      );
      manager.saveDevice({ ...foreignMcu, clusterId: "other-cluster", alertSuppressed: true });

      // Online MCU bound to primary + backup
      manager.upsertDeviceManifest(
        { device_id: "mcu-backup-test", tier: "mcu", acts: ["read_temp"] },
        { status: "online", route: "via_tier1", relayNodeId: "os-primary", backupRelayNodeIds: ["os-backup"] },
      );

      manager.handleTier1Disconnect("os-primary");
      expect(manager.getDevice("mcu-sleep")?.status).toBe("unreachable_via_relay");
      expect(manager.getDevice("mcu-backup-test")?.status).toBe("unreachable_via_relay");

      // Backup Tier 1 comes online via manifest -> restores BOTH mcu-backup-test (-> online) and mcu-sleep (-> sleeping, NO queue flush!)
      manager.handleDeviceMessage("os-backup", {
        v: 1,
        kind: "manifest",
        req_id: "m-backup",
        cluster_id: clusterId,
        device_id: "os-backup",
        ts_ms: now,
        body: { device_id: "os-backup", tier: "os", capabilities: ["relay"] },
      });
      await Bun.sleep(20);

      expect(manager.getDevice("mcu-backup-test")?.status).toBe("online");
      expect(manager.getDevice("mcu-backup-test")?.relayNodeId).toBe("os-backup");
      expect(manager.getDevice("mcu-sleep")?.status).toBe("sleeping");
      expect(manager.getDevice("mcu-sleep")?.alertSuppressed).toBe(false);
      expect(manager.getDevice("mcu-sleep")?.pendingQueue.length).toBe(1);
      expect(sentMcuDownlinks).not.toContain("mcu-sleep");
      // Cross-cluster MCU remained untouched!
      expect(manager.getDevice("mcu-foreign")?.status).toBe("unreachable_via_relay");

      // 2. Re-enrolled parent (after removeDevice -> prevTwin === null) restores orphaned unreachable_via_relay MCU
      manager.upsertDeviceManifest({ device_id: "os-rejoin", tier: "os", capabilities: ["relay"] }, { status: "online" });
      manager.upsertDeviceManifest(
        { device_id: "mcu-orphan", tier: "mcu", acts: ["read_temp"] },
        { status: "online", route: "via_tier1", relayNodeId: "os-rejoin" },
      );
      expect(manager.removeDevice("os-rejoin")).toBe(true);
      expect(manager.getDevice("os-rejoin")).toBeNull();
      expect(manager.getDevice("mcu-orphan")?.status).toBe("unreachable_via_relay");

      manager.handleDeviceMessage("os-rejoin", {
        v: 1,
        kind: "manifest",
        req_id: "m-rejoin",
        cluster_id: clusterId,
        device_id: "os-rejoin",
        ts_ms: now,
        body: { device_id: "os-rejoin", tier: "os", capabilities: ["relay"] },
      });
      expect(manager.getDevice("os-rejoin")?.status).toBe("online");
      expect(manager.getDevice("mcu-orphan")?.status).toBe("online");
      expect(manager.getDevice("mcu-orphan")?.alertSuppressed).toBe(false);

      // 3. Unknown legacy peer replying `unsupported RPC method: probe` gets backed off (60s), NOT re-probed after 15s!
      await Bun.sleep(25); // let initial sync probe finish
      const probesAfterFirst = probedTargets.filter((id) => id === "os-legacy-noprobe").length;
      expect(probesAfterFirst).toBe(1);

      now += 20_000; // past normal 15s cooldown, still inside 60s unsupported backoff
      await manager.syncRelayPeers({ force: true });
      await Bun.sleep(20);
      expect(probedTargets.filter((id) => id === "os-legacy-noprobe").length).toBe(1);

      now += 45_000; // now >= 65s since failure -> allowed again
      await manager.syncRelayPeers({ force: true });
      await Bun.sleep(20);
      expect(probedTargets.filter((id) => id === "os-legacy-noprobe").length).toBe(2);

      // 4. Synchronous 0x81 ErrOffline triggered inside sendData produces ZERO unhandled rejections
      const client = manager.getRelayClient()!;
      const origSendData = client.sendData.bind(client);
      client.sendData = (dst) => {
        manager.handleRelayFrame({
          flags: FLAG_DATA,
          src: "noop",
          dst: masterId,
          payload: new Uint8Array(0),
        });
        // Trigger synchronous peer disconnect rejecting waiter before sendData even returns!
        manager.handleTier1Disconnect(dst, "sync 0x81");
        return false;
      };
      const syncRejectRes = await manager.invoke("os-rejoin", { action: "exec", params: { program: "true" } });
      expect(syncRejectRes.status).toBe("rejected");
      client.sendData = origSendData;
      await Bun.sleep(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await manager.stop();
      store.close();
    }
  });
});
