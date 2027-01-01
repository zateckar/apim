# Data plane

The gateway uses Tokio, Hyper and rustls. The default [Compose deployment](../docker-compose.data-plane.yml) serves HTTP/1.1 behind the ingress and supports HTTP, verified TLS and mTLS to origins. Check the [gateway contract](../openspec/specs/gateway-qualification/spec.md) and validate representative live contracts before assigning routes. Size container memory using both the blocking buffer budget and observed process RSS.

## Route coverage and rollout

Monitor `/readyz` and the unsupported route and operation counts in `/healthz` before directing traffic to it. An unsupported change withdraws readiness and reports the coverage failure to the control plane. The new snapshot still applies, and the affected endpoints reject requests before proxying. In-flight requests keep their original snapshot.

The gateway accepts MCP and A2A routes that use supported JSON-RPC contracts and gateway policies. Configure SSE passthrough for MCP session access and A2A streaming methods. The JWT verifier supports RSA PKCS#1, RSA-PSS and ECDSA with the SHA-2 algorithms listed in the [gateway contract](../openspec/specs/gateway-qualification/spec.md). Issuer configurations outside that contract and unsupported contract or policy shapes are coverage failures: they appear in the unsupported counts above and their endpoints refuse requests, so route them elsewhere before cutting over.

The default container mounts a private snapshot volume at `/var/lib/apim`. Assign one volume per replica, keep its gateway token stable, and restrict host access to both. The saved snapshot is authenticated and contains plaintext configuration secrets and backend certificate material. Monitor `servingFromCache` on `/healthz` after a control-plane outage. Set `GATEWAY_CONFIG_CACHE` to an absolute file path in a private directory when running outside Compose.

For A2A discovery through a TLS-terminating ingress, configure its source CIDR in `TRUSTED_PROXY_CIDRS` and have the ingress overwrite `X-Forwarded-Proto` with the public scheme.

To test clear HTTP/2 from local NGINX, use `APIM_RUST_PROXY_HTTP2=1`, `DP_BIND_IP=127.0.0.1` and `TRUSTED_PROXY_CIDRS=127.0.0.1/32`. Set `proxy_http_version 2` on the NGINX location being tested. Keep HTTP/1.1 on locations that use WebSocket upgrades.

For an NGINX process on the same host, set `DP_BIND_IP=127.0.0.1` when both processes share the host network namespace. An isolated container can bind within its own namespace and publish only to host loopback.

To use a Unix socket on the same host, set `DP_UNIX_SOCKET=/run/apim-ingress/gateway.sock`. Create the parent directory with mode `2750`, owned by the gateway user and the NGINX worker group. Mount it read-write in the gateway and read-only in NGINX. Point the NGINX upstream at `server unix:/run/apim-ingress/gateway.sock;` and retain the HTTP/1.1 upstream configuration. Have NGINX overwrite forwarded client addresses and schemes, and strip or overwrite certificate headers with values it verifies. Keep using the loopback TCP listener for health checks. Use one socket directory or path per instance, and keep the adjacent lock file in place while instances use that path.

To terminate TLS in the gateway, set `DP_TLS_CERT_FILE` and `DP_TLS_KEY_FILE` to the server's PEM chain and private key. The listener serves TLS 1.3 with HTTP/2 and HTTP/1.1. The **TLS key exchange** gateway setting chooses the key-exchange groups for this listener and for origin connections, and takes effect on the next handshake without a restart: `hybrid-preferred` (the default) offers X25519MLKEM768 first and the classical groups after it, `classical` offers no ML-KEM, and `hybrid-only` offers X25519MLKEM768 alone and refuses classical peers. The control-plane connection takes the same three values from `GATEWAY_CP_TLS_KEY_EXCHANGE`, because the setting arrives over it; any other value stops the gateway at startup, and `APIM_RUST_TLS_KEY_EXCHANGE`, which used to cover all three legs, is retired and stops it too. The gateway reports the group each direct-TLS handshake used in `tls.kxGroup` on its access lines, in `tlsKeyExchange` on `/healthz`, and per replica on Health Status. Set `DP_TLS_CLIENT_CA_FILE` to a PEM CA bundle to verify client certificates at the handshake. `DP_TLS_CLIENT_CERT` decides whether the listener needs one: `required` (the default) refuses a connection without a certificate for the whole listener, and `optional` accepts it, so subscription-key routes and `auth.mtls` routes can share one listener. A certificate that is presented must chain to the CA in either mode, or the handshake fails. `DP_TLS_CLIENT_CERT` set without `DP_TLS_CLIENT_CA_FILE` stops the gateway at startup, as does any value other than `required` or `optional`.

