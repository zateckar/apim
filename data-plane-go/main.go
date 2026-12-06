package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type gateway struct {
	active           atomic.Pointer[snapshot]
	bytes, inFlight  atomic.Int64
	upstreamFailures [upstreamFailureCount]atomic.Uint64
	ctrl             *control
	proxy            *httputil.ReverseProxy
	streamProxy      *httputil.ReverseProxy
}

type exchange struct {
	route    *route
	op       *operation
	upstream *url.URL
	budget   int64
	id       string
}

type exchangeKey struct{}
type proxyBuffers struct{ pool sync.Pool }

type upstreamFailure int

const (
	failedTransport upstreamFailure = iota
	failedTimeout
	failedBody
	failedEncoding
	failedValidation
	failedBuffer
	upstreamFailureCount
)

func (f upstreamFailure) Error() string {
	return [...]string{"transport", "timeout", "body", "encoding", "validation", "buffer"}[f]
}

func (p *proxyBuffers) Get() []byte {
	if v := p.pool.Get(); v != nil {
		return v.([]byte)
	}
	return make([]byte, 32<<10)
}
func (p *proxyBuffers) Put(v []byte) { p.pool.Put(v) }

func newID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func processStats() map[string]int64 {
	var usage syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &usage)
	var pages, resident int64
	if data, err := os.ReadFile("/proc/self/statm"); err == nil {
		_, _ = fmt.Sscan(string(data), &pages, &resident)
	}
	return map[string]int64{
		"cpuUserMs":   usage.Utime.Sec*1000 + usage.Utime.Usec/1000,
		"cpuSystemMs": usage.Stime.Sec*1000 + usage.Stime.Usec/1000,
		"rssBytes":    resident * int64(os.Getpagesize()),
	}
}

func immutableHeader(name string) bool {
	switch strings.ToLower(name) {
	case "connection", "content-length", "content-encoding", "content-type", "host", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "x-request-id":
		return true
	}
	return false
}

func applyHeaders(h http.Header, rules headerRules) {
	for _, k := range rules.Remove {
		h.Del(k)
	}
	for k, v := range rules.Set {
		h.Set(k, v)
	}
}

func backendTransport() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DisableCompression = true
	transport.Proxy = nil
	transport.MaxIdleConns = 512
	transport.MaxIdleConnsPerHost = 128
	transport.Protocols = new(http.Protocols)
	transport.Protocols.SetHTTP1(true)
	return transport
}

func newGateway(c *control) *gateway {
	g := &gateway{ctrl: c}
	g.proxy = &httputil.ReverseProxy{
		Transport:  routeTransport{backendTransport()},
		BufferPool: &proxyBuffers{},
		Rewrite: func(req *httputil.ProxyRequest) {
			e := req.In.Context().Value(exchangeKey{}).(*exchange)
			req.Out.URL = e.upstream
			req.Out.Host = e.upstream.Host
			req.SetXForwarded()
			applyHeaders(req.Out.Header, e.route.requestRules)
			req.Out.Header.Set("X-Request-Id", e.id)
		},
		ModifyResponse: g.modifyResponse,
		ErrorHandler: func(w http.ResponseWriter, req *http.Request, err error) {
			e := req.Context().Value(exchangeKey{}).(*exchange)
			w.Header().Set("X-Request-Id", e.id)
			status := http.StatusBadGateway
			cause := failedTransport
			var limit *http.MaxBytesError
			if errors.As(err, &limit) {
				status, cause = http.StatusRequestEntityTooLarge, failedBuffer
			} else if errors.Is(err, context.DeadlineExceeded) || errors.Is(req.Context().Err(), context.DeadlineExceeded) {
				status = http.StatusGatewayTimeout
				cause = failedTimeout
			} else {
				_ = errors.As(err, &cause)
			}
			g.upstreamFailures[cause].Add(1)
			writeError(w, e.route, status, http.StatusText(status))
		},
	}
	streamProxy := *g.proxy
	streamProxy.FlushInterval = -1
	g.streamProxy = &streamProxy
	return g
}

func writeError(w http.ResponseWriter, r *route, status int, title string) {
	w.Header().Set("Cache-Control", "no-store")
	if r != nil && r.kind == "soap" {
		w.Header().Set("Content-Type", "text/xml; charset=utf-8")
		w.WriteHeader(status)
		fault := "Client"
		if status >= 500 {
			fault = "Server"
		}
		_, _ = fmt.Fprintf(w, `<s:Envelope xmlns:s="%s"><s:Body><s:Fault><faultcode>s:%s</faultcode><faultstring>%s</faultstring></s:Fault></s:Body></s:Envelope>`, soap11, fault, title)
		return
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"status": status, "title": title})
}

