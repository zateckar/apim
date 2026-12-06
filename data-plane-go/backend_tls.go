package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type wireIdentity struct{ ID, Thumbprint, NotAfter string }
type wireAnchor struct{ Thumbprint, NotAfter, PEM string }

type backendTLS struct {
	transport *http.Transport
	expires   time.Time
}

type tlsConfig struct {
	doc     *wireConfig
	roots   *x509.CertPool
	expires time.Time
	pools   map[string]*backendTLS
}

func newTLSConfig(doc *wireConfig) *tlsConfig {
	return &tlsConfig{doc: doc, pools: make(map[string]*backendTLS)}
}

func thumbprint(der []byte) string {
	sum := sha256.Sum256(der)
	return strings.ToUpper(hex.EncodeToString(sum[:]))
}

func limitExpiry(current time.Time, input string) (time.Time, error) {
	value, err := time.Parse(time.RFC3339, input)
	if err != nil {
		return time.Time{}, errors.New("invalid backend certificate expiry")
	}
	if current.IsZero() || value.Before(current) {
		return value, nil
	}
	return current, nil
}

func (s *tlsConfig) backend(ctx context.Context, c *control, id string) (*backendTLS, error) {
	if pool := s.pools[id]; pool != nil {
		return pool, nil
	}
	if s.roots == nil {
		roots, err := x509.SystemCertPool()
		if err != nil {
			return nil, err
		}
		for _, anchor := range s.doc.TrustAnchors {
			block, extra := pem.Decode([]byte(anchor.PEM))
			if block == nil || block.Type != "CERTIFICATE" || strings.TrimSpace(string(extra)) != "" || thumbprint(block.Bytes) != anchor.Thumbprint {
				return nil, errors.New("backend CA fingerprint mismatch")
			}
			cert, err := x509.ParseCertificate(block.Bytes)
			if err != nil || !cert.IsCA {
				return nil, errors.New("invalid backend CA")
			}
			s.expires, err = limitExpiry(s.expires, anchor.NotAfter)
			if err != nil {
				return nil, err
			}
			roots.AddCert(cert)
		}
		s.roots = roots
	}
	expires := s.expires
	config := &tls.Config{RootCAs: s.roots, MinVersion: tls.VersionTLS12}
	if id != "" {
		var identity wireIdentity
		for _, ref := range s.doc.Certificates {
			if ref.ID == id {
				identity = ref
				break
			}
		}
		if identity.ID == "" {
			return nil, errors.New("missing configured backend client identity")
		}
		var err error
		expires, err = limitExpiry(expires, identity.NotAfter)
		if err != nil {
			return nil, err
		}
		pair, err := c.clientIdentity(ctx, identity)
		if err != nil {
			return nil, err
		}
		config.Certificates = []tls.Certificate{pair}
	}
	transport := backendTransport()
	transport.TLSClientConfig = config
	pool := &backendTLS{transport: transport, expires: expires}
	s.pools[id] = pool
	return pool, nil
}

func (c *control) clientIdentity(ctx context.Context, ref wireIdentity) (tls.Certificate, error) {
	res, err := c.request(ctx, http.MethodGet, "/api/gateway/certificates/"+url.PathEscape(ref.ID), nil)
	if err != nil {
		return tls.Certificate{}, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
		return tls.Certificate{}, errRevoked
	}
	if res.StatusCode != http.StatusOK {
		return tls.Certificate{}, errors.New("configured backend client identity unavailable")
	}
	var material struct{ ID, Thumbprint, CertPem, ChainPem, KeyPem string }
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&material); err != nil {
		return tls.Certificate{}, errors.New("invalid client identity response")
	}
	pair, err := tls.X509KeyPair([]byte(material.CertPem+"\n"+material.ChainPem), []byte(material.KeyPem))
	if err != nil || len(pair.Certificate) == 0 || material.ID != ref.ID || material.Thumbprint != ref.Thumbprint || thumbprint(pair.Certificate[0]) != ref.Thumbprint {
		return tls.Certificate{}, errors.New("backend client identity verification failed")
	}
	return pair, nil
}

type routeTransport struct{ plaintext *http.Transport }

func (t routeTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	e := req.Context().Value(exchangeKey{}).(*exchange)
	if e.route.secure == nil {
		return t.plaintext.RoundTrip(req)
	}
	p := e.route.secure
	if !p.expires.IsZero() && !time.Now().Before(p.expires) {
		return nil, errors.New("backend TLS material expired")
	}
	return p.transport.RoundTrip(req)
}