On a direct-TLS connection the gateway asserts the verified certificate into the headers a trusted proxy writes (`x-client-cert-subject-dn`, `-issuer-dn`, `-verify`, `-fingerprint` and `-san`), through the same rewrite a PROXY-protocol front uses, so every `auth.mtls` check reads it the same way. Every direct-TLS request has those headers and every forwarded header stripped and replaced first, with or without a certificate, so a client cannot supply them. The values are rendered as follows:

- The subject and issuer DNs use the form NGINX writes for `$ssl_client_s_dn` and `$ssl_client_i_dn`, which is OpenSSL's RFC 2253 output: the most specific RDN first, RDNs joined with `,`, attributes within one RDN joined with `+`, the short names OpenSSL prints for the common attributes (`CN`, `SN`, `GN`, `serialNumber`, `C`, `L`, `ST`, `street`, `O`, `OU`, `title`, `dnQualifier`, `pseudonym`, `DC`, `UID` and `emailAddress`), the dotted OID for any other, and values escaped per RFC 2253 section 2.4 with every non-ASCII byte written as `\XX`. An `allowedIssuers` string written for an NGINX front therefore matches here too.
- The fingerprint is the upper-case hex SHA-256 of the certificate, the form the control plane uses for every thumbprint.
- The SANs are DNS names, rfc822 names, URIs and IP addresses, comma-separated. An entry that contains a comma is left out, so a constraint on it fails closed.
- A certificate with an empty subject DN is not asserted, so an `auth.mtls` route refuses it.

TLS files are read at startup. Rotate certificates with a rolling restart.

The image's health check, `apim-gateway healthcheck`, asks over TLS when `DP_TLS_CERT_FILE` is set. It has no client certificate, so with `DP_TLS_CLIENT_CERT=required` it always fails and says why: use `optional`, or switch the container's health check off and check the gateway from outside.

## Production exposure: capacity and settings

**NGINX `http` and the gateway together on four vCPUs carry 1,100/s with no loss** (2026-12-23): 660,000
of 660,000 exchanges in ten minutes at 2.95 vCPU, NGINX included, with failing and slow backends in the
mix. It takes the settings below, and two of them decide it: `reuseport`, and more CPU weight for NGINX
than for the gateway. That was on workstation cores. On a cloud vCPU, half of a shared core, a request
cost 1.3 to 1.7 times as much, so measure there before relying on the number
([the capacity report](../reports/gateway-capacity.md)).

These are the earlier zero-loss limits (2026-12-06) for one gateway on four vCPUs. The workload is the 1,000-route
mixed estate with blocking validation in both directions, 500 KB to 40 MiB bodies, and 20 % of
exchanges against a backend that waits 500 ms. Each limit held for a 10-minute soak with no failed
exchange; the next step up failed within two minutes. The proxy ran on two physical cores of its
own. Details are in [the capacity report](../reports/gateway-capacity.md).

| Topology | Zero-loss limit | Gateway CPU | Proxy CPU | Budget | Client certificates per route |
|---|---|---|---|---|---|
| Gateway terminates TLS itself | **1,150/s** | 3.3 | — | 384 MiB | yes, with `DP_TLS_CLIENT_CERT=optional` (not measured) |
| NGINX `stream`, TLS only, PROXY v1 | **1,050/s** | 2.7 | 1.3 | 512 MiB | no |
| NGINX `http`, settings below | **950/s** | 1.9 | 1.5 | 512 MiB | yes, through headers |

Choose by what the routes need:

- **NGINX `stream`** when no route asks the proxy for a client certificate. It only decrypts, so
  HTTP/2 flow control, multiplexing and body admission stay the gateway's own.
- **NGINX `http`** when a route needs client-certificate attributes that NGINX verifies.

In those runs NGINX `http` was the bottleneck: at 1,000/s it lost 755 exchanges while the gateway used
2.0 vCPU. An HTTP/2 connection stays with one NGINX worker, and without `reuseport` most connections went
to the same one. On shared CPUs, give NGINX four times the gateway's weight (`cpu_shares: 4096` against
the default 1024 in Compose, `--cpu-shares` in Docker): it stalls whole connections whenever it has to
wait for a CPU, and at 1,200/s the weight was the difference between 21 lost exchanges and none.

