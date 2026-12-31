package hub

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"neo-relay/internal/ws"
)

const (
	FrameMagic0    byte = 'N'
	FrameMagic1    byte = 'R'
	FrameVersion   byte = 0x01
	FlagData       byte = 0x01
	FlagPing       byte = 0x02
	FlagPong       byte = 0x03
	FlagErrOffline byte = 0x81
	FlagErrSpoofed byte = 0x82
	FlagErrRate    byte = 0x83
	FrameHeaderLen      = 10

	DefaultNodeRateBPS              int64         = 5 << 20  // 5 MiB/s
	DefaultNodeBurstBytes           int64         = 8 << 20  // 8 MiB (matches 8 MiB MaxFrameBytes)
	DefaultClusterRateBPS           int64         = 20 << 20 // 20 MiB/s
	DefaultClusterBurstBytes        int64         = 16 << 20 // 16 MiB
	DefaultMaxPeersPerCluster       int           = 128
	DefaultPenaltyWindow            time.Duration = 60 * time.Second
	DefaultPenaltyThresholdBytes    int64         = 200 << 20 // 200 MiB in 1 minute
	DefaultPenaltyRateBPS           int64         = 128 << 10 // 128 KiB/s
	DefaultPenaltyBurstBytes        int64         = 1 << 20   // 1 MiB (allows valid 512 KiB chunks under penalty)
	DefaultPenaltyDuration          time.Duration = 1 * time.Hour
	DefaultPenaltyExemptBytes       int           = 4096     // small control/heartbeat FlagData frames use dedicated controlLimiter under penalty
	DefaultPenaltyControlRateBPS    int64         = 32 << 10 // 32 KiB/s cap for small control frames under penalty
	DefaultPenaltyControlBurstBytes int64         = 16 << 10 // 16 KiB burst for small control frames under penalty

	DefaultSendQueueSize     int           = 256
	DefaultMaxSendQueueBytes int64         = 16 << 20 // 16 MiB cap on queued outbound bytes per peer
	DefaultPingInterval      time.Duration = 25 * time.Second
	DefaultReadIdleTimeout   time.Duration = 90 * time.Second
)

type Limits struct {
	NodeRateBPS              int64
	NodeBurstBytes           int64
	ClusterRateBPS           int64
	ClusterBurstBytes        int64
	MaxPeersPerCluster       int
	PenaltyWindow            time.Duration
	PenaltyThresholdBytes    int64
	PenaltyRateBPS           int64
	PenaltyBurstBytes        int64
	PenaltyDuration          time.Duration
	PenaltyControlRateBPS    int64
	PenaltyControlBurstBytes int64
	SendQueueSize            int
	MaxSendQueueBytes        int64
	PingInterval             time.Duration
	ReadIdleTimeout          time.Duration
}

func (l Limits) withDefaults() Limits {
	if l.NodeRateBPS <= 0 {
		l.NodeRateBPS = DefaultNodeRateBPS
	}
	if l.NodeBurstBytes <= 0 {
		l.NodeBurstBytes = DefaultNodeBurstBytes
	}
	if l.ClusterRateBPS <= 0 {
		l.ClusterRateBPS = DefaultClusterRateBPS
	}
	if l.ClusterBurstBytes <= 0 {
		l.ClusterBurstBytes = DefaultClusterBurstBytes
	}
	if l.MaxPeersPerCluster <= 0 {
		l.MaxPeersPerCluster = DefaultMaxPeersPerCluster
	}
	if l.PenaltyWindow <= 0 {
		l.PenaltyWindow = DefaultPenaltyWindow
	}
	if l.PenaltyThresholdBytes <= 0 {
		l.PenaltyThresholdBytes = DefaultPenaltyThresholdBytes
	}
	if l.PenaltyRateBPS <= 0 {
		l.PenaltyRateBPS = DefaultPenaltyRateBPS
	}
	if l.PenaltyBurstBytes <= 0 {
		l.PenaltyBurstBytes = DefaultPenaltyBurstBytes
	}
	if l.PenaltyDuration <= 0 {
		l.PenaltyDuration = DefaultPenaltyDuration
	}
	if l.PenaltyControlRateBPS <= 0 {
		l.PenaltyControlRateBPS = DefaultPenaltyControlRateBPS
	}
	if l.PenaltyControlBurstBytes <= 0 {
		l.PenaltyControlBurstBytes = DefaultPenaltyControlBurstBytes
	}
	if l.SendQueueSize <= 0 {
		l.SendQueueSize = DefaultSendQueueSize
	}
	if l.MaxSendQueueBytes <= 0 {
		l.MaxSendQueueBytes = DefaultMaxSendQueueBytes
	}
	if l.PingInterval == 0 {
		l.PingInterval = DefaultPingInterval
	}
	if l.ReadIdleTimeout <= 0 {
		l.ReadIdleTimeout = DefaultReadIdleTimeout
	}
	return l
}

type PeerInfo struct {
	ClusterID        string   `json:"cluster_id"`
	NodeID           string   `json:"node_id"`
	Tier             string   `json:"tier"`
	ObservedIP       string   `json:"observed_ip,omitempty"`
	LANAddrs         []string `json:"lan_addrs,omitempty"`
	ReflexiveUDP     string   `json:"reflexive_udp,omitempty"`
	NATType          string   `json:"nat_type,omitempty"`
	PathMode         string   `json:"path_mode"`
	SignalOnline     bool     `json:"signal_online"`
	RelayOnline      bool     `json:"relay_online"`
	Throttled        bool     `json:"throttled"`
	ThrottleUntilMs  int64    `json:"throttle_until_ms,omitempty"`
	EffectiveRateBPS int64    `json:"effective_rate_bps"`
	ConnectedAt      int64    `json:"connected_at_ms"`
	LastSeen         int64    `json:"last_seen_ms"`
}

type SignalMsg struct {
	Type         string   `json:"type"`
	From         string   `json:"from,omitempty"`
	To           string   `json:"to,omitempty"`
	NodeID       string   `json:"node_id,omitempty"`
	SessionID    string   `json:"session_id,omitempty"`
	Addr         string   `json:"addr,omitempty"`
	LANAddrs     []string `json:"lan_addrs,omitempty"`
	ReflexiveUDP string   `json:"reflexive_udp,omitempty"`
	NATType      string   `json:"nat_type,omitempty"`
	PunchAtMs    int64    `json:"punch_at_ms,omitempty"`
	PathMode     string   `json:"path_mode,omitempty"`
	Reason       string   `json:"reason,omitempty"`
	ServerTimeMs int64    `json:"server_time_ms,omitempty"`
	OK           bool     `json:"ok,omitempty"`
	Error        string   `json:"error,omitempty"`
}

