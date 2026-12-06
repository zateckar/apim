package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestBlockingProxy(t *testing.T) {
	validate, err := jsonValidator(map[string]json.RawMessage{
		"root": json.RawMessage(`{"type":["object"],"additionalProperties":{"not":{}},"required":["name"],"properties":{"name":{"type":["string"],"maxLength":5}}}`),
	}, "root", 8, 24)
	if err != nil {
		t.Fatal(err)
	}
	var upstreamCalls atomic.Int32
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		upstreamCalls.Add(1)
		body, err := io.ReadAll(req.Body)
		if err != nil || req.URL.Path != "/origin/check" || string(body) != `{"name":"ok"}` {
			t.Errorf("unexpected upstream request %s %s %v", req.URL.Path, body, err)
		}
		if req.URL.Query().Has("forbidden") {
			w.WriteHeader(403)
			_, _ = io.WriteString(w, "upstream forbidden")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "gzip")
		if req.URL.Query().Has("corrupt") {
			_, _ = io.WriteString(w, "invalid gzip header")
			return
		}
		z := gzip.NewWriter(w)
		switch {
		case req.URL.Query().Has("bad"):
			_, _ = io.WriteString(z, `{"name":[]}`)
		case req.URL.Query().Has("over"):
			_, _ = io.WriteString(z, strings.Repeat("x", 2048))
		default:
			_, _ = io.WriteString(z, `{"name":"ok"}`)
		}
		_ = z.Close()
	}))
	defer origin.Close()

	target, err := url.Parse(origin.URL + "/origin")
	if err != nil {
		t.Fatal(err)
	}
	r := &route{base: "/api", kind: "rest", upstream: target, cap: 1024, timeout: time.Second, media: []string{"application/json"},
		operations: []operation{{method: "POST", template: "/check", request: validate, response: validate}},
	}
	config := &snapshot{routes: map[string]map[string]*route{"*": {"/api": r}}, longest: 4}
	config.doc.Settings.MaxConcurrentRequests = 100
	config.doc.Settings.BlockingBufferBudgetBytes = 2048
	g := newGateway(&control{})
	g.active.Store(config)
	for _, tc := range []struct {
		path, body string
		status     int
	}{
		{"/api/check", `{"name":"ok"}`, 200},
		{"/api/check?bad=1", `{"name":"ok"}`, 502},
		{"/api/check?corrupt=1", `{"name":"ok"}`, 502},
		{"/api/check?over=1", `{"name":"ok"}`, 502},
		{"/api/check?forbidden=1", `{"name":"ok"}`, 403},
		{"/api/check", `{"name":"ok","nam\u0065":"ok"}`, 400},
		{"/api/check", strings.Repeat("x", 1025), 413},
		{"/api-other/check", `{"name":"ok"}`, 404},
	} {
		req := httptest.NewRequest("POST", tc.path, bytes.NewBufferString(tc.body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Request-Id", "qualification")
		w := httptest.NewRecorder()
		g.ServeHTTP(w, req)
		if w.Code != tc.status {
			t.Fatalf("%s returned %d, want %d, body %s", tc.path, w.Code, tc.status, w.Body)
		}
		if w.Code == 200 && (w.Body.String() != tc.body || w.Header().Get("Content-Encoding") != "") {
			t.Fatalf("unexpected normalized response %v %q", w.Header(), w.Body)
		}
		if w.Code == 403 && w.Body.String() != "upstream forbidden" {
			t.Fatalf("403 was not forwarded from the upstream: %q", w.Body)
		}
		if ids := w.Header().Values("X-Request-Id"); len(ids) != 1 || ids[0] != "qualification" {
			t.Fatalf("unexpected request identifiers %v", ids)
		}
		if g.bytes.Load() != 0 || g.inFlight.Load() != 0 {
			t.Fatal("buffer or request slot leaked")
		}
	}
	if upstreamCalls.Load() != 5 {
		t.Fatal("unexpected upstream dispatch count")
	}
	for _, cause := range []upstreamFailure{failedEncoding, failedValidation, failedBuffer} {
		if g.upstreamFailures[cause].Load() != 1 {
			t.Errorf("unexpected %s error count", cause)
		}
	}
}

func TestSOAPNamespaceAndSchema(t *testing.T) {
	const root = "{urn:example}Read"
	var xsd xsdBundle
	err := json.Unmarshal([]byte(`{"elements":{"{urn:example}Read":{"qname":"{urn:example}Read","typeRef":"#1"}},"types":{"#1":{"kind":"complex","particle":{"kind":"sequence","min":1,"max":1,"items":[{"kind":"element","min":1,"max":1,"decl":{"qname":"{urn:example}value","typeRef":"{http://www.w3.org/2001/XMLSchema}string"}}]}}}}`), &xsd)
	if err != nil {
		t.Fatal(err)
	}
	validate, err := soapValidator(&xsd, root, 4, 4)
	if err != nil {
		t.Fatal(err)
	}
	const good = `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:x="urn:example"><s:Body><x:Read><x:value>a &amp; b</x:value></x:Read></s:Body></s:Envelope>`
	if err := validate([]byte(good)); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		strings.ReplaceAll(good, "x:value", "x:invalid"),
		strings.ReplaceAll(good, "urn:example", "urn:elsewhere"),
		strings.ReplaceAll(good, "a &amp; b", "<x:extra/>"),
		strings.ReplaceAll(good, "xmlns:x=", `xmlns:x="urn:example" xmlns:x=`),
		`<!DOCTYPE s:Envelope>` + good,
		good + good,
	} {
		if err := validate([]byte(bad)); err == nil {
			t.Fatalf("accepted invalid SOAP %s", bad)
		}
	}
	large := strings.Repeat("x", 20<<10)
	for _, valid := range []string{
		strings.ReplaceAll(good, "a &amp; b", large),
		strings.ReplaceAll(good, "a &amp; b", large+"&amp;<![CDATA[<kept>]]>"+large),
		`<?xml version="1.0"?>` + strings.ReplaceAll(good, "a &amp; b", large),
		strings.ReplaceAll(good, "<x:Read>", "<x:Read>"+strings.Repeat(" ", 20<<10)),
	} {
		if err := validate([]byte(valid)); err != nil {
			t.Fatalf("rejected valid large SOAP: %v", err)
		}
	}
	for _, bad := range []string{
		strings.ReplaceAll(good, "a &amp; b", large+"\x00"),
		strings.ReplaceAll(good, "a &amp; b", large+"\x7f\x01"),
		strings.ReplaceAll(good, "a &amp; b", large+"&unknown;"),
		strings.ReplaceAll(good, "a &amp; b", large+"]]>"),
		strings.ReplaceAll(good, "<x:Read>", "<x:Read>"+large),
		strings.ReplaceAll(good, `xmlns:x="urn:example"`, `xmlns:x="urn:other>value"`),
	} {
		if err := validate([]byte(bad)); err == nil {
			t.Fatal("accepted invalid large SOAP input")
		}
	}
}