The gateway's blocking budget, the `blockingBufferBudgetBytes` gateway setting, is 512 MiB by
default. At 384 MiB the half-budget share for bodies of 4 MiB and more is full often enough to
refuse a 40 MiB upload about once a minute. Size the container for 2.5 GiB. With bodies of 500 KB to 20 MB and
slow backends the process stays under 1 GiB, but with three to five times the traffic it can carry the container took
2.1 GiB, socket buffers included, and one limited to 1.5 GiB was killed (`reports/gateway-capacity.md`). In a smaller
container the gateway keeps the budget to a fifth of the limit, or to two bodies of `maxBodyBytes` if that is more. For
1.5 GiB also set 1,024 concurrent requests. NGINX took as much again there, 2 MiB of `proxy_buffers` for each large answer.

### NGINX `stream`: TLS only

```sh
# gateway
DP_BIND_IP=127.0.0.1
TRUSTED_PROXY_CIDRS=127.0.0.1/32
APIM_RUST_PROXY_HTTP2=1
APIM_RUST_PROXY_PROTOCOL=1
TOKIO_WORKER_THREADS=4
```

```nginx
worker_processes 4;
events { worker_connections 4096; }
stream {
    server {
        listen 443 ssl;
        ssl_certificate     /etc/nginx/gateway.pem;
        ssl_certificate_key /etc/nginx/gateway.key;
        ssl_protocols TLSv1.3;
        ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_AES_128_GCM_SHA256;
        ssl_ecdh_curve X25519MLKEM768:SecP384r1MLKEM1024:SecP256r1MLKEM768:secp384r1:secp521r1;
        ssl_alpn h2 http/1.1;
        ssl_session_cache shared:TLS:10m;
        proxy_pass 127.0.0.1:8081;
        proxy_protocol on;
        proxy_buffer_size 64k;
        proxy_connect_timeout 2s;
        # Longer than the gateway's 240 s exchange deadline and the longest idle SSE gap.
        proxy_timeout 300s;
    }
}
```

NGINX must share the gateway's network namespace: the same host network, or
`network_mode: service:gateway` in Compose. `APIM_RUST_PROXY_PROTOCOL=1` refuses to start on a
listener that is not loopback.

NGINX sends PROXY v1, which carries the client address. On these connections the gateway removes
every `Forwarded`, `X-Forwarded-*` and certificate header the client wrote, so none of them can be
spoofed. The gateway treats the scheme as `https`. A local health probe without a PROXY header
still works, and the gateway treats it as the loopback peer's own request.

HAProxy in `mode tcp` also terminates TLS. Its `bind … ssl crt` decrypts, and with
`send-proxy-v2-ssl` and `set-proxy-v2-tlv-fmt` it can also pass the verified client certificate:

- `0xE0`: the subject DN.
- `0xE1`: the issuer DN.
- `0xE2`: the fingerprint.
- `0xE3`: the SANs.

It took 2.2 vCPU at 1,050/s against NGINX's 1.3, and it has no passing soak in the lab.

### NGINX `http`

```sh
# gateway
DP_BIND_IP=127.0.0.1
TRUSTED_PROXY_CIDRS=127.0.0.1/32
TOKIO_WORKER_THREADS=4
```

