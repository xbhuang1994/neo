/**
 * Pure TypeScript `neo-relay` client using built-in `fetch` and `WebSocket`:
 * - `GET /v1/bootstrap` & `GET /v1/peers`
 * - `WS /v1/signal` (`registered`, `heartbeat`, `p2p_offer`, `p2p_answer`, `p2p_punch`, `p2p_unavailable`, `relay_fallback`)
 * - `WS /v1/relay` (10-byte binary frames, Ping/Pong, `0x81`/`0x82`/`0x83` error handling, auto-reconnect)
 */

import { decodeRelayFrame, encodeRelayFrame } from "./protocol.ts";
import {
  FLAG_DATA,
  FLAG_ERR_OFFLINE,
  FLAG_ERR_RATE,
  FLAG_ERR_SPOOFED,
  FLAG_PING,
  FLAG_PONG,
  type RelayBootstrapResponse,
  type RelayConnectionState,
  type RelayFrame,
  type SignalMessage,
} from "./types.ts";

const utf8Decoder = new TextDecoder("utf-8");

/** Minimal WebSocket surface required by `RelayClient` (matches built-in `WebSocket` and test mocks). */
export interface RelaySocket {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface RelayErrorEvent {
  code: number;
  src: string;
  dst: string;
  reason: string;
}

export interface RelayClientOptions {
  relayUrl: string;
  clusterId: string;
  nodeId: string;
  tokenProvider: () => string;
  fetchFn?: typeof fetch;
  wsFactory?: (url: string, headers: Record<string, string>) => RelaySocket;
  pingIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  stabilityWindowMs?: number;
  connectTimeoutMs?: number;
  onFrame?: (frame: RelayFrame) => void;
  onSignal?: (msg: SignalMessage) => void;
  onRelayError?: (err: RelayErrorEvent) => void;
  onStateChange?: (state: RelayConnectionState) => void;
  onLogError?: (message: string) => void;
}

const WS_OPEN = 1;
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_STABILITY_WINDOW_MS = 15_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const HTTP_FETCH_TIMEOUT_MS = 8_000;
const DUPLICATE_CONN_CLOSE_CODE = 4001;
const DUPLICATE_CONN_MIN_BACKOFF_MS = 10_000;
const DUPLICATE_CONN_MAX_BACKOFF_MS = 60_000;

function normalizeHttpBase(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("ws://")) return `http://${trimmed.slice(5)}`;
  if (trimmed.startsWith("wss://")) return `https://${trimmed.slice(6)}`;
  return trimmed;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(normalizeHttpBase(rawUrl));
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

function toWsUrl(httpOrWsUrl: string, pathSuffix: string): string {
  const base = normalizeHttpBase(httpOrWsUrl);
  const wsBase = base.startsWith("https://")
    ? `wss://${base.slice("https://".length)}`
    : base.startsWith("http://")
      ? `ws://${base.slice("http://".length)}`
      : base;
  return `${wsBase}${pathSuffix}`;
}

function resolveEndpointUrl(baseUrl: string, candidate: string | undefined, defaultPath: string): string {
  // Never let /v1/bootstrap redirect a co-located loopback Master out through public NAT/Caddy,
  // and never copy reverse-proxy subpaths (e.g. /relay/v1/relay) or bare "/" onto loopback.
  if (isLoopbackUrl(baseUrl)) {
    try {
      const parsed = new URL(normalizeHttpBase(baseUrl));
      const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
      return `${wsProto}//${parsed.host}${defaultPath}`;
    } catch {
      return toWsUrl(baseUrl, defaultPath);
    }
  }
  if (candidate && (candidate.startsWith("ws://") || candidate.startsWith("wss://"))) {
    return candidate;
  }
  if (candidate && candidate.startsWith("/") && candidate !== "/") {
    return toWsUrl(baseUrl, candidate);
  }
  return toWsUrl(baseUrl, defaultPath);
}

function defaultWsFactory(url: string, headers: Record<string, string>): RelaySocket {
  const ws = new WebSocket(url, { headers });
  ws.binaryType = "arraybuffer";
  return ws as unknown as RelaySocket;
}

async function toUint8Array(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return null;
}

/**
 * Resilient client for `neo-relayd` (`/v1/bootstrap`, `/v1/signal`, `/v1/relay`).
 */
export class RelayClient {
  private readonly httpBase: string;
  private readonly clusterId: string;
  private readonly nodeId: string;
  private readonly tokenProvider: () => string;
  private readonly fetchFn: typeof fetch;
  private readonly wsFactory: (url: string, headers: Record<string, string>) => RelaySocket;
  private readonly pingIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly stabilityWindowMs: number;
  private readonly connectTimeoutMs: number;

