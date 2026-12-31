package ws

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	OpContinuation = 0x0
	OpText         = 0x1
	OpBinary       = 0x2
	OpClose        = 0x8
	OpPing         = 0x9
	OpPong         = 0xA

	DefaultMaxFrame = 8 << 20

	defaultWriteTimeout   = 15 * time.Second
	closeWriteTimeout     = 1 * time.Second
	closeWriteMuWait      = 20 * time.Millisecond
	handshakeWriteTimeout = 10 * time.Second

	wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
)

var (
	ErrClosed      = errors.New("websocket closed")
	ErrFrameTooBig = errors.New("websocket frame exceeds max size")
	ErrProtocol    = errors.New("websocket protocol error")
)

// CloseError represents an RFC 6455 close frame carrying a status code and optional reason.
// It wraps ErrClosed so errors.Is(err, ErrClosed) remains true.
type CloseError struct {
	Code   uint16
	Reason string
}

func (e *CloseError) Error() string {
	if e.Code == 0 {
		return ErrClosed.Error()
	}
	reason := sanitizeCloseReason(e.Reason)
	if reason == "" {
		return fmt.Sprintf("websocket closed (%d)", e.Code)
	}
	return fmt.Sprintf("websocket closed (%d: %s)", e.Code, reason)
}

func sanitizeCloseReason(s string) string {
	s = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
	if len(s) > 123 {
		n := 123
		for n > 0 && !utf8.RuneStart(s[n]) {
			n--
		}
		s = s[:n]
	}
	return s
}

func (e *CloseError) Unwrap() error {
	return ErrClosed
}

type Conn struct {
	rwc             net.Conn
	br              *bufio.Reader
	isClient        bool
	maxFrame        int
	writeTimeout    time.Duration
	closeTimeout    time.Duration
	writeMu         sync.Mutex
	closeMu         sync.Mutex
	closed          atomic.Bool
	writePoisoned   atomic.Bool
	closeOnce       sync.Once
	closeErr        error
	readIdleTimeout atomic.Int64
}

// Accept upgrades an incoming HTTP request to RFC 6455 WebSocket.
func Accept(w http.ResponseWriter, r *http.Request, maxFrame int) (*Conn, error) {
	if !headerValuesContainToken(r.Header.Values("Connection"), "upgrade") ||
		!strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		http.Error(w, "upgrade required", http.StatusUpgradeRequired)
		return nil, ErrProtocol
	}
	if strings.TrimSpace(r.Header.Get("Sec-WebSocket-Version")) != "13" {
		http.Error(w, "unsupported websocket version", http.StatusBadRequest)
		return nil, ErrProtocol
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, ErrProtocol
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return nil, ErrProtocol
	}
	netConn, bufRW, err := hj.Hijack()
	if err != nil {
		return nil, err
	}
	// Clear any residual HTTP server deadlines immediately after Hijack, then bound the 101 write.
	_ = netConn.SetDeadline(time.Time{})
	_ = netConn.SetWriteDeadline(time.Now().Add(handshakeWriteTimeout))

	acceptKey := computeAcceptKey(key)
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + acceptKey + "\r\n\r\n"
	if _, err := netConn.Write([]byte(resp)); err != nil {
		_ = netConn.Close()
		return nil, err
	}
	_ = netConn.SetDeadline(time.Time{})
	if maxFrame <= 0 {
		maxFrame = DefaultMaxFrame
	}
	return &Conn{
		rwc:      netConn,
		br:       bufRW.Reader,
		isClient: false,
		maxFrame: maxFrame,
	}, nil
}