type RelayFrame struct {
	Flags   byte
	SrcID   string
	DstID   string
	Payload []byte
}

type rateLimiter struct {
	mu       sync.Mutex
	tokens   float64
	lastTick time.Time
	rateBPS  float64
	burst    float64
}

func newRateLimiter(rateBPS, burst int64, now time.Time) *rateLimiter {
	if rateBPS <= 0 {
		rateBPS = DefaultNodeRateBPS
	}
	if burst <= 0 {
		burst = DefaultNodeBurstBytes
	}
	return &rateLimiter{
		tokens:   float64(burst),
		lastTick: now,
		rateBPS:  float64(rateBPS),
		burst:    float64(burst),
	}
}

func (rl *rateLimiter) canAllowAt(now time.Time, n int) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	tokens := rl.tokens
	if now.After(rl.lastTick) {
		elapsed := now.Sub(rl.lastTick).Seconds()
		tokens += elapsed * rl.rateBPS
		if tokens > rl.burst {
			tokens = rl.burst
		}
	}
	cost := float64(n)
	return cost <= rl.burst && tokens >= cost
}

func (rl *rateLimiter) allowAt(now time.Time, n int) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	if now.After(rl.lastTick) {
		elapsed := now.Sub(rl.lastTick).Seconds()
		rl.tokens += elapsed * rl.rateBPS
		if rl.tokens > rl.burst {
			rl.tokens = rl.burst
		}
		rl.lastTick = now
	}
	cost := float64(n)
	if cost > rl.burst {
		return false
	}
	if rl.tokens < cost {
		return false
	}
	rl.tokens -= cost
	return true
}

func (rl *rateLimiter) resetTokens(now time.Time, tokens float64) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	if tokens < 0 {
		tokens = 0
	}
	if tokens > rl.burst {
		tokens = rl.burst
	}
	rl.tokens = tokens
	rl.lastTick = now
}

func (rl *rateLimiter) resetToBurst(now time.Time) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	rl.tokens = rl.burst
	rl.lastTick = now
}

type windowSlot struct {
	sec   int64
	bytes int64
}

// nodeTrafficGuard enforces 5 MiB/s base rate + rolling 1-min >200 MiB penalty
// throttle to 128 KiB/s for 1 hour (with small <= 4 KiB control frames bounded by a
// dedicated 32 KiB/s controlLimiter). Lives on clusterBucket.traffic independently
// of peerEntry so disconnect/reconnect cannot reset an active penalty.
type nodeTrafficGuard struct {
	mu             sync.Mutex
	limits         Limits
	baseLimiter    *rateLimiter
	penaltyLimiter *rateLimiter
	controlLimiter *rateLimiter
	exemptMaxBytes int
	slots          []windowSlot
	penaltyUntil   time.Time
}

func newNodeTrafficGuard(l Limits, now time.Time) *nodeTrafficGuard {
	winSecs := int(l.PenaltyWindow.Seconds())
	if winSecs <= 0 {
		winSecs = 60
	}
	exemptMax := DefaultPenaltyExemptBytes
	if l.PenaltyBurstBytes > 0 && int64(exemptMax) > l.PenaltyBurstBytes {
		exemptMax = int(l.PenaltyBurstBytes)
	}
	controlRate := l.PenaltyControlRateBPS
	if controlRate <= 0 {
		controlRate = DefaultPenaltyControlRateBPS
	}
	if l.NodeRateBPS > 0 && controlRate > l.NodeRateBPS {
		controlRate = l.NodeRateBPS
	}
	controlBurst := l.PenaltyControlBurstBytes
	if controlBurst <= 0 {
		controlBurst = DefaultPenaltyControlBurstBytes
	}
	if l.NodeBurstBytes > 0 && controlBurst > l.NodeBurstBytes {
		controlBurst = l.NodeBurstBytes
	}
	return &nodeTrafficGuard{
		limits:         l,
		baseLimiter:    newRateLimiter(l.NodeRateBPS, l.NodeBurstBytes, now),
		penaltyLimiter: newRateLimiter(l.PenaltyRateBPS, l.PenaltyBurstBytes, now),
		controlLimiter: newRateLimiter(controlRate, controlBurst, now),
		exemptMaxBytes: exemptMax,
		slots:          make([]windowSlot, winSecs),
	}
}

func (g *nodeTrafficGuard) allowAndRecord(now time.Time, n int, clusterLimiter *rateLimiter) (allowed bool, throttled bool, triggeredNow bool) {
	g.mu.Lock()
	defer g.mu.Unlock()

	inPenalty := now.Before(g.penaltyUntil)
	smallControl := n <= g.exemptMaxBytes

	// 1. Pre-check node limiter without mutating rolling window or burning cluster tokens.
	if inPenalty {
		if smallControl {
			if !g.controlLimiter.canAllowAt(now, n) {
				return false, true, false
			}
		} else {
			if !g.penaltyLimiter.canAllowAt(now, n) {
				return false, true, false
			}
		}
	} else {
		if !g.baseLimiter.canAllowAt(now, n) {
			return false, false, false
		}
	}

	// 2. Check and charge clusterLimiter BEFORE mutating node rolling bytes
	// so cluster-throttled drops never double-penalize the node.
	if clusterLimiter != nil && !clusterLimiter.allowAt(now, n) {
		return false, inPenalty, false
	}

	// 3. Charge node limiter.
	if inPenalty {
		if smallControl {
			g.controlLimiter.allowAt(now, n)
			return true, true, false
		}
		g.penaltyLimiter.allowAt(now, n)
		return true, true, false
	}
	g.baseLimiter.allowAt(now, n)

	rolling := g.recordAndSumLocked(now, int64(n))
	if rolling > g.limits.PenaltyThresholdBytes {
		g.penaltyUntil = now.Add(g.limits.PenaltyDuration)
		g.penaltyLimiter.resetTokens(now, 0)
		g.controlLimiter.resetToBurst(now)
		return true, true, true
	}
	return true, false, false
}

func (g *nodeTrafficGuard) recordAndSumLocked(now time.Time, n int64) int64 {
	sec := now.Unix()
	winSecs := int64(len(g.slots))
	idx := int(sec % winSecs)
	if idx < 0 {
		idx += len(g.slots)
	}
	if g.slots[idx].sec != sec {
		g.slots[idx] = windowSlot{sec: sec, bytes: n}
	} else {
		g.slots[idx].bytes += n
	}

	cutoff := sec - winSecs + 1
	var sum int64
	for i := range g.slots {
		if g.slots[i].sec >= cutoff {
			sum += g.slots[i].bytes
		}
	}
	return sum
}

