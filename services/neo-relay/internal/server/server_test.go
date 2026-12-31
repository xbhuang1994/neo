package server_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"neo-relay/internal/auth"
	"neo-relay/internal/enroll"
	"neo-relay/internal/hub"
	"neo-relay/internal/server"
	"neo-relay/internal/stun"
	"neo-relay/internal/ws"
)

func waitRelayOnline(t *testing.T, h *hub.Hub, clusterID string, nodeIDs ...string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		peers := h.ListPeers(clusterID)
		online := make(map[string]bool, len(peers))
		for _, p := range peers {
			if p.RelayOnline {
				online[p.NodeID] = true
			}
		}
		allReady := true
		for _, id := range nodeIDs {
			if !online[id] {
				allReady = false
				break
			}
		}
		if allReady {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for relay peers %v in cluster %s (online=%v)", nodeIDs, clusterID, online)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestAuthBootstrapPeersAndStats(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.New(10<<20, 1<<20)
	srv := server.New(server.Config{
		KeyRing:        auth.KeyRing{RootSecret: secret},
		PublicURL:      "https://neo.1inch.cn:18443",
		STUNServers:    []string{"neo.1inch.cn:18444"},
		PunchTimeoutMs: 2500,
		MaxFrameBytes:  1 << 20,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatalf("healthz err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on healthz, got %d", resp.StatusCode)
	}

	for _, path := range []string{"/v1/bootstrap", "/v1/whoami", "/v1/peers", "/v1/stats"} {
		r, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatalf("get %s err: %v", path, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 on unauth %s, got %d", path, r.StatusCode)
		}
	}

	tok, err := auth.MintToken(secret, "personal", "master-neo", "master", time.Hour, time.Now())
	if err != nil {
		t.Fatalf("mint err: %v", err)
	}
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/bootstrap", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	rBoot, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("bootstrap err: %v", err)
	}
	defer rBoot.Body.Close()
	if rBoot.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on bootstrap, got %d", rBoot.StatusCode)
	}
	var boot map[string]any
	if err := json.NewDecoder(rBoot.Body).Decode(&boot); err != nil {
		t.Fatalf("decode boot err: %v", err)
	}
	if boot["cluster_id"] != "personal" {
		t.Fatalf("unexpected cluster_id: %v", boot["cluster_id"])
	}
	if boot["signal_url"] != "wss://neo.1inch.cn:18443/v1/signal" {
		t.Fatalf("unexpected signal_url: %v", boot["signal_url"])
	}
	if boot["relay_url"] != "wss://neo.1inch.cn:18443/v1/relay" {
		t.Fatalf("unexpected relay_url: %v", boot["relay_url"])
	}
}

func TestP2PSignalingAndBinaryRelay(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.New(10<<20, 1<<20)
	srv := server.New(server.Config{
		KeyRing:       auth.KeyRing{RootSecret: secret},
		MaxFrameBytes: 1 << 20,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")
	tokMaster, _ := auth.MintToken(secret, "home-lab", "master-neo", "master", time.Hour, time.Now())
	tokSBC, _ := auth.MintToken(secret, "home-lab", "sbc-raspi5", "relay", time.Hour, time.Now())

	hdrMaster := http.Header{"Authorization": []string{"Bearer " + tokMaster}}
	hdrSBC := http.Header{"Authorization": []string{"Bearer " + tokSBC}}

	sigM, _, err := ws.Dial(wsBase+"/v1/signal", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial signal master: %v", err)
	}
	defer sigM.Close()
	sigS, _, err := ws.Dial(wsBase+"/v1/signal", hdrSBC, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial signal sbc: %v", err)
	}
	defer sigS.Close()

	_, _, _ = sigM.ReadMessage()
	_, _, _ = sigS.ReadMessage()

	initMsg, _ := json.Marshal(hub.SignalMsg{
		Type:         "p2p_initiate",
		To:           "sbc-raspi5",
		SessionID:    "sess-42",
		LANAddrs:     []string{"10.100.0.95:40001"},
		ReflexiveUDP: "117.173.64.49:40001",
		NATType:      "cone",
	})
	if err := sigM.WriteText(initMsg); err != nil {
		t.Fatalf("write init: %v", err)
	}

	_, offerBytes, err := sigS.ReadMessage()
	if err != nil {
		t.Fatalf("read offer: %v", err)
	}
	var offer hub.SignalMsg
	if err := json.Unmarshal(offerBytes, &offer); err != nil || offer.Type != "p2p_offer" || offer.From != "master-neo" {
		t.Fatalf("unexpected offer: %s", string(offerBytes))
	}

	ansMsg, _ := json.Marshal(hub.SignalMsg{
		Type:         "p2p_answer",
		To:           "master-neo",
		SessionID:    "sess-42",
		LANAddrs:     []string{"192.168.1.50:40002"},
		ReflexiveUDP: "203.0.113.10:40002",
	})
	if err := sigS.WriteText(ansMsg); err != nil {
		t.Fatalf("write answer: %v", err)
	}

	var punchM, punchS hub.SignalMsg
	for i := 0; i < 2; i++ {
		_, b, err := sigM.ReadMessage()
		if err != nil {
			t.Fatalf("master read %d err: %v", i, err)
		}
		var m hub.SignalMsg
		_ = json.Unmarshal(b, &m)
		if m.Type == "p2p_punch" {
			punchM = m
		}
	}
	_, bS, err := sigS.ReadMessage()
	if err != nil {
		t.Fatalf("sbc read punch err: %v", err)
	}
	_ = json.Unmarshal(bS, &punchS)

	if punchM.Type != "p2p_punch" || punchS.Type != "p2p_punch" || punchM.PunchAtMs != punchS.PunchAtMs {
		t.Fatalf("synchronized punch mismatch: M=%+v S=%+v", punchM, punchS)
	}

	relM, _, err := ws.Dial(wsBase+"/v1/relay", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relay master: %v", err)
	}
	defer relM.Close()
	relS, _, err := ws.Dial(wsBase+"/v1/relay", hdrSBC, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relay sbc: %v", err)
	}
	defer relS.Close()
	waitRelayOnline(t, h, "home-lab", "master-neo", "sbc-raspi5")

	// Spoofed src_id must be rejected
	if err := relM.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "evil-impersonator",
		DstID:   "sbc-raspi5",
		Payload: []byte("spoof"),
	})); err != nil {
		t.Fatalf("write spoof err: %v", err)
	}
	_, spoofRespRaw, err := relM.ReadMessage()
	if err != nil {
		t.Fatalf("read spoof resp: %v", err)
	}
	spoofResp, _ := hub.DecodeRelayFrame(spoofRespRaw)
	if spoofResp.Flags != hub.FlagErrSpoofed {
		t.Fatalf("expected FlagErrSpoofed, got %x", spoofResp.Flags)
	}

	cipher := []byte("opaque-e2e-ciphertext-123456")
	if err := relM.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "master-neo",
		DstID:   "sbc-raspi5",
		Payload: cipher,
	})); err != nil {
		t.Fatalf("write data err: %v", err)
	}
	_, gotRaw, err := relS.ReadMessage()
	if err != nil {
		t.Fatalf("read relayed frame err: %v", err)
	}
	gotFrame, err := hub.DecodeRelayFrame(gotRaw)
	if err != nil || !bytes.Equal(gotFrame.Payload, cipher) || gotFrame.SrcID != "master-neo" {
		t.Fatalf("unexpected relayed frame: %+v err=%v", gotFrame, err)
	}

	if err := relM.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "master-neo",
		DstID:   "ghost-node",
		Payload: []byte("hi"),
	})); err != nil {
		t.Fatalf("write offline err: %v", err)
	}
	_, offRaw, err := relM.ReadMessage()
	if err != nil {
		t.Fatalf("read offline resp err: %v", err)
	}
	offFrame, _ := hub.DecodeRelayFrame(offRaw)
	if offFrame.Flags != hub.FlagErrOffline {
		t.Fatalf("expected FlagErrOffline, got %x", offFrame.Flags)
	}
}