func (g *gateway) poll(ctx context.Context, interval time.Duration) {
	for {
		digest := ""
		if current := g.active.Load(); current != nil {
			digest = current.doc.Digest
		}
		next, err := g.ctrl.poll(ctx, digest)
		switch {
		case errors.Is(err, errRevoked):
			g.active.Store(nil)
		case err != nil && ctx.Err() == nil:
			log.Printf("control plane poll: %v", err)
		case next != nil:
			g.active.Store(next)
			log.Printf("loaded %d routes, %d supported", len(next.doc.Routes), next.supported)
			reasons := make(map[string]int)
			for _, paths := range next.routes {
				for _, r := range paths {
					if r.reason != "" {
						reasons[r.reason]++
					}
				}
			}
			log.Printf("unsupported route groups: %v", reasons)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
		}
	}
}

func matchesMedia(value string, patterns []string) bool {
	actual := mediaType(value)
	for _, p := range patterns {
		if actual == p {
			return true
		}
		if major, suffix, ok := strings.Cut(p, "/*"); ok && strings.HasPrefix(actual, major+"/") && strings.HasSuffix(actual, suffix) {
			return true
		}
	}
	return false
}

func (g *gateway) buffered(src io.Reader, length, limit, budget int64) ([]byte, func(), error) {
	if length > limit {
		return nil, nil, errSize
	}
	charge := length
	if length < 0 {
		charge = limit
	}
	for {
		current := g.bytes.Load()
		if charge > budget-current {
			return nil, nil, errBudget
		}
		if g.bytes.CompareAndSwap(current, current+charge) {
			break
		}
	}
	release := func() { g.bytes.Add(-charge) }
	if length < 0 {
		body, err := io.ReadAll(io.LimitReader(src, limit+1))
		if int64(len(body)) > limit {
			err = errSize
		}
		if err != nil {
			release()
			return nil, nil, err
		}
		return body, release, nil
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(src, body); err != nil {
		release()
		return nil, nil, err
	}
	return body, release, nil
}

var errSize = errors.New("validation body limit exceeded")
var errBudget = errors.New("validation buffer budget exhausted")

type releasingBody struct {
	io.Reader
	done func()
}

func (b *releasingBody) Close() error {
	if b.done != nil {
		b.done()
		b.done = nil
	}
	return nil
}

func (g *gateway) modifyResponse(res *http.Response) error {
	e := res.Request.Context().Value(exchangeKey{}).(*exchange)
	res.Header.Set("X-Request-Id", e.id)
	if e.op.response != nil && res.StatusCode == http.StatusOK {
		if !matchesMedia(res.Header.Get("Content-Type"), e.route.media) {
			return failedValidation
		}
		original := res.Body
		var source io.Reader = original
		length := res.ContentLength
		switch strings.ToLower(strings.TrimSpace(res.Header.Get("Content-Encoding"))) {
		case "", "identity":
		case "gzip":
			z, err := gzip.NewReader(original)
			if err != nil {
				return failedEncoding
			}
			defer z.Close()
			source, length = z, -1
		default:
			return failedEncoding
		}
		body, release, err := g.buffered(source, length, e.route.cap, e.budget)
		if err != nil {
			switch {
			case errors.Is(err, errSize), errors.Is(err, errBudget):
				return failedBuffer
			case errors.Is(err, context.DeadlineExceeded):
				return err
			default:
				return failedBody
			}
		}
		if err := e.op.response(body); err != nil {
			release()
			return failedValidation
		}
		_ = original.Close()
		res.Body = &releasingBody{Reader: bytes.NewReader(body), done: release}
		res.ContentLength = int64(len(body))
		res.Header.Del("Content-Encoding")
		res.Header.Set("Content-Length", strconv.Itoa(len(body)))
		res.Header.Del("ETag")
		res.Header.Del("Content-MD5")
		res.Header.Del("Content-Digest")
		res.TransferEncoding = nil
		res.Trailer = nil
	}
	applyHeaders(res.Header, e.route.responseRules)
	return nil
}

func (r *route) operationFor(req *http.Request, path string) *operation {
	for i := range r.operations {
		op := &r.operations[i]
		if r.kind == "soap" {
			if req.Method == http.MethodPost && path == "/" && strings.Trim(req.Header.Get("SOAPAction"), " \"\t") == op.action {
				return op
			}
		} else if op.method == req.Method && op.template == path {
			return op
		}
	}
	return nil
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	current := g.active.Load()
	if req.URL.Path == "/healthz" || req.URL.Path == "/readyz" {
		h := map[string]any{"ok": current != nil, "routes": 0, "process": processStats(), "link": map[string]any{"runId": g.ctrl.runID}, "runId": g.ctrl.runID}
		failures := make(map[string]uint64, upstreamFailureCount)
		for i := upstreamFailure(0); i < upstreamFailureCount; i++ {
			failures[i.Error()] = g.upstreamFailures[i].Load()
		}
		h["upstreamFailures"] = failures
		if current != nil {
			h["routes"], h["supportedRoutes"], h["configDigest"] = len(current.doc.Routes), current.supported, current.doc.Digest
		}
		w.Header().Set("Content-Type", "application/json")
		if current == nil && req.URL.Path == "/readyz" {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		_ = json.NewEncoder(w).Encode(h)
		return
	}
	id := req.Header.Get("X-Request-Id")
	if id == "" || len(id) > 128 {
		id = newID()
	}
	w.Header().Set("X-Request-Id", id)
	if current == nil {
		writeError(w, nil, 503, "Gateway is not ready")
		return
	}
	if req.URL.RawPath != "" || strings.Contains(req.URL.Path, "//") || strings.Contains(req.URL.Path+"/", "/../") || strings.Contains(req.URL.Path+"/", "/./") {
		writeError(w, nil, 400, "Unsupported path encoding")
		return
	}
	count := g.inFlight.Add(1)
	defer g.inFlight.Add(-1)
	if count > current.doc.Settings.MaxConcurrentRequests {
		writeError(w, nil, 503, "Gateway request limit")
		return
	}
	host := req.Host
	if value, _, err := net.SplitHostPort(host); err == nil {
		host = value
	}
	if r := current.find(host, req.URL.Path); r != nil {
		if r.reason != "" {
			writeError(w, r, 503, "Route requires a different gateway")
			return
		}
		path := req.URL.Path
		if r.base != "/" {
			path = path[len(r.base):]
		}
		if path == "" {
			path = "/"
		}
		op := r.operationFor(req, path)
		if op == nil {
			writeError(w, r, 404, "Operation not found")
			return
		}
		if op.reason != "" {
			writeError(w, r, 503, "Operation requires a different gateway")
			return
		}
		g.forward(w, req, current, r, op, path, id)
		return
	}
	writeError(w, nil, 404, "Route not found")
}

func (g *gateway) forward(w http.ResponseWriter, req *http.Request, config *snapshot, r *route, op *operation, path, id string) {
	budget := config.doc.Settings.BlockingBufferBudgetBytes
	if req.Header.Get("Upgrade") != "" {
		writeError(w, r, 400, "Unsupported protocol upgrade")
		return
	}
	if op.request != nil {
		if !matchesMedia(req.Header.Get("Content-Type"), r.media) {
			writeError(w, r, 400, "Request content type failed validation")
			return
		}
		if enc := req.Header.Get("Content-Encoding"); enc != "" && !strings.EqualFold(enc, "identity") {
			writeError(w, r, 400, "Unsupported request content encoding")
			return
		}
		original := req.Body
		defer original.Close()
		body, release, err := g.buffered(original, req.ContentLength, r.cap, budget)
		switch {
		case errors.Is(err, errSize):
			writeError(w, r, 413, "Request body exceeds validation limit")
			return
		case errors.Is(err, errBudget):
			writeError(w, r, 503, "Gateway validation buffer limit")
			return
		case err != nil:
			writeError(w, r, 400, "Request body could not be read")
			return
		}
		defer release()
		if err := op.request(body); err != nil {
			writeError(w, r, 400, "Request body failed schema validation")
			return
		}
		req.Body = io.NopCloser(bytes.NewReader(body))
		req.ContentLength = int64(len(body))
	} else if req.Body != nil && req.Body != http.NoBody {
		if !r.stream {
			writeError(w, r, 400, "Unexpected request body")
			return
		}
		if req.ContentLength > r.cap {
			writeError(w, r, 413, "Request body exceeds route limit")
			return
		}
		req.Body = http.MaxBytesReader(w, req.Body, r.cap)
		req.Trailer = nil
	}
	target := *r.upstream
	target.Path = strings.TrimRight(target.Path, "/") + path
	target.RawPath = ""
	if target.RawQuery != "" && req.URL.RawQuery != "" {
		target.RawQuery += "&"
	}
	target.RawQuery += req.URL.RawQuery
	ctx, cancel := context.WithTimeout(req.Context(), r.timeout)
	defer cancel()
	contextWithExchange := context.WithValue(ctx, exchangeKey{}, &exchange{route: r, op: op, upstream: &target, budget: budget, id: id})
	w.Header().Del("X-Request-Id")
	proxy := g.proxy
	if r.stream {
		proxy = g.streamProxy
	}
	proxy.ServeHTTP(w, req.WithContext(contextWithExchange))
}

func main() {
	c, bind, interval, err := readSettings()
	if err != nil {
		log.Fatal(err)
	}
	g := newGateway(c)
	srv := &http.Server{Addr: bind, Handler: g, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 64 << 10}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go g.poll(ctx, interval)
	errs := make(chan error, 1)
	go func() { errs <- srv.ListenAndServe() }()
	select {
	case err := <-errs:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 250*time.Second)
		defer cancel()
		if err := srv.Shutdown(drain); err != nil {
			log.Printf("shutdown: %v", err)
		}
	}
}