func (g *nodeTrafficGuard) status(now time.Time) (throttled bool, untilMs int64, rateBPS int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if now.Before(g.penaltyUntil) {
		return true, g.penaltyUntil.UnixMilli(), g.limits.PenaltyRateBPS
	}
	return false, 0, g.limits.NodeRateBPS
}

func (g *nodeTrafficGuard) isIdleExpired(now time.Time) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if now.Before(g.penaltyUntil) {
		return false
	}
	cutoff := now.Unix() - int64(len(g.slots)) + 1
	for i := range g.slots {
		if g.slots[i].sec >= cutoff && g.slots[i].bytes > 0 {
			return false
		}
	}
	return true
}

type outboundMsg struct {
	op   byte
	data []byte
}

// peerConn wraps an active signal or relay *ws.Conn with a bounded outbound queue
// (bounded by both message count and queued bytes) and a dedicated writer goroutine
// so no slow/stalled peer can ever block another peer or cause unbounded memory growth.
type peerConn struct {
	ws            *ws.Conn
	sendCh        chan outboundMsg
	done          chan struct{}
	closed        atomic.Bool
	closeOnce     sync.Once
	evicted       atomic.Bool
	queuedBytes   atomic.Int64
	maxQueueBytes int64
	clusterID     string
	nodeID        string
	endpoint      string
	observedIP    string
	connectedAt   time.Time

	reasonMu sync.Mutex
	reason   string
}

func newPeerConn(conn *ws.Conn, queueSize int, maxQueueBytes int64, clusterID, nodeID, endpoint, observedIP string) *peerConn {
	if queueSize <= 0 {
		queueSize = DefaultSendQueueSize
	}
	if maxQueueBytes <= 0 {
		maxQueueBytes = DefaultMaxSendQueueBytes
	}
	return &peerConn{
		ws:            conn,
		sendCh:        make(chan outboundMsg, queueSize),
		done:          make(chan struct{}),
		maxQueueBytes: maxQueueBytes,
		clusterID:     clusterID,
		nodeID:        nodeID,
		endpoint:      endpoint,
		observedIP:    observedIP,
		connectedAt:   time.Now(),
	}
}

func sanitizeLogReason(s string, maxBytes int) string {
	s = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
	if maxBytes > 0 && len(s) > maxBytes {
		n := maxBytes
		for n > 0 && !utf8.RuneStart(s[n]) {
			n--
		}
		s = s[:n]
	}
	return s
}

func (pc *peerConn) setReasonIfEmpty(r string) {
	r = sanitizeLogReason(r, 256)
	if r == "" {
		return
	}
	pc.reasonMu.Lock()
	if pc.reason == "" {
		pc.reason = r
	}
	pc.reasonMu.Unlock()
}

func (pc *peerConn) disconnectReason() string {
	pc.reasonMu.Lock()
	r := pc.reason
	pc.reasonMu.Unlock()
	if r == "" {
		return "closed"
	}
	return r
}

func (pc *peerConn) isClosed() bool {
	return pc.closed.Load()
}

func (pc *peerConn) reserveQueueBytes(n int64) bool {
	if n <= 0 {
		return true
	}
	for {
		cur := pc.queuedBytes.Load()
		if cur+n > pc.maxQueueBytes {
			return false
		}
		if pc.queuedBytes.CompareAndSwap(cur, cur+n) {
			return true
		}
	}
}

// trySend non-blockingly enqueues an outbound frame onto pc's writer goroutine.
// Returns (true, false) if enqueued, (false, true) if sendCh or queued byte cap is exceeded,
// or (false, false) if closed.
func (pc *peerConn) trySend(op byte, data []byte) (sent bool, queueFull bool) {
	if pc.isClosed() {
		return false, false
	}
	size := int64(len(data))
	if pc.maxQueueBytes > 0 {
		if !pc.reserveQueueBytes(size) {
			return false, true
		}
	}
	select {
	case <-pc.done:
		if pc.maxQueueBytes > 0 && size > 0 {
			pc.queuedBytes.Add(-size)
		}
		return false, false
	case pc.sendCh <- outboundMsg{op: op, data: data}:
		return true, false
	default:
		if pc.maxQueueBytes > 0 && size > 0 {
			pc.queuedBytes.Add(-size)
		}
		return false, true
	}
}

func (pc *peerConn) closeWithCode(code uint16, reason string) {
	pc.closeOnce.Do(func() {
		pc.closed.Store(true)
		if code != 0 {
			pc.setReasonIfEmpty(fmt.Sprintf("close_%d:%s", code, reason))
		} else if reason != "" {
			pc.setReasonIfEmpty(reason)
		}
		close(pc.done)
		_ = pc.ws.CloseWithCode(code, reason)
	})
}

func (pc *peerConn) closeNow(reason string) {
	pc.closeOnce.Do(func() {
		pc.closed.Store(true)
		pc.setReasonIfEmpty(reason)
		close(pc.done)
		_ = pc.ws.CloseNow()
	})
}

func (pc *peerConn) close() {
	pc.closeWithCode(0, "")
}

func (pc *peerConn) recordReadError(err error) {
	if pc.isClosed() {
		return
	}
	var ce *ws.CloseError
	if errors.As(err, &ce) {
		reason := sanitizeLogReason(ce.Reason, 123)
		if reason != "" {
			pc.setReasonIfEmpty(fmt.Sprintf("peer_close_%d:%s", ce.Code, reason))
		} else {
			pc.setReasonIfEmpty(fmt.Sprintf("peer_close_%d", ce.Code))
		}
		return
	}
	if errors.Is(err, ws.ErrClosed) {
		pc.setReasonIfEmpty("peer_closed")
		return
	}
	if errors.Is(err, io.EOF) {
		pc.setReasonIfEmpty("eof")
		return
	}
	log.Printf("neo-relay ws read error cluster=%s node=%s endpoint=%s remote_ip=%s duration=%s err=%v",
		pc.clusterID, pc.nodeID, pc.endpoint, pc.observedIP, time.Since(pc.connectedAt).Round(time.Millisecond), err)
	pc.setReasonIfEmpty("read_error:" + err.Error())
}

