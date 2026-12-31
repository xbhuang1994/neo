package ws

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func TestComputeAcceptKeyRFC6455Vector(t *testing.T) {
	// RFC 6455 Section 1.3 / 4.2.2 test vector
	const clientKey = "dGhlIHNhbXBsZSBub25jZQ=="
	const wantAccept = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
	if got := computeAcceptKey(clientKey); got != wantAccept {
		t.Fatalf("computeAcceptKey(%q) = %q, want %q", clientKey, got, wantAccept)
	}
}

type mockNetConn struct {
	readBuf    *bytes.Reader
	writeFn    func([]byte) (int, error)
	writeCount atomic.Int32
	closeCount atomic.Int32
}

func (m *mockNetConn) Read(p []byte) (int, error) {
	if m.readBuf == nil {
		return 0, io.EOF
	}
	return m.readBuf.Read(p)
}

func (m *mockNetConn) Write(p []byte) (int, error) {
	m.writeCount.Add(1)
	if m.writeFn != nil {
		return m.writeFn(p)
	}
	return len(p), nil
}

func (m *mockNetConn) Close() error {
	m.closeCount.Add(1)
	return nil
}

func (m *mockNetConn) LocalAddr() net.Addr              { return dummyAddr("local") }
func (m *mockNetConn) RemoteAddr() net.Addr             { return dummyAddr("remote") }
func (m *mockNetConn) SetDeadline(time.Time) error      { return nil }
func (m *mockNetConn) SetReadDeadline(time.Time) error  { return nil }
func (m *mockNetConn) SetWriteDeadline(time.Time) error { return nil }

type dummyAddr string

func (a dummyAddr) Network() string { return "tcp" }
func (a dummyAddr) String() string  { return string(a) }

func buildMaskedClientFrame(fin bool, op byte, payload []byte) []byte {
	var b bytes.Buffer
	first := op
	if fin {
		first |= 0x80
	}
	b.WriteByte(first)
	n := len(payload)
	switch {
	case n < 126:
		b.WriteByte(0x80 | byte(n))
	case n <= 65535:
		b.WriteByte(0x80 | 126)
		var ext [2]byte
		binary.BigEndian.PutUint16(ext[:], uint16(n))
		b.Write(ext[:])
	default:
		b.WriteByte(0x80 | 127)
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		b.Write(ext[:])
	}
	mask := [4]byte{0x12, 0x34, 0x56, 0x78}
	b.Write(mask[:])
	for i, v := range payload {
		b.WriteByte(v ^ mask[i%4])
	}
	return b.Bytes()
}

func TestReadIdleTimeoutRefreshedByPingAndPong(t *testing.T) {
	srvMsgCh := make(chan string, 1)
	srvErrCh := make(chan error, 1)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := Accept(w, r, 1<<20)
		if err != nil {
			srvErrCh <- err
			return
		}
		defer c.Close()
		c.SetReadIdleTimeout(180 * time.Millisecond)

		op, payload, err := c.ReadMessage()
		if err != nil {
			srvErrCh <- err
			return
		}
		if op != OpText {
			srvErrCh <- errors.New("unexpected op")
			return
		}
		srvMsgCh <- string(payload)

		// Now stay reading with no further frames; must hit idle timeout.
		_, _, err = c.ReadMessage()
		srvErrCh <- err
	}))
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	client, _, err := Dial(wsURL, nil, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial err: %v", err)
	}
	defer client.Close()

	// Send alternating OpPing and OpPong over 480ms (> 2.5x the 180ms read idle timeout).
	for i := 0; i < 4; i++ {
		time.Sleep(60 * time.Millisecond)
		if err := client.WriteControl(OpPing, []byte("ping")); err != nil {
			t.Fatalf("write ping %d: %v", i, err)
		}
		// Read the server's OpPong reply by reading a raw frame from client.
		_ = client.SetReadDeadline(time.Now().Add(time.Second))
		_, op, payload, err := client.readFrame()
		if err != nil {
			t.Fatalf("read pong %d: %v", i, err)
		}
		if op != OpPong || string(payload) != "ping" {
			t.Fatalf("expected OpPong 'ping', got op=%x payload=%q", op, string(payload))
		}
		time.Sleep(60 * time.Millisecond)
		if err := client.WriteControl(OpPong, []byte("unsolicited-pong")); err != nil {
			t.Fatalf("write pong %d: %v", i, err)
		}
	}

	// Connection must still be alive; text message must arrive cleanly.
	if err := client.WriteText([]byte("still-alive")); err != nil {
		t.Fatalf("write text: %v", err)
	}
	select {
	case got := <-srvMsgCh:
		if got != "still-alive" {
			t.Fatalf("got %q, want %q", got, "still-alive")
		}
	case err := <-srvErrCh:
		t.Fatalf("server failed before receiving text (idle timeout not refreshed by ping/pong): %v", err)
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for server text")
	}

	// Now go silent: server must eventually time out on the sliding read idle deadline.
	select {
	case err := <-srvErrCh:
		var ne net.Error
		if !errors.As(err, &ne) || !ne.Timeout() {
			t.Fatalf("expected timeout error when idle, got: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for server idle timeout")
	}
}