func TestMultiMasterClusterIsolation(t *testing.T) {
	kr := auth.KeyRing{
		RootSecret: []byte("root-secret-for-default-clusters!!"),
		ClusterSecrets: map[string][]byte{
			"cluster-beta": []byte("independent-beta-secret-32-bytes!!"),
		},
	}
	h := hub.NewWithLimits(10<<20, 1<<20, 10<<20, 64)
	srv := server.New(server.Config{
		KeyRing:       kr,
		MaxFrameBytes: 1 << 20,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokA1, _ := auth.MintTokenWithKeyRing(kr, "cluster-alpha", "master-neo", "master", time.Hour, time.Now())
	tokA2, _ := auth.MintTokenWithKeyRing(kr, "cluster-alpha", "sbc-raspi5", "os", time.Hour, time.Now())
	// Cluster B has BOTH an identically named "sbc-raspi5" AND an exclusive "corp-erp-win"
	tokB1, _ := auth.MintTokenWithKeyRing(kr, "cluster-beta", "sbc-raspi5", "os", time.Hour, time.Now())
	tokB2, _ := auth.MintTokenWithKeyRing(kr, "cluster-beta", "corp-erp-win", "os", time.Hour, time.Now())
	tokAdmin, _ := auth.MintTokenWithKeyRing(kr, "*", "ops-audit", "admin", time.Hour, time.Now())

	// Wrong secret (root secret cannot forge cluster-beta token)
	badBetaTok, _ := auth.MintToken(kr.RootSecret, "cluster-beta", "attacker", "master", time.Hour, time.Now())
	reqBad, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/peers", nil)
	reqBad.Header.Set("Authorization", "Bearer "+badBetaTok)
	rBad, err := http.DefaultClient.Do(reqBad)
	if err != nil {
		t.Fatalf("bad token req err: %v", err)
	}
	_ = rBad.Body.Close()
	if rBad.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong cluster key, got %d", rBad.StatusCode)
	}

	hA1 := http.Header{"Authorization": []string{"Bearer " + tokA1}}
	hA2 := http.Header{"Authorization": []string{"Bearer " + tokA2}}
	hB1 := http.Header{"Authorization": []string{"Bearer " + tokB1}}
	hB2 := http.Header{"Authorization": []string{"Bearer " + tokB2}}

	// Connect signaling & relay for both clusters with colliding node_id "sbc-raspi5"
	sigA1, _, err := ws.Dial(wsBase+"/v1/signal", hA1, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("sigA1: %v", err)
	}
	defer sigA1.Close()
	sigA2, _, err := ws.Dial(wsBase+"/v1/signal", hA2, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("sigA2: %v", err)
	}
	defer sigA2.Close()
	sigB1, _, err := ws.Dial(wsBase+"/v1/signal", hB1, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("sigB1: %v", err)
	}
	defer sigB1.Close()
	sigB2, _, err := ws.Dial(wsBase+"/v1/signal", hB2, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("sigB2: %v", err)
	}
	defer sigB2.Close()
	_, _, _ = sigA1.ReadMessage()
	_, _, _ = sigA2.ReadMessage()
	_, _, _ = sigB1.ReadMessage()
	_, _, _ = sigB2.ReadMessage()

	relA1, _, _ := ws.Dial(wsBase+"/v1/relay", hA1, nil, 5*time.Second)
	defer relA1.Close()
	relA2, _, _ := ws.Dial(wsBase+"/v1/relay", hA2, nil, 5*time.Second)
	defer relA2.Close()
	relB1, _, _ := ws.Dial(wsBase+"/v1/relay", hB1, nil, 5*time.Second)
	defer relB1.Close()
	relB2, _, _ := ws.Dial(wsBase+"/v1/relay", hB2, nil, 5*time.Second)
	defer relB2.Close()
	waitRelayOnline(t, h, "cluster-alpha", "master-neo", "sbc-raspi5")
	waitRelayOnline(t, h, "cluster-beta", "sbc-raspi5", "corp-erp-win")

	// 1. /v1/peers isolation: cluster-alpha sees 2 peers, never corp-erp-win; admin sees 4
	checkPeers := func(tok string, wantCount int, forbidSubstr string) {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/peers", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("peers err: %v", err)
		}
		defer r.Body.Close()
		var body struct {
			Count int            `json:"count"`
			Peers []hub.PeerInfo `json:"peers"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode peers: %v", err)
		}
		if body.Count != wantCount {
			t.Fatalf("expected %d peers, got %d (%+v)", wantCount, body.Count, body.Peers)
		}
		if forbidSubstr != "" {
			for _, p := range body.Peers {
				if p.NodeID == forbidSubstr {
					t.Fatalf("peer list leaked cross-cluster node %s", forbidSubstr)
				}
			}
		}
	}
	checkPeers(tokA1, 2, "corp-erp-win")
	checkPeers(tokB1, 2, "master-neo")
	checkPeers(tokAdmin, 4, "")

	// 2. Cross-cluster p2p_initiate is blocked
	crossSig, _ := json.Marshal(hub.SignalMsg{Type: "p2p_initiate", To: "corp-erp-win", SessionID: "x1"})
	_ = sigA1.WriteText(crossSig)
	_, rawSigResp, err := sigA1.ReadMessage()
	if err != nil {
		t.Fatalf("read cross sig resp: %v", err)
	}
	var sm hub.SignalMsg
	_ = json.Unmarshal(rawSigResp, &sm)
	if sm.Type != "p2p_unavailable" {
		t.Fatalf("expected p2p_unavailable across clusters, got %s", string(rawSigResp))
	}

	// 3. Cross-cluster relay to "corp-erp-win" is blocked with FlagErrOffline
	_ = relA1.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "master-neo",
		DstID:   "corp-erp-win",
		Payload: []byte("secret-steal"),
	}))
	_, rawCrossRel, err := relA1.ReadMessage()
	if err != nil {
		t.Fatalf("read cross rel resp: %v", err)
	}
	crossRel, _ := hub.DecodeRelayFrame(rawCrossRel)
	if crossRel.Flags != hub.FlagErrOffline {
		t.Fatalf("expected FlagErrOffline on cross-cluster relay, got %x", crossRel.Flags)
	}

	// 4. Same-name node "sbc-raspi5" in cluster-alpha receives cluster-alpha's frame, NOT cluster-beta's
	_ = relA1.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "master-neo",
		DstID:   "sbc-raspi5",
		Payload: []byte("alpha-only"),
	}))
	_, rawAlphaGot, err := relA2.ReadMessage()
	if err != nil {
		t.Fatalf("relA2 read err: %v", err)
	}
	alphaGot, _ := hub.DecodeRelayFrame(rawAlphaGot)
	if string(alphaGot.Payload) != "alpha-only" {
		t.Fatalf("unexpected alpha payload: %q", string(alphaGot.Payload))
	}

	// Confirm cluster-beta's sbc-raspi5 did not receive alpha-only
	_ = relB1.SetReadDeadline(time.Now().Add(80 * time.Millisecond))
	if _, leaked, err := relB1.ReadMessage(); err == nil {
		t.Fatalf("cluster-beta sbc-raspi5 received leaked frame: %x", leaked)
	}
}

func TestSTUNBindingReflector(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var stunCount atomic.Int32
	srv, err := stun.ListenAndServe(ctx, "127.0.0.1:0", []byte("secret"), func(kind string) {
		if kind == "stun" {
			stunCount.Add(1)
		}
	})
	if err != nil {
		t.Fatalf("listen stun: %v", err)
	}
	defer srv.Close()

	conn, err := net.DialUDP("udp", nil, srv.Addr().(*net.UDPAddr))
	if err != nil {
		t.Fatalf("dial udp: %v", err)
	}
	defer conn.Close()

	req := make([]byte, 20)
	binary.BigEndian.PutUint16(req[0:2], 0x0001)
	binary.BigEndian.PutUint16(req[2:4], 0)
	binary.BigEndian.PutUint32(req[4:8], 0x2112A442)
	copy(req[8:20], []byte("123456789012"))

	if _, err := conn.Write(req); err != nil {
		t.Fatalf("write stun: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 128)
	n, err := conn.Read(buf)
	if err != nil {
		t.Fatalf("read stun resp: %v", err)
	}
	if n < 32 || binary.BigEndian.Uint16(buf[0:2]) != 0x0101 {
		t.Fatalf("invalid stun response len=%d type=%x", n, binary.BigEndian.Uint16(buf[0:2]))
	}
	xPort := binary.BigEndian.Uint16(buf[26:28])
	gotPort := int(xPort ^ 0x2112)
	localPort := conn.LocalAddr().(*net.UDPAddr).Port
	if gotPort != localPort {
		t.Fatalf("expected reflected port %d, got %d", localPort, gotPort)
	}
	if stunCount.Load() != 1 {
		t.Fatalf("expected stunCount=1, got %d", stunCount.Load())
	}
}

func TestPenaltyThrottleAndReconnectPersistence(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	var clockMu sync.Mutex
	fakeNow := time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return fakeNow
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		fakeNow = fakeNow.Add(d)
		clockMu.Unlock()
	}

	h := hub.NewWithConfig(hub.Limits{
		NodeRateBPS:           5 << 20,  // 5 MiB/s
		NodeBurstBytes:        2 << 20,  // 2 MiB
		ClusterRateBPS:        20 << 20, // 20 MiB/s
		ClusterBurstBytes:     4 << 20,  // 4 MiB
		MaxPeersPerCluster:    64,
		PenaltyWindow:         60 * time.Second,
		PenaltyThresholdBytes: 1000,      // small threshold for fast deterministic test
		PenaltyRateBPS:        128 << 10, // 128 KiB/s
		PenaltyBurstBytes:     512,
		PenaltyDuration:       1 * time.Hour,
	})
	h.SetClock(getNow)

	srv := server.New(server.Config{
		KeyRing:       auth.KeyRing{RootSecret: secret},
		MaxFrameBytes: 1 << 20,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokMaster, _ := auth.MintToken(secret, "c1", "master-neo", "master", 24*time.Hour, time.Now())
	tokHeavy, _ := auth.MintToken(secret, "c1", "heavy-node", "os", 24*time.Hour, time.Now())
	tokClean, _ := auth.MintToken(secret, "c1", "clean-node", "os", 24*time.Hour, time.Now())

	hM := http.Header{"Authorization": []string{"Bearer " + tokMaster}}
	hH := http.Header{"Authorization": []string{"Bearer " + tokHeavy}}
	hC := http.Header{"Authorization": []string{"Bearer " + tokClean}}

	relM, _, err := ws.Dial(wsBase+"/v1/relay", hM, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial master: %v", err)
	}
	defer relM.Close()
	relH, _, err := ws.Dial(wsBase+"/v1/relay", hH, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial heavy: %v", err)
	}
	relC, _, err := ws.Dial(wsBase+"/v1/relay", hC, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial clean: %v", err)
	}
	defer relC.Close()
	waitRelayOnline(t, h, "c1", "master-neo", "heavy-node", "clean-node")

	// 1. Send 2 frames totaling > 1000 bytes within 1 min -> triggers 1h 128 KiB/s penalty
	bigPayload := bytes.Repeat([]byte("A"), 600)
	for i := 0; i < 2; i++ {
		if err := relH.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
			Flags:   hub.FlagData,
			SrcID:   "heavy-node",
			DstID:   "master-neo",
			Payload: bigPayload,
		})); err != nil {
			t.Fatalf("write heavy %d: %v", i, err)
		}
		if _, _, err := relM.ReadMessage(); err != nil {
			t.Fatalf("master read %d: %v", i, err)
		}
	}

	// 2. Immediately send another 600B (> PenaltyBurstBytes=512, token bucket reset to 0) -> FlagErrRate!
	if err := relH.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "heavy-node",
		DstID:   "master-neo",
		Payload: bigPayload,
	})); err != nil {
		t.Fatalf("write throttled: %v", err)
	}
	_, rateRaw, err := relH.ReadMessage()
	if err != nil {
		t.Fatalf("read rate err: %v", err)
	}
	rateFrame, _ := hub.DecodeRelayFrame(rateRaw)
	if rateFrame.Flags != hub.FlagErrRate {
		t.Fatalf("expected FlagErrRate after penalty trigger, got %x", rateFrame.Flags)
	}

	// 3. Verify /v1/peers and /v1/stats show penalty active on heavy-node only
	checkPeer := func(nodeID string, wantThrottled bool, wantRate int64) {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/peers", nil)
		req.Header.Set("Authorization", "Bearer "+tokMaster)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("peers req: %v", err)
		}
		defer r.Body.Close()
		var body struct {
			Peers []hub.PeerInfo `json:"peers"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		for _, p := range body.Peers {
			if p.NodeID == nodeID {
				if p.Throttled != wantThrottled || p.EffectiveRateBPS != wantRate {
					t.Fatalf("node %s: got throttled=%v rate=%d, want throttled=%v rate=%d",
						nodeID, p.Throttled, p.EffectiveRateBPS, wantThrottled, wantRate)
				}
				return
			}
		}
		t.Fatalf("node %s not found in peers", nodeID)
	}
	checkPeer("heavy-node", true, 128<<10)
	checkPeer("clean-node", false, 5<<20)

	// 4. Disconnect and reconnect heavy-node: penalty MUST survive reconnect!
	_ = relH.Close()
	time.Sleep(30 * time.Millisecond)
	relH2, _, err := ws.Dial(wsBase+"/v1/relay", hH, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("redial heavy: %v", err)
	}
	defer relH2.Close()
	checkPeer("heavy-node", true, 128<<10)

	// Clean node still transmits normally at 5 MiB/s
	if err := relC.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "clean-node",
		DstID:   "master-neo",
		Payload: []byte("clean-ok"),
	})); err != nil {
		t.Fatalf("clean send: %v", err)
	}
	if _, gotC, err := relM.ReadMessage(); err != nil {
		t.Fatalf("master read clean: %v", err)
	} else {
		f, _ := hub.DecodeRelayFrame(gotC)
		if string(f.Payload) != "clean-ok" {
			t.Fatalf("unexpected clean payload: %q", string(f.Payload))
		}
	}

	// 5. Advance clock by 1h + 1s -> penalty expires automatically
	advance(1*time.Hour + time.Second)
	checkPeer("heavy-node", false, 5<<20)
}