func TestJSONEscapedStringLengthAndDuplicates(t *testing.T) {
	validate, err := jsonValidator(map[string]json.RawMessage{
		"root": json.RawMessage(`{"type":["object"],"additionalProperties":{"not":{}},"required":["name"],"properties":{"name":{"type":["string"],"minLength":1,"maxLength":1}}}`),
	}, "root", 8, 24)
	if err != nil {
		t.Fatal(err)
	}
	for _, good := range []string{`{"name":"a"}`, `{"nam\u0065":"\ud83d\ude00"}`, `{"name":"🙂"}`, `{"name":"\t"}`} {
		if err := validate([]byte(good)); err != nil {
			t.Errorf("%s: %v", good, err)
		}
	}
	for _, bad := range []string{`{"name":"a","nam\u0065":"a"}`, `{"name":"\ud83d"}`, `{"name":"aa"}`, `{"name":""}`, `{"name":"a"}null`} {
		if err := validate([]byte(bad)); err == nil {
			t.Errorf("accepted invalid JSON %s", bad)
		}
	}
}

func TestExactHostRouteWins(t *testing.T) {
	exact := &route{base: "/api"}
	wildcard := &route{base: "/api/private"}
	config := snapshot{routes: map[string]map[string]*route{
		"api.example": {exact.base: exact},
		"*":           {wildcard.base: wildcard},
	}, longest: len(wildcard.base)}
	if config.find("API.example", "/api/private/route") != exact ||
		config.find("other.example", "/api/private/route") != wildcard ||
		config.find("other.example", "/api/privateer") != nil {
		t.Fatal("route precedence or segment boundary differs from the v6 contract")
	}
}
