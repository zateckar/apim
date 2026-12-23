# Gateway capacity: NGINX and the gateway on four vCPUs

The one tracked measurement. Production runs NGINX `http` in front of the gateway; the
settings that produced these numbers, and the ones to deploy, are in
[the gateway README](../data-plane/README.md#production-exposure-capacity-and-settings). The
harness and the raw runs that produced this were removed when testing moved to the API lifecycle
(see commit history for `tools/production-validation/`).

## 2026-12-23: NGINX and the gateway together on four vCPUs

**1,100/s, 660,000 of 660,000 exchanges verified in ten minutes, no loss.** NGINX `http` and the gateway
shared CPUs 0-3 (two cores with their hyperthreads); the driver, the origin and the control plane ran on
others. Both directions were validated in blocking mode on every JSON and SOAP route. The mix is the one
below, plus 5 % exchanges that have to fail or recover in the right way.

| Share at 1,100/s | Exchange | p99 |
|---|---|---|
| 775/s | JSON, 500 KB each way | 527 ms |
| 239/s | SOAP, 500 KB each way | 526 ms |
| 2/s | SOAP upload, 40 MiB | 774 ms |
| 5/s | gzip SOAP response, 20 MiB decoded | 709 ms |
| 24/s | streamed upload, streamed download, SSE | 745 ms |
| 55/s | a backend that is down, refuses, times out or answers 503; failover; an invalid request (400) and an invalid response (502) | 1,019 ms |

One JSON or SOAP exchange in five waits 500 ms for its backend, which is what the 527 ms are. The failing
exchanges count as verified only with the exact status and text expected of them. CPU: gateway 1.77, NGINX
1.24, all four CPUs 2.95. Gateway RSS peaked at 846 MiB.

| Change | Effect |
|---|---|
| `listen … reuseport` | Without it a ten-minute run at 1,100/s lost 4,837 of 660,000: one NGINX worker held most connections after they were recycled. About 120 of those were `REFUSED_STREAM`, which that driver did not send again |
| `--cpu-shares 4096` for NGINX | 48,000 of 48,000 at 1,200/s, against 21 lost without it (40 s each) |
| LTO and one codegen unit in the image | 5 % less gateway CPU (1.57 to 1.49 vCPU at 1,000/s, three pairs) |
| Unix socket, larger HTTP/2 chunks, AES-128, two workers, glibc malloc tunables | None that could be told from noise |

1,200/s is the edge: 3.8 of 4 vCPU, verified for 40 seconds only. With four physical cores and neither
`reuseport` nor the weight, 1,400/s overloaded.

**On an Azure vCPU a request costs 1.3 to 1.7 times as much.** The test VM has two vCPUs (one core of an EPYC
7763), which also had to run the driver and the origin, so it cannot show 1,000/s. At 120-130/s it verified
everything at 3.6-4.7 ms of CPU for each request, NGINX and gateway together, against 2.7 ms here at
1,100/s. Taken straight up, that is 3.6 to 4.7 vCPU at 1,000/s: a four-vCPU VM of that kind would be at its
limit or past it. That is an estimate and not a measurement.

Two things for whoever repeats this. The operator's limits (`validationCeilings.maxBodyBytes` and
`xml.maxBytes` in `INTEGRATIONS_FILE`) have to be raised for the 40 MiB messages. The driver has to
reconnect after a GOAWAY and send a `REFUSED_STREAM` again, as RFC 9113 asks of clients.

## 2026-12-23: large bodies and slow backends, versions 1.5.3 and 1.5.4

The estate again, now 1,310 APIs with blocking validation both ways on every JSON and SOAP route, and heavy
traffic among them (`realworld/bulk.ts`). 24 % of the calls carry a large body: 500 KB each way for most of them, and
5 MB requests, 5 MB answers and 20 MB SOAP uploads. Of their backends 60 % take 50 to 450 ms, 15 % leave the
request unread for half a second, 15 % send the answer in pieces over two seconds and 10 % take 3 to 8 s. One request
in twenty is invalid (400) and one answer in fifty (502). NGINX and the gateway share CPUs 0-3; the buffer budget
is the default 256 MiB. A call counts as failed unless it got the exact answer it should have, or a refusal a
client can act on: 503 or 429 in the API's own format, with `Retry-After` or, for a write the backend has
answered, a sentence saying so.