func TestEnrollTicketHTTPFlow(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	var clockMu sync.Mutex
	fakeNow := time.Date(2026, 11, 27, 14, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return fakeNow
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		fakeNow = fakeNow.Add(d)
		clockMu.Unlock()
	}

	store := enroll.NewStore()
	store.SetClock(getNow)

	h := hub.New(10<<20, 1<<20)
	srv := server.New(server.Config{
		KeyRing:       auth.KeyRing{RootSecret: secret},
		PublicURL:     "https://neo.1inch.cn:18443",
		MaxFrameBytes: 1 << 20,
		EnrollStore:   store,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	tokMasterA, _ := auth.MintToken(secret, "cluster-a", "master-a", "master", time.Hour, time.Now())
	tokMasterB, _ := auth.MintToken(secret, "cluster-b", "master-b", "master", time.Hour, time.Now())
	tokOSA, _ := auth.MintToken(secret, "cluster-a", "node-os-1", "os", time.Hour, time.Now())
	tokAdmin, _ := auth.MintToken(secret, "*", "admin-1", "admin", time.Hour, time.Now())

	doReq := func(method, path, token, xff string, body any) *http.Response {
		var rdr io.Reader
		if body != nil {
			b, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal req: %v", err)
			}
			rdr = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, ts.URL+path, rdr)
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if xff != "" {
			req.Header.Set("X-Forwarded-For", xff)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s err: %v", method, path, err)
		}
		return resp
	}

	// 1. Auth & tier enforcement: unauth -> 401, os -> 403, wildcard admin -> 403
	rUnauth := doReq(http.MethodPost, "/v1/enroll/tickets", "", "", map[string]any{"ticket_id": "unauth_001", "ciphertext_b64": "YWFh"})
	_ = rUnauth.Body.Close()
	if rUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth create: got %d, want 401", rUnauth.StatusCode)
	}
	for name, tok := range map[string]string{"os": tokOSA, "admin-wildcard": tokAdmin} {
		r := doReq(http.MethodPost, "/v1/enroll/tickets", tok, "", map[string]any{"ticket_id": "forbid_001", "ciphertext_b64": "YWFh"})
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("%s create: got %d, want 403", name, r.StatusCode)
		}
	}

	// 2. Oversized ciphertext -> 400, invalid ticket_id -> 400
	rBig := doReq(http.MethodPost, "/v1/enroll/tickets", tokMasterA, "", map[string]any{
		"ticket_id":      "oversize01",
		"ciphertext_b64": strings.Repeat("X", enroll.MaxCiphertextLen+1),
	})
	_ = rBig.Body.Close()
	if rBig.StatusCode != http.StatusBadRequest {
		t.Fatalf("oversized ciphertext: got %d, want 400", rBig.StatusCode)
	}
	rBadID := doReq(http.MethodPost, "/v1/enroll/tickets", tokMasterA, "", map[string]any{
		"ticket_id":      "bad!id",
		"ciphertext_b64": "YWFh",
	})
	_ = rBadID.Body.Close()
	if rBadID.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad ticket_id: got %d, want 400", rBadID.StatusCode)
	}

	// 3. Single-use create -> 201, cross-cluster status/delete -> 403, public claim -> 200 then 410
	rCreate := doReq(http.MethodPost, "/v1/enroll/tickets", tokMasterA, "", map[string]any{
		"ticket_id":      "ticket_one_01",
		"ciphertext_b64": "b3BhcXVlLWNpcGhlci0x",
		"ttl_sec":        300,
		"max_uses":       1,
	})
	if rCreate.StatusCode != http.StatusCreated {
		bodyBytes, _ := io.ReadAll(rCreate.Body)
		_ = rCreate.Body.Close()
		t.Fatalf("create single-use: got %d (%s), want 201", rCreate.StatusCode, string(bodyBytes))
	}
	var created enroll.CreateResponse
	_ = json.NewDecoder(rCreate.Body).Decode(&created)
	_ = rCreate.Body.Close()
	if created.TicketID != "ticket_one_01" || created.ClusterID != "cluster-a" || created.Status != "pending" || created.MaxUses != 1 || created.RemainingUses != 1 {
		t.Fatalf("unexpected create response: %+v", created)
	}

	// Cross-cluster 403 on status and delete
	rCrossStatus := doReq(http.MethodGet, "/v1/enroll/tickets/ticket_one_01/status", tokMasterB, "", nil)
	_ = rCrossStatus.Body.Close()
	if rCrossStatus.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-cluster status: got %d, want 403", rCrossStatus.StatusCode)
	}
	rCrossDel := doReq(http.MethodDelete, "/v1/enroll/tickets/ticket_one_01", tokMasterB, "", nil)
	_ = rCrossDel.Body.Close()
	if rCrossDel.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-cluster delete: got %d, want 403", rCrossDel.StatusCode)
	}

	// Public claim (NO Bearer token!) -> 200
	rClaim1 := doReq(http.MethodPost, "/v1/enroll/claim/ticket_one_01", "", "203.0.113.10", nil)
	if rClaim1.StatusCode != http.StatusOK {
		_ = rClaim1.Body.Close()
		t.Fatalf("first claim: got %d, want 200", rClaim1.StatusCode)
	}
	var claimed enroll.ClaimResponse
	_ = json.NewDecoder(rClaim1.Body).Decode(&claimed)
	_ = rClaim1.Body.Close()
	if claimed.TicketID != "ticket_one_01" || claimed.CiphertextB64 != "b3BhcXVlLWNpcGhlci0x" || claimed.ExpiresAtMs != created.ExpiresAtMs {
		t.Fatalf("unexpected claim response: %+v", claimed)
	}

	// Second claim on single-use ticket -> 410
	rClaim2 := doReq(http.MethodPost, "/v1/enroll/claim/ticket_one_01", "", "203.0.113.11", nil)
	_ = rClaim2.Body.Close()
	if rClaim2.StatusCode != http.StatusGone {
		t.Fatalf("second claim: got %d, want 410", rClaim2.StatusCode)
	}

	// Status reflects claimed state + IP + timestamp
	rStatus := doReq(http.MethodGet, "/v1/enroll/tickets/ticket_one_01/status", tokMasterA, "", nil)
	if rStatus.StatusCode != http.StatusOK {
		_ = rStatus.Body.Close()
		t.Fatalf("status after claim: got %d, want 200", rStatus.StatusCode)
	}
	var st enroll.TicketStatus
	_ = json.NewDecoder(rStatus.Body).Decode(&st)
	_ = rStatus.Body.Close()
	if st.Status != "claimed" || st.ClaimedCount != 1 || st.RemainingUses != 0 || st.LastClaimedIP != "203.0.113.10" || st.LastClaimedAtMs != fakeNow.UnixMilli() {
		t.Fatalf("unexpected status: %+v", st)
	}

	// 4. Multi-use countdown (max_uses=3 -> 3 claims succeed, 4th -> 410)
	rMulti := doReq(http.MethodPost, "/v1/enroll/tickets", tokMasterA, "", map[string]any{
		"ticket_id":      "ticket_multi_03",
		"ciphertext_b64": "bXVsdGktc2VjcmV0",
		"ttl_sec":        300,
		"max_uses":       3,
	})
	_ = rMulti.Body.Close()
	if rMulti.StatusCode != http.StatusCreated {
		t.Fatalf("create multi-use: got %d, want 201", rMulti.StatusCode)
	}
	for i := 1; i <= 3; i++ {
		rc := doReq(http.MethodPost, "/v1/enroll/claim/ticket_multi_03", "", fmt.Sprintf("198.51.100.%d", i), nil)
		_ = rc.Body.Close()
		if rc.StatusCode != http.StatusOK {
			t.Fatalf("multi-use claim %d: got %d, want 200", i, rc.StatusCode)
		}
	}
	rMultiGone := doReq(http.MethodPost, "/v1/enroll/claim/ticket_multi_03", "", "198.51.100.4", nil)
	_ = rMultiGone.Body.Close()
	if rMultiGone.StatusCode != http.StatusGone {
		t.Fatalf("4th multi-use claim: got %d, want 410", rMultiGone.StatusCode)
	}

	// 5. Revoke -> 200, subsequent claim -> 410
	rRevCreate := doReq(http.MethodPost, "/v1/enroll/tickets", tokMasterA, "", map[string]any{
		"ticket_id":      "ticket_revoke_1",
		"ciphertext_b64": "cmV2b2tlLWNpcGhlcg==",
		"ttl_sec":        300,
		"max_uses":       2,
	})
	_ = rRevCreate.Body.Close()
	rDel := doReq(http.MethodDelete, "/v1/enroll/tickets/ticket_revoke_1", tokMasterA, "", nil)
	if rDel.StatusCode != http.StatusOK {
		_ = rDel.Body.Close()
		t.Fatalf("delete revoke: got %d, want 200", rDel.StatusCode)
	}
	var delResp enroll.RevokeResponse
	_ = json.NewDecoder(rDel.Body).Decode(&delResp)
	_ = rDel.Body.Close()
	if delResp.TicketID != "ticket_revoke_1" || delResp.Status != "revoked" {
		t.Fatalf("unexpected revoke response: %+v", delResp)
	}
	rRevClaim := doReq(http.MethodPost, "/v1/enroll/claim/ticket_revoke_1", "", "198.51.100.5", nil)
	_ = rRevClaim.Body.Close()
	if rRevClaim.StatusCode != http.StatusGone {
		t.Fatalf("claim after revoke: got %d, want 410", rRevClaim.StatusCode)
	}

	// 6. TTL expiration -> status "expired" & claim -> 410
	rExpCreate := doReq(http.MethodPost, "/v1/enroll/tickets", tokMasterA, "", map[string]any{
		"ticket_id":      "ticket_expire_1",
		"ciphertext_b64": "ZXhwaXJlLWNpcGhlcg==",
		"ttl_sec":        60,
		"max_uses":       1,
	})
	_ = rExpCreate.Body.Close()
	advance(61 * time.Second)
	rExpClaim := doReq(http.MethodPost, "/v1/enroll/claim/ticket_expire_1", "", "198.51.100.6", nil)
	_ = rExpClaim.Body.Close()
	if rExpClaim.StatusCode != http.StatusGone {
		t.Fatalf("claim after TTL expiry: got %d, want 410", rExpClaim.StatusCode)
	}

	// 7. Missing ticket claim -> 404
	rMiss := doReq(http.MethodPost, "/v1/enroll/claim/does_not_exist1", "", "198.51.100.7", nil)
	_ = rMiss.Body.Close()
	if rMiss.StatusCode != http.StatusNotFound {
		t.Fatalf("missing ticket claim: got %d, want 404", rMiss.StatusCode)
	}

	// 8. Per-cluster active ticket cap (20 active -> 21st returns 429)
	for i := 0; i < enroll.MaxActiveTicketsPerCluster; i++ {
		rc := doReq(http.MethodPost, "/v1/enroll/tickets", tokMasterB, "", map[string]any{
			"ticket_id":      fmt.Sprintf("cap_b_ticket_%02d", i),
			"ciphertext_b64": "Y2FwLXRlc3Q=",
			"ttl_sec":        300,
		})
		_ = rc.Body.Close()
		if rc.StatusCode != http.StatusCreated {
			t.Fatalf("cap create %d: got %d, want 201", i, rc.StatusCode)
		}
	}
	rCapOver := doReq(http.MethodPost, "/v1/enroll/tickets", tokMasterB, "", map[string]any{
		"ticket_id":      "cap_b_ticket_21",
		"ciphertext_b64": "Y2FwLXRlc3Q=",
		"ttl_sec":        300,
	})
	_ = rCapOver.Body.Close()
	if rCapOver.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("21st active ticket: got %d, want 429", rCapOver.StatusCode)
	}

	// 9. Public claim IP rate limit -> 20 req/min/IP, 21st returns 429
	const floodIP = "203.0.113.200"
	for i := 0; i < enroll.DefaultClaimRatePerMin; i++ {
		rf := doReq(http.MethodPost, "/v1/enroll/claim/nonexistent_rl1", "", floodIP, nil)
		_ = rf.Body.Close()
		if rf.StatusCode == http.StatusTooManyRequests {
			t.Fatalf("rate limited too early on req %d", i+1)
		}
	}
	rRateLimited := doReq(http.MethodPost, "/v1/enroll/claim/nonexistent_rl1", "", floodIP, nil)
	_ = rRateLimited.Body.Close()
	if rRateLimited.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("21st claim from same IP: got %d, want 429", rRateLimited.StatusCode)
	}
}

