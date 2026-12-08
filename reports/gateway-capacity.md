# Gateway capacity: NGINX + Rust on four vCPUs

The one tracked measurement. Production runs NGINX `http` in front of the Rust gateway; the
settings that produced these numbers, and the ones to deploy, are in
[the gateway README](../data-plane-rust/README.md#production-exposure-capacity-and-settings). The
harness and the raw runs that produced this were removed when testing moved to the API lifecycle
(see commit history for `tools/production-validation/`).

## How it was measured

Measured 2026-12-06 in a WSL lab (Docker, 20 CPUs, 15 GB). The gateway was pinned to four cores
with four Tokio workers and their hyperthread siblings idle. The front proxy had two physical cores
of its own. The load driver, the origin and the control plane ran on other cores.

The estate was 1,000 routes with blocking JSON Schema / XSD validation on every validated route,
in both directions. At 1,050/s the mix was:

| Share | Exchange |
|---|---|
| ~779/s | JSON, 500 KB request and 500 KB response, both validated |
| ~240/s | SOAP, 500 KB, validated |
| 2.4/s | SOAP upload, 40 MiB, validated |
| 4.8/s | gzip SOAP response, 15.8 MB on the wire, 20 MiB decoded, validated |
| rest | streaming upload, streaming download, SSE |

Half the exchanges used mTLS to the origin and half used TLS. In every window, one JSON or SOAP
exchange in five went to a backend that waited 500 ms before reading the body. The driver verified
every exchange end to end: status, body digest, and that the origin committed it exactly once.
A **zero-loss limit** is the highest rate whose 10-minute soak verified every exchange.

## Zero-loss limits

| Topology | Budget | Limit | Exchanges | Failures | Gateway CPU | Proxy CPU | RSS |
|---|---|---|---|---|---|---|---|
| Gateway terminates TLS 1.3 | 384 MiB | **1,150/s** | 690,000 | 0 | 3.28 | — | 723 MiB |
| NGINX `stream`, TLS only, PROXY v1 | 512 MiB | **1,050/s** | 630,000 | 0 | 2.69 | 1.33 | 682 MiB |
| **NGINX `http` (production)** | 512 MiB | **950/s** | 570,000 | 0 | 1.92 | 1.52 | 742 MiB |

The two-minute windows around each limit:

| Topology | Clean | Failed (failures) |
|---|---|---|
| Gateway TLS | 1,100, 1,150, 1,200 | 1,250 (217), 1,300 (233), CPU-saturated at 3.78 |
| NGINX `stream` | 1,050 | 1,100 (1,483), 1,150 (2,406) |
| NGINX `http` | 600–950 | 1,000 (755), 1,050 (784), gateway at 2.0 vCPU |

## What bounds each topology

- **NGINX `http` is bound by NGINX.** Above 950/s the gateway still had 2 vCPU spare. The losses
  were streamed downloads and SSE that NGINX delivered in bunches, gzip responses past the
  deadline, and 40 MiB uploads that arrived slowly. Give NGINX cores of its own; on the gateway's
  cores it stalls whole HTTP/2 connections whenever it is descheduled.
- **Gateway TLS is CPU-bound.** At 1,200/s the gateway used 3.6–3.75 of 4 vCPU and over ten
  minutes refused a few 40 MiB uploads that waited longer than 2 s for the large-body share. A
  larger budget did not help at that rate.
- **NGINX `stream` sits between them.** The gateway does no TLS, but the decrypted connection plus
  the PROXY hop still cost it 2.7 vCPU at 1,050/s.
- **The blocking budget.** Behind NGINX, 384 MiB let the large-body share (half the budget) refuse
  one or two 40 MiB uploads per ten minutes; 512 MiB removed them. Hence the 512 MiB setting.

The difference between the fastest and the production topology is about 20 %. That is the price of
NGINX handling client TLS, connection limits, idle timeouts and certificate rotation, which the
gateway's own listener does not yet do (the README lists what it would need).

## Findings that change how to read a capacity run

- **HTTP/2 windows decide overload behaviour.** With a 1 MiB connection window, two queued 500 KB
  streams starve a connection, and a moment of CPU saturation becomes a lasting collapse (283
  verified/s at 1,200/s offered). With the gateway's defaults (16 MiB connection, 512 KiB stream)
  overload degrades gracefully: 1,191/s verified at 1,250/s offered. A 64 MiB connection window was
  worse: more failures and 2.1 GiB RSS.
- **NGINX's request body buffer is the per-stream upload window.** At NGINX's default 64 KiB, a
  40 MiB upload took 5–16 s to arrive and held the gateway's budget throughout;
  `client_body_buffer_size 1m` fixed it.
- **Clients must reconnect after GOAWAY.** `keepalive_requests` closes HTTP/2 connections on
  purpose. A load driver that does not reconnect turns that into a false collapse.
- **HAProxy `mode tcp` with `bind … ssl crt` does terminate TLS.** It forwards plaintext HTTP/2
  after a PROXY v2 header and adds no HTTP headers; the client address and certificate travel in
  the PROXY TLVs. It took 2.2 vCPU at 1,050/s against NGINX `stream`'s 1.3, and has no passing soak.

## Not verified

- Multi-hour soaks, and soaks on a real four-vCPU VM rather than pinned cores of a larger host.
- Client certificate verification in NGINX under load (the soaks used server-side TLS only).
- Post-quantum key exchange (X25519MLKEM768) in either leg; its handshake cost is not measured. The default `hybrid-preferred` offers the hybrid group first, so a peer that does not speak it should add a HelloRetryRequest round trip to each new handshake. No capacity run has priced that.