func (pc *peerConn) writeLoop(pingInterval time.Duration) {
	var pingCh <-chan time.Time
	var ticker *time.Ticker
	if pingInterval > 0 {
		ticker = time.NewTicker(pingInterval)
		defer ticker.Stop()
		pingCh = ticker.C
	}
	for {
		if pc.isClosed() {
			return
		}
		select {
		case <-pc.done:
			return
		case msg := <-pc.sendCh:
			if pc.maxQueueBytes > 0 && len(msg.data) > 0 {
				pc.queuedBytes.Add(-int64(len(msg.data)))
			}
			if pc.isClosed() {
				return
			}
			var err error
			if msg.op == ws.OpText {
				err = pc.ws.WriteText(msg.data)
			} else {
				err = pc.ws.WriteBinary(msg.data)
			}
			if err != nil {
				pc.onWriteError(err)
				return
			}
		case <-pingCh:
			if pc.isClosed() {
				return
			}
			if err := pc.ws.WriteControl(ws.OpPing, nil); err != nil {
				pc.onWriteError(err)
				return
			}
		}
	}
}

func (pc *peerConn) onWriteError(err error) {
	if pc.isClosed() {
		return
	}
	log.Printf("neo-relay ws write error cluster=%s node=%s endpoint=%s remote_ip=%s duration=%s err=%v",
		pc.clusterID, pc.nodeID, pc.endpoint, pc.observedIP, time.Since(pc.connectedAt).Round(time.Millisecond), err)
	pc.closeNow("write_error:" + err.Error())
}

type peerEntry struct {
	info       PeerInfo
	lastSeenMs atomic.Int64
	signalConn *peerConn
	relayConn  *peerConn
	guard      *nodeTrafficGuard
}

func (p *peerEntry) touchLastSeen(nowMs int64) {
	for {
		prev := p.lastSeenMs.Load()
		if nowMs <= prev {
			return
		}
		if p.lastSeenMs.CompareAndSwap(prev, nowMs) {
			return
		}
	}
}

type clusterBucket struct {
	id             string
	peers          map[string]*peerEntry
	traffic        map[string]*nodeTrafficGuard
	clusterLimiter *rateLimiter

	p2pOffers        atomic.Uint64
	p2pAnswers       atomic.Uint64
	p2pPunchesIssued atomic.Uint64
	p2pActiveCount   atomic.Uint64
	relayFallbacks   atomic.Uint64
	relayedFrames    atomic.Uint64
	relayedBytes     atomic.Uint64
	rateLimitedDrops atomic.Uint64
	penaltyTriggers  atomic.Uint64
}

type StatsSnapshot struct {
	ClusterID            string `json:"cluster_id"`
	ClusterCount         int    `json:"cluster_count,omitempty"`
	StartedAtMs          int64  `json:"started_at_ms"`
	UptimeSeconds        int64  `json:"uptime_seconds"`
	OnlinePeers          int    `json:"online_peers"`
	SignalSessions       int    `json:"signal_sessions"`
	RelaySessions        int    `json:"relay_sessions"`
	ActiveThrottledPeers int    `json:"active_throttled_peers"`
	P2POffers            uint64 `json:"p2p_offers"`
	P2PAnswers           uint64 `json:"p2p_answers"`
	P2PPunchesIssued     uint64 `json:"p2p_punches_issued"`
	P2PActiveReported    uint64 `json:"p2p_active_reported"`
	RelayFallbacks       uint64 `json:"relay_fallbacks"`
	RelayedFrames        uint64 `json:"relayed_frames"`
	RelayedBytes         uint64 `json:"relayed_bytes"`
	RateLimitedDrops     uint64 `json:"rate_limited_drops"`
	PenaltyTriggers      uint64 `json:"penalty_triggers"`
	STUNRequests         uint64 `json:"stun_requests,omitempty"`
	UDPProbeRequests     uint64 `json:"udp_probe_requests,omitempty"`
}

type Hub struct {
	mu        sync.RWMutex
	clusters  map[string]*clusterBucket
	limits    Limits
	startedAt time.Time

	clockMu sync.RWMutex
	nowFn   func() time.Time

	stunRequests     atomic.Uint64
	udpProbeRequests atomic.Uint64
}

func New(relayRateBPS, relayBurst int64) *Hub {
	return NewWithConfig(Limits{
		NodeRateBPS:       relayRateBPS,
		NodeBurstBytes:    relayBurst,
		ClusterRateBPS:    DefaultClusterRateBPS,
		ClusterBurstBytes: DefaultClusterBurstBytes,
	})
}

func NewWithLimits(relayRateBPS, relayBurst, clusterRateBPS int64, maxPeersPerCluster int) *Hub {
	return NewWithConfig(Limits{
		NodeRateBPS:        relayRateBPS,
		NodeBurstBytes:     relayBurst,
		ClusterRateBPS:     clusterRateBPS,
		ClusterBurstBytes:  DefaultClusterBurstBytes,
		MaxPeersPerCluster: maxPeersPerCluster,
	})
}

func NewWithConfig(limits Limits) *Hub {
	l := limits.withDefaults()
	return &Hub{
		clusters:  make(map[string]*clusterBucket),
		limits:    l,
		startedAt: time.Now(),
		nowFn:     time.Now,
	}
}

func (h *Hub) SetClock(fn func() time.Time) {
	h.clockMu.Lock()
	defer h.clockMu.Unlock()
	if fn == nil {
		h.nowFn = time.Now
		return
	}
	h.nowFn = fn
}

func (h *Hub) now() time.Time {
	h.clockMu.RLock()
	fn := h.nowFn
	h.clockMu.RUnlock()
	return fn()
}

func (h *Hub) RecordUDP(kind string) {
	switch kind {
	case "stun":
		h.stunRequests.Add(1)
	case "probe":
		h.udpProbeRequests.Add(1)
	}
}

func (h *Hub) ListPeers(clusterID string) []PeerInfo {
	now := h.now()
	h.mu.RLock()
	defer h.mu.RUnlock()
	if clusterID == "*" {
		out := make([]PeerInfo, 0)
		for _, c := range h.clusters {
			for _, p := range c.peers {
				out = append(out, enrichPeerInfo(p, now))
			}
		}
		return out
	}
	c, ok := h.clusters[clusterID]
	if !ok {
		return []PeerInfo{}
	}
	out := make([]PeerInfo, 0, len(c.peers))
	for _, p := range c.peers {
		out = append(out, enrichPeerInfo(p, now))
	}
	return out
}

func enrichPeerInfo(p *peerEntry, now time.Time) PeerInfo {
	info := p.info
	if ls := p.lastSeenMs.Load(); ls > info.LastSeen {
		info.LastSeen = ls
	}
	if p.guard != nil {
		throttled, untilMs, effRate := p.guard.status(now)
		info.Throttled = throttled
		info.ThrottleUntilMs = untilMs
		info.EffectiveRateBPS = effRate
	}
	return info
}