func TestMirrorAndBootstrapScriptsHTTP(t *testing.T) {
	var upstreamHits atomic.Int32
	fakeTar := []byte("neo-agent-os-release-tarball-bytes")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		switch r.URL.Path {
		case "/v0.9.1/neo-agent-os-0.9.1-linux-x64.tar.gz":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(fakeTar)
		case "/v0.9.1/SHA256SUMS.txt":
			_, _ = w.Write([]byte("abcd  neo-agent-os-0.9.1-linux-x64.tar.gz\n"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	ghAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"tag_name": "v0.9.1"})
	}))
	defer ghAPI.Close()

	mirror := enroll.NewMirror(enroll.MirrorConfig{
		CacheDir:       t.TempDir(),
		ReleaseBaseURL: upstream.URL,
		GitHubAPIURL:   ghAPI.URL,
	})

	h := hub.New(10<<20, 1<<20)
	srv := server.New(server.Config{
		KeyRing:   auth.KeyRing{RootSecret: []byte("unit-test-secret-32-bytes-minimum!!")},
		PublicURL: "https://neo.1inch.cn:18443",
		Mirror:    mirror,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. /dl/latest.json
	rLatest, err := http.Get(ts.URL + "/dl/latest.json")
	if err != nil {
		t.Fatalf("get latest.json: %v", err)
	}
	var latest enroll.LatestResponse
	_ = json.NewDecoder(rLatest.Body).Decode(&latest)
	_ = rLatest.Body.Close()
	if rLatest.StatusCode != http.StatusOK || latest.Version != "0.9.1" || latest.Tag != "v0.9.1" {
		t.Fatalf("unexpected latest.json: code=%d body=%+v", rLatest.StatusCode, latest)
	}

	// 2. /dl/{tag}/{filename} caches from mock upstream (MISS then HIT)
	r1, err := http.Get(ts.URL + "/dl/v0.9.1/neo-agent-os-0.9.1-linux-x64.tar.gz")
	if err != nil {
		t.Fatalf("first dl err: %v", err)
	}
	b1, _ := io.ReadAll(r1.Body)
	_ = r1.Body.Close()
	if r1.StatusCode != http.StatusOK || !bytes.Equal(b1, fakeTar) || r1.Header.Get("X-Neo-Cache") != "MISS" {
		t.Fatalf("first dl unexpected: code=%d cache=%q len=%d", r1.StatusCode, r1.Header.Get("X-Neo-Cache"), len(b1))
	}

	r2, err := http.Get(ts.URL + "/dl/v0.9.1/neo-agent-os-0.9.1-linux-x64.tar.gz")
	if err != nil {
		t.Fatalf("second dl err: %v", err)
	}
	b2, _ := io.ReadAll(r2.Body)
	_ = r2.Body.Close()
	if r2.StatusCode != http.StatusOK || !bytes.Equal(b2, fakeTar) || r2.Header.Get("X-Neo-Cache") != "HIT" {
		t.Fatalf("second dl unexpected: code=%d cache=%q", r2.StatusCode, r2.Header.Get("X-Neo-Cache"))
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("expected 1 upstream fetch, got %d", upstreamHits.Load())
	}

	// 3. Allowlist / path traversal rejection directly against Handler() (ensuring NO 301 redirect!)
	for _, badPath := range []string{
		"/dl/v0.9.1/../../.env",
		"/dl/v0.9.1/..%2F.env",
		"/dl/v0.9.1/.env",
		"/dl/v0.9.1/arbitrary-binary.bin",
		"/dl/badtag/SHA256SUMS.txt",
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "http://neo.1inch.cn"+badPath, nil)
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden && rec.Code != http.StatusBadRequest {
			t.Fatalf("bad path %q: got %d, want 400 or 403", badPath, rec.Code)
		}
	}

	// 4. GET /install.sh with configured PublicURL + sh -n syntax check
	rSh, err := http.Get(ts.URL + "/install.sh")
	if err != nil {
		t.Fatalf("get install.sh: %v", err)
	}
	shBody, _ := io.ReadAll(rSh.Body)
	_ = rSh.Body.Close()
	if rSh.StatusCode != http.StatusOK {
		t.Fatalf("install.sh status=%d", rSh.StatusCode)
	}
	if ct := rSh.Header.Get("Content-Type"); ct != "text/x-shellscript; charset=utf-8" {
		t.Fatalf("install.sh content-type=%q", ct)
	}
	if !strings.Contains(string(shBody), `RELAY_URL="https://neo.1inch.cn:18443"`) {
		t.Fatalf("install.sh missing PublicURL substitution")
	}
	shFile := filepath.Join(t.TempDir(), "install.sh")
	if err := os.WriteFile(shFile, shBody, 0o644); err != nil {
		t.Fatalf("write temp install.sh: %v", err)
	}
	if out, err := exec.Command("sh", "-n", shFile).CombinedOutput(); err != nil {
		t.Fatalf("rendered install.sh failed sh -n: %v\n%s", err, string(out))
	}

	// 5. GET /install.ps1 with configured PublicURL
	rPs1, err := http.Get(ts.URL + "/install.ps1")
	if err != nil {
		t.Fatalf("get install.ps1: %v", err)
	}
	ps1Body, _ := io.ReadAll(rPs1.Body)
	_ = rPs1.Body.Close()
	if rPs1.StatusCode != http.StatusOK {
		t.Fatalf("install.ps1 status=%d", rPs1.StatusCode)
	}
	if ct := rPs1.Header.Get("Content-Type"); ct != "text/plain; charset=utf-8" {
		t.Fatalf("install.ps1 content-type=%q", ct)
	}
	if !strings.Contains(string(ps1Body), "function Install-NeoAgent") ||
		!strings.Contains(string(ps1Body), `[string]$RelayUrl = "https://neo.1inch.cn:18443"`) {
		t.Fatalf("install.ps1 missing function or PublicURL substitution")
	}

	// 6. Dynamic PublicURL fallback from r.Host + X-Forwarded-Proto when cfg.PublicURL == ""
	srvDyn := server.New(server.Config{
		KeyRing: auth.KeyRing{RootSecret: []byte("unit-test-secret-32-bytes-minimum!!")},
	}, h)
	recDyn := httptest.NewRecorder()
	reqDyn := httptest.NewRequest(http.MethodGet, "http://relay.example.org:8443/install.sh", nil)
	reqDyn.Header.Set("X-Forwarded-Proto", "https")
	srvDyn.Handler().ServeHTTP(recDyn, reqDyn)
	if !strings.Contains(recDyn.Body.String(), `RELAY_URL="https://relay.example.org:8443"`) {
		t.Fatalf("dynamic PublicURL fallback failed: %s", recDyn.Body.String()[:200])
	}
}

func TestKeyRingHotReloadPreservesWebSockets(t *testing.T) {
	rootSecret := []byte("root-secret-32-bytes-minimum-test!!")
	gammaSecret := []byte("gamma-cluster-independent-secret-32!")

	h := hub.New(10<<20, 1<<20)
	srv := server.New(server.Config{
		KeyRing:       auth.KeyRing{RootSecret: rootSecret},
		MaxFrameBytes: 1 << 20,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokAlpha1, _ := auth.MintToken(rootSecret, "cluster-alpha", "master-a", "master", time.Hour, time.Now())
	tokAlpha2, _ := auth.MintToken(rootSecret, "cluster-alpha", "agent-a", "os", time.Hour, time.Now())
	tokGamma, _ := auth.MintTokenWithKeyRing(auth.KeyRing{
		ClusterSecrets: map[string][]byte{"cluster-gamma": gammaSecret},
	}, "cluster-gamma", "master-g", "master", time.Hour, time.Now())

	// Open active relay WebSockets for cluster-alpha before reload
	relA1, _, err := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokAlpha1}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relA1: %v", err)
	}
	defer relA1.Close()
	relA2, _, err := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokAlpha2}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relA2: %v", err)
	}
	defer relA2.Close()
	waitRelayOnline(t, h, "cluster-alpha", "master-a", "agent-a")

	// Before reload: cluster-gamma token signed with independent secret is rejected (401)
	reqBefore, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/whoami", nil)
	reqBefore.Header.Set("Authorization", "Bearer "+tokGamma)
	rBefore, err := http.DefaultClient.Do(reqBefore)
	if err != nil {
		t.Fatalf("whoami before reload: %v", err)
	}
	_ = rBefore.Body.Close()
	if rBefore.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 before keyring reload, got %d", rBefore.StatusCode)
	}

	// Hot-reload KeyRing to add cluster-gamma's independent secret
	srv.UpdateKeyRing(auth.KeyRing{
		RootSecret: rootSecret,
		ClusterSecrets: map[string][]byte{
			"cluster-gamma": gammaSecret,
		},
	})

	// After reload: cluster-gamma token succeeds immediately
	reqAfter, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/whoami", nil)
	reqAfter.Header.Set("Authorization", "Bearer "+tokGamma)
	rAfter, err := http.DefaultClient.Do(reqAfter)
	if err != nil {
		t.Fatalf("whoami after reload: %v", err)
	}
	_ = rAfter.Body.Close()
	if rAfter.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after keyring reload, got %d", rAfter.StatusCode)
	}

	// Existing cluster-alpha WebSocket remains open and functional without interruption
	if err := relA1.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "master-a",
		DstID:   "agent-a",
		Payload: []byte("still-alive-after-sighup"),
	})); err != nil {
		t.Fatalf("write after reload: %v", err)
	}
	_, rawGot, err := relA2.ReadMessage()
	if err != nil {
		t.Fatalf("read after reload: %v", err)
	}
	gotFrame, err := hub.DecodeRelayFrame(rawGot)
	if err != nil || string(gotFrame.Payload) != "still-alive-after-sighup" {
		t.Fatalf("unexpected payload after reload: %+v err=%v", gotFrame, err)
	}
}