```nginx
worker_processes 4;
events { worker_connections 4096; }
http {
    access_log off;            # or a buffered log without $request, $request_uri, $args and $http_referer
    # NGINX's errors about a request hold its whole query, and a subscription key or a token may stand there.
    # Errors about NGINX itself go to the error_log outside http {}.
    error_log /dev/null emerg;
    # Finite, so connections are recycled; clients must reconnect after GOAWAY.
    keepalive_requests 10000;
    upstream gateway {
        server 127.0.0.1:8081;
        keepalive 128;
        keepalive_timeout 5s;
    }
    server {
        # A queue for each worker. Without it the kernel wakes the same worker first: after a round of
        # GOAWAYs one held 11 of 16 connections at 77 % of a core while two others were idle, and a ten
        # minute run at 1,100/s lost 0.7 % of its exchanges.
        listen 443 ssl reuseport;
        http2 on;
        ssl_certificate     /etc/nginx/gateway.pem;
        ssl_certificate_key /etc/nginx/gateway.key;
        ssl_protocols TLSv1.3;
        ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_AES_128_GCM_SHA256;
        ssl_ecdh_curve X25519MLKEM768:SecP384r1MLKEM1024:SecP256r1MLKEM768:secp384r1:secp521r1;
        ssl_session_cache shared:TLS:10m;
        keepalive_min_timeout 1s;       # requires NGINX 1.27.4 or newer
        client_max_body_size 48m;       # at least the largest route body limit
        client_body_timeout 180s;
        # NGINX streams an unbuffered HTTP/2 upload through this one buffer and reopens the
        # client's window only as it drains, so it is the per-stream window: at 64 KiB a 40 MiB
        # upload took 5-16 s to arrive and held the gateway's budget throughout.
        client_body_buffer_size 1m;
        location / {
            proxy_http_version 1.1;
            proxy_set_header Connection "";
            proxy_set_header Host $http_host;
            proxy_set_header X-Forwarded-Proto https;
            proxy_set_header X-Forwarded-For $remote_addr;
            # Overwrite, never pass through. "Client certificates from several authorities" below
            # has the values for ssl_verify_client.
            proxy_set_header X-Client-Cert-Subject-DN "";
            proxy_set_header X-Client-Cert-Issuer-DN "";
            proxy_set_header X-Client-Cert-Verify "";
            proxy_set_header X-Client-Cert-San "";
            proxy_set_header X-Client-Cert-Fingerprint "";
            proxy_request_buffering off;
            # A complete validated response is taken at loopback speed, so the gateway releases
            # its budget; streamed responses carry X-Accel-Buffering: no and are relayed as they come.
            proxy_buffering on;
            proxy_buffer_size 64k;
            proxy_buffers 32 64k;
            proxy_busy_buffers_size 256k;
            proxy_max_temp_file_size 64m;   # keep proxy_temp on tmpfs
            proxy_temp_file_write_size 256k;
            proxy_next_upstream off;
            proxy_connect_timeout 5s;       # the default waits a minute for a gateway that is gone
            proxy_read_timeout 250s;
            proxy_send_timeout 250s;
            proxy_pass http://gateway;
        }
    }
}
```

WebSocket routes need the usual `Upgrade` and `Connection` mapping.
[`config/ingress/nginx.conf.template`](../config/ingress/nginx.conf.template), which
`docker-compose.ingress.yml` runs, has both, and the portal under a second name. It also answers NGINX's own
failures (no gateway to reach, a body over `client_max_body_size`) in JSON with `Retry-After` where the request
may be sent again. Copy its `error_page` lines, the three locations they name and the two `map`s of
`$unreached` and `$come_back`: NGINX's default is an HTML page.

NGINX cannot leave the query out of its errors about requests, so those are off, here and in the template. The template
writes a line of its own instead for each request NGINX answers itself, without the query, to standard output: copy its
`log_format`, `access_log` and the `map`s of `$target` and `$answered_here`. `requestId` is the one the caller was sent.

The template forwards only the paths an API can have, which begin with a domain or `/kafka-proxy`, and answers 404 to the
rest itself. Copy its `location` with the domains and the one after it, and keep the list with `shared/domains.ts`.

NGINX names itself in the `Server` header and on its error pages, and `server_tokens off` hides only the version.
The template answers `Server: APIM` instead, with the `njs` module of the official image and
[`config/ingress/server-header.js`](../config/ingress/server-header.js) mounted in `/etc/nginx/njs`. Copy its
`load_module` and `js_` lines and `/.ingress-refusal` too. Every `location` that answers needs its own `js_header_filter`.

#### Client certificates from several authorities

With the `http` layout, NGINX verifies client certificates against any number of private authorities and
refuses revoked ones ([contract](../openspec/specs/ingress-client-certificates/spec.md)). The gateway's
own listener (`DP_TLS_CLIENT_CA_FILE`) checks no revocation. In the `server` block, add:

```nginx
ssl_client_certificate /etc/nginx/clients/ca.pem;   # every accepted root and intermediate
ssl_verify_client optional;     # auth.mtls decides which routes need a certificate
ssl_verify_depth 3;
if ($client_certificate_refused) { return 403; }    # revoked, or an issuer with no CRL
```

and beside the `server` block, at `http` level:

```nginx
include /etc/nginx/clients/crl.conf;    # written by scripts/client-crl.sh
```

Put that `include` before the first `map` block. It sets `map_hash_bucket_size`, which NGINX refuses with
`directive is duplicate` once a `map` has been read.

Do not use `ssl_crl` for this. NGINX then refuses every client of an authority as soon as that
authority's CRL expires, so an outage of the CRL server would become an outage of the clients.

In its `location`, forward what NGINX verified:

```nginx
proxy_set_header X-Client-Cert-Subject-DN $ssl_client_s_dn;
proxy_set_header X-Client-Cert-Issuer-DN $ssl_client_i_dn;
proxy_set_header X-Client-Cert-Verify $ssl_client_verify;
proxy_set_header X-Client-Cert-Fingerprint $ssl_client_fingerprint;  # SHA-1: all NGINX offers
proxy_set_header X-Client-Cert-San "";                               # NGINX has no variable for it
```

At the top level, set `worker_shutdown_timeout 300s;`. Every request is checked, but a WebSocket is one
long request, checked when it opened. This ends it five minutes after the reload that revoked it.
It ends every other open WebSocket too, at each reload. An authority with hundreds of thousands of revoked
certificates publishes new ones in most passes, so choose the timer's interval and this timeout together.

`scripts/client-crl.sh` downloads each authority's CRL, checks its signature and dates, merges them,
tests the configuration and reloads NGINX when something changed. It needs bash, curl, OpenSSL and
flock on the ingress host. List one full CRL address a line, `http` or `https`;
[`config/client-crl-urls.example`](../config/client-crl-urls.example) is the format:

```sh
# /etc/client-crl.env
CLIENT_CA_FILE=/etc/nginx/clients/ca.pem
CLIENT_CRL_URLS=/etc/nginx/clients/crl-urls
CLIENT_CRL_FILE=/etc/nginx/clients/crl.conf
CLIENT_CRL_STATE=/var/lib/client-crl
# NGINX in a container: mount the directory, not the file, or a replaced file is never seen.
# NGINX_TEST=podman exec edge nginx -t -q
# NGINX_RELOAD=podman exec edge nginx -s reload
```

```ini
# /etc/systemd/system/client-crl.service
[Service]
Type=oneshot
EnvironmentFile=/etc/client-crl.env
ExecStart=/usr/local/bin/client-crl.sh

# /etc/systemd/system/client-crl.timer
[Timer]
OnBootSec=1min
OnUnitActiveSec=15min
[Install]
WantedBy=timers.target
```

Run `client-crl.sh prepare` once before NGINX starts the first time, because NGINX does not start
without the file. After that, alert on a failed `client-crl.service`:

- The latest good CRL stays in force, also after its `nextUpdate`, and NGINX keeps running on it. The
  failed service is how you learn that an address stopped working or a CRL has expired.
- An authority with no CRL at all has its clients refused. Clients of the others are not affected.
- Two authorities with one name, as after a key change, share one list of revoked serial numbers, and
  each needs its own CRL.

Both layouts above terminate client TLS in NGINX, so post-quantum key exchange with clients is NGINX's. The `ssl_ecdh_curve` line offers the hybrids with ML-KEM first and P-384 and P-521 after them: what NIST accepts through 2028. It needs NGINX built against OpenSSL 3.5 or later, such as the official nginx images. An NGINX built against an older OpenSSL fails its configuration test on that line; write `ssl_ecdh_curve secp384r1:secp521r1;` on such a build. With TLS 1.2 on as well, add `ssl_ciphers ECDHE+AESGCM;`. The hop from NGINX to the gateway is clear HTTP on loopback, so no key exchange happens there. The **TLS key exchange** setting governs the gateway's origin legs and direct TLS, and `GATEWAY_CP_TLS_KEY_EXCHANGE` its control-plane leg; neither governs NGINX. The gateway's `tls.kxGroup` field is absent for these layouts because the gateway never sees the client's handshake.

### The gateway alone on the internet

The gateway can terminate TLS itself (`DP_TLS_CERT_FILE`, `DP_TLS_KEY_FILE`) and is then the fastest
topology. Exposing that listener to the internet directly needs the following first.

What it already has:

- TLS 1.3 only, through rustls on the aws-lc-rs provider, with a 10 s handshake timeout. X25519MLKEM768 is offered and preferred by default (the **TLS key exchange** gateway setting), P-384 is the one other group, and the suites are AES-GCM alone.
- A 10 s timeout for an HTTP/1.1 request head, a 400 KB head buffer and 100 headers.
- An HTTP/2 header list limit of 16 KiB.
- Protection against HTTP/2 rapid-reset (20 pending remote resets) and MadeYouReset (1,024 local
  error resets) in h2 0.4.21, with at most 128 concurrent streams per connection.
- A 240 s exchange deadline, and the 30 s write-stall cut for clients that stop reading.
- A bounded blocking budget, per-route body limits, and path-encoding checks.
- No trust in client-supplied forwarded headers: direct TLS requires `TRUSTED_PROXY_CIDRS` to be
  empty.