// CloseAll cleanly closes all active signal and relay WebSocket connections with the given RFC 6455 close code and reason.
func (h *Hub) CloseAll(code uint16, reason string) {
	h.mu.RLock()
	var conns []*peerConn
	for _, cb := range h.clusters {
		for _, p := range cb.peers {
			if p.signalConn != nil {
				conns = append(conns, p.signalConn)
			}
			if p.relayConn != nil {
				conns = append(conns, p.relayConn)
			}
		}
	}
	h.mu.RUnlock()

	if len(conns) == 0 {
		return
	}
	log.Printf("neo-relay ws close_all count=%d code=%d reason=%q", len(conns), code, reason)
	var wg sync.WaitGroup
	wg.Add(len(conns))
	for _, pc := range conns {
		pc := pc
		go func() {
			defer wg.Done()
			pc.closeWithCode(code, reason)
		}()
	}
	wg.Wait()
}

func (h *Hub) Stats(clusterID string) StatsSnapshot {
	now := h.now()
	h.mu.RLock()
	defer h.mu.RUnlock()

	snap := StatsSnapshot{
		ClusterID:     clusterID,
		StartedAtMs:   h.startedAt.UnixMilli(),
		UptimeSeconds: int64(now.Sub(h.startedAt).Seconds()),
	}
	if snap.UptimeSeconds < 0 {
		snap.UptimeSeconds = 0
	}

	if clusterID == "*" {
		snap.ClusterCount = len(h.clusters)
		snap.STUNRequests = h.stunRequests.Load()
		snap.UDPProbeRequests = h.udpProbeRequests.Load()
		for _, c := range h.clusters {
			accumulateCluster(&snap, c, now)
		}
		return snap
	}

	if c, ok := h.clusters[clusterID]; ok {
		accumulateCluster(&snap, c, now)
	}
	return snap
}

func accumulateCluster(snap *StatsSnapshot, c *clusterBucket, now time.Time) {
	for _, p := range c.peers {
		if p.signalConn != nil || p.relayConn != nil {
			snap.OnlinePeers++
		}
		if p.signalConn != nil {
			snap.SignalSessions++
		}
		if p.relayConn != nil {
			snap.RelaySessions++
		}
		if p.guard != nil {
			if throttled, _, _ := p.guard.status(now); throttled {
				snap.ActiveThrottledPeers++
			}
		}
	}
	snap.P2POffers += c.p2pOffers.Load()
	snap.P2PAnswers += c.p2pAnswers.Load()
	snap.P2PPunchesIssued += c.p2pPunchesIssued.Load()
	snap.P2PActiveReported += c.p2pActiveCount.Load()
	snap.RelayFallbacks += c.relayFallbacks.Load()
	snap.RelayedFrames += c.relayedFrames.Load()
	snap.RelayedBytes += c.relayedBytes.Load()
	snap.RateLimitedDrops += c.rateLimitedDrops.Load()
	snap.PenaltyTriggers += c.penaltyTriggers.Load()
}

func (h *Hub) ServeSignal(clusterID, nodeID, tier string, conn *ws.Conn) {
	h.ServeSignalWithIP(clusterID, nodeID, tier, "", conn)
}

func (h *Hub) ServeSignalWithIP(clusterID, nodeID, tier, observedIP string, conn *ws.Conn) {
	now := h.now()
	nowMs := now.UnixMilli()
	pc := newPeerConn(conn, h.limits.SendQueueSize, h.limits.MaxSendQueueBytes, clusterID, nodeID, "signal", observedIP)
	var oldPC *peerConn
	h.mu.Lock()
	cb := h.getOrCreateClusterLocked(clusterID, now)
	_, exists := cb.peers[nodeID]
	if !exists && len(cb.peers) >= h.limits.MaxPeersPerCluster {
		h.mu.Unlock()
		_ = sendSignalJSONDirect(conn, SignalMsg{Type: "error", Error: "cluster peer quota exceeded"})
		_ = conn.Close()
		return
	}
	p := h.getOrCreatePeerLocked(cb, nodeID, tier, now)
	oldPC = p.signalConn
	p.signalConn = pc
	p.info.SignalOnline = true
	if observedIP != "" {
		p.info.ObservedIP = observedIP
	}
	p.touchLastSeen(nowMs)
	h.mu.Unlock()

	// Install cleanup defer immediately after registering pc so no exit path can leak state.
	defer func() {
		h.cleanupPeer(clusterID, nodeID, pc, true)
		pc.close()
		log.Printf("neo-relay ws disconnect cluster=%s node=%s endpoint=signal remote_ip=%s duration=%s reason=%s",
			clusterID, nodeID, observedIP, time.Since(pc.connectedAt).Round(time.Millisecond), pc.disconnectReason())
	}()

	go pc.writeLoop(h.limits.PingInterval)

	// Evict oldConn asynchronously with Close Code 4001 so a stalled oldConn never freezes newConn.
	if oldPC != nil && oldPC != pc {
		log.Printf("neo-relay ws replace cluster=%s node=%s endpoint=signal remote_ip=%s old_remote_ip=%s old_duration=%s code=4001",
			clusterID, nodeID, observedIP, oldPC.observedIP, time.Since(oldPC.connectedAt).Round(time.Millisecond))
		go oldPC.closeWithCode(4001, "replaced by newer connection")
	}

	log.Printf("neo-relay ws connect cluster=%s node=%s endpoint=signal remote_ip=%s tier=%s",
		clusterID, nodeID, observedIP, tier)

	h.enqueueSignalJSON(pc, SignalMsg{
		Type:         "registered",
		To:           nodeID,
		OK:           true,
		ServerTimeMs: nowMs,
	})

	conn.SetReadIdleTimeout(h.limits.ReadIdleTimeout)

	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			if errors.Is(err, ws.ErrFrameTooBig) {
				log.Printf("neo-relay ws frame too big cluster=%s node=%s endpoint=signal remote_ip=%s duration=%s code=1009",
					clusterID, nodeID, observedIP, time.Since(pc.connectedAt).Round(time.Millisecond))
				pc.closeWithCode(1009, "frame too big")
				return
			}
			pc.recordReadError(err)
			return
		}
		if !h.isActiveSignal(clusterID, nodeID, pc) {
			pc.closeWithCode(4001, "replaced by newer connection")
			return
		}
		var msg SignalMsg
		if err := json.Unmarshal(raw, &msg); err != nil {
			h.enqueueSignalJSON(pc, SignalMsg{Type: "error", Error: "invalid json"})
			continue
		}
		h.handleSignalMessage(clusterID, nodeID, tier, pc, msg)
	}
}

func (h *Hub) isActiveSignal(clusterID, nodeID string, pc *peerConn) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	cb, ok := h.clusters[clusterID]
	if !ok {
		return false
	}
	p := cb.peers[nodeID]
	return p != nil && p.signalConn == pc
}