func TestBootstrapAndPeersObservedIP(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.New(10<<20, 1<<20)
	srv := server.New(server.Config{
		KeyRing:       auth.KeyRing{RootSecret: secret},
		MaxFrameBytes: 1 << 20,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokMaster, _ := auth.MintToken(secret, "geo-cluster", "master-1", "master", time.Hour, time.Now())
	tokAgent, _ := auth.MintToken(secret, "geo-cluster", "os-shenzhen-1", "os", time.Hour, time.Now())

	// Bootstrap reflects X-Forwarded-For as observed_ip
	reqBoot, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/bootstrap", nil)
	reqBoot.Header.Set("Authorization", "Bearer "+tokAgent)
	reqBoot.Header.Set("X-Forwarded-For", "113.87.160.22, 10.0.0.1")
	rBoot, err := http.DefaultClient.Do(reqBoot)
	if err != nil {
		t.Fatalf("bootstrap err: %v", err)
	}
	defer rBoot.Body.Close()
	var boot map[string]any
	if err := json.NewDecoder(rBoot.Body).Decode(&boot); err != nil {
		t.Fatalf("decode boot err: %v", err)
	}
	if boot["observed_ip"] != "113.87.160.22" {
		t.Fatalf("expected bootstrap observed_ip 113.87.160.22, got %v", boot["observed_ip"])
	}

	// Agent connects to /v1/relay with X-Forwarded-For -> /v1/peers exposes observed_ip
	hdrAgent := http.Header{
		"Authorization":   []string{"Bearer " + tokAgent},
		"X-Forwarded-For": []string{"113.87.160.22"},
	}
	relAgent, _, err := ws.Dial(wsBase+"/v1/relay", hdrAgent, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relay agent: %v", err)
	}
	defer relAgent.Close()

	// Also verify signal addr field populates reflexive_udp when reflexive_udp is absent
	sigAgent, _, err := ws.Dial(wsBase+"/v1/signal", hdrAgent, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial signal agent: %v", err)
	}
	defer sigAgent.Close()
	_, _, _ = sigAgent.ReadMessage()
	regMsg, _ := json.Marshal(hub.SignalMsg{
		Type: "register",
		Addr: "113.87.160.22:54321",
	})
	if err := sigAgent.WriteText(regMsg); err != nil {
		t.Fatalf("signal register err: %v", err)
	}
	_, _, _ = sigAgent.ReadMessage()

	reqPeers, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/peers", nil)
	reqPeers.Header.Set("Authorization", "Bearer "+tokMaster)
	rPeers, err := http.DefaultClient.Do(reqPeers)
	if err != nil {
		t.Fatalf("peers err: %v", err)
	}
	defer rPeers.Body.Close()
	var peersBody struct {
		Peers []hub.PeerInfo `json:"peers"`
	}
	if err := json.NewDecoder(rPeers.Body).Decode(&peersBody); err != nil {
		t.Fatalf("decode peers err: %v", err)
	}
	found := false
	for _, p := range peersBody.Peers {
		if p.NodeID == "os-shenzhen-1" {
			found = true
			if p.ObservedIP != "113.87.160.22" {
				t.Fatalf("expected peer observed_ip 113.87.160.22, got %q", p.ObservedIP)
			}
			if p.ReflexiveUDP != "113.87.160.22:54321" {
				t.Fatalf("expected peer reflexive_udp 113.87.160.22:54321, got %q", p.ReflexiveUDP)
			}
		}
	}
	if !found {
		t.Fatalf("os-shenzhen-1 not found in /v1/peers: %+v", peersBody.Peers)
	}
}

func TestOldConnReplacementReturns4001WithoutBlockingNewConn(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.NewWithConfig(hub.Limits{
		NodeRateBPS:           100 << 20,
		NodeBurstBytes:        100 << 20,
		ClusterRateBPS:        100 << 20,
		ClusterBurstBytes:     100 << 20,
		PenaltyThresholdBytes: 500 << 20,
		SendQueueSize:         2048,
	})
	srv := server.New(server.Config{
		KeyRing: auth.KeyRing{RootSecret: secret},
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokMaster, _ := auth.MintToken(secret, "c-rep", "master-1", "master", time.Hour, time.Now())
	tokAgent, _ := auth.MintToken(secret, "c-rep", "agent-1", "os", time.Hour, time.Now())
	hdrMaster := http.Header{"Authorization": []string{"Bearer " + tokMaster}}
	hdrAgent := http.Header{"Authorization": []string{"Bearer " + tokAgent}}

	sigMaster, _, err := ws.Dial(wsBase+"/v1/signal", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sigMaster: %v", err)
	}
	defer sigMaster.Close()
	_, _, _ = sigMaster.ReadMessage() // registered

	relMaster, _, err := ws.Dial(wsBase+"/v1/relay", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relMaster: %v", err)
	}
	defer relMaster.Close()

	// 1. Clean signal & relay replacement sends Close Code 4001 to oldConn and does NOT broadcast peer_offline.
	sigOld, _, err := ws.Dial(wsBase+"/v1/signal", hdrAgent, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sigOld: %v", err)
	}
	defer sigOld.Close()
	_, _, _ = sigOld.ReadMessage() // registered

	relOld, _, err := ws.Dial(wsBase+"/v1/relay", hdrAgent, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relOld: %v", err)
	}
	defer relOld.Close()

	sigNew, _, err := ws.Dial(wsBase+"/v1/signal", hdrAgent, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sigNew: %v", err)
	}
	defer sigNew.Close()
	_ = sigNew.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := sigNew.ReadMessage(); err != nil {
		t.Fatalf("sigNew registered read err: %v", err)
	}

	relNew, _, err := ws.Dial(wsBase+"/v1/relay", hdrAgent, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relNew: %v", err)
	}
	defer relNew.Close()

	assertClose4001 := func(name string, c *ws.Conn) {
		t.Helper()
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, _, err := c.ReadMessage()
		if !errors.Is(err, ws.ErrClosed) {
			t.Fatalf("%s expected ws.ErrClosed, got %v", name, err)
		}
		var ce *ws.CloseError
		if !errors.As(err, &ce) || ce.Code != 4001 {
			t.Fatalf("%s expected close code 4001, got %v", name, err)
		}
	}
	assertClose4001("sigOld", sigOld)
	assertClose4001("relOld", relOld)

	// Confirm NO spurious peer_offline was sent to master-1 on replacement.
	_ = sigMaster.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	if _, unexpected, err := sigMaster.ReadMessage(); err == nil {
		t.Fatalf("unexpected signal message to master on relay replacement: %s", string(unexpected))
	}
	_ = sigMaster.SetReadDeadline(time.Time{})

	// 2. Stalled oldConn (client stops reading, TCP send buffer saturated) must NOT freeze newConn!
	tokStalled, _ := auth.MintToken(secret, "c-rep", "agent-stalled", "os", time.Hour, time.Now())
	hdrStalled := http.Header{"Authorization": []string{"Bearer " + tokStalled}}
	relStalled, _, err := ws.Dial(wsBase+"/v1/relay", hdrStalled, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relStalled: %v", err)
	}
	defer relStalled.Close()

	// Saturate relStalled's TCP kernel send buffer by sending 64 KiB chunks while relStalled never reads.
	chunk := bytes.Repeat([]byte("S"), 64<<10)
	for i := 0; i < 120; i++ {
		if err := relMaster.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
			Flags:   hub.FlagData,
			SrcID:   "master-1",
			DstID:   "agent-stalled",
			Payload: chunk,
		})); err != nil {
			t.Fatalf("saturate write %d: %v", i, err)
		}
	}
	// Give server writer goroutine a moment to fill TCP buffer and block in rwc.Write.
	time.Sleep(50 * time.Millisecond)

	start := time.Now()
	relFresh, _, err := ws.Dial(wsBase+"/v1/relay", hdrStalled, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relFresh: %v", err)
	}
	defer relFresh.Close()

	if err := relMaster.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "master-1",
		DstID:   "agent-stalled",
		Payload: []byte("hello-fresh"),
	})); err != nil {
		t.Fatalf("write hello-fresh: %v", err)
	}
	_ = relFresh.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, gotRaw, err := relFresh.ReadMessage()
	if err != nil {
		t.Fatalf("relFresh read err: %v", err)
	}
	gotFrame, err := hub.DecodeRelayFrame(gotRaw)
	if err != nil || string(gotFrame.Payload) != "hello-fresh" {
		t.Fatalf("unexpected relFresh frame: %+v err=%v", gotFrame, err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("newConn was delayed by stalled oldConn: elapsed=%v", elapsed)
	}
}

func TestSlowReceiverEvictionDoesNotBlockSenderOrOtherPeers(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.NewWithConfig(hub.Limits{
		NodeRateBPS:           200 << 20,
		NodeBurstBytes:        200 << 20,
		ClusterRateBPS:        200 << 20,
		ClusterBurstBytes:     200 << 20,
		PenaltyThresholdBytes: 500 << 20,
		SendQueueSize:         16,
	})
	srv := server.New(server.Config{
		KeyRing: auth.KeyRing{RootSecret: secret},
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokMaster, _ := auth.MintToken(secret, "c-slow", "master-neo", "master", time.Hour, time.Now())
	tokSlow, _ := auth.MintToken(secret, "c-slow", "slow-agent", "os", time.Hour, time.Now())
	tokFast, _ := auth.MintToken(secret, "c-slow", "fast-agent", "os", time.Hour, time.Now())

	hdrMaster := http.Header{"Authorization": []string{"Bearer " + tokMaster}}
	hdrSlow := http.Header{"Authorization": []string{"Bearer " + tokSlow}}
	hdrFast := http.Header{"Authorization": []string{"Bearer " + tokFast}}

	sigMaster, _, err := ws.Dial(wsBase+"/v1/signal", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sigMaster: %v", err)
	}
	defer sigMaster.Close()
	_, _, _ = sigMaster.ReadMessage() // registered

	relMaster, _, err := ws.Dial(wsBase+"/v1/relay", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relMaster: %v", err)
	}
	defer relMaster.Close()

	relSlow, _, err := ws.Dial(wsBase+"/v1/relay", hdrSlow, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relSlow: %v", err)
	}
	defer relSlow.Close()

	relFast, _, err := ws.Dial(wsBase+"/v1/relay", hdrFast, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relFast: %v", err)
	}
	defer relFast.Close()
	waitRelayOnline(t, h, "c-slow", "master-neo", "slow-agent", "fast-agent")

	// Continuously read from relMaster looking for FlagErrOffline for slow-agent.
	offlineCh := make(chan hub.RelayFrame, 1)
	go func() {
		for {
			_, raw, err := relMaster.ReadMessage()
			if err != nil {
				return
			}
			f, err := hub.DecodeRelayFrame(raw)
			if err == nil && f.Flags == hub.FlagErrOffline {
				select {
				case offlineCh <- f:
				default:
				}
				return
			}
		}
	}()

	// Blast 64 KiB frames to slow-agent (which never reads) until slow-agent's TCP buffer + 16-slot queue overflows.
	chunk := bytes.Repeat([]byte("Z"), 64<<10)
	evicted := false
	for i := 0; i < 400 && !evicted; i++ {
		if err := relMaster.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
			Flags:   hub.FlagData,
			SrcID:   "master-neo",
			DstID:   "slow-agent",
			Payload: chunk,
		})); err != nil {
			t.Fatalf("master write %d: %v", i, err)
		}
		select {
		case f := <-offlineCh:
			if string(f.Payload) != "slow-agent" {
				t.Fatalf("expected FlagErrOffline payload 'slow-agent', got %q", string(f.Payload))
			}
			evicted = true
		default:
		}
	}
	if !evicted {
		select {
		case f := <-offlineCh:
			if string(f.Payload) != "slow-agent" {
				t.Fatalf("expected FlagErrOffline payload 'slow-agent', got %q", string(f.Payload))
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("slow-agent was not evicted with FlagErrOffline")
		}
	}

	// Sender and healthy fast-agent must remain completely unblocked!
	sendStart := time.Now()
	if err := relMaster.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "master-neo",
		DstID:   "fast-agent",
		Payload: []byte("fast-still-healthy"),
	})); err != nil {
		t.Fatalf("write to fast-agent: %v", err)
	}
	_ = relFast.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, fastRaw, err := relFast.ReadMessage()
	if err != nil {
		t.Fatalf("fast-agent read err: %v", err)
	}
	fastFrame, err := hub.DecodeRelayFrame(fastRaw)
	if err != nil || string(fastFrame.Payload) != "fast-still-healthy" {
		t.Fatalf("unexpected fast-agent frame: %+v err=%v", fastFrame, err)
	}
	if elapsed := time.Since(sendStart); elapsed > 500*time.Millisecond {
		t.Fatalf("healthy peer delivery was delayed: %v", elapsed)
	}

	// Master signal must receive peer_offline notification for evicted slow-agent.
	_ = sigMaster.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, sigRaw, err := sigMaster.ReadMessage()
	if err != nil {
		t.Fatalf("read peer_offline after slow eviction: %v", err)
	}
	var sigMsg hub.SignalMsg
	if err := json.Unmarshal(sigRaw, &sigMsg); err != nil || sigMsg.Type != "peer_offline" || sigMsg.NodeID != "slow-agent" {
		t.Fatalf("expected peer_offline for slow-agent, got: %s", string(sigRaw))
	}
}

