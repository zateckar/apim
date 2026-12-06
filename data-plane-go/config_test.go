package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestControlTreatsArtifactsAsActivationBarrier(t *testing.T) {
	const artifactBody = `{"kind":"json-schema","defs":{"root":{"type":["string"]}},"operations":{"write":{"state":"ok","request":{"required":true,"content":{"application/json":"root"}},"responses":{"200":{"content":{"application/json":"root"}}}}}}`
	hash := fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(artifactBody)))
	otherHash := fmt.Sprintf("sha256:%x", sha256.Sum256([]byte("other")))
	var generation atomic.Int32
	var downloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer instance" {
			t.Error("missing instance credential")
			w.WriteHeader(401)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/gateway/artifacts/") {
			downloads.Add(1)
			_, _ = io.WriteString(w, artifactBody)
			return
		}
		if r.URL.Path != "/api/gateway/poll" || r.Method != http.MethodPost {
			t.Error("unexpected control-plane request")
			w.WriteHeader(404)
			return
		}
		var poll struct {
			WireVersion int
			Instance    struct{ ActiveDigest string }
		}
		if err := json.NewDecoder(r.Body).Decode(&poll); err != nil || poll.WireVersion != 6 {
			t.Error("invalid control-plane poll")
			w.WriteHeader(400)
			return
		}
		current := generation.Load()
		if current == 2 {
			w.WriteHeader(403)
			return
		}
		want := fmt.Sprintf("digest-%d", current)
		if poll.Instance.ActiveDigest == want {
			_, _ = io.WriteString(w, `{"unchanged":true}`)
			return
		}
		digest := hash
		if current == 1 {
			digest = otherHash
		}
		_, _ = fmt.Fprintf(w, `{"config":{"configVersion":6,"digest":%q,"settings":{"maxBodyBytes":1024,"blockingBufferBudgetBytes":2048,"maxConcurrentRequests":100},"limits":{"validation":{"maxBodyBytes":1024}},"routes":[{"kind":"rest","host":"*","basePath":"/api","lifecycle":"active","operations":[{"id":"write","method":"POST","template":"/write","schemaState":"ok"}],"backend":{"pool":[{"url":"http://127.0.0.1:8080"}],"tls":{"mode":"verify"}},"artifacts":[{"digest":%q,"kind":"json-schema"}],"policy":{"rewrite":{"stripBasePath":true},"validate":{"request":"blocking","response":"blocking","body":true,"always":{"maxBodyBytes":1024,"maxDepth":32,"contentType":["application/json"],"json":{"duplicateKeys":"reject","maxArrayLength":128}}}}}]}}`, want, digest)
	}))
	defer server.Close()

	c := &control{url: server.URL, token: "instance", client: server.Client()}
	ctx := context.Background()
	first, err := c.poll(ctx, "")
	if err != nil || first == nil || first.supported != 1 || first.find("example", "/api/write") == nil {
		t.Fatalf("initial poll: %+v %v", first, err)
	}
	same, err := c.poll(ctx, first.doc.Digest)
	if same != nil || err != nil || downloads.Load() != 1 {
		t.Fatalf("unchanged poll fetched artifacts: %+v %v", same, err)
	}
	generation.Store(1)
	bad, err := c.poll(ctx, first.doc.Digest)
	var unavailable *artifactUnavailable
	if bad != nil || !errors.As(err, &unavailable) || c.artifacts[hash] == nil || c.artifacts[otherHash] != nil {
		t.Fatalf("invalid artifact activated or evicted the prior artifact: %+v %v", bad, err)
	}
	generation.Store(2)
	if revoked, err := c.poll(ctx, first.doc.Digest); revoked != nil || !errors.Is(err, errRevoked) {
		t.Fatalf("revocation not propagated: %+v %v", revoked, err)
	}
}
