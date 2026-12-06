package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

type wireConfig struct {
	ConfigVersion int
	Digest        string
	TrustAnchors  []wireAnchor
	Certificates  []wireIdentity
	Routes        []wireRoute
	Settings      struct {
		MaxBodyBytes, BlockingBufferBudgetBytes int64
		MaxConcurrentRequests                   int64
	}
	Limits struct {
		XML        struct{ MaxBytes, MaxDepth, MaxElements int64 }
		Validation struct{ MaxBodyBytes int64 }
	}
}

type wireRoute struct {
	Kind, Host, BasePath, Lifecycle, SunsetAt, LogBodiesUntil string
	ProductIDs                                                []string
	Policy                                                    map[string]json.RawMessage
	Operations                                                []struct {
		ID, Method, Template, SOAPAction, Element, SchemaState string
	}
	Artifacts []struct{ Digest, Kind string }
	Backend   struct {
		Pool          []struct{ URL string }
		ClientCertRef string
		TLS           struct{ Mode string }
	}
	SOAP *struct{ Version string }
}

type artifact struct {
	Kind       string
	Defs       map[string]json.RawMessage
	XSD        *xsdBundle
	Operations map[string]struct {
		State, InputElement, OutputElement string
		Parameters                         []json.RawMessage
		Request                            *struct {
			Required bool
			Content  map[string]string
		}
		Responses map[string]struct {
			Content map[string]string
			Headers []json.RawMessage
		}
	}
}

type validationPolicy struct {
	Request, Response string
	Body, Headers     bool
	Always            struct {
		MaxBodyBytes, MaxDepth int64
		ContentType            []string
		JSON                   struct {
			DuplicateKeys  string
			MaxArrayLength int64
		}
		XML struct{ MaxElements int64 }
	}
}

type headerRules struct {
	Set    map[string]string
	Remove []string
}

type operation struct {
	method, template, action string
	request, response        func([]byte) error
	reason                   string
}

type route struct {
	base, host, kind, soapVersion string
	upstream                      *url.URL
	requestRules, responseRules   headerRules
	operations                    []operation
	timeout                       time.Duration
	cap                           int64
	media                         []string
	stream                        bool
	secure                        *backendTLS
	reason                        string
}

type snapshot struct {
	doc       wireConfig
	routes    map[string]map[string]*route
	longest   int
	supported int
}

func (s *snapshot) find(host, path string) *route {
	exact, fallback := s.routes[strings.ToLower(host)], s.routes["*"]
	var wildcard *route
	end := len(path)
	if end > s.longest {
		end = strings.LastIndexByte(path[:s.longest+1], '/')
	}
	for end > 1 {
		prefix := path[:end]
		if r := exact[prefix]; r != nil {
			return r
		}
		if wildcard == nil {
			wildcard = fallback[prefix]
			if wildcard != nil && exact == nil {
				return wildcard
			}
		}
		end = strings.LastIndexByte(path[:end], '/')
	}
	if r := exact["/"]; r != nil {
		return r
	}
	if wildcard != nil {
		return wildcard
	}
	return fallback["/"]
}

type control struct {
	url, token, name, runID string
	started                 time.Time
	client                  *http.Client
	artifacts               map[string]*artifact
}

func (c *control) request(ctx context.Context, method, path string, body []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.url+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return c.client.Do(req)
}

var errRevoked = errors.New("instance token rejected")

func (c *control) poll(ctx context.Context, digest string) (*snapshot, error) {
	body, err := json.Marshal(map[string]any{"wireVersion": 6, "instance": map[string]any{
		"name": c.name, "runId": c.runID, "startedAt": c.started, "activeDigest": digest, "process": processStats(),
	}})
	if err != nil {
		return nil, err
	}
	res, err := c.request(ctx, http.MethodPost, "/api/gateway/poll", body)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == 401 || res.StatusCode == 403 {
		return nil, errRevoked
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("poll HTTP %d", res.StatusCode)
	}
	var envelope struct {
		Unchanged bool
		Config    *wireConfig
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 128<<20)).Decode(&envelope); err != nil {
		return nil, err
	}
	if envelope.Unchanged && digest != "" {
		return nil, nil
	}
	doc := envelope.Config
	if doc == nil || doc.ConfigVersion != 6 || doc.Digest == "" || doc.Settings.MaxBodyBytes < 1 || doc.Settings.BlockingBufferBudgetBytes < 1 || doc.Settings.MaxConcurrentRequests < 1 {
		return nil, errors.New("invalid v6 gateway document")
	}
	next := &snapshot{doc: *doc, routes: make(map[string]map[string]*route)}
	used := make(map[string]*artifact)
	secure := newTLSConfig(doc)
	for _, spec := range doc.Routes {
		r := route{base: spec.BasePath, host: spec.Host, kind: spec.Kind}
		err := r.configure(spec, *doc, func(digest, kind string) (*artifact, error) {
			if a := used[digest]; a != nil {
				return a, nil
			}
			a, err := c.getArtifact(ctx, digest, kind)
			if err != nil {
				return nil, err
			}
			used[digest] = a
			return a, nil
		})
		if errors.Is(err, errRevoked) {
			return nil, errRevoked
		}
		var unavailable *artifactUnavailable
		if errors.As(err, &unavailable) {
			return nil, unavailable
		}
		if err == nil && r.upstream.Scheme == "https" {
			r.secure, err = secure.backend(ctx, c, spec.Backend.ClientCertRef)
			if err != nil {
				return nil, err
			}
		}
		if err != nil {
			r.reason = err.Error()
		} else {
			next.supported++
		}
		host := strings.ToLower(r.host)
		if next.routes[host] == nil {
			next.routes[host] = make(map[string]*route)
		}
		if next.routes[host][r.base] != nil {
			return nil, errors.New("duplicate gateway route")
		}
		next.routes[host][r.base] = &r
		next.longest = max(next.longest, len(r.base))
	}
	c.artifacts = used
	return next, nil
}