func TestRelayFlagPongNoErrOfflineAndUpdatesLastSeen(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	var clockMu sync.Mutex
	fakeNow := time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return fakeNow
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		fakeNow = fakeNow.Add(d)
		clockMu.Unlock()
	}

	h := hub.New(10<<20, 2<<20)
	h.SetClock(getNow)
	srv := server.New(server.Config{
		KeyRing: auth.KeyRing{RootSecret: secret},
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokA, _ := auth.MintToken(secret, "c-pong", "agent-a", "os", time.Hour, time.Now())
	tokB, _ := auth.MintToken(secret, "c-pong", "agent-b", "os", time.Hour, time.Now())
	hdrA := http.Header{"Authorization": []string{"Bearer " + tokA}}
	hdrB := http.Header{"Authorization": []string{"Bearer " + tokB}}

	relA, _, err := ws.Dial(wsBase+"/v1/relay", hdrA, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relA: %v", err)
	}
	defer relA.Close()
	relB, _, err := ws.Dial(wsBase+"/v1/relay", hdrB, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relB: %v", err)
	}
	defer relB.Close()
	waitRelayOnline(t, h, "c-pong", "agent-a", "agent-b")

	getLastSeen := func(nodeID string) int64 {
		t.Helper()
		for _, p := range h.ListPeers("c-pong") {
			if p.NodeID == nodeID {
				return p.LastSeen
			}
		}
		t.Fatalf("peer %s not found", nodeID)
		return 0
	}

	t0 := getNow().UnixMilli()
	if got := getLastSeen("agent-a"); got != t0 {
		t.Fatalf("initial lastSeen=%d, want %d", got, t0)
	}

	// Send FlagPong -> must NOT bounce FlagErrOffline and MUST update LastSeen.
	advance(10 * time.Second)
	t1 := getNow().UnixMilli()
	if err := relA.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags: hub.FlagPong,
		SrcID: "agent-a",
		DstID: "neo-relay",
	})); err != nil {
		t.Fatalf("write FlagPong: %v", err)
	}

	// Immediately follow with FlagPing -> first frame back MUST be FlagPong (NOT FlagErrOffline!).
	if err := relA.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags: hub.FlagPing,
		SrcID: "agent-a",
		DstID: "neo-relay",
	})); err != nil {
		t.Fatalf("write FlagPing: %v", err)
	}
	_ = relA.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, respRaw, err := relA.ReadMessage()
	if err != nil {
		t.Fatalf("read FlagPong resp: %v", err)
	}
	respFrame, err := hub.DecodeRelayFrame(respRaw)
	if err != nil || respFrame.Flags != hub.FlagPong {
		t.Fatalf("expected FlagPong (no FlagErrOffline from client FlagPong), got %+v err=%v", respFrame, err)
	}
	if got := getLastSeen("agent-a"); got != t1 {
		t.Fatalf("lastSeen after FlagPong/FlagPing = %d, want %d", got, t1)
	}

	// FlagData also updates LastSeen.
	advance(15 * time.Second)
	t2 := getNow().UnixMilli()
	if err := relA.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "agent-a",
		DstID:   "agent-b",
		Payload: []byte("ping-data"),
	})); err != nil {
		t.Fatalf("write FlagData: %v", err)
	}
	_ = relB.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := relB.ReadMessage(); err != nil {
		t.Fatalf("relB read: %v", err)
	}
	if got := getLastSeen("agent-a"); got != t2 {
		t.Fatalf("lastSeen after FlagData = %d, want %d", got, t2)
	}
}

func TestPeerOfflineBroadcastOnRelayDropOnly(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.New(10<<20, 2<<20)
	srv := server.New(server.Config{
		KeyRing: auth.KeyRing{RootSecret: secret},
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokMasterA, _ := auth.MintToken(secret, "cluster-a", "master-a", "master", time.Hour, time.Now())
	tokAgentA, _ := auth.MintToken(secret, "cluster-a", "agent-a", "os", time.Hour, time.Now())
	tokMasterB, _ := auth.MintToken(secret, "cluster-b", "master-b", "master", time.Hour, time.Now())

	sigMasterA, _, err := ws.Dial(wsBase+"/v1/signal", http.Header{"Authorization": []string{"Bearer " + tokMasterA}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sigMasterA: %v", err)
	}
	defer sigMasterA.Close()
	_, _, _ = sigMasterA.ReadMessage()

	sigAgentA, _, err := ws.Dial(wsBase+"/v1/signal", http.Header{"Authorization": []string{"Bearer " + tokAgentA}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sigAgentA: %v", err)
	}
	defer sigAgentA.Close()
	_, _, _ = sigAgentA.ReadMessage()

	sigMasterB, _, err := ws.Dial(wsBase+"/v1/signal", http.Header{"Authorization": []string{"Bearer " + tokMasterB}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sigMasterB: %v", err)
	}
	defer sigMasterB.Close()
	_, _, _ = sigMasterB.ReadMessage()

	relAgentA, _, err := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokAgentA}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relAgentA: %v", err)
	}

	// Drop agent-a's relay connection -> master-a in cluster-a MUST receive peer_offline immediately.
	_ = relAgentA.Close()

	_ = sigMasterA.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, raw, err := sigMasterA.ReadMessage()
	if err != nil {
		t.Fatalf("sigMasterA read peer_offline err: %v", err)
	}
	var msg map[string]any
	if err := json.Unmarshal(raw, &msg); err != nil {
		t.Fatalf("unmarshal peer_offline: %v", err)
	}
	if msg["type"] != "peer_offline" || msg["node_id"] != "agent-a" {
		t.Fatalf("unexpected peer_offline payload: %s", string(raw))
	}

	// Neither cluster-b's master nor agent-a itself should receive the broadcast.
	_ = sigMasterB.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	if _, leaked, err := sigMasterB.ReadMessage(); err == nil {
		t.Fatalf("cluster-b leaked peer_offline: %s", string(leaked))
	}
	_ = sigAgentA.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	if _, selfMsg, err := sigAgentA.ReadMessage(); err == nil {
		t.Fatalf("agent-a received its own peer_offline: %s", string(selfMsg))
	}
}

func TestErrFrameTooBigSendsClose1009(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.New(10<<20, 2<<20)
	srv := server.New(server.Config{
		KeyRing:       auth.KeyRing{RootSecret: secret},
		MaxFrameBytes: 4096,
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tok, _ := auth.MintToken(secret, "c-big", "node-1", "os", time.Hour, time.Now())
	hdr := http.Header{"Authorization": []string{"Bearer " + tok}}

	for _, endpoint := range []string{"/v1/relay", "/v1/signal"} {
		t.Run(endpoint, func(t *testing.T) {
			c, _, err := ws.Dial(wsBase+endpoint, hdr, nil, 5*time.Second)
			if err != nil {
				t.Fatalf("dial %s: %v", endpoint, err)
			}
			defer c.Close()
			if endpoint == "/v1/signal" {
				_, _, _ = c.ReadMessage() // consume registered
			}

			// Send a frame larger than MaxFrameBytes (4096).
			oversized := bytes.Repeat([]byte("X"), 5000)
			if endpoint == "/v1/signal" {
				_ = c.WriteText(oversized)
			} else {
				_ = c.WriteBinary(oversized)
			}

			_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
			_, _, err = c.ReadMessage()
			if !errors.Is(err, ws.ErrClosed) {
				t.Fatalf("%s expected ws.ErrClosed (1009), got %v", endpoint, err)
			}
			var ce *ws.CloseError
			if !errors.As(err, &ce) || ce.Code != 1009 {
				t.Fatalf("%s expected close code 1009, got %v", endpoint, err)
			}
		})
	}
}

func TestDefaultMaxFrameAllows2MiBPayload(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	// Use 100% default hub.Limits{} (8 MiB node burst, 16 MiB cluster burst)
	// and default server.Config (8 MiB MaxFrameBytes).
	h := hub.NewWithConfig(hub.Limits{})
	srv := server.New(server.Config{
		KeyRing: auth.KeyRing{RootSecret: secret},
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokA, _ := auth.MintToken(secret, "c-2m", "node-a", "master", time.Hour, time.Now())
	tokB, _ := auth.MintToken(secret, "c-2m", "node-b", "os", time.Hour, time.Now())
	relA, _, err := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokA}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relA: %v", err)
	}
	defer relA.Close()
	relB, _, err := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokB}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relB: %v", err)
	}
	defer relB.Close()
	waitRelayOnline(t, h, "c-2m", "node-a", "node-b")

	// 1. 3 MiB frame node-a -> node-b must pass with default hub.Limits{} (no FlagErrRate!).
	payload3M := bytes.Repeat([]byte("M"), 3<<20)
	if err := relA.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "node-a",
		DstID:   "node-b",
		Payload: payload3M,
	})); err != nil {
		t.Fatalf("write 3 MiB frame: %v", err)
	}

	_ = relB.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, gotRaw, err := relB.ReadMessage()
	if err != nil {
		t.Fatalf("read 3 MiB frame: %v", err)
	}
	got, err := hub.DecodeRelayFrame(gotRaw)
	if err != nil || got.Flags != hub.FlagData || len(got.Payload) != len(payload3M) || !bytes.Equal(got.Payload, payload3M) {
		t.Fatalf("3 MiB payload mismatch: flags=%x len=%d want=%d err=%v", got.Flags, len(got.Payload), len(payload3M), err)
	}

	// 2. 5.5 MiB frame node-b -> node-a must also pass within default 8 MiB node / 16 MiB cluster burst.
	payload55M := bytes.Repeat([]byte("N"), (5<<20)+(512<<10))
	if err := relB.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "node-b",
		DstID:   "node-a",
		Payload: payload55M,
	})); err != nil {
		t.Fatalf("write 5.5 MiB frame: %v", err)
	}

	_ = relA.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, gotRawA, err := relA.ReadMessage()
	if err != nil {
		t.Fatalf("read 5.5 MiB frame: %v", err)
	}
	gotA, err := hub.DecodeRelayFrame(gotRawA)
	if err != nil || gotA.Flags != hub.FlagData || len(gotA.Payload) != len(payload55M) || !bytes.Equal(gotA.Payload, payload55M) {
		t.Fatalf("5.5 MiB payload mismatch (or unexpected FlagErrRate): flags=%x len=%d want=%d err=%v", gotA.Flags, len(gotA.Payload), len(payload55M), err)
	}
	if stats := h.Stats("c-2m"); stats.RateLimitedDrops != 0 {
		t.Fatalf("expected 0 rate limited drops with default limits, got %d", stats.RateLimitedDrops)
	}
}