func TestPingPongWriteFailureClosesConnAndReturnsError(t *testing.T) {
	writeErr := errors.New("broken pipe on pong")
	pingFrame := buildMaskedClientFrame(true, OpPing, []byte("hi"))
	mc := &mockNetConn{
		readBuf: bytes.NewReader(pingFrame),
		writeFn: func(p []byte) (int, error) {
			return 0, writeErr
		},
	}
	c := &Conn{
		rwc:      mc,
		br:       bufio.NewReader(mc),
		isClient: false,
		maxFrame: DefaultMaxFrame,
	}

	_, _, err := c.ReadMessage()
	if !errors.Is(err, writeErr) {
		t.Fatalf("ReadMessage err = %v, want %v", err, writeErr)
	}
	if mc.closeCount.Load() != 1 {
		t.Fatalf("expected underlying conn closed once on OpPong write failure, got %d", mc.closeCount.Load())
	}
	if !c.closed.Load() {
		t.Fatalf("expected conn.closed == true after OpPong write failure")
	}
}

func TestWriteErrorPoisoningClosesSocketAndBlocksSubsequentWrites(t *testing.T) {
	mc := &mockNetConn{
		writeFn: func(p []byte) (int, error) {
			// Simulate partial write followed by write deadline exceeded.
			return len(p) / 2, os.ErrDeadlineExceeded
		},
	}
	c := &Conn{
		rwc:      mc,
		br:       bufio.NewReader(mc),
		isClient: false,
		maxFrame: DefaultMaxFrame,
	}

	err := c.WriteBinary([]byte("first-frame-partial-timeout"))
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("first WriteBinary err = %v, want os.ErrDeadlineExceeded", err)
	}
	if mc.closeCount.Load() != 1 {
		t.Fatalf("expected socket closed immediately on write error, closeCount=%d", mc.closeCount.Load())
	}
	if mc.writeCount.Load() != 1 {
		t.Fatalf("expected writeCount=1, got %d", mc.writeCount.Load())
	}

	// Subsequent writes must immediately fail with ErrClosed without touching the socket!
	if err := c.WriteBinary([]byte("second-frame-must-not-corrupt")); !errors.Is(err, ErrClosed) {
		t.Fatalf("second WriteBinary err = %v, want ErrClosed", err)
	}
	if err := c.WriteText([]byte("third-frame")); !errors.Is(err, ErrClosed) {
		t.Fatalf("WriteText err = %v, want ErrClosed", err)
	}
	if err := c.CloseWithCode(1000, "normal"); err != nil {
		t.Fatalf("CloseWithCode after poison err = %v, want nil", err)
	}
	if mc.writeCount.Load() != 1 {
		t.Fatalf("socket received extra writes after poisoning! writeCount=%d", mc.writeCount.Load())
	}
}