  private readonly onFrame?: (frame: RelayFrame) => void;
  private readonly onSignal?: (msg: SignalMessage) => void;
  private readonly onRelayError?: (err: RelayErrorEvent) => void;
  private readonly onStateChange?: (state: RelayConnectionState) => void;
  private readonly onLogError?: (message: string) => void;

  private signalWs: RelaySocket | null = null;
  private relayWs: RelaySocket | null = null;
  private lastSignalUrl: string | null = null;
  private bootstrapInfo: RelayBootstrapResponse | null = null;
  private state: RelayConnectionState = "idle";
  private closed = false;
  private connectEpoch = 0;
  private connectInFlight: Promise<void> | null = null;

  // Independent /v1/relay liveness & reconnect state
  private reconnectAttempt = 0;
  private relayEvictionAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private relayConnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRelayConnectReject: ((err: Error) => void) | null = null;
  private relayStabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private relayConnectedAtMs = 0;
  private lastRelayRxAtMs = 0;
  private lastPongAtMs = 0;
  private missedPongs = 0;
  private lastScheduledReconnectDelayMs = 0;

  // Independent /v1/signal liveness & reconnect state (decoupled from /v1/relay)
  private signalReconnectAttempt = 0;
  private signalEvictionAttempt = 0;
  private signalReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signalPingTimer: ReturnType<typeof setInterval> | null = null;
  private signalConnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signalStabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private signalConnectedAtMs = 0;
  private lastSignalRxAtMs = 0;
  private missedSignalHeartbeats = 0;

  private readonly peerRoutes = new Map<string, "p2p" | "relay">();

  constructor(options: RelayClientOptions) {
    this.httpBase = normalizeHttpBase(options.relayUrl);
    this.clusterId = options.clusterId;
    this.nodeId = options.nodeId;
    this.tokenProvider = options.tokenProvider;
    this.fetchFn = options.fetchFn ?? fetch;
    this.wsFactory = options.wsFactory ?? defaultWsFactory;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.stabilityWindowMs = options.stabilityWindowMs ?? DEFAULT_STABILITY_WINDOW_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.onFrame = options.onFrame;
    this.onSignal = options.onSignal;
    this.onRelayError = options.onRelayError;
    this.onStateChange = options.onStateChange;
    this.onLogError = options.onLogError;
  }

  getState(): RelayConnectionState {
    return this.state;
  }

  isRelayConnected(): boolean {
    return this.relayWs !== null && this.relayWs.readyState === WS_OPEN;
  }

  isSignalConnected(): boolean {
    return this.signalWs !== null && this.signalWs.readyState === WS_OPEN;
  }

  getLastPongAtMs(): number {
    return this.lastPongAtMs;
  }

  getLastRelayRxAtMs(): number {
    return this.lastRelayRxAtMs;
  }

  getLastSignalRxAtMs(): number {
    return this.lastSignalRxAtMs;
  }

  getMissedPongs(): number {
    return this.missedPongs;
  }

  getRelayConnectedAtMs(): number {
    return this.relayConnectedAtMs;
  }

  getReconnectAttempt(): number {
    return this.reconnectAttempt;
  }

  getLastScheduledReconnectDelayMs(): number {
    return this.lastScheduledReconnectDelayMs;
  }

  getBootstrapInfo(): RelayBootstrapResponse | null {
    return this.bootstrapInfo;
  }

  getPeerRouteHint(peerId: string): "p2p" | "relay" | undefined {
    return this.peerRoutes.get(peerId);
  }