| Offered | 1.5.3: failed / refused, gateway CPU, RSS | 1.5.4: failed / refused, gateway CPU, RSS |
|---|---|---|
| 450/s | 0 / 0, 2.5 vCPU, 1.8 GiB | 0 / 0 |
| 600/s | | 0 / 0, 1.8 vCPU, 0.6 GiB |
| 700/s | 0 / 221 of 17,500, 3.4 vCPU, 2.3 GiB | |
| **800/s for ten minutes** | | **0 / 981 of 480,000**, 2.8 vCPU, 0.8 GiB |
| **800/s for ten minutes**, as published, `blockingBufferBudgetBytes` 512 MiB | | **0 / 189 of 480,000**, 2.6 vCPU, 0.7 GiB |
| 900/s | | 0 / 0 of 19,801, 2.6 vCPU, 0.65 GiB |
| 1,200/s | 23 / 5,059 of 30,000, all CPU, 3.0 GiB | 0 / 87 of 26,400, all CPU |
| 1,500/s | | 0 / 2,119 of 33,000, all CPU, 0.9 GiB |
| 2,500/s | | 1 / 23,255 of 54,999, all CPU, 0.8 GiB |

All but the ten-minute runs took 20 to 40 s, and two runs of the same thing differ by up to 20 % in CPU. Every audited
write reached its backend once. With the larger budget only 5 MB and 20 MB uploads were refused, about one
in forty. The one failure at 2,500/s is a route with a 1.5 s timeout that ran out of it while
no CPU was free.

| Change in 1.5.4 | Effect |
|---|---|
| Only the part of a JSON contract with no streaming rule is read into a tree. One `pattern` used to send the whole document there | 800 calls with 5 MB answers left 531 MiB resident instead of 2.9 GiB. A fifth to two fifths less gateway CPU at 450/s |
| Typed fields, optional attributes and an empty header no longer send a SOAP document to the full XSD check | Nothing refused at 900/s, 87 instead of 5,059 at 1,200/s, both together with the rows here |
| 64 KiB of read-ahead for each HTTP/1.1 connection instead of hyper's 408 KiB | RSS at 1,500/s 2.8 to 1.0 GiB. No CPU that could be told from noise |
| Freed memory is handed back when more than 128 MiB of it is idle | RSS at 1,500/s 1.5 to 0.9 GiB, and 290 MiB seconds after the load ends |
| A quarter of the buffer budget is kept for answers; a request's bytes are let go once sent when no retry can need them | No answer the backend had given was lost to a full buffer from there on, except 52 at 2,500/s before the CPU savings |
| A fixed `mmap` threshold, fewer malloc arenas | None that could be told from noise, and four arenas or fewer refused more. Not taken |

The large bodies are what costs. The same estate with only its small calls, a few KB and still validated both ways,
passed 100,002 of 100,002 at 4,000/s in 25 s with 2.4 vCPU for gateway and NGINX, the same on both versions. At 2,500/s
the two hold the same memory under load (352 and 317 MiB); six seconds later 1.5.4 is down to 202 MiB and 1.5.3 is not.

### The defaults of 1.5.5, and the container they need

512 MiB of buffer, 4,096 open requests, bodies up to 48 MiB and four worker threads, on the same estate. At 800/s for a
minute all 48,001 calls passed and none was refused. Past the limit the question is memory. The container's figure is
what a limit applies to: beside the process it holds the kernel's socket buffers, 0.4 to 0.7 GiB here, which the
RSS above leaves out. Runs of 24 s:

| Buffer, open requests | Offered | Limit | Peak of the container | Result |
|---|---|---|---|---|
| 256 MiB, 2,048 (defaults until 1.5.4) | 2,500/s | none | 1.8 GiB | no failure |
| 512 MiB, 2,048 | 2,500/s | none | 1.9 GiB | no failure |
| 256 MiB, 4,096 | 2,500/s | none | 1.9 GiB | no failure |
| **512 MiB, 4,096 (defaults since 1.5.5)** | 2,500/s | none | 2.1 GiB | no failure |
| 256 MiB, 2,048 | 3,500/s | 1.5 GiB | killed twice | 9,708 of 84,000 failed |
| 512 MiB, 4,096 | 2,500/s | 1.5 GiB | killed three times | 11,774 of 62,310 failed |
| 512 MiB, 4,096 | 3,500/s | 2 GiB | 2.0 GiB | 1 of 67,303 failed |
| **512 MiB, 4,096**, all of them in use | 4,000/s | 2.5 GiB | 1.8 GiB | 24 and 33 of 96,000 failed |
| 256 MiB, 1,024 | 2,500/s | 1.5 GiB | 1.2 GiB | no failure |