func (h *Hub) handleSignalMessage(clusterID, nodeID, tier string, pc *peerConn, msg SignalMsg) {
	now := h.now()
	nowMs := now.UnixMilli()
	switch msg.Type {
	case "register", "heartbeat":
		h.mu.Lock()
		cb, ok := h.clusters[clusterID]
		if !ok {
			h.mu.Unlock()
			return
		}
		p := cb.peers[nodeID]
		if p == nil || p.signalConn != pc {
			h.mu.Unlock()
			return
		}
		p.touchLastSeen(nowMs)
		if len(msg.LANAddrs) > 0 {
			p.info.LANAddrs = msg.LANAddrs
		}
		if msg.ReflexiveUDP != "" {
			p.info.ReflexiveUDP = msg.ReflexiveUDP
		} else if msg.Addr != "" {
			p.info.ReflexiveUDP = msg.Addr
		}
		if msg.NATType != "" {
			p.info.NATType = msg.NATType
		}
		if msg.PathMode != "" {
			p.info.PathMode = msg.PathMode
		}
		h.mu.Unlock()
		h.enqueueSignalJSON(pc, SignalMsg{
			Type:         "heartbeat_ack",
			To:           nodeID,
			OK:           true,
			ServerTimeMs: nowMs,
		})

	case "p2p_initiate":
		if msg.To == "" {
			h.enqueueSignalJSON(pc, SignalMsg{Type: "error", Error: "missing target peer"})
			return
		}
		h.mu.Lock()
		cb, ok := h.clusters[clusterID]
		if !ok {
			h.mu.Unlock()
			return
		}
		src := cb.peers[nodeID]
		if src == nil || src.signalConn != pc {
			h.mu.Unlock()
			return
		}
		cb.p2pOffers.Add(1)
		src.touchLastSeen(nowMs)
		if len(msg.LANAddrs) > 0 {
			src.info.LANAddrs = msg.LANAddrs
		}
		if msg.ReflexiveUDP != "" {
			src.info.ReflexiveUDP = msg.ReflexiveUDP
		}
		if msg.NATType != "" {
			src.info.NATType = msg.NATType
		}
		dst := cb.peers[msg.To]
		var dstConn *peerConn
		if dst != nil {
			dstConn = dst.signalConn
		}
		offer := SignalMsg{
			Type:         "p2p_offer",
			From:         nodeID,
			To:           msg.To,
			SessionID:    msg.SessionID,
			LANAddrs:     src.info.LANAddrs,
			ReflexiveUDP: src.info.ReflexiveUDP,
			NATType:      src.info.NATType,
			ServerTimeMs: nowMs,
		}
		h.mu.Unlock()

		if dstConn == nil || !h.enqueueSignalJSON(dstConn, offer) {
			h.enqueueSignalJSON(pc, SignalMsg{
				Type:      "p2p_unavailable",
				From:      msg.To,
				SessionID: msg.SessionID,
				Reason:    "peer_signal_offline",
			})
			return
		}

	case "p2p_answer":
		if msg.To == "" {
			return
		}
		punchAt := now.Add(250 * time.Millisecond).UnixMilli()
		h.mu.Lock()
		cb, ok := h.clusters[clusterID]
		if !ok {
			h.mu.Unlock()
			return
		}
		ansPeer := cb.peers[nodeID]
		if ansPeer == nil || ansPeer.signalConn != pc {
			h.mu.Unlock()
			return
		}
		cb.p2pAnswers.Add(1)
		ansPeer.touchLastSeen(nowMs)
		if len(msg.LANAddrs) > 0 {
			ansPeer.info.LANAddrs = msg.LANAddrs
		}
		if msg.ReflexiveUDP != "" {
			ansPeer.info.ReflexiveUDP = msg.ReflexiveUDP
		}
		if msg.NATType != "" {
			ansPeer.info.NATType = msg.NATType
		}
		initPeer := cb.peers[msg.To]
		var initConn *peerConn
		var initLAN []string
		var initRefl, initNAT string
		if initPeer != nil {
			initConn = initPeer.signalConn
			initLAN = initPeer.info.LANAddrs
			initRefl = initPeer.info.ReflexiveUDP
			initNAT = initPeer.info.NATType
		}
		ansLAN := ansPeer.info.LANAddrs
		ansRefl := ansPeer.info.ReflexiveUDP
		ansNAT := ansPeer.info.NATType
		h.mu.Unlock()

		if initConn == nil || !h.enqueueSignalJSON(initConn, SignalMsg{
			Type:         "p2p_answer",
			From:         nodeID,
			To:           msg.To,
			SessionID:    msg.SessionID,
			LANAddrs:     ansLAN,
			ReflexiveUDP: ansRefl,
			NATType:      ansNAT,
			ServerTimeMs: nowMs,
		}) {
			h.enqueueSignalJSON(pc, SignalMsg{
				Type:      "p2p_unavailable",
				From:      msg.To,
				SessionID: msg.SessionID,
				Reason:    "initiator_offline",
			})
			return
		}
		cb.p2pPunchesIssued.Add(1)
		h.enqueueSignalJSON(initConn, SignalMsg{
			Type:         "p2p_punch",
			From:         nodeID,
			To:           msg.To,
			SessionID:    msg.SessionID,
			LANAddrs:     ansLAN,
			ReflexiveUDP: ansRefl,
			NATType:      ansNAT,
			PunchAtMs:    punchAt,
			ServerTimeMs: nowMs,
		})
		h.enqueueSignalJSON(pc, SignalMsg{
			Type:         "p2p_punch",
			From:         msg.To,
			To:           nodeID,
			SessionID:    msg.SessionID,
			LANAddrs:     initLAN,
			ReflexiveUDP: initRefl,
			NATType:      initNAT,
			PunchAtMs:    punchAt,
			ServerTimeMs: nowMs,
		})

	case "path_state":
		h.mu.Lock()
		cb, ok := h.clusters[clusterID]
		if !ok {
			h.mu.Unlock()
			return
		}
		p := cb.peers[nodeID]
		if p == nil || p.signalConn != pc {
			h.mu.Unlock()
			return
		}
		if msg.PathMode != "" {
			p.info.PathMode = msg.PathMode
		}
		p.touchLastSeen(nowMs)
		h.mu.Unlock()
		if msg.PathMode == "p2p" {
			cb.p2pActiveCount.Add(1)
		}

	case "relay_fallback":
		h.mu.Lock()
		cb, ok := h.clusters[clusterID]
		if !ok {
			h.mu.Unlock()
			return
		}
		p := cb.peers[nodeID]
		if p == nil || p.signalConn != pc {
			h.mu.Unlock()
			return
		}
		cb.relayFallbacks.Add(1)
		p.info.PathMode = "relay"
		p.touchLastSeen(nowMs)
		h.mu.Unlock()
	}
}