// Dial connects a minimal RFC 6455 WebSocket client (used in tests & smoke tool).
func Dial(rawURL string, headers http.Header, tlsCfg *tls.Config, timeout time.Duration) (*Conn, *http.Response, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, nil, err
	}
	host := u.Host
	var dialAddr string
	var useTLS bool
	switch strings.ToLower(u.Scheme) {
	case "ws", "http":
		if !strings.Contains(host, ":") {
			host += ":80"
		}
		dialAddr = host
	case "wss", "https":
		useTLS = true
		if !strings.Contains(host, ":") {
			host += ":443"
		}
		dialAddr = host
	default:
		return nil, nil, fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	dialer := &net.Dialer{Timeout: timeout}
	var conn net.Conn
	if useTLS {
		cfg := tlsCfg
		if cfg == nil {
			cfg = &tls.Config{}
		} else {
			cfg = cfg.Clone()
		}
		if cfg.ServerName == "" {
			hostname, _, _ := net.SplitHostPort(dialAddr)
			cfg.ServerName = hostname
		}
		conn, err = tls.DialWithDialer(dialer, "tcp", dialAddr, cfg)
	} else {
		conn, err = dialer.Dial("tcp", dialAddr)
	}
	if err != nil {
		return nil, nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(timeout))

	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	wsKey := base64.StdEncoding.EncodeToString(nonce)
	path := u.RequestURI()
	if path == "" {
		path = "/"
	}

	var reqBuf strings.Builder
	reqBuf.WriteString("GET " + path + " HTTP/1.1\r\n")
	reqBuf.WriteString("Host: " + u.Host + "\r\n")
	reqBuf.WriteString("Upgrade: websocket\r\n")
	reqBuf.WriteString("Connection: Upgrade\r\n")
	reqBuf.WriteString("Sec-WebSocket-Key: " + wsKey + "\r\n")
	reqBuf.WriteString("Sec-WebSocket-Version: 13\r\n")
	for k, vals := range headers {
		for _, v := range vals {
			reqBuf.WriteString(k + ": " + v + "\r\n")
		}
	}
	reqBuf.WriteString("\r\n")
	if _, err := conn.Write([]byte(reqBuf.String())); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}

	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = conn.Close()
		return nil, resp, fmt.Errorf("unexpected HTTP status: %s", resp.Status)
	}
	if strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")) != computeAcceptKey(wsKey) {
		_ = conn.Close()
		return nil, resp, ErrProtocol
	}
	_ = conn.SetDeadline(time.Time{})
	return &Conn{
		rwc:      conn,
		br:       br,
		isClient: true,
		maxFrame: DefaultMaxFrame,
	}, resp, nil
}

func (c *Conn) SetReadDeadline(t time.Time) error {
	return c.rwc.SetReadDeadline(t)
}

func (c *Conn) SetWriteDeadline(t time.Time) error {
	return c.rwc.SetWriteDeadline(t)
}

// SetReadIdleTimeout configures a sliding read idle timeout refreshed on every incoming frame,
// including control frames (OpPing/OpPong) handled internally by ReadMessage.
func (c *Conn) SetReadIdleTimeout(d time.Duration) {
	c.readIdleTimeout.Store(int64(d))
	if d > 0 {
		_ = c.rwc.SetReadDeadline(time.Now().Add(d))
	} else {
		_ = c.rwc.SetReadDeadline(time.Time{})
	}
}

func (c *Conn) refreshReadDeadline() {
	if d := time.Duration(c.readIdleTimeout.Load()); d > 0 {
		_ = c.rwc.SetReadDeadline(time.Now().Add(d))
	}
}

func (c *Conn) closeUnderlying() error {
	c.closeOnce.Do(func() {
		c.closeErr = c.rwc.Close()
	})
	return c.closeErr
}

func (c *Conn) Close() error {
	return c.CloseWithCode(0, "")
}

// CloseNow marks the connection closed and tears down the underlying net.Conn immediately
// without attempting to write a close frame or waiting on writeMu.
// It coordinates on closeMu so it never aborts an active CloseWithCode mid-OpClose write.
func (c *Conn) CloseNow() error {
	c.closed.Store(true)
	c.closeMu.Lock()
	defer c.closeMu.Unlock()
	return c.closeUnderlying()
}