The rest was refused properly. The failures at 4,000/s that were looked at are the route with the 1.5 s timeout, and one
connection that was reset.

What a client receives was also asked directly, over HTTP/1.1 and HTTP/2, with 8 to 60 MB uploads in flight: refused
for its size or key, refused with the gateway stopped, and cut off by a gateway killed in the middle. Every one of
those calls got a complete JSON answer. Before, NGINX answered the last two with an HTML page, and callers waited
over a minute for a gateway that had just gone.

## 2026-12-23: small mixed traffic, versions 1.5.2 and 1.5.3

The run above moves 500 KB bodies. This one asks how many *requests* the same four vCPUs take: the real-world
estate (`realworld/`), 1,000 APIs of 39 kinds (REST, SOAP, SSE, NDJSON, MCP, GraphQL; keys, JWT, Basic, mTLS
origins; validation, caching, quotas, rate limits, retries, failover, backends that are slow or down), most bodies
a few KB. Every answer is checked against what its request must produce. NGINX and the gateway shared CPUs 0-3.

| Offered | Version | Result | Gateway + NGINX |
|---|---|---|---|
| 1,000/s | 1.5.2 | 55,002 of 55,002 | 0.46 vCPU |
| 1,000/s, 170 KB bodies validated both ways | 1.5.2 | no loss | 1.1 vCPU |
| 4,000/s | 1.5.2 | 180,011 of 180,011 | 2.4 vCPU |
| 4,000/s | 1.5.3 | 144,004 of 144,004 | 2.1 vCPU |
| **4,000/s for ten minutes** | 1.5.3 as published | **2,400,006 of 2,400,006** | gateway 483 MiB |
| **6,000/s** | 1.5.3 | **216,005 of 216,005** | 3.0 vCPU, gateway 536 MiB |
| 7,000/s | 1.5.3 | 3,914 refused at the ceiling of 2,048 open requests | 3.4 vCPU |
| 7,000/s, `maxConcurrentRequests` 4,096 | 1.5.3 | 12 of 252,000 failed | 3.5 vCPU, gateway 872 MiB |

All but the ten-minute run took 36 to 60 seconds. In this mix many backends take 0.3 to 3 s, so 2,048 open requests are used up at
about 7,000/s; where traffic is that heavy and there is memory for it, raise `maxConcurrentRequests`.

| Change | Effect |
|---|---|
| The log writer waits 5 ms for more lines instead of waking for each; the line is a list instead of a JSON map; trace ids from a block of random bytes | Gateway CPU for each request 331 to 285 µs at 4,000/s, 12 to 14 % (three runs). Shipped in 1.5.3 |
| mimalloc on top of that | 263 µs, and three times the memory with large bodies. Not taken |
| jemalloc on top of that | 268 µs. Not taken |
| A safe request is sent once more when its pooled connection was dead | Backends killed under 2,000/s: 33 callers got a 502 before, none after. No CPU that could be told from noise. Shipped in 1.5.3 |

Two findings on the way. Open requests stopped at exactly 4,096 whatever the setting said: each held a slot in the
access log's queue from its arrival, streams for their whole life, so past that number every new request waited
100 ms and went unlogged. Since 1.5.3 only finished lines take a slot. And a test origin can pass for a gateway's
limit: this one remembered two million request ids in 1.3 GB, and once slow it filled the gateway with waiting
requests at 5,000/s. Look at the origin's CPU before believing a ceiling.

About half of the gateway's CPU is the kernel's (sockets), 15 % the allocator and 7 % its own code, with no single
hot spot left.

## How the 2026-12-06 limits were measured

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

## Zero-loss limits, 2026-12-06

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
  deadline, and 40 MiB uploads that arrived slowly. The run of 2026-12-23 explains them: uneven
  NGINX workers, and NGINX waiting for a CPU.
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