func (r *route) configure(spec wireRoute, doc wireConfig, get func(string, string) (*artifact, error)) error {
	if (spec.Kind != "rest" && spec.Kind != "soap") || spec.SunsetAt != "" || spec.LogBodiesUntil != "" ||
		(spec.Lifecycle != "active" && spec.Lifecycle != "published" && spec.Lifecycle != "") {
		return fmt.Errorf("unsupported %s route lifecycle %s", spec.Kind, spec.Lifecycle)
	}
	if len(spec.Backend.Pool) != 1 || spec.Backend.TLS.Mode != "verify" {
		return errors.New("unsupported backend pool or TLS mode")
	}
	upstream, err := url.Parse(spec.Backend.Pool[0].URL)
	if err != nil || upstream.Host == "" || upstream.User != nil || (upstream.Scheme != "http" && upstream.Scheme != "https") {
		return errors.New("unsupported backend URL")
	}
	if upstream.Scheme != "https" && spec.Backend.ClientCertRef != "" {
		return errors.New("a client identity requires HTTPS")
	}
	r.upstream = upstream
	var policy validationPolicy
	var timeoutMs int64 = 120000
	for key, raw := range spec.Policy {
		switch key {
		case "rewrite":
			var unit map[string]bool
			if json.Unmarshal(raw, &unit) != nil || len(unit) != 1 || !unit["stripBasePath"] {
				return errors.New("unsupported rewrite")
			}
		case "errorFormat":
			var unit struct{ Shape string }
			if json.Unmarshal(raw, &unit) != nil || (unit.Shape != "problem+json" && unit.Shape != "soap-fault") {
				return errors.New("unsupported error format")
			}
		case "validate":
			if json.Unmarshal(raw, &policy) != nil {
				return errors.New("invalid validation policy")
			}
		case "timeoutMs":
			if json.Unmarshal(raw, &timeoutMs) != nil || timeoutMs < 1 || timeoutMs > 240000 {
				return errors.New("invalid timeout")
			}
		case "headers.request", "headers.response":
			var unit headerRules
			decoder := json.NewDecoder(bytes.NewReader(raw))
			decoder.DisallowUnknownFields()
			if decoder.Decode(&unit) != nil {
				return errors.New("unsupported header rules")
			}
			for k, v := range unit.Set {
				if strings.Contains(v, "${") || immutableHeader(k) {
					return errors.New("unsupported templated or framing header")
				}
			}
			for _, k := range unit.Remove {
				if immutableHeader(k) {
					return errors.New("unsupported framing header removal")
				}
			}
			if key == "headers.request" {
				r.requestRules = unit
			} else {
				r.responseRules = unit
			}
		default:
			return fmt.Errorf("unsupported policy %s", key)
		}
	}
	if _, ok := spec.Policy["rewrite"]; !ok {
		return errors.New("rewrite policy is required by this release")
	}
	r.stream = r.kind == "rest" && policy.Request == "disabled" && policy.Response == "disabled"
	if !r.stream && (policy.Request != "blocking" || !policy.Body || (policy.Response != "blocking" && policy.Response != "disabled") || policy.Always.JSON.DuplicateKeys != "reject") {
		return errors.New("unsupported validation mode")
	}
	r.cap = min(policy.Always.MaxBodyBytes, doc.Settings.MaxBodyBytes, doc.Limits.Validation.MaxBodyBytes)
	if r.cap < 1 || (!r.stream && (policy.Always.MaxDepth < 1 || len(policy.Always.ContentType) == 0)) {
		return errors.New("invalid body limits")
	}
	r.media = policy.Always.ContentType
	r.timeout = time.Duration(timeoutMs) * time.Millisecond
	if r.kind == "soap" {
		if spec.SOAP == nil || spec.SOAP.Version != "1.1" {
			return errors.New("unsupported SOAP version")
		}
		r.soapVersion = spec.SOAP.Version
		r.cap = min(r.cap, doc.Limits.XML.MaxBytes)
	}
	if len(spec.Artifacts) != 1 {
		return errors.New("expected one validation artifact")
	}
	ref := spec.Artifacts[0]
	a, err := get(ref.Digest, ref.Kind)
	if err != nil {
		return err
	}
	for _, binding := range spec.Operations {
		op := operation{method: binding.Method, template: binding.Template, action: binding.SOAPAction}
		if r.stream && (!strings.HasPrefix(op.template, "/") || strings.ContainsAny(op.template, "{}")) {
			op.reason = "streaming requires an exact operation path"
			r.operations = append(r.operations, op)
			continue
		}
		schema, ok := a.Operations[binding.ID]
		if !ok || (schema.State != "ok" && !(r.stream && schema.State == "no-schema")) || len(schema.Parameters) > 0 {
			op.reason = "unsupported operation metadata"
			r.operations = append(r.operations, op)
			continue
		}
		if r.stream && a.Kind == "json-schema" {
			r.operations = append(r.operations, op)
			continue
		}
		if r.kind == "soap" && a.XSD != nil && schema.InputElement == binding.Element && op.action != "" {
			depth := min(policy.Always.MaxDepth, doc.Limits.XML.MaxDepth)
			count := min(policy.Always.XML.MaxElements, doc.Limits.XML.MaxElements)
			op.request, err = soapValidator(a.XSD, schema.InputElement, depth, count)
			if err == nil && policy.Response == "blocking" {
				op.response, err = soapValidator(a.XSD, schema.OutputElement, depth, count)
			}
		} else if r.kind == "rest" && a.Kind == "json-schema" {
			err = nil
			if schema.Request != nil {
				if len(schema.Request.Content) != 1 || !schema.Request.Required {
					err = errors.New("unsupported request schema")
				} else {
					op.request, err = jsonValidator(a.Defs, schema.Request.Content["application/json"], policy.Always.MaxDepth, policy.Always.JSON.MaxArrayLength)
				}
			}
			if err == nil && policy.Response == "blocking" {
				res := schema.Responses["200"]
				if len(schema.Responses) != 1 || len(res.Content) != 1 || len(res.Headers) > 0 {
					err = errors.New("unsupported response schema")
				} else {
					op.response, err = jsonValidator(a.Defs, res.Content["application/json"], policy.Always.MaxDepth, policy.Always.JSON.MaxArrayLength)
				}
			}
		} else {
			err = errors.New("artifact kind does not match route")
		}
		if err != nil {
			op.reason = err.Error()
		}
		r.operations = append(r.operations, op)
	}
	for _, op := range r.operations {
		if op.reason == "" {
			return nil
		}
	}
	return errors.New("route has no supported operations")
}