// CloseWithCode sends a best-effort RFC 6455 close frame (2-byte big-endian code + reason
// truncated to <= 123 bytes) with a short bounded write deadline, then closes the socket.
// When code != 0 and writeMu is briefly held by a healthy writer, it waits up to closeWriteMuWait
// for the in-flight frame to finish so close codes (4001/1001/1009) are not dropped.
// If writeMu remains contested by a stalled writer, it skips the close frame and closes the socket
// immediately (which also unblocks the stalled writer).
func (c *Conn) CloseWithCode(code uint16, reason string) error {
	c.closeMu.Lock()
	defer c.closeMu.Unlock()
	if !c.closed.CompareAndSwap(false, true) {
		return c.closeUnderlying()
	}
	var wait time.Duration
	if code != 0 {
		wait = closeWriteMuWait
	}
	if c.tryLockWrite(wait) {
		if !c.writePoisoned.Load() {
			var payload []byte
			if code != 0 {
				payload = encodeClosePayload(code, reason)
			}
			timeout := c.closeTimeout
			if timeout <= 0 {
				timeout = closeWriteTimeout
			}
			_ = c.writeFrameLocked(OpClose, payload, timeout)
		}
		c.writeMu.Unlock()
	}
	return c.closeUnderlying()
}

func (c *Conn) tryLockWrite(wait time.Duration) bool {
	if c.writeMu.TryLock() {
		return true
	}
	if wait <= 0 {
		return false
	}
	deadline := time.Now().Add(wait)
	for !c.writePoisoned.Load() {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(time.Millisecond)
		if c.writeMu.TryLock() {
			return true
		}
	}
	return false
}

func encodeClosePayload(code uint16, reason string) []byte {
	r := []byte(reason)
	if len(r) > 123 {
		n := 123
		for n > 0 && !utf8.RuneStart(r[n]) {
			n--
		}
		r = r[:n]
	}
	payload := make([]byte, 2+len(r))
	binary.BigEndian.PutUint16(payload[:2], code)
	copy(payload[2:], r)
	return payload
}

func (c *Conn) ReadMessage() (byte, []byte, error) {
	var msgOp byte
	var assembled []byte
	for {
		c.refreshReadDeadline()
		fin, op, payload, err := c.readFrame()
		if err != nil {
			return 0, nil, err
		}
		c.refreshReadDeadline()
		switch op {
		case OpPing:
			if err := c.WriteControl(OpPong, payload); err != nil {
				if !errors.Is(err, ErrClosed) {
					_ = c.CloseNow()
				}
				return 0, nil, err
			}
			continue
		case OpPong:
			continue
		case OpClose:
			if len(payload) == 1 {
				return 0, nil, ErrProtocol
			}
			if len(payload) >= 2 {
				return 0, nil, &CloseError{
					Code:   binary.BigEndian.Uint16(payload[:2]),
					Reason: string(payload[2:]),
				}
			}
			return 0, nil, ErrClosed
		case OpText, OpBinary:
			if msgOp != 0 {
				return 0, nil, ErrProtocol
			}
			msgOp = op
			assembled = payload
		case OpContinuation:
			if msgOp == 0 {
				return 0, nil, ErrProtocol
			}
			if len(assembled)+len(payload) > c.maxFrame {
				return 0, nil, ErrFrameTooBig
			}
			assembled = append(assembled, payload...)
		default:
			return 0, nil, ErrProtocol
		}
		if fin {
			return msgOp, assembled, nil
		}
	}
}

func (c *Conn) WriteText(data []byte) error {
	return c.writeFrame(OpText, data)
}

func (c *Conn) WriteBinary(data []byte) error {
	return c.writeFrame(OpBinary, data)
}

func (c *Conn) WriteControl(op byte, payload []byte) error {
	if len(payload) > 125 {
		payload = payload[:125]
	}
	return c.writeFrame(op, payload)
}