func (h *Hub) ServeRelay(clusterID, nodeID, tier string, conn *ws.Conn) {
	h.ServeRelayWithIP(clusterID, nodeID, tier, "", conn)
}

func (h *Hub) ServeRelayWithIP(clusterID, nodeID, tier, observedIP string, conn *ws.Conn) {
	now := h.now()
	nowMs := now.UnixMilli()
	pc := newPeerConn(conn, h.limits.SendQueueSize, h.limits.MaxSendQueueBytes, clusterID, nodeID, "relay", observedIP)
	var oldPC *peerConn
	h.mu.Lock()
	cb := h.getOrCreateClusterLocked(clusterID, now)
	_, exists := cb.peers[nodeID]
	if !exists && len(cb.peers) >= h.limits.MaxPeersPerCluster {
		h.mu.Unlock()
		_ = conn.WriteBinary(EncodeRelayFrame(RelayFrame{
			Flags:   FlagErrRate,
			SrcID:   "neo-relay",
			DstID:   nodeID,
			Payload: []byte("cluster peer quota exceeded"),
		}))
		_ = conn.Close()
		return
	}
	p := h.getOrCreatePeerLocked(cb, nodeID, tier, now)
	oldPC = p.relayConn
	p.relayConn = pc
	p.info.RelayOnline = true
	if observedIP != "" {
		p.info.ObservedIP = observedIP
	}
	if p.info.PathMode == "" || p.info.PathMode == "init" {
		p.info.PathMode = "relay"
	}
	p.touchLastSeen(nowMs)
	guard := p.guard
	clusterLimiter := cb.clusterLimiter
	h.mu.Unlock()

	// Install cleanup defer immediately after registering pc so no exit path can leak state.
	defer func() {
		h.cleanupPeer(clusterID, nodeID, pc, false)
		pc.close()
		log.Printf("neo-relay ws disconnect cluster=%s node=%s endpoint=relay remote_ip=%s duration=%s reason=%s",
			clusterID, nodeID, observedIP, time.Since(pc.connectedAt).Round(time.Millisecond), pc.disconnectReason())
	}()

	go pc.writeLoop(h.limits.PingInterval)

	// Evict oldConn asynchronously with Close Code 4001 so a stalled oldConn never freezes newConn.
	if oldPC != nil && oldPC != pc {
		log.Printf("neo-relay ws replace cluster=%s node=%s endpoint=relay remote_ip=%s old_remote_ip=%s old_duration=%s code=4001",
			clusterID, nodeID, observedIP, oldPC.observedIP, time.Since(oldPC.connectedAt).Round(time.Millisecond))
		go oldPC.closeWithCode(4001, "replaced by newer connection")
	}

	log.Printf("neo-relay ws connect cluster=%s node=%s endpoint=relay remote_ip=%s tier=%s",
		clusterID, nodeID, observedIP, tier)

	conn.SetReadIdleTimeout(h.limits.ReadIdleTimeout)

	for {
		op, raw, err := conn.ReadMessage()
		if err != nil {
			if errors.Is(err, ws.ErrFrameTooBig) {
				log.Printf("neo-relay ws frame too big cluster=%s node=%s endpoint=relay remote_ip=%s duration=%s code=1009",
					clusterID, nodeID, observedIP, time.Since(pc.connectedAt).Round(time.Millisecond))
				pc.closeWithCode(1009, "frame too big")
				return
			}
			pc.recordReadError(err)
			return
		}
		if op != ws.OpBinary {
			continue
		}
		frame, err := DecodeRelayFrame(raw)
		if err != nil {
			continue
		}

		// Fence: verify pc is still the active relayConn before mutating PeerInfo or forwarding.
		h.mu.RLock()
		var activePeer *peerEntry
		if curCluster, ok := h.clusters[clusterID]; ok {
			if cur := curCluster.peers[nodeID]; cur != nil && cur.relayConn == pc {
				activePeer = cur
			}
		}
		h.mu.RUnlock()
		if activePeer == nil {
			pc.closeWithCode(4001, "replaced by newer connection")
			return
		}

		curNow := h.now()
		curNowMs := curNow.UnixMilli()

		if frame.Flags == FlagPing {
			activePeer.touchLastSeen(curNowMs)
			h.enqueueBinary(pc, EncodeRelayFrame(RelayFrame{
				Flags: FlagPong,
				SrcID: "neo-relay",
				DstID: nodeID,
			}))
			continue
		}
		if frame.Flags == FlagPong {
			activePeer.touchLastSeen(curNowMs)
			continue
		}
		if frame.SrcID != nodeID {
			h.enqueueBinary(pc, EncodeRelayFrame(RelayFrame{
				Flags:   FlagErrSpoofed,
				SrcID:   "neo-relay",
				DstID:   nodeID,
				Payload: []byte("src_id mismatch"),
			}))
			continue
		}

		activePeer.touchLastSeen(curNowMs)

		allowed, _, triggeredNow := guard.allowAndRecord(curNow, len(raw), clusterLimiter)
		if triggeredNow {
			cb.penaltyTriggers.Add(1)
		}
		if !allowed {
			cb.rateLimitedDrops.Add(1)
			h.enqueueBinary(pc, EncodeRelayFrame(RelayFrame{
				Flags:   FlagErrRate,
				SrcID:   "neo-relay",
				DstID:   nodeID,
				Payload: []byte("rate limit exceeded"),
			}))
			continue
		}

		h.mu.RLock()
		var dstConn *peerConn
		stillActive := false
		if curCluster, ok := h.clusters[clusterID]; ok {
			if cur := curCluster.peers[nodeID]; cur != nil && cur.relayConn == pc {
				stillActive = true
				if dst := curCluster.peers[frame.DstID]; dst != nil {
					dstConn = dst.relayConn
				}
			}
		}
		h.mu.RUnlock()

		if !stillActive {
			pc.closeWithCode(4001, "replaced by newer connection")
			return
		}

		if dstConn == nil {
			h.enqueueBinary(pc, EncodeRelayFrame(RelayFrame{
				Flags:   FlagErrOffline,
				SrcID:   "neo-relay",
				DstID:   nodeID,
				Payload: []byte(frame.DstID),
			}))
			continue
		}

		if ok, full := dstConn.trySend(ws.OpBinary, raw); !ok {
			if full {
				h.evictQueueOverflow(dstConn)
			}
			h.enqueueBinary(pc, EncodeRelayFrame(RelayFrame{
				Flags:   FlagErrOffline,
				SrcID:   "neo-relay",
				DstID:   nodeID,
				Payload: []byte(frame.DstID),
			}))
			continue
		}
		cb.relayedFrames.Add(1)
		cb.relayedBytes.Add(uint64(len(frame.Payload)))
	}
}

