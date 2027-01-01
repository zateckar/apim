# Integration Portal

An API management platform in two tiers: a **control plane** where applications publish APIs, attach
policy and promote between environments, and a fleet of **gateways** that carry the traffic. The
control plane owns every decision; a gateway polls, applies one complete configuration document,
and never decides anything — so a control-plane outage is not a traffic outage, and two gateways
showing the same digest are provably running the same rules.

The control plane is TypeScript on [Bun](https://bun.sh) with **no runtime dependencies**; the gateway is Rust (Tokio, hyper, rustls). One embedded database file.

| | |
|---|---|
| **Publish** | REST and SOAP from an OpenAPI or WSDL, plus MCP servers and A2A agents published by asking the endpoint what it offers. Every upload is a numbered revision that freezes on first release, and any two are compared structurally — operations, parameters, schemas, tools, skills — with each breaking change naming the rule that fired |
| **Policy** | 24 units in a closed, declarative vocabulary: five ways to authenticate a caller, IP rules, preconditions, CORS, validation, rewriting, header and body transforms, caching, rate limits, quotas, timeouts, retries, circuit breakers, concurrency ceilings, backend credentials and streaming. Per API, per environment, within global rules an administrator sets, each of which says whether an owner may leave it, tighten it or replace it |
| **Validation** | Requests *and* responses, headers *and* bodies, REST *and* SOAP, compiled once in the control plane and shipped to gateways as content-addressed artifacts. Blocking by default. A validator a gateway cannot fetch is never activated, so a validation gap cannot open silently |
| **Environments** | DEV → TEST → PROD with a promotion gate. The contract travels; routes, backends, policy and keys belong to each environment and are edited in place. The plan is shown in words before anything happens, and what is applied is what was shown |
| **Consume** | A catalog with full-text search and facets, products, applications, subscriptions, two keys per subscription for gapless rotation, fleet-wide quotas, and a playground that calls through the gateway without the browser ever seeing a key |
| **Operate** | A fleet view with per-instance digests, telemetry that reports three numbers and never one, an attention evaluator shared by every screen that names what is wrong and links to the fix, per-environment trust anchors so internal backends are verified rather than exempted, and an append-only audit log |
| **Identity** | Local accounts, OIDC (Keycloak), or both. Application membership arrives from directory groups and is re-read on an interval; every membership shows where it came from. One authorization rule: you may change what your applications own, you may read everything, an administrator may change anything |

## What the product does, precisely

**[`openspec/`](openspec/) is the behavioural source of truth**, and the only one. Start at
[`openspec/project.md`](openspec/project.md) — the system baseline: topology, the route map, the
endpoint map, the data model, the canonical algorithms, every constant, every environment variable,
and a capability index naming each spec in one line. Then read the capability you care about at
`openspec/specs/<capability>/spec.md`.

This README is the operator's half: how to run it, deploy it, size it, back it up and upgrade it.
Everything about *what it does* is in the specs, and if the two ever disagree the specs are right.

> Design history — the original architecture proposal, five implementation plans, five reviews, the
> reuse analysis and the hand-test checklists — lived under `docs/` until v1.2.0 and was removed
> when the specs became the contract. The `plan §…`, `design §…` and `[P1-14]`-style markers in the
> source cite those documents; they are still in git. `git log --diff-filter=D -- docs/` finds the
> commit that removed them, and `git show <commit>^:docs/v5-plan.md` reads one.

---

## What it needs

- [Bun](https://bun.sh) 1.5 to run from source, or Docker with Compose to run the images.
- On Windows, WSL 2 with an Ubuntu or Debian VM for the local stack, and
  [PowerShell 7](https://github.com/PowerShell/PowerShell) (`pwsh`) for its scripts and the walkthrough.
- Nothing else. No database server, no cache, no message broker, no runtime packages.

---

## Run it locally, from source

```bash
bun install
```

```bash
pwsh -File scripts/stack.ps1 -Setup
```

```bash
pwsh -File scripts/stack.ps1 -Up
```

`-Setup` is needed once, and installs Bun and Rust. `-Up` seeds the database, mints a token per gateway,
and starts ten processes: five upstreams that know nothing about this platform, the control plane on
`:8080`, and four gateways on `:8081`–`:8084` across three environments. The portal is at
<http://localhost:8080>.

The gateway compiles on Linux only, so the whole stack runs there: `scripts/stack.sh` is the stack, and on
Windows `scripts/stack.ps1` runs it in a WSL VM. The VM is `APIM-Gateway-Lab`, or the one `APIM_WSL_DISTRO`
names. WSL forwards localhost, so every address is the same from Windows. On Linux, call the script itself:
`bash scripts/stack.sh setup`, then `run`, `status` and `down`.

The database, the settings and the logs are in `~/apim-stack` in the VM (`APIM_STACK_DIR`), not in the
checkout. The first start copies the database an earlier version left in `.data/` and leaves the original
where it is; the two are separate from then on. To begin again, stop the stack and delete `~/apim-stack`
(and `.data/apim.sqlite`, or it is copied again).

`-Up` returns once every piece has answered, and always runs the current gateway source, because it asks
Cargo to build first. `-Rebuild` seeds again, which mints new gateway tokens. Configuration changes need a
`-Down` / `-Up` cycle; a change to the web interface alone needs only `bun run build:ui`.

```bash
pwsh -File scripts/stack.ps1 -Status
```

```bash
pwsh -File scripts/stack.ps1 -Down
```

The seed writes `AUTH_PROVIDERS=dev` into `.env.local`, so you can sign in as Alice (administrator),
Pavel (publisher) or Clara (consumer) with one click. That bypass is not a default — no deployment
gets it without naming it. `pwsh -File scripts/demo.ps1` walks the journeys as a script, in two acts.

---

## Deploy it

### Container images

| | |
|---|---|
| `docker/control-plane.Dockerfile` | The portal: the API, the database, the job runner, the compilers, and the built web interface |
| `docker/data-plane.Dockerfile` | The gateway (Rust) |

```
ghcr.io/<owner>/<repo>/control-plane
ghcr.io/<owner>/<repo>/data-plane
```

The images share no runtime state, are versioned independently, and run as a non-root user, read
every setting from the environment and from mounted files, carry a `HEALTHCHECK`, and start with
**no repository checkout**.

**The control-plane image is one compiled program** on a distroless base: no shell, no `curl`, no `bun`. What a
deployment runs beside the server is a command of the program, `/app/control-plane`:

| | |
|---|---|
| `healthcheck` | Exit 0 when `/readyz` answers. The image's own health check |
| `mint-instance <environment> <name>` | A gateway token on stdout |
| `backup <DB_PATH> <KEK_PATH> <destination> [replica]` | One verified database copy |
| `restore-drill [<snapshot> <KEK_PATH>]` | Restore a copy and check it; by default the newest in `BACKUP_DIR` |
| `archive-audit <DB_PATH> <new.ndjson>` | The whole audit log, verified |

Before 1.6.0 these were `bun run scripts/…` and a `curl` health check: a Compose file or a job that still says so
has to change with the upgrade.

NGINX, Bun and Rust are each pinned to one exact version everywhere they are named: Dockerfiles, workflows,
scripts and the ingress. [`test/pins.test.ts`](test/pins.test.ts) fails when one place is left behind, so an
upgrade changes them all.

**What the control-plane image deliberately does not set:** `AUTH_PROVIDERS`. It is required, has
no default, and an image that guessed would make that guess for every deployment at once.

**The gateway** requires `GATEWAY_CP_URL` and a minted token. Use
`GATEWAY_TOKEN_FILE` with a read-only mount readable by UID 1000. Remote control planes should
use an HTTPS origin trusted by the image. See the [gateway operator notes](data-plane/README.md).

**The gateway image takes these values from the control plane:** the body cap, the concurrency and buffer ceilings, the
cache sizes, the JWKS floor, the telemetry bounds and the access-log switches. Those are gateway
settings, held by the control plane and delivered in the configuration document, and a container
that still sets one of their old variables refuses to start naming it.

**The image ships no configuration as a default.** The repository's `config/` is copied to
`/app/config.sample/`. Deploy a copy of its `production/` directory: the files beside it are the local
stack's and permit egress to loopback.

### Rolling a gateway host

Use the gateway release bundle for the standard Linux amd64 HTTP gateway behind NGINX.
Keep the control plane on its own upgrade schedule and check **Wire upgrades and rollback** first.
For direct TLS, a custom proxy or a custom Compose layout use the separate files below.

On each host install Docker with Compose v2 (tested with 2.40), Python 3.10+, OpenSSL 3 and,
for remote upgrades, authenticated GitHub CLI. Sign Docker into GHCR if needed. Work in a
private, persistent site directory. Keep the same Docker context, working directory and
exported `COMPOSE_PROJECT_NAME` (default `apim`) for every invocation. Use the same project
as the existing gateway so its named volume is reused. Keep shell overrides out of this session.

1. Prepare `.env` using the gateway and ingress settings below. Use absolute paths for
   `GATEWAY_TOKEN_PATH` and `INGRESS_TLS_DIR`. Set `TRUSTED_PROXY_CIDRS=172.30.250.2/32` for
   this layout. Use stdout or a writable path under `/var/lib/apim` for file logging. The root
   filesystem is read-only. For diagnostics use Docker logs and
   `docker exec <container> /usr/local/bin/apim-gateway healthcheck`.
2. Provide three executable, repeatable site hooks. Each runs in this directory and exits zero
   on success. `./drain` takes this host out of rotation and waits for active traffic to drain.
   `./resume` returns it to rotation. Allow up to five minutes for each. `./probe` has 90 seconds
   to check a safe published API and its expected response through **this host** over HTTPS.
   Retry briefly for DNS and configuration convergence. Keep credentials in protected files.
   For example, adapt this probe to a route returning exactly `ok` and set the local address
   to the one published by ingress.

   ```bash
   #!/usr/bin/env bash
   set -euo pipefail
   for attempt in {1..10}; do
     if body=$(curl --noproxy '*' -fsS --max-time 5 --resolve api.example.com:443:127.0.0.1 \
         -H @probe-header https://api.example.com/check) && [[ $body == ok ]]; then exit 0; fi
     sleep 2
   done
   exit 1
   ```

3. Bootstrap from a trusted release. Verify the checksum against a trusted value before
   executing the archive. Keep the verified zip as the host tool. Replace it with a verified
   newer copy when updating the tool itself. The command accepts versions without a leading v.

   ```bash
   gh release download "v$version" -R zateckar/apim -p 'apim-gateway.zip*'
   sha256sum -c apim-gateway.zip.sha256
   printf '%s  apim-gateway.zip\n' "$trusted_sha256" | sha256sum -c - || exit 1
   python3 apim-gateway.zip upgrade "$version" --archive apim-gateway.zip --sha256 "$trusted_sha256"
   python3 apim-gateway.zip status
   ```

   For an existing Compose deployment, save its files and exact image references first,
   review differences and append `--adopt` on first install. The first install has no managed
   fallback. Provision the probe API and another serving replica before draining the first host.
   A single host needs a maintenance window.

4. Roll one host at a time. Wait for healthy service and confirm traffic before proceeding.

   ```bash
   python3 apim-gateway.zip upgrade "$next_version"
   python3 apim-gateway.zip status
   # To revert a completed change
   python3 apim-gateway.zip rollback
   ```

Keep `.apim/` and both images locally for offline rollback. Keep the site settings and secrets
stable across the upgrade. Check the command exit status even if automatic rollback succeeds.
If status shows `pending`, check traffic routing, repair the cause and run
`python3 apim-gateway.zip recover`. This drains again and restores the last committed version,
or retries the first install. If resume failed, the load balancer may already be sending traffic.
Check the actual pool before any manual action. This procedure leaves control-plane data alone.

### Compose, on a clean machine

Run the control plane and the gateway as separate services.

| | |
|---|---|
| [`docker-compose.control-plane.yml`](docker-compose.control-plane.yml) | The portal. Holds state, one writer, one volume worth backing up, does not scale |
| [`docker-compose.data-plane.yml`](docker-compose.data-plane.yml) | The gateway (Rust) |
| [`docker-compose.ingress.yml`](docker-compose.ingress.yml) | NGINX with your certificate, the one public way in to either |

A single file would imply the two move and scale together, and they do not. In any real deployment
they are on different hosts — the portal beside its backup schedule, the gateways beside the
traffic. Both declare the project name `apim` and a network called `apim`, so passing both to one
`docker compose` merges them into one project on one network.

Each file pulls a published image. `APIM_VERSION` names the tag, the same one for both planes. It defaults to
`main`, which moves with every push; for production set a [release](https://github.com/zateckar/apim/releases), or `sha-<commit>`.
To test the gateway image from this checkout, build it with
`docker build -f docker/data-plane.Dockerfile -t ghcr.io/zateckar/apim/data-plane:main .`.

Point the ingress at replicas that pass `/readyz`, and watch the unsupported route and operation counts
on `/healthz`: a snapshot that names a route or operation the gateway does not support withdraws readiness, and
the affected endpoints refuse requests rather than proxy them. [The gateway notes](data-plane/README.md)
say how to read and clear that state. Use separate Compose project names, published ports, and minted instance
tokens to run more than one pool on one host.

Each file lists **every** variable its plane reads, in two groups — the ones with no default, which
compose refuses to start without and names, and the ones with one. Nothing is missing and nothing
is surplus: [`test/compose-env.test.ts`](test/compose-env.test.ts) fails when a file names a
variable its plane does not read, or omits one it does.

**On one machine:**

```bash
cp .env.example .env
```

Two values have no default and compose stops before it creates a container without them:
`AUTH_PROVIDERS` (the example ships `local`) and `BOOTSTRAP_ADMIN_PASSWORD`, which you set. Twelve
characters minimum; the control plane refuses to start with a shorter one rather than exempting the
account that has every permission from the policy it enforces. `GATEWAY_CP_URL` is already
`http://control-plane:8080` in the example, which is correct for this case and wrong for the next one.

```bash
docker compose -f docker-compose.control-plane.yml up -d
```

```bash
mkdir -p .secrets && docker compose -f docker-compose.control-plane.yml run --rm --no-deps control-plane mint-instance dev dev-1 > .secrets/dev-1
```

```bash
chmod 600 .secrets/dev-1
```

```bash
docker compose -f docker-compose.control-plane.yml -f docker-compose.data-plane.yml up -d
```

Then <http://localhost:8080>, sign in as the bootstrap administrator, and choose a password. The one
from `.env` is in a file, in a shell history and in `docker inspect`, so the portal will not let it
be kept.

**With TLS, which every real deployment needs:** put the certificate chain and its key, valid for both names,
in `.secrets/ingress/tls.crt` and `tls.key`, and set in `.env`:

```
PUBLIC_URL=https://portal.example.com
INGRESS_PORTAL_HOST=portal.example.com
INGRESS_GATEWAY_HOST=api.example.com
TRUSTED_PROXY_CIDRS=172.30.250.2/32
```

```bash
docker compose -f docker-compose.control-plane.yml -f docker-compose.data-plane.yml -f docker-compose.ingress.yml up -d
```

The ingress gives the shared network a fixed subnet, `172.30.250.0/24`, so the gateway can trust the
forwarded headers of that one container. When you add it to a deployment that already runs, `down` the project
once first (volumes stay). NGINX answers nothing under any other name, and `/healthz` and `/readyz` of the
gateway answer 404 through it. After renewing the certificate, run `nginx -s reload` in the container.

The gateway's name answers only paths that begin with a domain or `/kafka-proxy`; NGINX answers 404 to the rest, so
scanners do not reach the gateway. Anything published elsewhere needs its first segments in `INGRESS_EXTRA_PATHS`, as in
`legacy|old-api`. Addresses that `migration/` rewrites need nothing.

Podman runs the same files with `docker-compose` v2 on its socket (`systemctl enable --now podman.socket`,
`DOCKER_HOST=unix:///run/podman/podman.sock`). The network needs netavark with aardvark-dns, not the older CNI
plugins. Netavark before 1.5 (Ubuntu 24.04 and Debian 12 have 1.4) publishes on `0.0.0.0` without ever forwarding
it: set `INGRESS_BIND_ADDRESS` to the host's own address there. Podman 4's `podman-restart.service`
starts only `restart: always` containers after a reboot, and these are `unless-stopped`: enable it with a drop-in
that adds `ExecStart=/usr/bin/podman start --all --filter restart-policy=unless-stopped`.

`bash scripts/smoke-compose.sh` starts exactly this from the published images with a throwaway certificate,
publishes an API, calls it through the ingress and removes everything. CI runs it on every image pair.

**On separate hosts:** run the control-plane file on the portal's host, exactly as above through the
mint step. Copy the minted token to the gateway's host, then there:

```bash
GATEWAY_CP_URL=https://portal.example.com DP_NAME=prod-1 docker compose -f docker-compose.data-plane.yml up -d
```

`GATEWAY_CP_URL` has **no default** in the gateway file. A gateway that silently polled a service
name that does not resolve on this host would look like a network fault rather than a missing
setting.

When a company authority signed the portal's certificate, both images need its root: the gateway to poll the
portal, the control plane for the playground. Append the root to a copy of a system bundle and mount it over
theirs with one more compose file:

```yaml
services:
  gateway:            # and the same for control-plane
    volumes: ["/etc/apim-ca.crt:/etc/ssl/certs/ca-certificates.crt:ro"]
```

### Before production

- [ ] `APIM_VERSION` names a release or `sha-<commit>`, not `main`.
- [ ] `APIM_CONFIG_DIR` names your copy of `config/production`, with your host names in `targets.json` and your
      issuers and denied ranges in `integrations.json`.
- [ ] `AUTH_PROVIDERS` is `oidc,local`, and a real token has been checked against the two claims below.
- [ ] `PUBLIC_URL` is the HTTPS name users open.
- [ ] Only the ingress is reachable from outside, and `TRUSTED_PROXY_CIDRS` names it and nothing else.
- [ ] Private certificate authorities are uploaded on **Trust**, and callers' authorities with their CRLs are on
      the ingress if you use client certificates.
- [ ] `BACKUP_DIR` is on another volume, a restore has been rehearsed, and `kek.key` is stored elsewhere.
- [ ] At least two gateways per environment that must not go down, each with its own token.
- [ ] The global rules on **Global policy** are the ones you want before owners publish.
- [ ] `LOGS_PROVIDER`, `LEANIX_PROVIDER` and the Kafka variables are set, or you accept that those screens show
      simulated data, which they say.
- [ ] Alerts watch `/readyz` of both planes, disk space, and backup age.

### Three things that are easy to get wrong

**Mint before you bring the gateway up.** Compose binds `.secrets/dev-1` as a read-only file.
If the host user differs from UID 1000, grant the container user read access before starting it.

**Give each gateway its own service or Compose project.** Each instance needs its own
`DP_NAME`, minted token and published port. Give each instance its own cache volume.

**There is deliberately no sample backend service.** `tools/` is excluded from the images, because a
published image should not carry a toy HTTP server — so a service pointing at one could not start.
To exercise the whole product against something, run the local stack from source instead.

---

### Exposure

Both compose files publish their ports on the loopback interface only (review 2026-12-11 §R2): the
portal on `127.0.0.1:8080` and a gateway on `127.0.0.1:8081`. Nothing here is meant to be reached from
the internet directly. The public path is the TLS ingress: `docker-compose.ingress.yml`, or your own NGINX
with the settings in [`data-plane/README.md`](data-plane/README.md).

Callers with client certificates are verified at that ingress too, against every private authority you
list, with revocation. `scripts/client-crl.sh` keeps the CRLs current from a timer; the configuration is
in the same file, under *Client certificates from several authorities*.

When the ingress is on another host, set `BIND_ADDRESS` in `.env` to the private interface address
that host can reach. `BIND_ADDRESS=0.0.0.0` publishes on every interface, and is only right when
something in front has already taken the traffic and the host's firewall says so. `PUBLIC_URL` is the
origin users see, which is the ingress's, not the portal's port.

Nothing else in the repository relied on the old all-interface publishing. The lifecycle harness binds
loopback itself, and realworld runs its containers with host networking and binds its own addresses
(`RW_BIND`, `DP_BIND_IP`), so it is unaffected. A deployment that used to reach `:8080` or `:8081` from
another host has to set `BIND_ADDRESS` to do so.

## Configure it

**The full environment contract is in [`openspec/project.md`](openspec/project.md) §
*Environment Variables*** — every variable for both planes, its default, and what it does — with the
refusals checked at boot listed beside it. It is not repeated here, because a contract stated twice
is a contract that drifts. What follows is the part that needs judgement rather than a lookup.

### Signing in

`AUTH_PROVIDERS` is **required**, ordered, and closed — an ordered subset of `local,oidc,dev`. There
is no default: a deployment that forgets it does not boot, and the error names the variable and its
three legal values. This is the one place a fallback would be catastrophic.

**Local accounts** — usernames and argon2id passwords held by the portal. For deployments with no
directory, for air-gapped environments, and as the way back in when the identity provider is
misconfigured.

```
AUTH_PROVIDERS=local
PUBLIC_URL=https://portal.example.com
BOOTSTRAP_ADMIN_USERNAME=admin
BOOTSTRAP_ADMIN_PASSWORD=<twelve characters or more>
```

The bootstrap administrator is created once, only while the directory is empty, and always with
"must change the password at first sign-in".

**An identity provider** — authorization code + PKCE, owned end to end by the control plane. The
browser never sees a token; it gets the same session cookie local sign-in produces. The identity
token's signature is verified against the issuer's key set, along with the nonce, issuer, audience,
expiry and not-before.

```
AUTH_PROVIDERS=oidc
PUBLIC_URL=https://portal.example.com
OIDC_ISSUER=https://keycloak.example.com/realms/portal
OIDC_CLIENT_ID=integration-portal
OIDC_REDIRECT_URI=https://portal.example.com/auth/callback
```

**Both, which is usually right:** `AUTH_PROVIDERS=oidc,local` — single sign-on for people, plus a
few local administrators for the day the provider is unreachable. The order is the order the buttons
appear in. `OIDC_CLIENT_SECRET` is optional (absent means a public PKCE client, the Keycloak default
for this shape).

### The two claims, and the three shapes they come in

Everything about who somebody is comes from two claims, each named by a dotted path, and each read
in whichever of three shapes the realm happens to issue.

```
["/apim/orders", "/apim/platform"]         a list of group paths
"orders platform"                           one space-separated string
{ "api.developers": ["ORDERS", "EAI"] }     a role → applications map
```

The first two are the same thing written differently. The third is a realm that **scopes its roles
per application**, and it is read in opposite directions for the two questions:

| | Reads | `{ "podp.admin": ["PODP"] }` gives |
|---|---|---|
| `OIDC_GROUP_CLAIM` | the map's **values** — what the person may act on | `PODP` |
| `OIDC_ROLE_CLAIM` | the map's **keys** — what they hold | `podp.admin`, and `PODP.podp.admin` |

Each key is offered bare *and* qualified by every application it applies to, because a realm may
spell its administrator grant either way and there is no way to tell which from inside a token.

**Holding any role for an application is membership of that application.** This product's
applications have members and administrators and nothing in between, so a realm that distinguishes
`api.readers` from `api.developers` for the same application collapses to one membership here. If
that distinction has to survive, it has to survive as two applications.

For a realm of this shape the settings are:

```
OIDC_GROUP_CLAIM=apps_with_role
OIDC_ROLE_CLAIM=roles                # or apps_with_role, if the grant is only in the map
OIDC_ADMIN_ROLE=PODP.ADMIN
```

and each application's source group is the **application name** — `PODP`, `MVIS` — matched
case-insensitively.

**Choose `OIDC_ADMIN_ROLE` carefully.** It names one role that makes somebody an administrator of
the *whole portal*: every application, the gateway fleet, the trust store, the audit log, the
directory. In a realm where each application has its own admin role, that means picking the platform
application's admin role specifically. Naming a role many applications carry would make every one of
their admins a portal administrator.

**If the claim path is wrong, nothing fails.** Everybody signs in, everybody is in no application,
and there is no unmapped group to report because there was no group — which looks exactly like
"these people have not been granted access yet". The portal therefore tells the two apart: a user
whose token carried no groups at all is told so on their account page, in those words, rather than
being left to look like an ungranted user. **Decode a real token before trusting the defaults.**

On the Keycloak side: a client with the standard flow enabled and **PKCE required**; the exact
`OIDC_REDIRECT_URI` registered; a role for administrators matching `OIDC_ADMIN_ROLE` and a mapper
putting it wherever `OIDC_ROLE_CLAIM` points; whatever carries ownership mapped into the claim named
by `OIDC_GROUP_CLAIM`; and `offline_access` in the client's scopes, or there is no refresh token and
roles and memberships stop being re-read. Groups map to applications that already exist and never
create one — unmatched group names are shown to administrators on the Applications screen, so "half
my department can see nothing" has a visible cause and a one-click fix.

### The six values sized from traffic

The right number for each is a property of your traffic. The defaults were measured with large bodies and slow backends
on four vCPUs (4,096 requests at once, a 512 MiB buffer, bodies up to 48 MiB) and need a gateway container of
2.5 GiB. A gateway with less keeps its buffer to a fifth of its container's limit by itself, and `/healthz` shows what
it enforces. In one of 1.5 GiB also set `maxConcurrentRequests` to 1,024, or the kernel kills the gateway under
overload. Give it no less than 480 MB with bodies of 48 MiB. Socket buffers count against the container's limit, so watch the container's
memory and not the process's.
Each fails in a way that looks like something else, which is why they are together in one table.

Five of the six are **gateway settings**, not environment variables: they are set on the portal's
Gateway settings screen for the whole fleet, one environment or one gateway, and reach each replica
on its next poll without a restart. Sizing them is still the operator's job; finding them is no
longer a matter of knowing which container to edit.

| | The rule | What a wrong value looks like |
|---|---|---|
| `maxBodyBytes` (setting) | The largest body any route on this gateway must accept | `413` on a legitimate upload |
| `validate.always.maxBodyBytes` (per route, in policy) | That route's largest body, at or below the above | `413` on one API while the others are fine |
| `blockingBufferBudgetBytes` (setting) | At least the route's `maxBodyBytes` × the number of concurrent blocking requests you mean to absorb, and a third more: a quarter of it is kept for responses | `503` on a route that was validating fine yesterday |
| `maxConcurrentRequests` (setting) | At least peak requests-per-second × the worst backend latency you mean to absorb | `503` shed too early when a backend degrades |
| `concurrency.maxInFlight` (per route, in policy) | That route's requests-per-second × its p99, plus headroom | One sick backend fills the whole instance |

When one of them is reached the caller gets an answer it can act on, in the API's own error format (JSON, a SOAP
Fault or a JSON-RPC error), never a dropped connection:

| Status | `Retry-After` | Meaning |
|---|---|---|
| `429` | yes | This caller has used up its own rate limit or quota |
| `503` | yes | The gateway, the route or its backends have no room now. The request was not processed, or its method is safe to repeat |
| `503` | no | The buffer was full when the backend's answer arrived. The backend has acted, so a write must be checked before it is sent again |
| `504` | no | The backend took longer than the route's timeout |
| `502` | only for `GET`, `HEAD` and `OPTIONS`, from the ingress | The backend, or a gateway that was stopped, ended the exchange without an answer |

Three things that are easy to get wrong about these:

**`maxBodyBytes` is per instance, not per route.** Raising it for one large-upload API raises the
ceiling for every API on the gateways the layer you set it on reaches. The per-route number that
should actually differ is the policy's own `validate.always.maxBodyBytes`.

**`nofile` must be at least four times `maxConcurrentRequests`.** Each held request keeps a client
socket and an upstream socket, and a container's default limit of 1024 is reached long before any
ceiling set on the portal. A stream holds its pair for its whole life, so `maxConcurrentUpgrades`
counts against the same budget. The compose file sets `nofile` to 32768 for this reason — and since
the ceiling is now raised from a browser rather than from that file, check the two against each
other when you raise it.

**A route's `timeoutMs` covers the whole upstream exchange, including streaming the request body
up.** So a large upload from a slow client needs a timeout that covers the transfer, not just the
backend's thinking time. It does *not* bound a passthrough stream — those are bounded by their own
maximum connection seconds, idle timeout and byte ceiling instead.

The measured behaviour behind all six is in `reports/gateway-capacity.md`.

### The two mounted files

Both are read at startup, and both are mounted rather than baked in, because they are the parts that
differ per deployment. Their shapes are in `openspec/project.md` § *Configuration Files*.

**`TARGETS_FILE`** — one target per environment and gateway name: the addresses the portal believes that
environment's gateways answer on. It is what the playground composes a URL from, and what the
Gateways screen groups instances under.

For each gateway, declare the NGINX HTTP limits in its target's `config` alongside `gatewayUrls`.
The following values match `config/ingress/nginx.conf.template` and `realworld/edge-nginx.conf`, and apply when the declaration is omitted,
including on gateways added through the portal.

```json
{
  "nginx": {
    "clientMaxBodyBytes": 50331648,
    "clientBodyTimeoutSec": 180,
    "proxyReadTimeoutSec": 250,
    "proxySendTimeoutSec": 250
  }
}
```

Set only the fields that differ. Use `"nginx": false` for direct connections as in the workstation
file. For several HTTP proxies use the smallest limit in the path. Match `client_max_body_size`
in bytes and `client_body_timeout`, `proxy_read_timeout` and `proxy_send_timeout` in seconds.
Keep `proxy_request_buffering off` and allow `X-Accel-Buffering` on streaming paths.
Leave time for network overhead between the API timeout and the proxy read timeout.

Restart the control plane after editing the file. Check the declarations on the gateway detail
page or in the gateway picker.
The control plane neither discovers nor rewrites the running proxy configuration. Review existing
routes before lowering limits, since declarations are checked on writes and activation and do not
retroactively withdraw a release. See [policy checks](openspec/specs/api-policy-controls/spec.md).

**`INTEGRATIONS_FILE`** — what a policy may refer to *by name* and an application may not register
for itself, plus the networks nothing may reach: the denied CIDR ranges, registered JWT issuers and
their key sets, registered token providers for backend authentication, registered shared secrets and
HMAC schemes, the ceilings on XML and validation work, and the maximum length of a TLS exception.

**Messages up to 48 MiB need one limit: the route's own `validate.always.maxBodyBytes`** (1 MiB when unset), and for
SOAP also `validate.always.xml.maxElements` (100,000 when unset). The smallest limit applies, and above 48 MiB all
of them have to be raised: the gateway setting `maxBodyBytes`, `client_max_body_size` in NGINX with its declaration, and in
this file `validationCeilings.maxBodyBytes` and, for SOAP, `xml.maxBytes` and `xml.maxElements`. Over it a request gets
413, and a response that is validated in blocking mode 502. A file written before version 1.5.5 may still say 8 MiB
(`8388608`), which then applies. These are the defaults:

```json
"xml": { "maxBytes": 50331648, "maxElements": 2000000 },
"validationCeilings": { "maxBodyBytes": 50331648 }
```

This is the file that makes the policy vocabulary safe: an owner can say "require a JWT from the
corporate issuer", and cannot say "fetch this URL" or "trust this key I am pasting in".

It is not the only source of a `credentialRef`. Applications keep their own passwords,
API keys and HMAC pairs in the control plane's database, encrypted under the KEK, and manage them
on the portal's Credentials screen without an operator — a policy names one as
`app:<applicationId>:<name>`. Only the references that resolve to a URL the gateway itself
*fetches*, `issuers` and `tokenProviders`, are still exclusively yours; those are the ones where
registering an entry decides what the estate believes, or where a client secret is sent.
`sharedSecrets` and `hmacSchemes` are still read, and are still the right place for a credential
several applications share. Nothing in an existing file needs changing.

`denyCidrs` is applied after DNS resolution to every URL an owner writes. Deny `169.254.0.0/16` —
the instance metadata service — and loopback; the control plane adds its own `PUBLIC_URL` origin
without being told. Do **not** deny RFC1918 wholesale unless your backends really are all external:
`10.0.0.0/8` and the rest is where most internal backends live, and denying them refuses almost
every legitimate binding.

Blocking a specific **host** is not done here. That is an administrator action in the portal, on
`/trust` → *Blocked backends*, where it takes effect on routes that are already running rather than
only on the next one written. Rules there are the estate's stated position and are audited; this
file is the part no portal action can widen.

Start from [`config/production/`](config/production/), which the compose file mounts until `APIM_CONFIG_DIR` names
your copy. The two files directly under `config/` permit egress to loopback so the local stack works. **Do not
deploy those.**

---

## Operate it

### Dependency, change and request diagnostics

Open **Dashboard → Explore dependencies and migrations** in the selected environment.
The application view uses `GET /api/management/applications/:applicationId/integrations`.
The estate view uses `GET /api/management/admin/integrations`. Both require the signed-in
session and `?environment=dev` or another configured stage. Page numbers start at zero.
Only administrators can change estate quality checks or the poll rollout. The administrator
objectives endpoint also serves Prometheus text at
`/api/management/admin/objectives?environment=dev&format=prometheus` under the same authorization.
Its targets are advisory. Missing or partial measurements produce unknown results.

- Compare declared access with recent requests. No observation means unknown. The Kafka
  observer checks claimed topics and literal topic grants and reports incomplete reads. It never
  adopts a remote topic, deletes an unexpected grant or issues a replacement credential.
- Announce a released successor with a target date. Subscribers can acknowledge it and request
  access through the normal approval process. An acknowledgement never grants access.
- Review affected subscriptions before promotion. An owner may schedule an ordinary promotion
  one minute to 30 days ahead. The server stores encrypted inputs, checks the reviewed plan and
  current authority when due, and refuses a changed or expired plan. A pending schedule can be
  cancelled in the same dialog. Notifications use the configured integration outbox.
- Use Logs to inspect recorded decisions. For an anonymous REST simulation, enter a method,
  sample path and IP in the dependency view. A connected gateway checks the active route and
  admission rules. It stops before any check needing identity, state or a backend. The answer
  expires after one minute and belongs to the requesting user.
- Save named REST checks in the Playground with sample path IDs and expected results.
  Manual, hourly and post-promotion runs send real GET or HEAD requests and consume quota.
  Choose operations known to be safe to repeat. Kafka read checks run locally on selected
  records, including historical reads. They do not consume additional messages.
- Open a completed change in Activity to preview compatible timeout, concurrency and circuit
  breaker limits against the current configuration. Confirm the preview to queue a new change.
  Restoring limits leaves the live revision, backend, credentials and grants in place.

### Enrolling a gateway

A gateway needs a token proving it is allowed to exist. There are two ways to get one and they mint
the same thing: from the portal (Gateways → the environment's target → mint an instance token, shown
once), or from a shell on the control-plane host, for a deployment with no browser:

```bash
docker compose -f docker-compose.control-plane.yml run --rm --no-deps control-plane mint-instance dev dev-1 > .secrets/dev-1
```

The token goes to stdout **alone**; everything else goes to stderr, so the redirect above writes a
file containing the token and nothing else. The mint is capped per target, audited, and stored only
as a hash.

There is deliberately **no enrolment secret** and no way for a gateway to enrol itself. That would
be a second credential to protect, with no owner and no revocation story, to save one command.

**Revoking** an instance token stops that gateway at its next poll. This is the one thing that fails
closed: a gateway out of contact with the portal keeps serving its last-good configuration
indefinitely, but a gateway whose token was revoked stops.

### A real Kafka

Kafka is simulated until a stage names a Confluent REST Proxy. Set `KAFKA_REST_URL_<ENV>` (and
`KAFKA_CLUSTER_ID_<ENV>` if the proxy fronts more than one cluster) for each Kafka stage that has a
cluster. From then on that stage's topics are created and resized on the broker, grants become ACLs,
revocations delete them, and the playground reads and writes on that broker over the Kafka protocol,
as the grant's own principal. Stages without the variable stay simulated, and the portal says which
is which (`kafka-workspace`).

The REST Proxy must reach the broker as a **super user**, because it creates topics and ACLs for
everybody. Consumers connect to the broker directly, on the mTLS and OAuth listeners
(`KAFKA_BOOTSTRAP_<ENV>`, `KAFKA_MTLS_PORT`, `KAFKA_OAUTH_PORT`), where the authorizer enforces those
ACLs. Principals are compared as strings, so an mTLS principal is the DN in RFC 2253 form, and the
broker's `ssl.principal.mapping.rules` must stay `DEFAULT`.

The REST Proxy has no authentication of its own, so it sits behind an **mTLS front** that admits one
certificate subject: the portal's super-user. Upload that certificate (and its key) to the platform
application in the stage, register the CA that signed the front's certificate as a trust anchor
there, and pick the certificate for the shared Kafka proxy on *Kafka REST Proxy*. The control plane
presents it for every topic and ACL call, and the shared proxy presents it for every record. Keep the
REST Proxy itself on a network only the front reaches.

Topics bigger than size S need the cluster's free space, which the portal reads from the estate's
metrics in ELK: the logs provider must be `elk`, the brokers' filesystems must be shipped as
`system.filesystem` documents (Metricbeat's system module) into `KAFKA_CAPACITY_INDEX` (default
`metrics-*`) with `host.name` equal to the broker host the REST Proxy reports, and a reading must be
younger than thirty minutes. Without that, only size S can be created on a real stage — the
predecessor's fallback — and the wizard says so (`kafka-workspace`, "Topic size limits and cluster
capacity gate").

The playground needs the stage's bootstrap host (`KAFKA_BOOTSTRAP_<ENV>`), the CA of the broker's
certificate as a trust anchor, and, to try OAuth grants, the identity provider's token endpoint
(`KAFKA_OAUTH_TOKEN_URL_<ENV>`). The control plane must reach the broker's two listeners.

For a lab broker, `scripts/kafka-lab.sh` runs one with Docker or Podman (`DOCKER=podman`), on Linux
or in WSL:

- KRaft Kafka 3.9 with an mTLS listener on 9400 and a SASL_SSL OAUTHBEARER listener on 9800, using
  the ACL authorizer with nothing allowed by default (`docker/kafka/server.properties`);
- the Confluent REST Proxy, reachable only through an NGINX mTLS front on 8443 that admits
  `CN=integration-portal,O=Integration Portal Lab` (`.data/kafka-lab/portal-admin.*`,
  `docker/kafka/rest-front.conf`);
- a small client-credentials token server on 9810 (`tools/kafka-oauth`).

```bash
bash scripts/kafka-lab.sh up                    # certificates and CA under .data/kafka-lab, then start
bash scripts/kafka-lab.sh client "CN=ABC123X,O=SKODA AUTO a.s."   # a client certificate for a principal
bash scripts/kafka-lab.sh oauth-client my-app   # an OAuth client; its secret is printed once
KAFKA_REST_URL_TEST=https://127.0.0.1:8443 KAFKA_BOOTSTRAP_TEST=127.0.0.1 \
  KAFKA_OAUTH_TOKEN_URL_TEST=http://127.0.0.1:9810/oauth2/token bash scripts/stack.sh run
KAFKA_LAB_REST_URL=https://127.0.0.1:8443 bun test test/kafka-lab.test.ts   # the journey, against it
```

Set `KAFKA_PUBLIC_HOST` to the VM's name when clients connect from another machine. `down` keeps the
broker's volume, and `purge` drops every topic and ACL.

### Health, readiness and what each answer means

| | | |
|---|---|---|
| Control plane | `/readyz` | Can this process serve? It reads the schema version out of the database, so it answers what a load balancer is actually asking rather than only "is the socket open" |
| Control plane | `/healthz` | Is the process alive |
| Gateway | `/healthz` | Is it listening, **and** has it activated a configuration — reported as two separate facts |

The gateway's answer is the one worth reading carefully. `configDigest: null` means it has never
successfully applied a configuration: it is listening and it can serve nothing. A gateway that has
lost contact with the portal but is still serving its last-good document reports a digest and is a
*working* gateway — a control-plane outage is not a traffic outage, and the health answer must not
say otherwise.

A gateway that restarts asks the portal first, so that a revoked one never serves what it saved. When the
portal cannot be reached it starts from its own disk after at most ten seconds, and `/readyz` answers 503
until then. Restart gateways one at a time during an outage.

A gateway that has downloaded a configuration and **refused to activate it** — because it references
a compiled validator it cannot fetch, or because its settings name a ceiling this container's
runtime will not honour — keeps serving the previous one and reports why, and the Gateways screen
shows it as blocked with the reason. `/healthz` also reports the settings actually in force on that
replica, which is how you tell a refusal apart from a change that simply has not arrived yet.

### The access log, and shipping it

Every gateway writes one JSON line per request, for every request, and there is no setting that
thins that — the lines are a compliance record, so the `accessLog` setting switches the log off
entirely rather than sampling it. Size the destination for the whole of your traffic, not a
fraction of it. Switching it off is the one gateway setting behind a typed confirmation, and it is
written to the audit trail named as sensitive.

Unset, the lines go to standard output and the container's log driver collects them. That is the
right answer when something else on the host already ships stdout. Point `DP_ACCESS_LOG_PATH` at a
file on a mounted volume when a shipper — Logstash, Filebeat — tails the file instead:

| | |
|---|---|
| `DP_ACCESS_LOG_PATH` (env, per container) | **One path per instance.** Two gateways writing one file would interleave their buffers and race each other's rotation, so put `DP_NAME` in the path. This is why it stayed a variable rather than becoming a fleet setting |
| `accessLogMaxBytes` (setting) | How large the live file grows before it is rotated. `128 MiB` by default |
| `accessLogKeep` (setting) | How many rotations are kept. `5` by default, so the volume has to hold `(max(keep, 1) + 1) × maxBytes` — about 768 MiB at the defaults, per instance. At `0` one rotated file is still kept |

**The gateway rotates the file itself, and does not want `logrotate` doing it too.** It renames and
reopens (`access.log` → `access.log.1` → …), which is the mode a tailing shipper handles correctly:
it finishes the renamed inode and then follows the new file. An external rotator truncating in
place loses whatever the shipper had not read yet. If you already run `logrotate` on this host,
exclude this path.

The lines are buffered and flushed by size and by a quarter-second interval, so a gateway at rate
does not make one syscall per request. An orderly shutdown flushes; a `SIGKILL` loses whatever was
still in the buffer. That is the trade, and it is the same one every proxy that does not write
through makes.

The gateway handles `SIGTERM` from `docker stop` and `podman stop`. It stops accepting work,
drains in-flight requests within its deadline, and flushes the log before it exits. Use the
container stop timeout under Upgrading to give the gateway its full drain period.

`openspec/project.md` § The Access Log Line is the field list and what each one lands in on the ELK
side. Two things about its contents are worth knowing before you build a dashboard on it: **no
request or response header is ever in a line**, so there is no field to map for `Authorization` or
an API key, and credential-shaped query parameters arrive with their values already replaced.
Bodies are absent unless somebody has opened a capture window on that API from the portal's Logs
tab — an hour at most, 8 KiB at most, audited, and visible to every reader of the portal while it
is open.

### Backup and restore

Two things, and losing either is not recoverable:

| | |
|---|---|
| The database | `DB_PATH` — everything anybody has decided |
| The key-encryption key | `KEK_PATH` — without it, the encrypted contents are unrecoverable and the portal will not start |

**Back them up together and store them apart.** A backup of one without the other is not a backup:
the database without the key yields no subscription key, no client identity and no backend
credential; the key without the database is a file of random bytes.

In the control-plane compose file both live on one volume, which is convenient and is why this is
stated so plainly. In anything longer-lived, the key belongs in a secret store and the database in a
backup.

**Take the database copy with the backup script, not with `cp`.** The database runs in WAL mode, so
committed pages can still be in `apim.sqlite-wal` while the portal is serving. A file copy of
`apim.sqlite` taken then is a database that is missing them. The script writes a consistent copy with
`VACUUM INTO` and reads it back:

```bash
# On a host that runs the portal from source; the paths are DB_PATH and KEK_PATH.
bun run scripts/backup.ts .data/apim.sqlite .data/kek.key backups/apim-$(date -u +%Y%m%dT%H%M%SZ).sqlite

# In the compose deployment, the image has the same command. UID 1000 has to be able to write to ./backups.
docker compose -f docker-compose.control-plane.yml run --rm --no-deps -v "$PWD/backups:/backups" control-plane \
    backup /data/apim.sqlite /data/kek.key /backups/apim-$(date -u +%Y%m%dT%H%M%SZ).sqlite
```

To schedule backups, mount a private writable directory and set `BACKUP_DIR` to it. Optionally
set `BACKUP_REPLICA_DIR` to an independent mounted volume. Both need hard-link support. The
first run starts at boot. `BACKUP_INTERVAL_SEC` defaults to 3600 and accepts 60 through 86400.
Set `BACKUP_KEEP` to the number of verified scheduled files to retain per destination (default
48, minimum 2). Rotation runs only after successful verification and any requested replication.
Files missing from disk do not count toward the minimum. The scheduler skips replaced files,
manual exports and snapshots absent from its ledger, including older installs and some files
left by an interrupted publication. Inspect those separately. Configure free-space alerts on
both volumes and escrow the matching key separately. The administrator dashboard shows age since the start of the
last fully verified snapshot in this process and the database drill duration. A drill excludes
service startup, external integrations and routing. A replica is a cold recovery copy. Fence
the old writer before starting a replacement and reconcile revocations before admitting traffic.


Every backup performs a disposable database restore. Allow temporary disk space for a second
copy. The destination filesystem must support hard links. To rehearse again against a stored copy,
run `bun run scripts/restore-drill.ts backups/apim.sqlite .data/kek.key`, or `/app/control-plane restore-drill` in
the running container for the newest scheduled one. The JSON report includes
elapsed milliseconds, schema version, verified ciphertext count and checked unpruned revision count.
The drill decodes retained definitions, validates model and operation index JSON and checks recorded
source lengths. Schedule the backup command
with a fresh filename for each run and alert on nonzero exit or stale backups. Keep the application
and gateway checks below as part of the full recovery exercise.
Copy `kek.key` to a different store yourself, and keep it there.

**The key is checked against the database at every start.** An installation records a verifier, a
known value encrypted under its key (migration 29, `kek_verifier`). At startup the portal decrypts it,
and refuses to start when the key does not open it, naming the file. A missing key file on an
installation that has encrypted contents is also a refusal: the portal used to generate a new key in
that case, answer its health check, and fail every gateway poll that needed a subscription key. A
key is generated only for an empty installation. An installation older than migration 29 gets its
verifier on the first start under the key that opens its existing secrets, and a key that opens
none of them is refused.

### Fenced recovery

1. Stop or fence **every** writer and standby and isolate external integrations and ingress.
   Preserve the old directory including its WAL and SHM for investigation. Use a fresh directory
   with the verified standalone snapshot at `DB_PATH` and its matching key at `KEK_PATH`.
2. Run `CONTROL_PLANE_RECOVERY_ONLY=1 bun control-plane/src/server.ts` with that configuration
   as a one-off process. It inspects a disposable copy, reports pending work and exits without
   binding a port, acquiring the writer lease or dispatching work. It rejects outstanding WAL or
   journal contents. Do not configure this mode on a service with automatic restart.
3. Reconcile post-snapshot token and subscription revocations, key changes, promotion schedules,
   pending operations and outbox deliveries against the independent records. The counts in the
   inspection are leads. They cannot reconstruct later decisions or prove remote side effects.
   Resolve discrepancies before enabling workers. Keep traffic fenced during recovery.
4. Start exactly one writer with recovery-only mode disabled. Verify readiness, operator sign-in,
   cold startup of a replica per placement, a permitted request, denial of a revoked key and
   convergence to the intended digests. Reopen traffic and integrations only after checks pass.
   Measure lost changes from the last independent verified snapshot and measure time to service
   through this last check.

### Usage policy rollout

Keep enforcement off during the upgrade. Install the control plane and upgrade every gateway.
Preserve the writable directory containing each replica's unique GATEWAY_CONFIG_CACHE across
restarts. The adjacent .usage and .usage.sending journals hold unacknowledged API and grant IDs.
Check **Global → Usage** for stale or outdated replicas. Drain traffic before retiring a replica.
Investigate journal errors or capacity loss before acknowledging an incident. Review restarts the
affected observation periods. Schema 42 retains recorded calls and suspensions and starts fresh
dedicated observation independently of chart telemetry. Verify that enabled members of each owner application have
directory email addresses. Set `INACTIVITY_MAIL_URL` to an HTTPS relay and supply
`INACTIVITY_MAIL_TOKEN` through your secret manager. The relay must accept POST JSON
`{to: string[], subject: string, body: string}` with Bearer authentication, deduplicate
retries by `Idempotency-Key`, and return 2xx only after durable acceptance for all recipients.
Set `PUBLIC_URL` to the portal URL. Check Mail for retries and verify receipt in a test
environment. The other email integrations remain simulated.
For deployments using Compose, set `INACTIVITY_ENFORCE=1` in the control plane environment
and recreate that service only when ready to enable the workflow. The four day settings
and their defaults are listed in [the environment map](openspec/project.md#environment-variables).
Return the flag to `0` to stop enforcement. Review existing suspensions in Usage.

### Telemetry and audit

The authoritative database includes decisions, ciphertexts, outbox, quota state and the audit
records committed with mutations. `TELEMETRY_DB_PATH` defaults to `<DB_PATH>.telemetry.sqlite`.
Compose uses a separate volume at `/metrics`. For protection against a full disk, use a separate
filesystem or enforce a volume quota. A different filename alone does not isolate disk exhaustion.
The rollup file is optional for recovery and excluded from scheduled snapshots. Restore it
independently only when its history belongs to this installation. Legacy rows move in restartable
batches, so a backup taken during migration can contain some remaining rows. Deleted pages can be
reused by SQLite. Logical deletion does not immediately shrink a live file.

The [compact telemetry qualification](openspec/changes/archive/2026-12-23-compact-telemetry/measurements.md)
measured 69.70 MiB plus 11.57 MiB of WAL after one hour at 420 requests per second.
The accelerated 48-hour replay used 3.25 GiB of minute detail in one active environment.
Size from the expected number of active series as well as request rate.

The [full-window qualification](openspec/changes/archive/2026-12-23-full-window-traffic/measurements.md)
measured a further 170.23 MiB for rebuildable summaries over 48 hours of replayed traffic.
On upgrade the metrics writer builds summaries for closed ten-minute intervals in the background.
Reads can take longer while it catches up or after late reports. Under a configured page
budget the writer pauses summary creation at 90% usage and can reclaim summaries to fit detail.
Leave space for WAL growth during long reads and backfill.

On first open, the compact metrics format migrates the existing file in batches of 1,000.
Keep free space for both layouts during conversion. Evidence is marked partial until the
transfer finishes. To roll back the server version, use a matching pre-upgrade metrics
snapshot or start with a fresh metrics file. Stop the writer before replacing any database.
An old server cannot write the new format.

`TELEMETRY_RETENTION_HOURS` keeps minute detail for 48 hours by default. It includes
subscription and replica diagnostics. To keep older API totals for seven days in all,
set `TELEMETRY_HOURLY_RETENTION_HOURS=168`. The default of zero disables this archive.
Only hours fully past detail retention are returned by
`GET /api/telemetry/hourly?environment=dev&resourceId=…` for administrators. The archive
cannot reconstruct already pruned traffic. Reducing retention permanently discards detail.

`TELEMETRY_BUDGET_MIB` caps growth of the main metrics file in MiB. Zero leaves it uncapped.
An existing larger file keeps its size. Allow extra space for WAL, checkpoints and temporary
files. At the limit the writer retains a failed batch, reports partial coverage and withholds
further acknowledgements. Free space by allowing expired pages to be reused, or raise the
budget and restart. A separate filesystem still protects the control plane from disk exhaustion.

The writer retries failed batches with bounded buffering. If the file cannot be opened at startup,
the server reports partial telemetry and stops accepting samples. Repair the volume and restart
to reconnect. Alerts should include `telemetryPartial` on control-plane readiness. Treat gaps as
unknown coverage. Do not make rollout decisions from incomplete traffic data.

Run `bun scripts/archive-audit.ts .data/apim.sqlite archives/audit-2026-12-13.ndjson` with a
fresh destination for each export. This streams a consistent full history, verifies its SHA-256
by rereading the file and publishes without overwriting. Schedule it separately and retain its
receipt and contents in protected independent storage with the required immutability policy.
No local audit events are deleted. Budget for retained audit and historical operation data.

### Upgrade and scale checks

Before upgrading through schemas 38 and 39, verify a backup and its matching key. Rehearse on an isolated
copy and allow room for the WAL, temporary table copies, secondary indexes and a restore drill.
Schema 36 checks historical rows before copying them. Schema 37 indexes existing catalog search
entries by stable document ID and releases redundant index pages for reuse. If it reports invalid rows, repair the
named relationships on a copy and rehearse again. Keep the original snapshot intact. Recovery
to an older build requires a matching pre-upgrade snapshot and software on a fenced host.
Older builds cannot decode compact models and operation indexes.

Use the pinned Bun runtime for migration 38. Its SQLite must support FTS5 with
`contentless_delete` and `contentless_unindexed`. Budget for the old and new index during
migration. Startup also builds retained request totals in the core and separate metrics files.
Check both volumes and allow the first start to finish before admitting traffic.

Plan control-plane memory for up to three concurrent projection workers and a separate
writer-side validation cache. In the [large-estate lab](openspec/changes/archive/2026-12-23-qualify-large-estates/qualification.md)
the HTTP process and workers together peaked at 5.27 GiB during concurrent updates with long summaries.
Size for the largest documents, distinct validators, telemetry and production workload.
Watch the worker process RSS, WAL growth and live replica confirmation times.

New writes compress profitable revision fields immediately. Each scheduled retention pass
converts up to 128 legacy revisions and stops after crossing 4 MiB of decoded content. Check
progress with `SELECT count(*) FROM revision WHERE original_bytes IS NULL AND pruned_at IS NULL`.
Free pages can be reused by SQLite. Compact backups may shrink before the live file does.
See the [qualification measurements](openspec/changes/archive/2026-12-23-harden-control-storage/qualification.md).

Use `GET /api/gateways/:environment/:name/capacity` as an administrator to inspect encoded
document and unique artifact sizes and unknown or legacy replicas. Keep full poll envelopes
below 128 MiB until every replica supports chunks. Allow space for both the current cache file
and its temporary replacement. Limits of 512 MiB per document and 1 GiB per cache file include
no guarantee that available RAM is sufficient. Verify `persistedDigest` and `cacheWriteFailed`
on the private gateway health endpoint. Quota totals cover up to 200,000 live windows per
environment and 64 MiB of decoded quota JSON. Upgrade the control plane first and
keep the estate below 100,000 windows until `quotaLegacyOrUnknown` is empty on every gateway.
Use the lower configured `quotaEntryLimit` where applicable. Watch `quotaKeys` and
`quotaIncomplete` on private health. A reporting backlog increases cross-replica lag. Size quotas
for concurrently active scopes, including operation-level overrides.

Inspect `quotaReportQueued` and `quotaReportAgeMs` in the replica process gauges to see
the size and age of the collection awaiting acknowledgement. Include the time to collect
new local deltas when estimating lag. Size `telemetryMaxSeries` for the distinct combinations
of resource, subscription, outcome and status across **all** unacknowledged minutes per
replica. For example, 15,000 routes with three active subscriptions each and one outcome per
minute can produce 45,000 series per minute. Allow for overlapping windows and test the
resulting memory, report bandwidth and metrics retention. Compare `telemetrySeriesHeld`
with `telemetrySeriesLimit` and alert on rising `droppedSeries`.

After both sides upgrade, an active replica can receive absolute quota changes from a verified
receipt. The control plane retains up to 32 transitions and 4 MiB of decoded history per cached
environment. A restart, expired window, gap in history or batch above 2,000 distinct changed
keys requires a new baseline. Allow for full snapshot costs during rollouts and window rollover.
No database migration or feature flag is needed for patches.

The estate launcher sets a 120-second confirmation limit and replaces replicas sequentially.
The estate edge runs the pinned NGINX. `keepalive_min_timeout` needs 1.27.4 or newer, so verify custom `NGINX_IMAGE` overrides before
replacement. The public TLS server uses `keepalive_min_timeout 1s` during graceful reloads.
Do not automatically retry a POST on socket closure. Its delivery can be ambiguous.
Reserve loopback port 18199 for the NGINX membership check. The watcher polls private
readiness every two seconds plus probe time. The launcher waits for the running NGINX
configuration to exclude each HTTP replica. It checks private health for in-flight calls
and streams and waits for a new poll reporting no held telemetry or queued quota before
stopping the process. Older replicas without gauges get a 65-second idle wait and a warning.
A five-minute drain timeout leaves the replica excluded for investigation. The launcher
checks readiness and re-entry after replacement. Keep another ready replica for uninterrupted service. Test and prod have one
each by default. Direct TLS on 8443 needs external draining. If replacement fails, inspect
`$RW/state/drain/<port>` and verify the replacement before clearing any marker. An existing
operator drain remains in force. Run `bash scripts/test-edge.sh` to exercise reload retry.

Run `bash scripts/lifecycle.sh` to build the Linux harness. Then run the following from the
repository root with enough space for disposable snapshots and the gateway cache.

```bash
for ops in 10 60; do
  docker run --rm -v "$PWD":/repo:ro -w /repo apim-lifecycle bun scripts/qualify-scale.ts 5000 "$ops"
done
docker run --rm -v "$PWD":/repo:ro -w /repo apim-lifecycle bun scripts/qualify-scale.ts 5000 60 distinct
docker run --rm --network none -v "$PWD":/repo:ro -w /repo apim-lifecycle bun scripts/qualify-scale.ts 5000 60 distinct long
docker run --rm --network none -v "$PWD":/repo:ro -w /repo apim-lifecycle bun scripts/qualify-scale.ts 5000 60 distinct long mixed seconds=60
```

For the hour-long workload, follow the [distributed qualification instructions](openspec/changes/archive/2026-12-23-qualify-large-estates/soak.md).

Run `bun scripts/measure-quota-traffic.ts --wal` and repeat with `full --wal` to compare
patches and full responses against a disposable database. See the [measurements and sizing
limits](openspec/changes/archive/2026-12-23-optimize-quota-and-config/qualification.md) for both workloads.

**Gateways need no backup at all.** Their caches are derived; a gateway with an empty cache and a
reachable portal is fully converged within one poll.

### Upgrading

The database schema is versioned and migrated forward automatically at startup, one version at a
time, and each step is recorded. There is no separate migration command and no manual step.

The **configuration document** must match exactly. Both poll envelopes 8 and 9 carry document
8. Document 7 cannot express all the current policy semantics and remains incompatible. A gateway
sends the version 8 baseline and advertises optional envelope 9. A control plane without that
extension can continue to answer 8. Envelope 9 adds dry-run diagnostics and confirmation of the
active digest on unchanged replies.

Under **Dashboard → All applications → Explore dependencies and migrations**, administrators
can check a candidate poll version, pause new offers of envelope 9, revert every compatible
replica to 8, or resume automatic negotiation after convergence. These controls act on subsequent
polls and leave configuration delivery enabled. Rolling back the poll envelope suspends anonymous
simulations. Binary replacement follows the deployment procedure below.

The gateway image was called `data-plane-rust` up to 1.5.0 and is `data-plane` in every later build. Change the
image name wherever you name it yourself, and in anything that pulls it on a schedule: the old name still
resolves, and never gets another build. Tags of `data-plane` up to `1.2.4` are the retired TypeScript gateway;
do not deploy them. To deploy 1.5.0 itself, use the compose files of the tag `v1.5.0`.
The snapshot volume carries over, so a gateway starts under the new name without the control plane.

Before upgrading to 1.5.0, check two things callers may rely on. A signed token without `exp` is now
refused, and every value of a repeated query parameter has to pass its check, not only the first.

Upgrading to 1.5.0 also brings **global rules**, and converts each global policy unit into one. No API changes
what it runs: a copy equal in effect is dropped, and a value that differs becomes an exception on that
API. An environment without a subscription-key rule gets one, and an API that was open there keeps an
exception. The control plane logs a line starting with `Global rules:` for each conversion; read them
once and check the exceptions on **Global policy**. Three things follow from the change:

- Global rules now come before an API's own policies, where they used to give way to them.
- Upgrade every gateway before you set a second rate limit or quota beside an existing one. The two are
  sent as a list, and an older gateway refuses that document and keeps the one it has.
- A promotion scheduled before the upgrade may be refused, because its plan was reviewed against the old
  policy. Review it again and schedule it anew.

This build suspends readiness and new traffic on a known wire mismatch, including direct requests.
It retains its snapshot and retries. Only a compatible activation or live confirmation allows
admission again. The portal records the refusal as `activationBlocked`. Older replicas may still
serve stale subscriptions and keys, so drain them before they lose contact with the control plane.

For sensitive gateway pools set `GATEWAY_MAX_UNCONFIRMED_SEC` to a positive number of seconds
longer than the expected poll and activation time. New traffic receives 503 once the interval
since live confirmation expires. A disk snapshot alone cannot start such a pool. Without that
setting ordinary outages preserve disconnected service. Inspect `admissionBlocked` on `/healthz`.

**Wire upgrades and rollback**

1. Check the candidate version, outstanding revocations, convergence and replacement capacity in the
   administrator dashboard. Pause if a compatible fleet cannot carry peak traffic.
2. Stage compatible control and gateway builds together. When wire versions cannot overlap, plan
   a maintenance window. Drain old replicas before changing the control plane.
3. Admit a replacement only after `/readyz` succeeds and the expected digest is acknowledged.
   Stop the rollout on any refusal or unexpected loss of capacity.
4. For rollback, drain incompatible replicas and restore matching builds using the prior image
   digests. Check database compatibility before rolling back the control plane and confirm
   convergence again before reopening traffic.

Within a release that does not raise the wire version, the order is control plane first, then gateways,
because the document a gateway asks for is one the portal already produces. Roll the gateways one at a
time. Stop assigning new work to the old instance at the load balancer before stopping its container,
and keep enough capacity for the remaining instances. Instance rate
limits reduce fleet capacity while a replica is out of rotation. The data-plane Compose file sets a
255-second container stop timeout. Apply at least the same timeout to other deployments, such as
`docker stop --timeout 255`, so the replica has time to serve in-flight requests and flush its logs.
Event streams get up to `DP_STREAM_DRAIN_SEC` (30) seconds of that time to end by themselves and are then broken
off; WebSockets are closed at once. A gateway that is the only one in its environment answers nothing while it waits,
so set it to 0 there if a quick restart matters more than the streams.
Long-lived streams should reconnect and resume from an application checkpoint after a rollout.

API and policy changes propagate from the control plane without reloading NGINX. When you need to
change NGINX itself, roll ingress replicas one at a time. Stop assigning new work to the replica
being changed, wait for its active requests to drain, reload it, and put it back only after a
readiness check passes. Size the other replicas to serve the traffic while one is out of rotation.

**Upgrading to 1.3: the gateway's own limits moved into the portal, and the old variables are now a
startup failure.** `MAX_BODY_BYTES`, `MAX_CONCURRENT_REQUESTS`, `MAX_CONCURRENT_UPGRADES`,
`BLOCKING_BUFFER_BUDGET_BYTES`, `VALIDATE_POOL_SIZE`, `VALIDATE_QUEUE_DEPTH`,
`RESPONSE_CACHE_MAX_ENTRIES`, `RESPONSE_CACHE_MAX_BYTES`, `ARTIFACT_CACHE_MAX_BYTES`,
`JWKS_MIN_REFETCH_SEC`, `DP_TELEMETRY`, `TELEMETRY_MAX_SERIES`, `TELEMETRY_MAX_WINDOWS_PER_REPORT`,
`DP_ACCESS_LOG`, `DP_ACCESS_LOG_MAX_BYTES` and `DP_ACCESS_LOG_KEEP` are gateway settings now. A
gateway that still has one of them set refuses to start and names every one it found.

That refusal is deliberate and it is the whole upgrade path, because the two silent alternatives are
both worse: reading the variables would keep a fleet's configuration in as many places as it has
containers, and ignoring them would quietly *lower* the limits of any estate whose compose file had
raised one above the code default — which is most of them, since the shipped file set an 8192
request ceiling.

So, in this order:

1. **Before** rolling any gateway, upgrade the control plane and set the values your compose files
   currently carry on **Administration → Gateway settings**. Fleet-wide is usually right; set an
   environment or a single gateway only where they actually differ today. The screen names the
   variable each setting replaced, so this is a transcription rather than a redesign.
2. Remove those variables from every gateway's environment.
3. Roll the gateways.

A gateway rolled before step 1 comes up on the code defaults, which for most estates is a *lower*
body cap and a lower concurrency ceiling than it had — so do step 1 first, not afterwards.

**Upgrading to 1.4: the egress allowlist is retired, and a file that still has one is a startup
failure.** The control plane no longer requires a backend host to be registered before it may be
used. `egressAllowlist` in `INTEGRATIONS_FILE` is refused by name at boot — not ignored, because a
file nothing reads that looks like a security control is worse than no file at all.

This one is a *widening*, so read it before rolling it. Nothing is lost by accident, but hosts that
were refused yesterday are accepted today unless you say otherwise. In this order:

1. Upgrade the control plane with `egressAllowlist` still in place; it will refuse to start and name
   the key. That refusal is the prompt, not a problem.
2. Look at what the allowlist was actually holding back. For most estates the honest answer is
   "nothing — it was a registration queue", and the key can simply be deleted.
3. For anything it *was* holding back, add a deny rule on **Trust → Blocked backends** after the
   portal is up. Rules take effect on routes already running, not only on the next one written, and
   the form shows you what each rule would stop before you save it.
4. Check `denyCidrs`. It is the half that stays in the file and the half nothing in the portal can
   widen. Deny `169.254.0.0/16` and `127.0.0.0/8` at minimum; the control plane adds its own
   `PUBLIC_URL` origin without being told. Do **not** deny RFC1918 unless your backends really are
   all external — that would refuse almost every internal binding, and it is the setting most likely
   to be wrong in a file inherited from the sample.
5. If your gateways reach the control plane under a name other than `control-plane`, add a deny rule
   for that name too. The migration ships one for the compose service name, which is the only one
   the platform can guess.

No gateway change and no document version bump: a blocked route is one the control plane leaves out
of the configuration, so the fleet needs nothing new to enforce it.

**Removed in 1.5.0: two gateway settings and three `validate` keys.** Nothing
reads `VALIDATE_QUEUE_DEPTH` or `ARTIFACT_CACHE_MAX_BYTES` any longer, so they have no replacement.
A gateway whose environment still sets either refuses to start and names it: remove it from the
compose file and roll the gateway. A stored override for either is deleted by the migration.
`maxConcurrent`, `onSaturated` and `logEvents` on a `validate` unit were never read by a gateway, so
the migration strips them from stored policies and no route changes behaviour. An
`INTEGRATIONS_FILE` that still declares `validationCeilings.maxConcurrent` or
`maxIncludeBodyExcerptBytes` is refused at boot; delete those keys.

**Upgrading past 1.6.4: TLS takes only what NIST accepts through 2028, and the ingress only known paths.** The ingress
and the gateway no longer take X25519 or P-256 alone, or ChaCha20-Poly1305
([NIST's list](https://csrc.nist.gov/csrc/media/Projects/crypto-transitions/data/crypto-status.csv)). Before you roll them:

1. Check each HTTPS backend from a gateway's network with what the gateway falls back to. `New, TLSv1…` is good.
   `New, (NONE)` is a backend the gateway will answer 502 for, unless it takes X25519MLKEM768:

   ```bash
   openssl s_client -connect backend.example.com:443 -servername backend.example.com -groups P-384 \
     -cipher ECDHE+AESGCM -ciphersuites TLS_AES_256_GCM_SHA384:TLS_AES_128_GCM_SHA256 </dev/null 2>/dev/null | grep ^New
   ```

   The usual causes are a server set to P-256 alone, and TLS 1.2 alone with an ECDSA certificate on P-256. Allow P-384
   or TLS 1.3 there, or replace the certificate by one with an RSA or P-384 key.
2. Callers need P-384 or a hybrid with ML-KEM. Current browsers, Java, .NET, Go and OpenSSL have it unless someone
   narrowed their settings.
3. Look for published paths outside the domains, and put their first segments in `INGRESS_EXTRA_PATHS`:
   `SELECT DISTINCT environment, base_path FROM route` on a copy of the database.

Certificates are not checked for this. NIST ends ECDSA on P-256 for signing in 2028, so renew such certificates with RSA
of at least 2048 bits or P-384 before then.

**Upgrading to 1.5: the TLS key exchange is a gateway setting, and `APIM_RUST_TLS_KEY_EXCHANGE` is a
startup failure.** The groups the direct TLS listener and the origin connections offer are the
**TLS key exchange** setting on **Administration → Gateway settings**, so one choice covers a
fleet, an environment or one gateway, changes without a restart, and shows on Health Status per
replica. The control-plane connection keeps a variable of its own, `GATEWAY_CP_TLS_KEY_EXCHANGE`
(same three values, `hybrid-preferred` when unset): the setting arrives over that connection, and a
`hybrid-only` mistake there would cut off its own correction. The shipped compose file set
`APIM_RUST_TLS_KEY_EXCHANGE` on every gateway, so this affects every estate that used it:

1. Upgrade the control plane. A gateway of the previous release ignores the new key in its document
   and keeps the policy its variable chose, so nothing changes yet.
2. If any gateway ran with a value other than `hybrid-preferred`, set it on Gateway settings at the
   layer it applied to. The screen names the values *Post-quantum preferred* (`hybrid-preferred`),
   *Post-quantum only* (`hybrid-only`) and *Classical only* (`classical`).
3. Remove `APIM_RUST_TLS_KEY_EXCHANGE` from every gateway's environment. Where a gateway reached an
   HTTPS control plane under `classical` or `hybrid-only`, set `GATEWAY_CP_TLS_KEY_EXCHANGE` to that
   value instead.
4. Roll the gateways. One that still has the old variable refuses to start, naming the setting and
   `GATEWAY_CP_TLS_KEY_EXCHANGE`.

Before choosing `hybrid-only` (*Post-quantum only*) for a gateway that terminates TLS itself, read the **TLS key exchange**
column of its replicas on Health Status: the classical count is how many handshakes it would have
refused.

### What a Kubernetes chart would have to get right

There is no chart here, and that is deliberate: writing one with no cluster to test it against would
ship an untested artifact. The images and the environment contract are what a chart needs, and these
are the five things it must not get wrong.

**1. The control plane is a single writer.** Use one Kubernetes replica with `Recreate` and a
`ReadWriteOnce` volume. Cross-host activation requires externally fencing the prior writer.

On a single host, two matching server processes can share one private local data directory.
Start the primary first. Once it is ready, start the second process with the same configuration,
port, database and key and `CONTROL_PLANE_STANDBY=1`. The latter waits off the network while the
primary holds an exclusive transaction on `<DB_PATH>.writer.sqlite`. It starts serving after
the primary exits, including after a crash. Restart the former primary in standby mode to
restore redundancy. Configure supervision to tolerate an idle process without a listener.

Both processes must use this build's startup lock. Never unlink the writer file, replace the
database, use a network filesystem or run offline maintenance against the active directory.
A hung writer holds the lock until it stops. Failover recovers committed WAL data. In-memory
telemetry and quota buffers are subject to their flush intervals. This arrangement protects
against process failure only. Keep verified backups on a separate volume for disk loss.

**2. The gateway scales, and its rate limits are per instance.** Horizontal scaling multiplies every
configured rate limit by the replica count. That arithmetic is stated in the portal's interface, and
an autoscaler makes the multiplier variable — which is a product decision, not an infrastructure
one.

Blocking body validation runs in the request-serving gateway process. The validation pool schedules
optional samples. On a shared Linux host, start with scheduler-managed CPU placement and scale the
number of gateway processes. Compare throughput and p99 with representative body sizes before constraining
affinity. In the WSL lab,
one-logical-CPU affinity reduced large-JSON throughput and raised p99.

**3. Each gateway needs its own artifact cache directory and its own instance token.** The cache
cannot be shared: certificate material in it is written `0600` and two pods would race on names and
permissions. So gateways want a `StatefulSet` with per-pod volumes and per-pod token secrets, not a
`Deployment` with one shared secret — or an `emptyDir` and the acceptance that every restart
re-downloads its artifacts.

**4. `nofile` must move with the concurrency ceiling.** At least four times the `maxConcurrentRequests` setting. A container runtime's default limit is reached long before any of these numbers. The awkward part for a chart is that the ceiling is now changed from a browser while `nofile` is in the manifest, so leave headroom rather than matching it exactly.

**5. Use `/readyz` to route traffic and `/healthz` for diagnostics.** A gateway serving its last-good
document during a control-plane outage remains ready. Give the HTTP readiness response its own
timeout, separate from the probe cadence and TCP connect timeout. The HAProxy lab sends
`HEAD /readyz` every 250 ms and allows two seconds for an HTTP response so that a burst of
validation work does not remove a busy replica from rotation.

Two more, smaller: the key-encryption key belongs in a `Secret` and not on the same volume as the
database, and the two mounted configuration files belong in a `ConfigMap` — except the parts of
`INTEGRATIONS_FILE` that are secrets, which do not.

---

## Tests

```bash
bun test
```

About 1,450 tests: the shared vocabulary, the JSON Schema and XSD validators, the control
plane, promotion, versioning, telemetry, the fleet, gateway settings and the
three layers they resolve from, SOAP, artifacts,
validation in all three states, backend pools and the breaker, trust anchors, quota, streaming, the
global rules, MCP, A2A, the catalog, the playground, the dashboard, revisions and the structural
diff, the concurrency bulkheads, local and OIDC authentication against a real in-process identity
provider, users, applications and sessions, and a migration test that upgrades a real v1 database.
The gateway's tests are its own `cargo test` suite in `data-plane/`, which CI runs with the pinned
toolchain.

```bash
bun run test:ui
```

About 530 tests, over the parts of the interface that are decisions rather than markup:
the attention vocabulary and its ordering, capabilities for owner / other application /
administrator, glossary coverage, status totality, that every route has a title and a purpose, that
the route table and the screen registry cover each other exactly, that a fresh account's primary
controls are enabled or disabled-with-a-reason, and a set of source-level rules — no click handler a
keyboard cannot reach, no colour written into a view, no empty state without an action, no
`confirm()`, no delete of a named object outside a typed confirmation, no request whose error is
never rendered.

```bash
bun run test
```

Both, in that order. `bun run typecheck` type-checks both projects.

```bash
bun run test:e2e
```

Playwright, read-only, against a stack that is already up. It needs a browser once
(`bunx playwright install chromium`) and signs in through `dev` or `local` — never OIDC. Nothing in
it publishes, promotes, subscribes or deletes, because the stack it runs against is usually shared.

```bash
bash scripts/lifecycle.sh
```

The API lifecycle, end to end, on a Linux host with Docker (the WSL lab, CI). It builds the
production gateway with the gateway image's own build stage, then runs `lifecycle/` in a container
holding that binary, Bun and NGINX: a real control plane process, gateway replicas enrolled through
the admin API, NGINX `http` in front with the settings in `data-plane/README.md`, and local
upstreams. Every step goes through the management API — publish, subscribe and approve, rotate,
revise and roll back, promote, version, deprecate, retire, revoke, delete — for REST, SOAP, SSE,
LLM-style token streams and MCP passthrough, plus backend pools, each policy unit's effect, and
every pair of units the control plane accepts. About a minute; extra arguments go to `bun test`.
`openspec/specs/api-lifecycle-qualification/spec.md` says what it covers.

```bash
APIM_VERSION=main bash scripts/smoke-compose.sh
```

The deployment itself, from published images: the three compose files, the production configuration
samples, a minted gateway, and one API published and called through the TLS ingress. It needs Docker with
Compose and removes what it started.

```bash
bash scripts/test-ingress-name.sh
```

That the ingress answers `Server: APIM` and never names NGINX, in every kind of answer and refusal it gives. Half a
minute, in one container without a network.

```bash
cd formal && lake build
```

Machine-checked models, in Lean 4 with no Mathlib, of the six state machines whose mistakes do not
show up in a single request: the subscription lifecycle, the operation spine, releases, a
revision's freeze, correction and pruning, the gateway's config poll, and the circuit breaker. Four
more model races between a check and the write it guards, across an `await`: local sign-in's
lockout counter and the session it issues (`LocalLogin`), rows written back from a copy read before
the body arrived (`StaleWrite`), authority checked at dispatch and used after the body
(`Revocation`), and counters cleared after the poll that reported them (`Counters`). Each file's
header names the statements it models, one step per writer. It needs
[elan](https://github.com/leanprover/elan) once; `formal/lean-toolchain` pins the version.

A green build does **not** mean every property holds. Some theorems prove that a property *fails*
by exhibiting a reachable counterexample. The first two `Breaker` scenarios are of that kind, and
so are the `Unguarded` sections of `Release`, `Revision`, `ConfigClient`, `LocalLogin`,
`StaleWrite`, `Revocation` and `Counters` and `Breaker`'s abandoned probe, which keep the code from
before a fix as the proof that the fix was needed. Each one's comment says what it shows.

### Capacity

[`reports/gateway-capacity.md`](reports/gateway-capacity.md) is the one kept measurement: the
zero-loss limits of the gateway on four vCPUs, alone and behind NGINX, against a 1,000-route
estate with blocking validation. The settings to deploy with are in
[`data-plane/README.md`](data-plane/README.md). The harness that produced it was removed when
testing moved to the API lifecycle; it is in git history.

That measurement is of a 1,000-route test estate on four vCPUs. It is not a capacity figure for your
estate, and no number in this repository stands in for one. Before launch, measure these on your own
traffic (review 2026-12-11 §R6):

- **Your traffic mix.** Request rate per route and per environment, body sizes, the share that needs
  blocking validation, streaming and WebSocket routes, and response-cache hit rates. Take these from
  the access logs your current gateways already write, not from an estimate.
- **Peak with one replica drained.** Run your peak profile on the replica count you intend to deploy
  with, then again with one replica out of rotation: that is the rolling-upgrade shape, and a replica
  out of rotation also takes its share of instance rate limits with it. Latency and error rate must
  stay inside your targets in the second run as well as the first.
- **Keep the workload and the results.** Save the workload definition, the commit, the gateway
  settings in force, and the raw results together, so the next change is compared like-for-like rather
  than against memory.

Measure again after changing any of the six values above, or the number of routes.

### Continuous integration

| | |
|---|---|
| `.github/workflows/ci.yml` | Validates OpenSpec and Lean, type-checks, runs Bun and Rust checks, builds the SPA and runs the isolated lifecycle suite |
| `.github/workflows/images.yml` | Builds amd64 candidates, rehearses the gateway bundle upgrade and rollback, qualifies the pair and promotes their digests. For a `v*` tag it attaches the tested archive and checksum to the release |
| `.github/workflows/resilience.yml` | Runs nightly recovery and failure checks and a 30-minute disposable workload with replica replacement |

The images workflow pushes candidates with provenance and a software bill of materials. It pulls
both by digest, smoke-tests each container, starts the compose deployment with both behind the TLS ingress, and runs the lifecycle suite with the candidate's compiled
control plane and gateway binary behind NGINX. Only a passing pair and passing CI checks allow release tags to move.
The summary records both digests. Deploy the pair by digest. Registry tag updates are separate
operations, so a failed publication can leave tags pointing to different releases.

**To release**, write the entry in [`CHANGELOG.md`](CHANGELOG.md), push it to `main`, and push the tag `v<version>`
of its heading. The [release page](https://github.com/zateckar/apim/releases) is that entry: `scripts/release-notes.ts`
reads it with the parser the portal's Change Log uses, and refuses a tag that is not the newest version.

The smoke test is what makes the workflow worth having. Building an image nobody has started proves
that the `COPY` lines are spelled right and nothing else. What is checked instead is what a
deployment would otherwise find first: that the portal boots with a configuration a real deployment
would use; that its bootstrap administrator exists and is behind the forced-password-change gate;
that its metadata endpoint answers `401` without a session; that the image shipped **no database of
its own**, checked by counting the accounts in it; that the gateway refuses to start without a token
and names the variable; that with one it starts, listens, and honestly reports that it has activated
no configuration; and that neither runs as root.

---

## Layout

```
shared/         policy vocabulary · config contract · telemetry · JSON Schema · XSD · XML · SOAP
                routing · operation matching · MCP · A2A · quota · attention · structural diff
control-plane/  API, SQLite, migrations, promotion, jobs, telemetry and quota aggregation,
                config build, artifact compiler, discovery, catalog search, certificates,
                trust anchors, the playground, the dashboard, authentication and the directory
data-plane/ the gateway: the config contract, poll, route table, the request pipeline, validation, rate limit,
                quota, backend pool and breaker, response cache, stream registry, counters and trust store, in
                Rust (Tokio, hyper, rustls); its own `cargo test`
ui/             React + Vite SPA, served by the control plane
                ui/src/App.tsx      signing in, and the session every screen is handed
                ui/src/lib/routes.ts  every address, its title, purpose and sidebar entry
                ui/src/screens.tsx  which component answers which route id
                ui/src/portal/      the branded shell and the screens built for it
                ui/src/views/       the plainer screens the shell embeds
docker/         one Dockerfile per plane; docker-compose.<plane>.yml and docker-compose.ingress.yml are at the root
config/         the local stack's two mounted files; `production/` to copy for a deployment; `ingress/` for NGINX
tools/          the local upstreams (REST/SOAP/SSE/WebSocket, MCP, A2A, Kafka REST), and the
                Kafka lab's OAuth token server (`tools/kafka-oauth`)
scripts/        seed · stack · demo · mint-instance · backup · smoke-compose · client-crl · kafka-lab (a real
                broker, `docker/kafka/`)
test/           bun test — control plane and shared
ui/test/        bun test — the parts of the interface that are decisions rather than markup
lifecycle/       bun test in a container — every lifecycle step through the management API, on the
                gateway behind NGINX (`bash scripts/lifecycle.sh`)
e2e/            Playwright — read-only smoke tests against a running stack
formal/         Lean 4 — the lifecycle state machines, modelled and proved
reports/        gateway-capacity.md, the one kept measurement; anything else here is ignored
openspec/       the behavioural source of truth
CHANGELOG.md    the portal's version and what changed in it
```