func (c *Conn) readFrame() (bool, byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		return false, 0, nil, err
	}
	fin := (hdr[0] & 0x80) != 0
	op := hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	length := uint64(hdr[1] & 0x7F)

	// RFC 6455 §5.5: control frames MUST NOT be fragmented and MUST have payload length <= 125.
	if op >= 0x8 {
		if !fin || length > 125 {
			return false, 0, nil, ErrProtocol
		}
	}

	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	if length > uint64(c.maxFrame) {
		return false, 0, nil, ErrFrameTooBig
	}
	if !c.isClient && !masked {
		return false, 0, nil, ErrProtocol
	}
	var maskKey [4]byte
	if masked {
		if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
			return false, 0, nil, err
		}
	}
	payload := make([]byte, int(length))
	if length > 0 {
		if _, err := io.ReadFull(c.br, payload); err != nil {
			return false, 0, nil, err
		}
		if masked {
			for i := range payload {
				payload[i] ^= maskKey[i%4]
			}
		}
	}
	return fin, op, payload, nil
}

func (c *Conn) writeFrame(op byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed.Load() || c.writePoisoned.Load() {
		return ErrClosed
	}
	timeout := c.writeTimeout
	if timeout <= 0 {
		timeout = defaultWriteTimeout
	}
	return c.writeFrameLocked(op, payload, timeout)
}

func (c *Conn) writeFrameLocked(op byte, payload []byte, timeout time.Duration) error {
	header := make([]byte, 0, 14)
	header = append(header, 0x80|op)
	n := len(payload)
	maskBit := byte(0)
	if c.isClient {
		maskBit = 0x80
	}
	switch {
	case n < 126:
		header = append(header, maskBit|byte(n))
	case n <= 65535:
		header = append(header, maskBit|126, byte(n>>8), byte(n))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		header = append(header, maskBit|127)
		header = append(header, ext[:]...)
	}

	var out []byte
	if c.isClient {
		var maskKey [4]byte
		_, _ = rand.Read(maskKey[:])
		header = append(header, maskKey[:]...)
		out = make([]byte, len(header)+n)
		copy(out, header)
		for i := 0; i < n; i++ {
			out[len(header)+i] = payload[i] ^ maskKey[i%4]
		}
	} else {
		out = make([]byte, len(header)+n)
		copy(out, header)
		copy(out[len(header):], payload)
	}
	if timeout <= 0 {
		timeout = defaultWriteTimeout
	}
	_ = c.rwc.SetWriteDeadline(time.Now().Add(timeout))
	_, err := c.rwc.Write(out)
	if err != nil {
		// Immediately poison writes on any write error (e.g. partial write timeout)
		// so no subsequent write can corrupt RFC 6455 framing on the same TCP stream.
		c.writePoisoned.Store(true)
		var ne net.Error
		if c.isClient && !(errors.As(err, &ne) && ne.Timeout()) {
			// On a client connection, a non-timeout write error (e.g. EPIPE/ECONNRESET)
			// often means the server already sent an OpClose frame and closed its write side.
			// Half-close writes only so a concurrent ReadMessage() can still drain OpClose.
			if cw, ok := c.rwc.(interface{ CloseWrite() error }); ok {
				_ = cw.CloseWrite()
			}
			return err
		}
		c.closed.Store(true)
		_ = c.closeUnderlying()
		return err
	}
	return nil
}

func computeAcceptKey(key string) string {
	h := sha1.New()
	_, _ = h.Write([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

func headerValuesContainToken(vals []string, target string) bool {
	for _, hdr := range vals {
		if headerContainsToken(hdr, target) {
			return true
		}
	}
	return false
}

func headerContainsToken(hdr, target string) bool {
	for _, part := range strings.Split(hdr, ",") {
		if strings.EqualFold(strings.TrimSpace(part), target) {
			return true
		}
	}
	return false
}