func TestCloseWithCodeNonBlockingWhenWriteMuContested(t *testing.T) {
	mc := &mockNetConn{}
	c := &Conn{
		rwc:      mc,
		br:       bufio.NewReader(mc),
		isClient: false,
		maxFrame: DefaultMaxFrame,
	}

	// Simulate a stalled writer goroutine holding writeMu.
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	start := time.Now()
	if err := c.CloseWithCode(4001, "replaced by newer connection"); err != nil {
		t.Fatalf("CloseWithCode err: %v", err)
	}
	elapsed := time.Since(start)
	if elapsed > 100*time.Millisecond {
		t.Fatalf("CloseWithCode blocked for %v while writeMu was held", elapsed)
	}
	if mc.writeCount.Load() != 0 {
		t.Fatalf("expected CloseWithCode to skip close frame when writeMu contested, writeCount=%d", mc.writeCount.Load())
	}
	if mc.closeCount.Load() != 1 {
		t.Fatalf("expected underlying socket closed immediately, closeCount=%d", mc.closeCount.Load())
	}
}

func TestCloseWithCodeEncodesCodeAndTruncatesReason(t *testing.T) {
	// Verify UTF-8 safe truncation to <= 123 bytes.
	utf8Reason := strings.Repeat("中", 60) // 180 bytes
	payload := encodeClosePayload(4001, utf8Reason)
	if len(payload) > 125 {
		t.Fatalf("encoded close payload len=%d > 125", len(payload))
	}
	if gotCode := binary.BigEndian.Uint16(payload[:2]); gotCode != 4001 {
		t.Fatalf("encoded code=%d, want 4001", gotCode)
	}
	if !utf8.Valid(payload[2:]) {
		t.Fatalf("truncated UTF-8 reason is invalid UTF-8")
	}

	longReason := strings.Repeat("r", 200)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := Accept(w, r, 1<<20)
		if err != nil {
			return
		}
		_ = c.CloseWithCode(4001, longReason)
	}))
	defer ts.Close()

	client, _, err := Dial("ws"+strings.TrimPrefix(ts.URL, "http"), nil, nil, 5*time.Second)
	if err != nil {
		t.Fatalf("dial err: %v", err)
	}
	defer client.Close()

	_, _, err = client.ReadMessage()
	if !errors.Is(err, ErrClosed) {
		t.Fatalf("expected errors.Is(err, ErrClosed), got: %v", err)
	}
	var ce *CloseError
	if !errors.As(err, &ce) {
		t.Fatalf("expected *CloseError, got %T: %v", err, err)
	}
	if ce.Code != 4001 {
		t.Fatalf("close code = %d, want 4001", ce.Code)
	}
	if len(ce.Reason) != 123 || ce.Reason != strings.Repeat("r", 123) {
		t.Fatalf("close reason len=%d, want 123", len(ce.Reason))
	}
}

func TestAcceptMultiHeaderConnectionAndClearsDeadlines(t *testing.T) {
	ts := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := Accept(w, r, DefaultMaxFrame)
		if err != nil {
			return
		}
		defer c.Close()
		op, msg, err := c.ReadMessage()
		if err != nil {
			return
		}
		_ = c.writeFrame(op, msg)
	}))
	// Configure tight HTTP server timeouts to confirm Accept clears residual deadlines after Hijack.
	ts.Config.ReadTimeout = 100 * time.Millisecond
	ts.Config.WriteTimeout = 100 * time.Millisecond
	ts.Start()
	defer ts.Close()

	addr := strings.TrimPrefix(ts.URL, "http://")
	rawConn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		t.Fatalf("dial tcp: %v", err)
	}
	defer rawConn.Close()

	const clientKey = "dGhlIHNhbXBsZSBub25jZQ=="
	// Send TWO separate Connection header lines; r.Header.Get("Connection") only sees "keep-alive".
	reqStr := "GET / HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Connection: keep-alive\r\n" +
		"Connection: Upgrade\r\n" +
		"Upgrade: websocket\r\n" +
		"Sec-WebSocket-Key: " + clientKey + "\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := rawConn.Write([]byte(reqStr)); err != nil {
		t.Fatalf("write upgrade req: %v", err)
	}
	br := bufio.NewReader(rawConn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		t.Fatalf("read upgrade resp: %v", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("status=%d, want 101 Switching Protocols", resp.StatusCode)
	}

	client := &Conn{
		rwc:      rawConn,
		br:       br,
		isClient: true,
		maxFrame: DefaultMaxFrame,
	}

	// Wait longer than the HTTP server's 100ms ReadTimeout/WriteTimeout to prove deadlines were cleared.
	time.Sleep(180 * time.Millisecond)

	if err := client.WriteText([]byte("multi-connection-ok")); err != nil {
		t.Fatalf("write text: %v", err)
	}
	_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, got, err := client.ReadMessage()
	if err != nil {
		t.Fatalf("read echoed text: %v", err)
	}
	if string(got) != "multi-connection-ok" {
		t.Fatalf("got %q, want %q", string(got), "multi-connection-ok")
	}
}