func TestPenaltyExemptsSmallControlFramesAndNoClusterDoublePenalize(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")

	// Part 1: Cluster-throttled drops must NOT charge node rolling bytes or trigger node penalty.
	t.Run("cluster_drop_does_not_penalize_node", func(t *testing.T) {
		var clockMu sync.Mutex
		fakeNow := time.Date(2026, 12, 31, 11, 0, 0, 0, time.UTC)
		getNow := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return fakeNow
		}
		h := hub.NewWithConfig(hub.Limits{
			NodeRateBPS:           10 << 20,
			NodeBurstBytes:        10 << 20,
			ClusterRateBPS:        1000,
			ClusterBurstBytes:     1000, // Tight cluster burst: 1st 900B passes, 2nd 900B drops
			PenaltyThresholdBytes: 1500, // Would trigger if the dropped 2nd 900B were recorded
			PenaltyBurstBytes:     1 << 20,
		})
		h.SetClock(getNow)
		srv := server.New(server.Config{KeyRing: auth.KeyRing{RootSecret: secret}}, h)
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

		tokA, _ := auth.MintToken(secret, "c-cl", "node-a", "os", time.Hour, time.Now())
		tokB, _ := auth.MintToken(secret, "c-cl", "node-b", "master", time.Hour, time.Now())
		relA, _, _ := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokA}}, nil, 5*time.Second)
		defer relA.Close()
		relB, _, _ := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokB}}, nil, 5*time.Second)
		defer relB.Close()
		waitRelayOnline(t, h, "c-cl", "node-a", "node-b")

		p900 := bytes.Repeat([]byte("C"), 850) // encoded raw ~872B <= 1000
		_ = relA.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{Flags: hub.FlagData, SrcID: "node-a", DstID: "node-b", Payload: p900}))
		_ = relB.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, _, err := relB.ReadMessage(); err != nil {
			t.Fatalf("first frame read err: %v", err)
		}
		// 2nd frame hits clusterLimiter
		_ = relA.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{Flags: hub.FlagData, SrcID: "node-a", DstID: "node-b", Payload: p900}))
		_, errRaw, err := relA.ReadMessage()
		if err != nil {
			t.Fatalf("read rate err: %v", err)
		}
		f, _ := hub.DecodeRelayFrame(errRaw)
		if f.Flags != hub.FlagErrRate {
			t.Fatalf("expected FlagErrRate, got %x", f.Flags)
		}
		stats := h.Stats("c-cl")
		if stats.PenaltyTriggers != 0 {
			t.Fatalf("cluster-throttled drop double-penalized node! PenaltyTriggers=%d", stats.PenaltyTriggers)
		}
	})

	// Part 2: Under active penalty, small control frames (<= 4096B) are exempt AND 512 KiB chunks pass with default 1 MiB penalty burst.
	t.Run("small_frames_exempt_and_512k_chunk_allowed_under_penalty", func(t *testing.T) {
		var clockMu sync.Mutex
		fakeNow := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
		getNow := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return fakeNow
		}
		advance := func(d time.Duration) {
			clockMu.Lock()
			fakeNow = fakeNow.Add(d)
			clockMu.Unlock()
		}
		h := hub.NewWithConfig(hub.Limits{
			NodeRateBPS:           10 << 20,
			NodeBurstBytes:        10 << 20,
			ClusterRateBPS:        20 << 20,
			ClusterBurstBytes:     10 << 20,
			PenaltyThresholdBytes: 16 << 10, // 16 KiB triggers penalty
			PenaltyRateBPS:        128 << 10,
			// PenaltyBurstBytes omitted -> defaults to 1 MiB (hub.DefaultPenaltyBurstBytes)
		})
		h.SetClock(getNow)
		srv := server.New(server.Config{KeyRing: auth.KeyRing{RootSecret: secret}}, h)
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

		tokH, _ := auth.MintToken(secret, "c-ex", "heavy", "os", time.Hour, time.Now())
		tokM, _ := auth.MintToken(secret, "c-ex", "master", "master", time.Hour, time.Now())
		relH, _, _ := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokH}}, nil, 5*time.Second)
		defer relH.Close()
		relM, _, _ := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokM}}, nil, 5*time.Second)
		defer relM.Close()
		waitRelayOnline(t, h, "c-ex", "heavy", "master")

		// Trigger penalty with 2 x 10 KiB frames (> 16 KiB threshold). Penalty token bucket resets to 0.
		bulk10k := bytes.Repeat([]byte("B"), 10<<10)
		for i := 0; i < 2; i++ {
			_ = relH.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{Flags: hub.FlagData, SrcID: "heavy", DstID: "master", Payload: bulk10k}))
			_ = relM.SetReadDeadline(time.Now().Add(2 * time.Second))
			if _, _, err := relM.ReadMessage(); err != nil {
				t.Fatalf("read trigger %d: %v", i, err)
			}
		}

		// Immediately at t+0 (0 penalty tokens): another 10 KiB bulk frame MUST be rate-limited.
		_ = relH.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{Flags: hub.FlagData, SrcID: "heavy", DstID: "master", Payload: bulk10k}))
		_, errRaw, err := relH.ReadMessage()
		if err != nil {
			t.Fatalf("read bulk FlagErrRate: %v", err)
		}
		if f, _ := hub.DecodeRelayFrame(errRaw); f.Flags != hub.FlagErrRate {
			t.Fatalf("expected FlagErrRate for bulk frame under penalty, got %x", f.Flags)
		}

		// Immediately at t+0 (STILL 0 penalty tokens!): small control/heartbeat frame (<= 4096B) MUST succeed!
		smallCtrl := bytes.Repeat([]byte("H"), 1024)
		_ = relH.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{Flags: hub.FlagData, SrcID: "heavy", DstID: "master", Payload: smallCtrl}))
		_ = relM.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, gotSmallRaw, err := relM.ReadMessage()
		if err != nil {
			t.Fatalf("small control frame blocked under penalty: %v", err)
		}
		if f, _ := hub.DecodeRelayFrame(gotSmallRaw); !bytes.Equal(f.Payload, smallCtrl) {
			t.Fatalf("unexpected small control frame payload len=%d", len(f.Payload))
		}

		// Advance clock 5s -> 5 * 128 KiB = 640 KiB penalty tokens (< 1 MiB DefaultPenaltyBurstBytes).
		// A 512 KiB file chunk MUST now pass (previously 100% dropped with 256 KiB burst cap).
		advance(5 * time.Second)
		chunk512k := bytes.Repeat([]byte("F"), 512<<10)
		_ = relH.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{Flags: hub.FlagData, SrcID: "heavy", DstID: "master", Payload: chunk512k}))
		_ = relM.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, got512Raw, err := relM.ReadMessage()
		if err != nil {
			t.Fatalf("512 KiB chunk dropped under penalty despite 1 MiB burst: %v", err)
		}
		if f, _ := hub.DecodeRelayFrame(got512Raw); len(f.Payload) != len(chunk512k) {
			t.Fatalf("unexpected 512 KiB chunk len=%d", len(f.Payload))
		}
	})
}

func TestHubCloseAllSends1001AndServerPingKeepsIdleConnAlive(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.NewWithConfig(hub.Limits{
		PingInterval:    50 * time.Millisecond,
		ReadIdleTimeout: 180 * time.Millisecond,
	})
	srv := server.New(server.Config{
		KeyRing: auth.KeyRing{RootSecret: secret},
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tok, _ := auth.MintToken(secret, "c-life", "node-life", "os", time.Hour, time.Now())
	hdr := http.Header{"Authorization": []string{"Bearer " + tok}}

	sig, _, err := ws.Dial(wsBase+"/v1/signal", hdr, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sig: %v", err)
	}
	defer sig.Close()
	_, _, _ = sig.ReadMessage() // registered

	rel, _, err := ws.Dial(wsBase+"/v1/relay", hdr, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial rel: %v", err)
	}
	defer rel.Close()

	// Keep reading in background on both connections so ws.Conn auto-replies OpPong to server OpPing.
	sigErrCh := make(chan error, 1)
	relErrCh := make(chan error, 1)
	relPongCh := make(chan struct{}, 1)
	go func() {
		for {
			_, _, err := sig.ReadMessage()
			if err != nil {
				sigErrCh <- err
				return
			}
		}
	}()
	go func() {
		for {
			_, raw, err := rel.ReadMessage()
			if err != nil {
				relErrCh <- err
				return
			}
			if f, decErr := hub.DecodeRelayFrame(raw); decErr == nil && f.Flags == hub.FlagPong {
				select {
				case relPongCh <- struct{}{}:
				default:
				}
			}
		}
	}()

	// Wait 320ms (> 180ms ReadIdleTimeout) without sending any application frames;
	// server's 50ms OpPing -> client OpPong must keep both connections alive!
	time.Sleep(320 * time.Millisecond)
	select {
	case err := <-sigErrCh:
		t.Fatalf("signal conn died despite server OpPing keepalive: %v", err)
	case err := <-relErrCh:
		t.Fatalf("relay conn died despite server OpPing keepalive: %v", err)
	default:
	}

	// Prove relay is still alive by sending FlagPing and getting FlagPong.
	if err := rel.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
		Flags: hub.FlagPing,
		SrcID: "node-life",
		DstID: "neo-relay",
	})); err != nil {
		t.Fatalf("write FlagPing: %v", err)
	}
	select {
	case <-relPongCh:
	case err := <-relErrCh:
		t.Fatalf("relay errored waiting for FlagPong: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for FlagPong after idle keepalive")
	}

	// Now test Hub.CloseAll(1001, "going away") closes both active connections with 1001!
	h.CloseAll(1001, "going away")

	check1001 := func(name string, ch <-chan error) {
		t.Helper()
		select {
		case err := <-ch:
			var ce *ws.CloseError
			if !errors.As(err, &ce) || ce.Code != 1001 || ce.Reason != "going away" {
				t.Fatalf("%s expected close 1001 'going away', got %v", name, err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s did not receive close 1001", name)
		}
	}
	check1001("signal", sigErrCh)
	check1001("relay", relErrCh)
}

func TestPenaltySmallFrameControlLimiterBlocks4KiBFloodBypass(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	var clockMu sync.Mutex
	fakeNow := time.Date(2026, 12, 31, 13, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return fakeNow
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		fakeNow = fakeNow.Add(d)
		clockMu.Unlock()
	}

	h := hub.NewWithConfig(hub.Limits{
		NodeRateBPS:           5 << 20, // 5 MiB/s normal rate
		NodeBurstBytes:        8 << 20,
		ClusterRateBPS:        20 << 20,
		ClusterBurstBytes:     16 << 20,
		PenaltyThresholdBytes: 16 << 10, // trigger penalty quickly
		PenaltyRateBPS:        128 << 10,
		// PenaltyControlRateBPS & PenaltyControlBurstBytes left at defaults: 32 KiB/s, 16 KiB burst.
	})
	h.SetClock(getNow)
	srv := server.New(server.Config{KeyRing: auth.KeyRing{RootSecret: secret}}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokH, _ := auth.MintToken(secret, "c-ctrl", "heavy", "os", time.Hour, time.Now())
	tokM, _ := auth.MintToken(secret, "c-ctrl", "master", "master", time.Hour, time.Now())
	relH, _, err := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokH}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial heavy: %v", err)
	}
	defer relH.Close()
	relM, _, err := ws.Dial(wsBase+"/v1/relay", http.Header{"Authorization": []string{"Bearer " + tokM}}, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial master: %v", err)
	}
	defer relM.Close()
	waitRelayOnline(t, h, "c-ctrl", "heavy", "master")

	// Trigger penalty with 2 x 10 KiB frames (> 16 KiB threshold).
	bulk10k := bytes.Repeat([]byte("B"), 10<<10)
	for i := 0; i < 2; i++ {
		if err := relH.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
			Flags:   hub.FlagData,
			SrcID:   "heavy",
			DstID:   "master",
			Payload: bulk10k,
		})); err != nil {
			t.Fatalf("trigger write %d: %v", i, err)
		}
		_ = relM.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, _, err := relM.ReadMessage(); err != nil {
			t.Fatalf("trigger read %d: %v", i, err)
		}
	}

	// 1. Steady small heartbeats (<= 4096 B) at <= 32 KiB/s MUST pass cleanly!
	// Send 1 KiB heartbeat every 100ms (= ~10 KiB/s <= 32 KiB/s) across 1s.
	hb := bytes.Repeat([]byte("H"), 1024)
	for i := 0; i < 10; i++ {
		advance(100 * time.Millisecond)
		if err := relH.WriteBinary(hub.EncodeRelayFrame(hub.RelayFrame{
			Flags:   hub.FlagData,
			SrcID:   "heavy",
			DstID:   "master",
			Payload: hb,
		})); err != nil {
			t.Fatalf("write hb %d: %v", i, err)
		}
		_ = relM.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, raw, err := relM.ReadMessage()
		if err != nil {
			t.Fatalf("read hb %d: %v", i, err)
		}
		if f, decErr := hub.DecodeRelayFrame(raw); decErr != nil || !bytes.Equal(f.Payload, hb) {
			t.Fatalf("hb %d payload mismatch: err=%v", i, decErr)
		}
	}

	// 2. Attempt 5 MiB/s flood by splitting into 4000B frames (encoded ~4021B <= 4096B) over 1 second
	// (20 ticks of 50ms, sending 10 frames per tick = 200 frames = ~800 KiB attempted in 1s).
	// Dedicated 32 KiB/s (16 KiB burst) controlLimiter MUST bound delivered bytes to <= 48 KiB + 4 KiB margin!
	chunk4k := bytes.Repeat([]byte("4"), 4000)
	frame4k := hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "heavy",
		DstID:   "master",
		Payload: chunk4k,
	})
	if len(frame4k) > hub.DefaultPenaltyExemptBytes {
		t.Fatalf("test bug: encoded 4k frame len=%d > %d", len(frame4k), hub.DefaultPenaltyExemptBytes)
	}

	var deliveredFrames atomic.Int64
	var deliveredBytes atomic.Int64
	var rateDrops atomic.Int64
	var wg sync.WaitGroup
	stopReaders := make(chan struct{})

	wg.Add(2)
	go func() {
		defer wg.Done()
		for {
			_ = relM.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
			_, raw, err := relM.ReadMessage()
			if err != nil {
				select {
				case <-stopReaders:
					return
				default:
					continue
				}
			}
			if f, decErr := hub.DecodeRelayFrame(raw); decErr == nil && f.Flags == hub.FlagData {
				deliveredFrames.Add(1)
				deliveredBytes.Add(int64(len(raw)))
			}
		}
	}()
	go func() {
		defer wg.Done()
		for {
			_ = relH.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
			_, raw, err := relH.ReadMessage()
			if err != nil {
				select {
				case <-stopReaders:
					return
				default:
					continue
				}
			}
			if f, decErr := hub.DecodeRelayFrame(raw); decErr == nil && f.Flags == hub.FlagErrRate {
				rateDrops.Add(1)
			}
		}
	}()

	const totalAttempts = 200
	for tick := 0; tick < 20; tick++ {
		advance(50 * time.Millisecond)
		for j := 0; j < 10; j++ {
			if err := relH.WriteBinary(frame4k); err != nil {
				t.Fatalf("flood write tick=%d j=%d: %v", tick, j, err)
			}
		}
		// Let server process this tick's frames at the current fakeNow before advancing.
		deadline := time.Now().Add(2 * time.Second)
		wantProcessed := int64((tick + 1) * 10)
		for deliveredFrames.Load()+rateDrops.Load() < wantProcessed {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for server to process flood tick %d (delivered=%d drops=%d)",
					tick, deliveredFrames.Load(), rateDrops.Load())
			}
			time.Sleep(2 * time.Millisecond)
		}
	}

	close(stopReaders)
	wg.Wait()

	gotBytes := deliveredBytes.Load()
	gotDrops := rateDrops.Load()
	// At 16 KiB initial burst + 1.0s * 32 KiB/s refill = 48 KiB max in 1 second.
	if gotBytes == 0 {
		t.Fatalf("expected some small control frames to pass under controlLimiter, got 0")
	}
	if gotBytes > 52<<10 {
		t.Fatalf("4 KiB flood bypassed penalty throttle! delivered %d bytes in 1s (want <= 52 KiB)", gotBytes)
	}
	if gotDrops < totalAttempts-15 {
		t.Fatalf("expected majority of 4 KiB flood frames to be rate-limited, got drops=%d/%d", gotDrops, totalAttempts)
	}
}