func (h *Hub) cleanupPeer(clusterID, nodeID string, pc *peerConn, isSignal bool) {
	now := h.now()
	var notifyTargets []*peerConn

	h.mu.Lock()
	curCluster, ok := h.clusters[clusterID]
	if !ok {
		h.mu.Unlock()
		return
	}
	relayDropped := false
	if cur, ok := curCluster.peers[nodeID]; ok {
		if isSignal && cur.signalConn == pc {
			cur.signalConn = nil
			cur.info.SignalOnline = false
		}
		if !isSignal && cur.relayConn == pc {
			cur.relayConn = nil
			cur.info.RelayOnline = false
			relayDropped = true
		}
		if cur.signalConn == nil && cur.relayConn == nil {
			delete(curCluster.peers, nodeID)
		}
	}
	if relayDropped {
		for otherID, otherPeer := range curCluster.peers {
			if otherID == nodeID || otherPeer.signalConn == nil {
				continue
			}
			notifyTargets = append(notifyTargets, otherPeer.signalConn)
		}
	}
	// Prune only idle+expired traffic guards; active penalties survive disconnects!
	for id, g := range curCluster.traffic {
		if _, online := curCluster.peers[id]; !online && g.isIdleExpired(now) {
			delete(curCluster.traffic, id)
		}
	}
	if len(curCluster.peers) == 0 && len(curCluster.traffic) == 0 {
		delete(h.clusters, clusterID)
	}
	h.mu.Unlock()

	if len(notifyTargets) > 0 {
		payload, err := json.Marshal(SignalMsg{
			Type:   "peer_offline",
			NodeID: nodeID,
		})
		if err == nil {
			for _, target := range notifyTargets {
				if ok, full := target.trySend(ws.OpText, payload); !ok && full {
					h.evictQueueOverflow(target)
				}
			}
		}
	}
}

func (h *Hub) evictQueueOverflow(pc *peerConn) {
	if !pc.evicted.CompareAndSwap(false, true) {
		return
	}
	log.Printf("neo-relay ws evict cluster=%s node=%s endpoint=%s remote_ip=%s duration=%s queued_bytes=%d reason=send_queue_overflow",
		pc.clusterID, pc.nodeID, pc.endpoint, pc.observedIP, time.Since(pc.connectedAt).Round(time.Millisecond), pc.queuedBytes.Load())
	go pc.closeWithCode(1008, "send queue overflow")
}

func (h *Hub) enqueueSignalJSON(pc *peerConn, msg SignalMsg) bool {
	b, err := json.Marshal(msg)
	if err != nil {
		return false
	}
	ok, full := pc.trySend(ws.OpText, b)
	if !ok && full {
		h.evictQueueOverflow(pc)
	}
	return ok
}

func (h *Hub) enqueueBinary(pc *peerConn, raw []byte) bool {
	ok, full := pc.trySend(ws.OpBinary, raw)
	if !ok && full {
		h.evictQueueOverflow(pc)
	}
	return ok
}

func (h *Hub) getOrCreateClusterLocked(clusterID string, now time.Time) *clusterBucket {
	if cb, ok := h.clusters[clusterID]; ok {
		return cb
	}
	cb := &clusterBucket{
		id:             clusterID,
		peers:          make(map[string]*peerEntry),
		traffic:        make(map[string]*nodeTrafficGuard),
		clusterLimiter: newRateLimiter(h.limits.ClusterRateBPS, h.limits.ClusterBurstBytes, now),
	}
	h.clusters[clusterID] = cb
	return cb
}

func (h *Hub) getOrCreatePeerLocked(cb *clusterBucket, nodeID, tier string, now time.Time) *peerEntry {
	nowMs := now.UnixMilli()
	if p, ok := cb.peers[nodeID]; ok {
		if tier != "" {
			p.info.Tier = tier
		}
		return p
	}
	guard, ok := cb.traffic[nodeID]
	if !ok {
		guard = newNodeTrafficGuard(h.limits, now)
		cb.traffic[nodeID] = guard
	}
	p := &peerEntry{
		info: PeerInfo{
			ClusterID:   cb.id,
			NodeID:      nodeID,
			Tier:        tier,
			PathMode:    "init",
			ConnectedAt: nowMs,
			LastSeen:    nowMs,
		},
		guard: guard,
	}
	p.lastSeenMs.Store(nowMs)
	cb.peers[nodeID] = p
	return p
}

func sendSignalJSONDirect(conn *ws.Conn, msg SignalMsg) error {
	b, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	return conn.WriteText(b)
}

func EncodeRelayFrame(f RelayFrame) []byte {
	srcB := []byte(f.SrcID)
	dstB := []byte(f.DstID)
	out := make([]byte, FrameHeaderLen+len(srcB)+len(dstB)+len(f.Payload))
	out[0] = FrameMagic0
	out[1] = FrameMagic1
	out[2] = FrameVersion
	out[3] = f.Flags
	out[4] = byte(len(srcB))
	out[5] = byte(len(dstB))
	binary.BigEndian.PutUint32(out[6:10], uint32(len(f.Payload)))
	off := FrameHeaderLen
	copy(out[off:], srcB)
	off += len(srcB)
	copy(out[off:], dstB)
	off += len(dstB)
	copy(out[off:], f.Payload)
	return out
}

func DecodeRelayFrame(raw []byte) (RelayFrame, error) {
	if len(raw) < FrameHeaderLen {
		return RelayFrame{}, errors.New("frame too short")
	}
	if raw[0] != FrameMagic0 || raw[1] != FrameMagic1 || raw[2] != FrameVersion {
		return RelayFrame{}, errors.New("invalid magic or version")
	}
	srcLen := int(raw[4])
	dstLen := int(raw[5])
	payloadLen := int(binary.BigEndian.Uint32(raw[6:10]))
	if FrameHeaderLen+srcLen+dstLen+payloadLen != len(raw) {
		return RelayFrame{}, errors.New("length mismatch")
	}
	off := FrameHeaderLen
	src := string(raw[off : off+srcLen])
	off += srcLen
	dst := string(raw[off : off+dstLen])
	off += dstLen
	payload := raw[off:]
	return RelayFrame{
		Flags:   raw[3],
		SrcID:   src,
		DstID:   dst,
		Payload: payload,
	}, nil
}