func TestReadMessageErrFrameTooBig(t *testing.T) {
	// 1. Single oversized frame
	singleOversized := buildMaskedClientFrame(true, OpBinary, bytes.Repeat([]byte("X"), 2048))
	mc1 := &mockNetConn{readBuf: bytes.NewReader(singleOversized)}
	c1 := &Conn{
		rwc:      mc1,
		br:       bufio.NewReader(mc1),
		isClient: false,
		maxFrame: 1024,
	}
	if _, _, err := c1.ReadMessage(); !errors.Is(err, ErrFrameTooBig) {
		t.Fatalf("single oversized frame err = %v, want ErrFrameTooBig", err)
	}

	// 2. Fragmented frames whose assembled total exceeds maxFrame
	var fragBuf bytes.Buffer
	fragBuf.Write(buildMaskedClientFrame(false, OpBinary, bytes.Repeat([]byte("A"), 700)))
	fragBuf.Write(buildMaskedClientFrame(true, OpContinuation, bytes.Repeat([]byte("B"), 500)))
	mc2 := &mockNetConn{readBuf: bytes.NewReader(fragBuf.Bytes())}
	c2 := &Conn{
		rwc:      mc2,
		br:       bufio.NewReader(mc2),
		isClient: false,
		maxFrame: 1024,
	}
	if _, _, err := c2.ReadMessage(); !errors.Is(err, ErrFrameTooBig) {
		t.Fatalf("fragmented oversized message err = %v, want ErrFrameTooBig", err)
	}
}

func TestControlFrameRFC6455Validation(t *testing.T) {
	// 1. Control frame > 125 bytes (126 bytes, extended 16-bit length) must return ErrProtocol.
	for _, tc := range []struct {
		name string
		fin  bool
		op   byte
		size int
	}{
		{name: "ping_126B", fin: true, op: OpPing, size: 126},
		{name: "pong_126B", fin: true, op: OpPong, size: 126},
		{name: "close_126B", fin: true, op: OpClose, size: 126},
		{name: "ping_70000B", fin: true, op: OpPing, size: 70000},
		{name: "fragmented_ping", fin: false, op: OpPing, size: 4},
		{name: "fragmented_pong", fin: false, op: OpPong, size: 4},
		{name: "fragmented_close", fin: false, op: OpClose, size: 2},
		{name: "close_1B_payload", fin: true, op: OpClose, size: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			frame := buildMaskedClientFrame(tc.fin, tc.op, bytes.Repeat([]byte("A"), tc.size))
			mc := &mockNetConn{readBuf: bytes.NewReader(frame)}
			c := &Conn{
				rwc:      mc,
				br:       bufio.NewReader(mc),
				isClient: false,
				maxFrame: DefaultMaxFrame,
			}
			if _, _, err := c.ReadMessage(); !errors.Is(err, ErrProtocol) {
				t.Fatalf("%s: ReadMessage err = %v, want ErrProtocol", tc.name, err)
			}
		})
	}

	// 2. Valid 125-byte OpClose (fin=true) must decode cleanly as CloseError.
	validClosePayload := encodeClosePayload(1000, strings.Repeat("x", 123))
	mc := &mockNetConn{readBuf: bytes.NewReader(buildMaskedClientFrame(true, OpClose, validClosePayload))}
	c := &Conn{
		rwc:      mc,
		br:       bufio.NewReader(mc),
		isClient: false,
		maxFrame: DefaultMaxFrame,
	}
	_, _, err := c.ReadMessage()
	var ce *CloseError
	if !errors.As(err, &ce) || ce.Code != 1000 || len(ce.Reason) != 123 {
		t.Fatalf("valid 125B OpClose got err=%v, want CloseError(1000, 123B)", err)
	}
}