Exposure (review 2026-12-11 §R2): the gateway is not meant to take traffic from the internet directly.
The intended public path is the TLS ingress in front of it (NGINX, README.md). The Compose file
publishes this listener on `127.0.0.1` by default, and `BIND_ADDRESS` names another interface only
when the ingress is on another host. Until the items below are done, a listener reachable from
untrusted networks is not a supported shape.

What it would need:

1. **Connection limits.** A cap on open connections, a per-client-address connection cap, and a
   bound on concurrent TLS handshakes. Today the only limit is the file-descriptor limit.
2. **Limits for unauthenticated traffic.** Rate limits and quotas are per subscription. A request
   without a valid key, or to a keyless route, is not limited by client address.
3. **Idle timeouts.** An HTTP/2 connection with no streams lives until the client closes it,
   because no keep-alive ping or idle timeout is configured. HTTP/1.1 keep-alive needs an explicit
   idle bound too.
4. **A minimum upload rate.** A client that sends a body very slowly holds a request slot, and on a
   blocking route budget bytes, until the 240 s deadline. It needs a read-side counterpart of
   `APIM_RUST_WRITE_STALL_MS`.
5. **Certificate operations.** Certificates are read at startup. The listener has no reload on
   rotation, no ACME, no OCSP stapling and a single certificate (no SNI selection). Add TLS 1.2 if
   older clients must connect.
6. **Edge protection in front anyway.** Volumetric and layer-3/4 attacks have to be absorbed by
   the network: a cloud load balancer in TCP pass-through mode or a scrubbing service, in front of
   the ingress. Publishing 443 on a public address through the container's port mapping is the
   thing this list says not to do yet.
7. **A security test of the listener.** Fuzzing and an external penetration test against the TLS,
   HTTP/1.1 and HTTP/2 surfaces before it takes public traffic.

Until items 1–4 exist, put NGINX `stream` in front. It costs 100/s of capacity (1,050 against
1,150) and 1.3 vCPU of its own. It also covers items 1, 3 and 5 with `limit_conn`, `proxy_timeout`
and NGINX's certificate handling.

For fleet access logs, set `DP_ACCESS_LOG_PATH` to a file in a private writable directory when using a file-based shipper. The default sink is standard output. The gateway reads capture and telemetry settings from the control plane. Monitor `accessLog.lines`, `accessLog.errors` and `upstreamFailures.budget` on `/healthz`.

Allocation reuse is on by default; `APIM_RUST_BODY_BUFFER_REUSE=0` turns it off. Include up to 16 MiB per process for idle allocations when sizing the container. Compare `validationBufferReuse.reused` with `validationBufferReuse.eligible` on `/healthz`, along with RSS, verified throughput and `upstreamFailures.budget`.

`APIM_RUST_VALIDATION_WAIT_MS` bounds the wait for blocking validation memory; it defaults to 2000. Watch `validationBufferAdmission` on `/healthz`: a growing `timedOut` means the budget is too small for the offered rate, and raising the wait past a few seconds only lets waiters convoy behind it. Set it to zero for immediate refusal.

Use `APIM_RUST_GZIP_DIRECT_OUTPUT=1` on a canary to compare decoding into the final validation buffer. Compare gzip response latency, gateway CPU and `validationBufferUsage.gzipOutputRejections` at the same offered rate.

## Build and check

Use the Linux Rust 1.100.1 toolchain.

```sh
cd data-plane
cargo build --locked --release
cargo test --locked --release
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --release profile_qualification_bodies -- --ignored --nocapture
```

Set `GATEWAY_CP_URL`, `GATEWAY_TOKEN_FILE`, `DP_NAME` and `DP_PORT` when running the executable behind the existing ingress. `POLL_INTERVAL_SEC` defaults to five seconds and `TOKIO_WORKER_THREADS` defaults to the CPUs the process may use, from two to four. The A/B baseline uses `APIM_RUST_BASELINE=1` to select the scalar validation scans and original accumulation path. Use the same binary and estate when comparing modes.

Use an HTTPS control-plane origin on remote hosts. The gateway uses the container's trusted root
store for that connection. A private control-plane CA must be installed in that store. The existing
per-environment origin anchors and client identities apply only to backend connections.

In the comparison lab, set `APIM_RUST_REQUIRE_FULL_COVERAGE=0` when deliberately measuring a
subset of an assigned target. Unsupported endpoints still refuse traffic.