  private setState(next: RelayConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange?.(next);
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.tokenProvider()}`,
    };
  }

  /** Fetch `GET /v1/bootstrap` from `neo-relayd`. */
  async fetchBootstrap(): Promise<RelayBootstrapResponse> {
    const res = await this.fetchFn(`${this.httpBase}/v1/bootstrap`, {
      method: "GET",
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(HTTP_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Bootstrap failed with HTTP ${res.status}`);
    }
    const parsed = (await res.json()) as RelayBootstrapResponse;
    this.bootstrapInfo = parsed;
    return parsed;
  }

  /** Fetch `GET /v1/peers` from `neo-relayd` (cluster-scoped peer discovery). */
  async fetchPeers(): Promise<unknown> {
    const res = await this.fetchFn(`${this.httpBase}/v1/peers`, {
      method: "GET",
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(HTTP_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Peers query failed with HTTP ${res.status}`);
    }
    return await res.json();
  }

  /** Connect to `/v1/bootstrap` (best effort), `/v1/signal`, and `/v1/relay`. */
  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error("RelayClient is closed");
    }
    if (this.connectInFlight !== null) {
      return await this.connectInFlight;
    }
    const epoch = ++this.connectEpoch;
    const run = this.doConnect(epoch);
    this.connectInFlight = run;
    try {
      await run;
    } finally {
      if (this.connectInFlight === run) {
        this.connectInFlight = null;
      }
    }
  }

  private async doConnect(epoch: number): Promise<void> {
    this.clearRelayTimers();
    this.setState("connecting");

    let bootstrap: RelayBootstrapResponse | null = null;
    try {
      bootstrap = await this.fetchBootstrap();
    } catch (error) {
      this.onLogError?.(
        `Relay bootstrap skipped/failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (this.closed || this.connectEpoch !== epoch) return;

    const signalUrl = resolveEndpointUrl(
      this.httpBase,
      bootstrap?.signal_ws_url ?? bootstrap?.signal_url,
      "/v1/signal",
    );
    const relayUrl = resolveEndpointUrl(
      this.httpBase,
      bootstrap?.relay_ws_url ?? bootstrap?.relay_url,
      "/v1/relay",
    );
    this.lastSignalUrl = signalUrl;

    const openRelayPromise = this.openRelaySocket(relayUrl, epoch);
    // Attach no-op catch before opening signal so a synchronous throw cannot leak an unhandled rejection.
    openRelayPromise.catch(() => {});

    if (this.signalWs === null && this.signalReconnectTimer === null) {
      try {
        this.openSignalSocket(signalUrl);
      } catch (error) {
        this.onLogError?.(
          `Signal socket open failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (!this.closed) {
          this.scheduleSignalReconnect();
        }
      }
    }

    await openRelayPromise;
  }

  private openSignalSocket(url: string): void {
    if (this.closed) return;
    this.lastSignalUrl = url;
    this.clearSignalTimers();

    const prev = this.signalWs;
    this.signalWs = null;
    if (prev) {
      try {
        prev.close(1000, "reconnecting");
      } catch {
        // Ignore close error
      }
    }

    let ws: RelaySocket;
    try {
      ws = this.wsFactory(url, this.authHeaders());
    } catch (error) {
      this.onLogError?.(
        `Signal WebSocket creation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!this.closed) {
        this.scheduleSignalReconnect();
      }
      return;
    }
    this.signalWs = ws;

    if (this.connectTimeoutMs > 0) {
      this.signalConnectTimer = setTimeout(() => {
        this.signalConnectTimer = null;
        if (this.closed || this.signalWs !== ws) return;
        this.onLogError?.(`Signal WebSocket handshake timed out after ${this.connectTimeoutMs}ms`);
        this.signalWs = null;
        this.stopSignalPingLoop();
        this.clearSignalStabilityTimer();
        try {
          ws.close(1000, "connect timeout");
        } catch {
          // Ignore close error
        }
        if (!this.closed) {
          this.scheduleSignalReconnect();
        }
      }, this.connectTimeoutMs);
    }

    ws.onopen = () => {
      if (this.closed || this.signalWs !== ws) {
        try {
          ws.close(1000, "stale");
        } catch {
          // Ignore close error
        }
        return;
      }
      this.clearSignalConnectTimer();
      if (this.signalReconnectTimer !== null) {
        clearTimeout(this.signalReconnectTimer);
        this.signalReconnectTimer = null;
      }
      const now = Date.now();
      this.signalConnectedAtMs = now;
      this.lastSignalRxAtMs = now;
      this.missedSignalHeartbeats = 0;
      this.startSignalStabilityTimer(ws);
      this.sendSignal({
        type: "heartbeat",
        cluster_id: this.clusterId,
        node_id: this.nodeId,
        ts_ms: now,
      });
      if (this.closed || this.signalWs !== ws) return;
      this.startSignalPingLoop(ws);
    };

    ws.onmessage = (event) => {
      if (this.closed || this.signalWs !== ws) return;
      this.lastSignalRxAtMs = Date.now();
      this.missedSignalHeartbeats = 0;
      if (typeof event.data !== "string") return;
      try {
        const msg = JSON.parse(event.data) as SignalMessage;
        this.handleSignalMessage(msg);
      } catch (error) {
        this.onLogError?.(
          `Invalid signal JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };

    ws.onerror = () => {
      // Wait for onclose or connect timeout to schedule signal reconnect independently.
    };

    ws.onclose = (ev) => {
      // Guard against async stale close events from replaced sockets.
      if (this.signalWs !== ws) return;
      this.signalWs = null;
      this.clearSignalConnectTimer();
      this.stopSignalPingLoop();
      this.clearSignalStabilityTimer();

      const closeCode = ev?.code ?? 1006;
      const isDuplicate = closeCode === DUPLICATE_CONN_CLOSE_CODE;
      const uptimeMs = this.signalConnectedAtMs > 0 ? Date.now() - this.signalConnectedAtMs : 0;
      if (!isDuplicate && uptimeMs >= this.stabilityWindowMs) {
        this.signalReconnectAttempt = 0;
        this.signalEvictionAttempt = 0;
      } else if (isDuplicate && uptimeMs >= this.elevatedResetWindowMs()) {
        this.signalEvictionAttempt = 0;
      }
      this.signalConnectedAtMs = 0;

      if (!this.closed) {
        if (isDuplicate) {
          this.onLogError?.(
            `Duplicate master connection detected on signal: closed with code 4001${ev?.reason ? ` (${ev.reason})` : ""} for node ${this.nodeId}; applying elevated backoff`,
          );
        }
        // Reconnect ONLY /v1/signal; never tear down a healthy /v1/relay socket.
        this.scheduleSignalReconnect(isDuplicate);
      }
    };
  }

  private openRelaySocket(url: string, epoch: number): Promise<void> {
    if (this.closed || this.connectEpoch !== epoch) return Promise.resolve();

    this.clearRelayConnectTimer();
    const supersededReject = this.pendingRelayConnectReject;
    this.pendingRelayConnectReject = null;
    if (supersededReject) {
      supersededReject(new Error("Relay connect superseded"));
    }

    const prev = this.relayWs;
    this.relayWs = null;
    if (prev) {
      try {
        prev.close(1000, "reconnecting");
      } catch {
        // Ignore close error
      }
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let myConnectTimer: ReturnType<typeof setTimeout> | null = null;
      const clearMyConnectTimer = () => {
        if (myConnectTimer !== null) {
          clearTimeout(myConnectTimer);
          if (this.relayConnectTimer === myConnectTimer) {
            this.relayConnectTimer = null;
          }
          myConnectTimer = null;
        }
      };
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        if (this.pendingRelayConnectReject === settleReject) {
          this.pendingRelayConnectReject = null;
        }
        clearMyConnectTimer();
        resolve();
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        if (this.pendingRelayConnectReject === settleReject) {
          this.pendingRelayConnectReject = null;
        }
        clearMyConnectTimer();
        reject(err);
      };
      this.pendingRelayConnectReject = settleReject;

      let ws: RelaySocket;
      try {
        ws = this.wsFactory(url, this.authHeaders());
        ws.binaryType = "arraybuffer";
      } catch (error) {
        if (!this.closed) {
          this.setState("reconnecting");
          this.scheduleReconnect();
        }
        settleReject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.relayWs = ws;

      if (this.connectTimeoutMs > 0) {
        myConnectTimer = setTimeout(() => {
          if (this.relayConnectTimer === myConnectTimer) {
            this.relayConnectTimer = null;
          }
          myConnectTimer = null;
          if (this.closed || this.relayWs !== ws) return;
          this.onLogError?.(`Relay WebSocket handshake timed out after ${this.connectTimeoutMs}ms`);
          this.relayWs = null;
          this.stopPingLoop();
          this.clearRelayStabilityTimer();
          this.peerRoutes.clear();
          settleReject(new Error(`Relay WebSocket handshake timed out after ${this.connectTimeoutMs}ms`));
          try {
            ws.close(1000, "connect timeout");
          } catch {
            // Ignore close error
          }
          if (!this.closed) {
            this.setState("reconnecting");
            this.scheduleReconnect();
          }
        }, this.connectTimeoutMs);
        this.relayConnectTimer = myConnectTimer;
      }

      ws.onopen = () => {
        clearMyConnectTimer();
        if (this.closed || this.relayWs !== ws) {
          try {
            ws.close(1000, "stale");
          } catch {
            // Ignore close error
          }
          if (this.closed) {
            settleReject(new Error("RelayClient closed"));
          } else {
            settleResolve();
          }
          return;
        }
        if (this.reconnectTimer !== null) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        const now = Date.now();
        this.relayConnectedAtMs = now;
        this.lastRelayRxAtMs = now;
        this.missedPongs = 0;
        this.setState("connected");
        if (this.closed || this.relayWs !== ws) {
          if (this.closed) {
            settleReject(new Error("RelayClient closed"));
          } else {
            settleResolve();
          }
          return;
        }
        this.startRelayStabilityTimer(ws);
        this.startPingLoop(ws);
        settleResolve();
      };

      ws.onmessage = (event) => {
        if (this.closed || this.relayWs !== ws) return;
        void toUint8Array(event.data)
          .then((bytes) => {
            if (this.closed || this.relayWs !== ws) return;
            if (bytes !== null) {
              this.handleRelayBinary(bytes);
            }
          })
          .catch((error) => {
            this.onLogError?.(
              `Relay message read error: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      };

      ws.onerror = () => {
        clearMyConnectTimer();
        settleReject(new Error("Relay WebSocket connection failed"));
      };

      ws.onclose = (ev) => {
        clearMyConnectTimer();
        settleReject(new Error(`Relay WebSocket closed (${ev?.code ?? 1006})`));
        // Guard against async stale close events from replaced sockets BEFORE touching active state/timers.
        if (this.relayWs !== ws) return;
        this.relayWs = null;
        this.clearRelayConnectTimer();
        this.stopPingLoop();
        this.clearRelayStabilityTimer();
        this.peerRoutes.clear();

        const closeCode = ev?.code ?? 1006;
        const isDuplicate = closeCode === DUPLICATE_CONN_CLOSE_CODE;
        const uptimeMs = this.relayConnectedAtMs > 0 ? Date.now() - this.relayConnectedAtMs : 0;
        if (!isDuplicate && uptimeMs >= this.stabilityWindowMs) {
          this.reconnectAttempt = 0;
          this.relayEvictionAttempt = 0;
        } else if (isDuplicate && uptimeMs >= this.elevatedResetWindowMs()) {
          this.relayEvictionAttempt = 0;
        }
        this.relayConnectedAtMs = 0;

        if (!this.closed) {
          if (isDuplicate) {
            this.onLogError?.(
              `Duplicate master connection detected: Relay WebSocket closed with code 4001${ev?.reason ? ` (${ev.reason})` : ""} (replaced by newer connection for node ${this.nodeId}); applying elevated backoff`,
            );
          }
          this.setState("reconnecting");
          this.scheduleReconnect(isDuplicate);
        }
      };
    });
  }

  private handleSignalMessage(msg: SignalMessage): void {
    const peerId = msg.from ?? msg.src ?? msg.peer_id ?? msg.node_id;
    switch (msg.type) {
      case "registered":
      case "heartbeat":
      case "heartbeat_ack":
        break;
      case "p2p_offer":
      case "p2p_answer":
      case "p2p_punch":
        if (peerId && peerId !== this.nodeId) {
          this.peerRoutes.set(peerId, "p2p");
        }
        break;
      case "p2p_unavailable":
      case "relay_fallback":
        if (peerId && peerId !== this.nodeId) {
          this.peerRoutes.set(peerId, "relay");
        }
        break;
      default:
        break;
    }
    this.onSignal?.(msg);
  }

  private handleRelayBinary(bytes: Uint8Array): void {
    let frame: RelayFrame;
    try {
      frame = decodeRelayFrame(bytes);
    } catch (error) {
      this.onLogError?.(
        `Invalid relay binary frame: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    const now = Date.now();
    this.lastRelayRxAtMs = now;
    this.missedPongs = 0;

    switch (frame.flags) {
      case FLAG_PING: {
        this.sendRawFrame({
          flags: FLAG_PONG,
          src: this.nodeId,
          dst: frame.src,
          payload: frame.payload,
        });
        break;
      }
      case FLAG_PONG: {
        this.lastPongAtMs = now;
        break;
      }
      case FLAG_ERR_OFFLINE:
      case FLAG_ERR_SPOOFED:
      case FLAG_ERR_RATE: {
        const reason =
          frame.payload.byteLength > 0
            ? utf8Decoder.decode(frame.payload)
            : frame.flags === FLAG_ERR_OFFLINE
              ? "Peer offline"
              : frame.flags === FLAG_ERR_SPOOFED
                ? "Spoofed source rejected"
                : "Rate limited";
        this.onRelayError?.({
          code: frame.flags,
          src: frame.src,
          dst: frame.dst,
          reason,
        });
        break;
      }
      case FLAG_DATA:
      default:
        this.onFrame?.(frame);
        break;
    }
  }

  /** Send a JSON message over `/v1/signal`. */
  sendSignal(msg: SignalMessage): boolean {
    const ws = this.signalWs;
    if (!ws || ws.readyState !== WS_OPEN) {
      return false;
    }
    let payload: string;
    try {
      payload = JSON.stringify(msg);
    } catch (error) {
      this.onLogError?.(
        `Signal JSON encode failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    try {
      ws.send(payload);
      return true;
    } catch (error) {
      this.onLogError?.(
        `Signal WebSocket send failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!this.closed && this.signalWs === ws) {
        this.forceReconnectSignal(ws, "send failed");
      }
      return false;
    }
  }

  /** Send a raw binary `RelayFrame` over `/v1/relay`. */
  sendRawFrame(frame: RelayFrame): boolean {
    const ws = this.relayWs;
    if (!ws || ws.readyState !== WS_OPEN) {
      return false;
    }
    let wire: Uint8Array;
    try {
      wire = encodeRelayFrame(frame);
    } catch (error) {
      this.onLogError?.(
        `Relay frame encode failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    try {
      ws.send(wire);
      return true;
    } catch (error) {
      this.onLogError?.(
        `Relay WebSocket send failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!this.closed && this.relayWs === ws) {
        this.forceReconnectRelay(ws, "send failed");
      }
      return false;
    }
  }

  /** Send a `FLAG_DATA` binary frame to `dst` over `/v1/relay`. */
  sendData(dst: string, payload: Uint8Array): boolean {
    return this.sendRawFrame({
      flags: FLAG_DATA,
      src: this.nodeId,
      dst,
      payload,
    });
  }

  /** Send a `FLAG_PING` binary frame over `/v1/relay`. */
  sendPing(dst = "", payload: Uint8Array = new Uint8Array(0)): boolean {
    return this.sendRawFrame({
      flags: FLAG_PING,
      src: this.nodeId,
      dst,
      payload,
    });
  }

  private startRelayStabilityTimer(ws: RelaySocket): void {
    this.clearRelayStabilityTimer();
    if (this.closed || this.relayWs !== ws) return;
    if (this.stabilityWindowMs <= 0) {
      this.reconnectAttempt = 0;
      return;
    }
    this.relayStabilityTimer = setTimeout(() => {
      this.relayStabilityTimer = null;
      if (!this.closed && this.relayWs === ws && ws.readyState === WS_OPEN) {
        this.reconnectAttempt = 0;
      }
    }, this.stabilityWindowMs);
  }

  private clearRelayStabilityTimer(): void {
    if (this.relayStabilityTimer !== null) {
      clearTimeout(this.relayStabilityTimer);
      this.relayStabilityTimer = null;
    }
  }

  private startSignalStabilityTimer(ws: RelaySocket): void {
    this.clearSignalStabilityTimer();
    if (this.closed || this.signalWs !== ws) return;
    if (this.stabilityWindowMs <= 0) {
      this.signalReconnectAttempt = 0;
      return;
    }
    this.signalStabilityTimer = setTimeout(() => {
      this.signalStabilityTimer = null;
      if (!this.closed && this.signalWs === ws && ws.readyState === WS_OPEN) {
        this.signalReconnectAttempt = 0;
      }
    }, this.stabilityWindowMs);
  }

  private clearSignalStabilityTimer(): void {
    if (this.signalStabilityTimer !== null) {
      clearTimeout(this.signalStabilityTimer);
      this.signalStabilityTimer = null;
    }
  }

  private startPingLoop(ws: RelaySocket): void {
    this.stopPingLoop();
    if (this.closed || this.relayWs !== ws) return;
    if (this.pingIntervalMs <= 0) return;
    const staleThresholdMs = Math.max(this.pingIntervalMs * 2.5, 65_000);
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      const curWs = this.relayWs;
      if (!curWs || curWs !== ws || curWs.readyState !== WS_OPEN) return;
      const now = Date.now();
      const idleMs = this.lastRelayRxAtMs > 0 ? now - this.lastRelayRxAtMs : 0;
      if (this.missedPongs >= 2 || idleMs > staleThresholdMs) {
        this.onLogError?.(
          `Relay WebSocket liveness timeout (missedPongs=${this.missedPongs}, idleMs=${idleMs}); force-closing and reconnecting`,
        );
        this.forceReconnectRelay(curWs, "liveness timeout");
        return;
      }
      this.missedPongs += 1;
      const ok = this.sendPing("");
      if (!ok && this.relayWs === curWs) {
        this.forceReconnectRelay(curWs, "ping send failed");
      }
    }, this.pingIntervalMs);
  }

  private stopPingLoop(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private startSignalPingLoop(ws: RelaySocket): void {
    this.stopSignalPingLoop();
    if (this.closed || this.signalWs !== ws) return;
    if (this.pingIntervalMs <= 0) return;
    const staleThresholdMs = Math.max(this.pingIntervalMs * 2.5, 65_000);
    this.signalPingTimer = setInterval(() => {
      if (this.closed) return;
      const curWs = this.signalWs;
      if (!curWs || curWs !== ws || curWs.readyState !== WS_OPEN) return;
      const now = Date.now();
      const idleMs = this.lastSignalRxAtMs > 0 ? now - this.lastSignalRxAtMs : 0;
      if (this.missedSignalHeartbeats >= 2 || idleMs > staleThresholdMs) {
        this.onLogError?.(
          `Signal WebSocket liveness timeout (missedHeartbeats=${this.missedSignalHeartbeats}, idleMs=${idleMs}); reconnecting signal`,
        );
        this.forceReconnectSignal(curWs, "liveness timeout");
        return;
      }
      this.missedSignalHeartbeats += 1;
      const ok = this.sendSignal({
        type: "heartbeat",
        cluster_id: this.clusterId,
        node_id: this.nodeId,
        ts_ms: now,
      });
      if (!ok && this.signalWs === curWs) {
        this.forceReconnectSignal(curWs, "heartbeat send failed");
      }
    }, this.pingIntervalMs);
  }

  private stopSignalPingLoop(): void {
    if (this.signalPingTimer !== null) {
      clearInterval(this.signalPingTimer);
      this.signalPingTimer = null;
    }
  }

  private clearRelayConnectTimer(): void {
    if (this.relayConnectTimer !== null) {
      clearTimeout(this.relayConnectTimer);
      this.relayConnectTimer = null;
    }
  }

  private clearSignalConnectTimer(): void {
    if (this.signalConnectTimer !== null) {
      clearTimeout(this.signalConnectTimer);
      this.signalConnectTimer = null;
    }
  }

  private forceReconnectRelay(ws: RelaySocket, reason: string): void {
    if (this.relayWs !== ws) return;
    this.relayWs = null;
    this.clearRelayConnectTimer();
    this.stopPingLoop();
    this.clearRelayStabilityTimer();
    this.peerRoutes.clear();
    this.relayConnectedAtMs = 0;
    try {
      ws.close(1000, reason);
    } catch {
      // Ignore close error
    }
    if (!this.closed) {
      this.setState("reconnecting");
      this.scheduleReconnect();
    }
  }

  private forceReconnectSignal(ws: RelaySocket, reason: string): void {
    if (this.signalWs !== ws) return;
    this.signalWs = null;
    this.clearSignalConnectTimer();
    this.stopSignalPingLoop();
    this.clearSignalStabilityTimer();
    this.signalConnectedAtMs = 0;
    try {
      ws.close(1000, reason);
    } catch {
      // Ignore close error
    }
    if (!this.closed) {
      this.scheduleSignalReconnect();
    }
  }

  private clearRelayTimers(): void {
    this.stopPingLoop();
    this.clearRelayConnectTimer();
    this.clearRelayStabilityTimer();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearSignalTimers(): void {
    this.stopSignalPingLoop();
    this.clearSignalConnectTimer();
    this.clearSignalStabilityTimer();
    if (this.signalReconnectTimer !== null) {
      clearTimeout(this.signalReconnectTimer);
      this.signalReconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearRelayTimers();
    this.clearSignalTimers();
  }

  private elevatedResetWindowMs(): number {
    const elevatedMax =
      this.reconnectMaxMs >= DUPLICATE_CONN_MIN_BACKOFF_MS
        ? Math.max(this.reconnectMaxMs, DUPLICATE_CONN_MAX_BACKOFF_MS)
        : this.reconnectMaxMs;
    return Math.max(this.stabilityWindowMs, elevatedMax);
  }

  private computeBackoffDelay(attempt: number, elevated = false): number {
    if (elevated) {
      const elevatedBase = Math.min(
        this.reconnectMaxMs,
        Math.max(this.reconnectBaseMs, DUPLICATE_CONN_MIN_BACKOFF_MS),
      );
      const elevatedMax =
        this.reconnectMaxMs >= DUPLICATE_CONN_MIN_BACKOFF_MS
          ? Math.max(this.reconnectMaxMs, DUPLICATE_CONN_MAX_BACKOFF_MS)
          : this.reconnectMaxMs;
      const baseDelay = Math.min(elevatedMax, elevatedBase * 2 ** Math.min(attempt, 10));
      // Apply full ±25% jitter without clamping the lower half to the floor so competing peers desynchronize.
      const jitterFactor = 0.75 + Math.random() * 0.5;
      const jittered = Math.round(baseDelay * jitterFactor);
      return Math.max(1, Math.min(Math.max(1, elevatedMax), jittered));
    }
    const baseDelay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** Math.min(attempt, 10),
    );
    // Add ±25% jitter while keeping delay bounded and deterministic-safe for short test intervals.
    const jitterFactor = 0.75 + Math.random() * 0.5;
    const jittered = Math.round(baseDelay * jitterFactor);
    return Math.max(1, Math.min(Math.max(1, this.reconnectMaxMs), jittered));
  }

  private scheduleReconnect(elevated = false): void {
    if (this.closed || this.reconnectTimer !== null) return;
    const attempt = elevated ? this.relayEvictionAttempt : this.reconnectAttempt;
    const delay = this.computeBackoffDelay(attempt, elevated);
    this.lastScheduledReconnectDelayMs = delay;
    this.reconnectAttempt += 1;
    if (elevated) {
      this.relayEvictionAttempt += 1;
    }
    this.setState("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      void this.connect().catch((error) => {
        this.onLogError?.(
          `Relay reconnect failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (!this.closed) {
          this.scheduleReconnect();
        }
      });
    }, delay);
  }

  private scheduleSignalReconnect(elevated = false): void {
    if (this.closed || this.signalReconnectTimer !== null) return;
    const attempt = elevated ? this.signalEvictionAttempt : this.signalReconnectAttempt;
    const delay = this.computeBackoffDelay(attempt, elevated);
    this.signalReconnectAttempt += 1;
    if (elevated) {
      this.signalEvictionAttempt += 1;
    }
    this.signalReconnectTimer = setTimeout(() => {
      this.signalReconnectTimer = null;
      if (this.closed) return;
      const url = this.lastSignalUrl ?? resolveEndpointUrl(this.httpBase, undefined, "/v1/signal");
      this.openSignalSocket(url);
    }, delay);
  }

  /** Permanently close the relay and signal WebSockets and stop reconnecting. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connectEpoch += 1;
    this.clearTimers();
    this.peerRoutes.clear();
    const prevSignal = this.signalWs;
    const prevRelay = this.relayWs;
    this.signalWs = null;
    this.relayWs = null;
    this.setState("closed");
    const pendingReject = this.pendingRelayConnectReject;
    this.pendingRelayConnectReject = null;
    if (pendingReject) {
      pendingReject(new Error("RelayClient closed"));
    }
    try {
      prevSignal?.close(1000, "shutdown");
    } catch {
      // Ignore close error
    }
    try {
      prevRelay?.close(1000, "shutdown");
    } catch {
      // Ignore close error
    }
  }
}