func TestCloseErrorSanitizesCRLFAndTruncates(t *testing.T) {
	ce := &CloseError{
		Code:   1008,
		Reason: "bad\r\n2026/12/31 FAKE LOG\x1b[31m" + strings.Repeat("z", 200),
	}
	msg := ce.Error()
	if strings.ContainsAny(msg, "\r\n\x1b") {
		t.Fatalf("CloseError.Error() leaked control characters: %q", msg)
	}
	// Prefix "websocket closed (1008: " + up to 123 bytes reason + ")"
	if !strings.HasPrefix(msg, "websocket closed (1008: bad2026/12/31 FAKE LOG[31m") {
		t.Fatalf("unexpected sanitized CloseError.Error(): %q", msg)
	}
	prefix := "websocket closed (1008: "
	reasonPart := strings.TrimSuffix(strings.TrimPrefix(msg, prefix), ")")
	if len(reasonPart) > 123 {
		t.Fatalf("sanitized reason len=%d > 123", len(reasonPart))
	}
}

func TestCloseWithCodeWaitsBrieflyForHealthyWriterAndCoordinatesWithCloseNow(t *testing.T) {
	// 1. Brief writeMu contention (5ms healthy write) -> CloseWithCode(4001) still delivers close frame.
	var wroteClose atomic.Bool
	mc1 := &mockNetConn{
		writeFn: func(p []byte) (int, error) {
			if len(p) >= 4 && (p[0]&0x0F) == OpClose {
				wroteClose.Store(true)
			}
			return len(p), nil
		},
	}
	c1 := &Conn{
		rwc:      mc1,
		br:       bufio.NewReader(mc1),
		isClient: false,
		maxFrame: DefaultMaxFrame,
	}
	c1.writeMu.Lock()
	go func() {
		time.Sleep(5 * time.Millisecond)
		c1.writeMu.Unlock()
	}()
	if err := c1.CloseWithCode(4001, "replaced by newer connection"); err != nil {
		t.Fatalf("CloseWithCode err: %v", err)
	}
	if !wroteClose.Load() {
		t.Fatalf("expected CloseWithCode(4001) to write OpClose after brief writeMu release")
	}

	// 2. Concurrent CloseNow() while CloseWithCode(4001) is mid-OpClose write must not close rwc early.
	inWrite := make(chan struct{})
	releaseWrite := make(chan struct{})
	var closedDuringWrite atomic.Bool
	var mc2 *mockNetConn
	mc2 = &mockNetConn{
		writeFn: func(p []byte) (int, error) {
			close(inWrite)
			<-releaseWrite
			if mc2.closeCount.Load() != 0 {
				closedDuringWrite.Store(true)
			}
			return len(p), nil
		},
	}
	c2 := &Conn{
		rwc:      mc2,
		br:       bufio.NewReader(mc2),
		isClient: false,
		maxFrame: DefaultMaxFrame,
	}
	doneClose := make(chan struct{})
	go func() {
		defer close(doneClose)
		_ = c2.CloseWithCode(4001, "replaced by newer connection")
	}()
	<-inWrite

	doneNow := make(chan struct{})
	go func() {
		defer close(doneNow)
		_ = c2.CloseNow()
	}()
	// Give CloseNow goroutine time to reach closeMu.Lock().
	time.Sleep(10 * time.Millisecond)
	close(releaseWrite)
	<-doneClose
	<-doneNow

	if closedDuringWrite.Load() {
		t.Fatalf("CloseNow closed underlying socket while CloseWithCode was still writing OpClose")
	}
	if mc2.closeCount.Load() != 1 {
		t.Fatalf("expected closeCount=1, got %d", mc2.closeCount.Load())
	}
}