func TestSendQueueByteCapEvictsBeforeSlotCount(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	// Large SendQueueSize (256) with default MaxSendQueueBytes (16 MiB):
	// blasting 2 MiB frames to a non-reading receiver must trigger send_queue_overflow
	// well before 256 frames (proving byte cap bounds memory <= 16 MiB).
	h := hub.NewWithConfig(hub.Limits{
		NodeRateBPS:           500 << 20,
		NodeBurstBytes:        500 << 20,
		ClusterRateBPS:        500 << 20,
		ClusterBurstBytes:     500 << 20,
		PenaltyThresholdBytes: 1 << 30,
		SendQueueSize:         256,
		// MaxSendQueueBytes omitted -> defaults to hub.DefaultMaxSendQueueBytes (16 MiB).
	})
	srv := server.New(server.Config{
		KeyRing: auth.KeyRing{RootSecret: secret},
	}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokMaster, _ := auth.MintToken(secret, "c-qcap", "master-neo", "master", time.Hour, time.Now())
	tokSlow, _ := auth.MintToken(secret, "c-qcap", "slow-oom", "os", time.Hour, time.Now())
	hdrMaster := http.Header{"Authorization": []string{"Bearer " + tokMaster}}
	hdrSlow := http.Header{"Authorization": []string{"Bearer " + tokSlow}}

	sigMaster, _, err := ws.Dial(wsBase+"/v1/signal", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial sigMaster: %v", err)
	}
	defer sigMaster.Close()
	_, _, _ = sigMaster.ReadMessage() // registered

	relMaster, _, err := ws.Dial(wsBase+"/v1/relay", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relMaster: %v", err)
	}
	defer relMaster.Close()

	relSlow, _, err := ws.Dial(wsBase+"/v1/relay", hdrSlow, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relSlow: %v", err)
	}
	defer relSlow.Close()
	waitRelayOnline(t, h, "c-qcap", "master-neo", "slow-oom")

	offlineCh := make(chan hub.RelayFrame, 1)
	go func() {
		for {
			_, raw, err := relMaster.ReadMessage()
			if err != nil {
				return
			}
			if f, decErr := hub.DecodeRelayFrame(raw); decErr == nil && f.Flags == hub.FlagErrOffline {
				select {
				case offlineCh <- f:
				default:
				}
				return
			}
		}
	}()

	chunk2M := bytes.Repeat([]byte("Q"), 2<<20)
	frame2M := hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "master-neo",
		DstID:   "slow-oom",
		Payload: chunk2M,
	})

	sentBeforeEvict := 0
	evicted := false
	// Send up to 48 frames (well below SendQueueSize=256); 16 MiB cap + kernel socket buffer
	// must trigger eviction in far fewer than 48 frames.
	for i := 0; i < 48 && !evicted; i++ {
		if err := relMaster.WriteBinary(frame2M); err != nil {
			t.Fatalf("write 2 MiB frame %d: %v", i, err)
		}
		sentBeforeEvict++
		select {
		case f := <-offlineCh:
			if string(f.Payload) != "slow-oom" {
				t.Fatalf("unexpected FlagErrOffline payload %q", string(f.Payload))
			}
			evicted = true
		default:
		}
	}
	if !evicted {
		select {
		case f := <-offlineCh:
			if string(f.Payload) != "slow-oom" {
				t.Fatalf("unexpected FlagErrOffline payload %q", string(f.Payload))
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("slow-oom was not evicted by 16 MiB sendCh byte cap after %d x 2 MiB frames", sentBeforeEvict)
		}
	}
	if sentBeforeEvict >= 64 {
		t.Fatalf("expected eviction well below SendQueueSize=256, sent=%d", sentBeforeEvict)
	}

	// Verify peer_offline signal arrives on master.
	_ = sigMaster.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, sigRaw, err := sigMaster.ReadMessage()
	if err != nil {
		t.Fatalf("read peer_offline: %v", err)
	}
	var sm hub.SignalMsg
	if err := json.Unmarshal(sigRaw, &sm); err != nil || sm.Type != "peer_offline" || sm.NodeID != "slow-oom" {
		t.Fatalf("expected peer_offline for slow-oom, got: %s", string(sigRaw))
	}
}

func TestReplacementFenceAlwaysSendsClose4001UnderTraffic(t *testing.T) {
	secret := []byte("unit-test-secret-32-bytes-minimum!!")
	h := hub.NewWithConfig(hub.Limits{
		NodeRateBPS:           100 << 20,
		NodeBurstBytes:        100 << 20,
		ClusterRateBPS:        100 << 20,
		ClusterBurstBytes:     100 << 20,
		PenaltyThresholdBytes: 500 << 20,
	})
	srv := server.New(server.Config{KeyRing: auth.KeyRing{RootSecret: secret}}, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	tokMaster, _ := auth.MintToken(secret, "c-fence", "master", "master", time.Hour, time.Now())
	tokAgent, _ := auth.MintToken(secret, "c-fence", "agent", "os", time.Hour, time.Now())
	hdrMaster := http.Header{"Authorization": []string{"Bearer " + tokMaster}}
	hdrAgent := http.Header{"Authorization": []string{"Bearer " + tokAgent}}

	relMaster, _, err := ws.Dial(wsBase+"/v1/relay", hdrMaster, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial relMaster: %v", err)
	}
	defer relMaster.Close()

	// Drain frames received by master in background.
	go func() {
		for {
			if _, _, err := relMaster.ReadMessage(); err != nil {
				return
			}
		}
	}()

	// Run 10 back-to-back replacements while oldConn is actively sending & receiving frames
	// so both the replacement fence AND writeLoop race are exercised.
	pingFrame := hub.EncodeRelayFrame(hub.RelayFrame{
		Flags: hub.FlagPing,
		SrcID: "agent",
		DstID: "neo-relay",
	})
	dataFrame := hub.EncodeRelayFrame(hub.RelayFrame{
		Flags:   hub.FlagData,
		SrcID:   "agent",
		DstID:   "master",
		Payload: []byte("active-traffic"),
	})

	cur, _, err := ws.Dial(wsBase+"/v1/relay", hdrAgent, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial initial agent: %v", err)
	}
	waitRelayOnline(t, h, "c-fence", "master", "agent")
	for i := 0; i < 10; i++ {
		oldConn := cur
		errCh := make(chan error, 1)
		stopSend := make(chan struct{})
		go func() {
			for {
				_ = oldConn.SetReadDeadline(time.Now().Add(2 * time.Second))
				_, _, rerr := oldConn.ReadMessage()
				if rerr != nil {
					errCh <- rerr
					return
				}
			}
		}()
		go func() {
			ticker := time.NewTicker(500 * time.Microsecond)
			defer ticker.Stop()
			for {
				select {
				case <-stopSend:
					return
				case <-ticker.C:
					if werr := oldConn.WriteBinary(pingFrame); werr != nil {
						return
					}
					if werr := oldConn.WriteBinary(dataFrame); werr != nil {
						return
					}
				}
			}
		}()

		time.Sleep(15 * time.Millisecond)
		nextConn, _, err := ws.Dial(wsBase+"/v1/relay", hdrAgent, nil, 5*time.Second)
		if err != nil {
			close(stopSend)
			t.Fatalf("iter %d dial replacement: %v", i, err)
		}

		select {
		case rerr := <-errCh:
			close(stopSend)
			_ = oldConn.Close()
			var ce *ws.CloseError
			if !errors.As(rerr, &ce) || ce.Code != 4001 {
				t.Fatalf("iter %d: expected close code 4001 on replaced active conn, got %v", i, rerr)
			}
		case <-time.After(3 * time.Second):
			close(stopSend)
			_ = oldConn.Close()
			t.Fatalf("iter %d: timed out waiting for close 4001", i)
		}
		cur = nextConn
	}
	_ = cur.Close()
}