type artifactUnavailable struct{ error }

func (c *control) getArtifact(ctx context.Context, digest, kind string) (*artifact, error) {
	if cached := c.artifacts[digest]; cached != nil && cached.Kind == kind {
		return cached, nil
	}
	hash, tagged := strings.CutPrefix(digest, "sha256:")
	if raw, err := hex.DecodeString(hash); !tagged || err != nil || len(raw) != sha256.Size {
		return nil, &artifactUnavailable{errors.New("malformed artifact digest")}
	}
	res, err := c.request(ctx, http.MethodGet, "/api/gateway/artifacts/"+digest, nil)
	if err != nil {
		return nil, &artifactUnavailable{err}
	}
	defer res.Body.Close()
	if res.StatusCode == 401 || res.StatusCode == 403 {
		return nil, errRevoked
	}
	if res.StatusCode != 200 {
		return nil, &artifactUnavailable{fmt.Errorf("artifact HTTP %d", res.StatusCode)}
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if err != nil {
		return nil, &artifactUnavailable{err}
	}
	if sum := sha256.Sum256(raw); hex.EncodeToString(sum[:]) != hash {
		return nil, &artifactUnavailable{errors.New("artifact digest mismatch")}
	}
	var a artifact
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, &artifactUnavailable{err}
	}
	if a.Kind != kind {
		return nil, &artifactUnavailable{errors.New("artifact kind mismatch")}
	}
	return &a, nil
}

func readSettings() (*control, string, time.Duration, error) {
	read := func(key, fallback string) string {
		if value := os.Getenv(key); value != "" {
			return value
		}
		return fallback
	}
	cpURL := strings.TrimRight(os.Getenv("GATEWAY_CP_URL"), "/")
	parsed, err := url.Parse(cpURL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return nil, "", 0, errors.New("GATEWAY_CP_URL must be an HTTP(S) URL")
	}
	token := os.Getenv("GATEWAY_TOKEN")
	if file := os.Getenv("GATEWAY_TOKEN_FILE"); file != "" {
		raw, err := os.ReadFile(file)
		if err != nil {
			return nil, "", 0, err
		}
		token = strings.TrimSpace(string(raw))
	}
	if token == "" {
		return nil, "", 0, errors.New("gateway token is required")
	}
	interval, err := time.ParseDuration(read("POLL_INTERVAL_SEC", "5") + "s")
	if err != nil || interval <= 0 {
		return nil, "", 0, errors.New("invalid poll interval")
	}
	c := &control{url: cpURL, token: token, name: read("DP_NAME", "go-gateway"), runID: newID(), started: time.Now(), client: &http.Client{
		Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}, artifacts: make(map[string]*artifact)}
	return c, ":" + read("DP_PORT", "8081"), interval, nil
}
