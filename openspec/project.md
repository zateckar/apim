# Integration Portal — OpenSpec Baseline

## Goal

This `openspec/` baseline documents the current application. The intended outcome is brownfield
reconstruction: a separate team should be able to rebuild the same product behaviour, the same
contracts and the same visual language from these specifications without needing the current
source tree.

The capability specs in `openspec/specs/<capability>/spec.md` reference the sections of this file
**by title** rather than restating them. When a spec says "see *Published Path Derivation*", it
means the section of that name here.

## System Summary

- Product name: `Integration Portal`
- An API management platform in **two tiers**, built on our own control plane and our own
  gateways. There is no third-party API-management product anywhere in the system.
  - The **control plane** owns every decision. It holds the directory, the catalogue, the
    policies, the promotion chain, the trust store and the audit trail in one embedded SQLite
    file, and it compiles all of that into one complete configuration document per environment.
  - The **data plane** decides nothing. A fleet of gateways polls the control plane, applies one
    complete configuration document, serves traffic from it, and reports back what it did. A
    gateway that cannot reach the control plane keeps serving the last document it activated.
- Runtime: the control plane is TypeScript on [Bun](https://bun.sh). **No runtime dependencies** in
  `control-plane/` — Bun's standard library and `shared/` only. The gateway is Rust (Tokio, hyper,
  rustls) in `data-plane/`, and the only gateway this repository ships. The portal is React 18
  + Vite and may take browser dependencies.
- Storage: one authoritative SQLite file migrated by numbered SQL files and a disposable rollup database with an independent writer.
- The portal is a single-page React application served by the control plane itself.
- Six external systems (Kafka, SkoNET, email, LdapWS, FixMe, LeanIX) and ELK log search are
  native interfaces with mock implementations behind them. Every screen marks a simulated result
  as simulated.

## Runtime Topology

### Control Plane

- One Bun process. `PORT`, default `8080`, serving both `/api/**` and the built SPA.
- A hand-written router over Bun's HTTP server, not a framework. There is no middleware chain:
  authentication, the CSRF origin check and error shaping happen once, in `dispatch`, in a fixed
  order.
- Every route declares one of three authentication modes:
  - `public` — no session (`/api/me`, the sign-in routes, `/healthz`, `/readyz`).
  - `session` — a session cookie. Mutating methods additionally pass the origin check.
  - `instance` — a gateway replica's bearer token, compared in constant time against the stored
    hash of every unrevoked `gateway_instance`.
- A wildcard SPA fallback serves `UI_DIST`'s `index.html` for any path that is not `/api/**`,
  `/auth/**`, `/healthz` or `/readyz`, so a client-side route survives a hard refresh.
- Background jobs: the reconciler, telemetry flush, usage/quota flush, inactivity review, retention pruning, the
  synthetic uptime probes and the integration outbox.

### Data Plane

- The Linux host bundle pairs one distroless gateway with a separate NGINX ingress. The host command
  uses the exported `COMPOSE_PROJECT_NAME` (default `apim`), site `.env` and local deployment journal.
  Generation 1 targets the HTTP listener behind NGINX. See `gateway-deployment`.
- One process per replica. `DP_PORT` defaults to `8081`. Several replicas may sit behind one
  reverse proxy; that proxy is the **gateway**, and the replicas are its **instances**.
- The instance polls `POST /api/gateway/poll` every `POLL_INTERVAL_SEC` (default 5 s in Compose) with a
  bearer token minted by the control plane. See *The Gateway Poll Contract*.
- It reserves exactly two paths of its own — `/healthz` and `/readyz` — and a route base path may
  not shadow them. Neither is counted as traffic.
- Fail-static: an instance that cannot reach the control plane, or that is offered a
  `configVersion` it does not understand, keeps serving the document it last activated and reports
  the refusal as `activationBlocked`.

### Portal

- Vite dev server proxies `/api` to the control plane; in a deployment the control plane serves
  the built bundle.
- Routing is `history.pushState` + `popstate`. There is no router dependency. The route table
  lives in `ui/src/lib/routes.ts` — see *Portal Route Map*.

### Local Estate

`scripts/stack.sh` seeds the database and runs the whole estate on Linux — control plane, the
gateways of every environment in the chain, and the local upstreams in `tools/`. On Windows
`scripts/stack.ps1 -Up` runs it in a WSL VM and returns once every piece has answered; `-Status` and
`-Down` do the obvious things. The portal is at <http://localhost:8080>. Its state is under
`APIM_STACK_DIR` (`~/apim-stack`), never in the checkout.

## Repository Map

```
shared/         policy vocabulary · config contract · gateway settings · telemetry · JSON Schema
                XSD · XML · SOAP · routing · operation matching · MCP · A2A · quota · attention
                structural diff · orderly shutdown
control-plane/  API, SQLite, migrations, promotion, jobs, telemetry and quota aggregation,
                config build, gateway settings, artifact compiler, discovery, catalog search,
                certificates, trust anchors, the playground, the dashboard, authentication and
                the directory
data-plane/ the gateway, the only one: the config contract, poll, route table, the request
                pipeline, validation, rate limit, quota, backend pool and breaker, response cache,
                stream registry, counters and trust store, in Rust (Tokio, hyper, rustls); its
                own `cargo test`
ui/             React + Vite SPA, served by the control plane
                ui/src/App.tsx        signing in, and the session every screen is handed
                ui/src/screens.tsx    which component answers which route id
                ui/src/components.tsx the one shared component vocabulary
                ui/src/portal/        the branded shell and the screens built for it
                ui/src/views/         the plainer screens the shell embeds
                ui/src/lib/           routes · glossary · status · capabilities · attention · datetime
docker/         one Dockerfile per plane; one docker-compose.<plane>.yml each, at the root
tools/          the local upstreams (REST/SOAP/SSE/WebSocket, MCP, A2A, Kafka REST), and the
                Kafka lab's OAuth token server (`tools/kafka-oauth`)
scripts/        seed · stack · demo · mint-instance · kafka-lab (a real broker, `docker/kafka/`)
test/           bun test — control plane, data plane, shared
ui/test/        bun test — the parts of the interface that are decisions rather than markup
lifecycle/       bun test in a container — every lifecycle step through the management API, on the
                gateway behind NGINX (`bash scripts/lifecycle.sh`)
e2e/            Playwright — read-only smoke tests against a running stack
reports/        gateway-capacity.md, the one kept measurement; anything else here is ignored
openspec/       the behavioural source of truth, and the only one
README.md       the operator's half — running, deploying, sizing, backup, upgrade, CI
CHANGELOG.md    the portal's version and what changed in it — see release-notes-and-changelog
```

Modules named by more than one capability spec:

- `shared/policy.ts` — the closed policy vocabulary, its validators and the per-operation override
  allowlist. `shared/policy-effects.ts` says what each unit touches, and `shared/policy-resolve.ts`
  combines the platform's, the environment's and the API's rules by that. Nothing else combines them.
- `shared/config-doc.ts` — the gateway configuration document, the only contract between planes.
- `shared/gateway-settings.ts` — the fleet's operational settings, their bounds, and the one
  three-layer resolution both planes and the settings screen read.
- `shared/shutdown.ts` — the signal handler both planes install, the bounded drain, and the PID 1
  rule that makes an unhandled `SIGTERM` disappear rather than stop a container.
- `shared/domains.ts` — the catalogue taxonomy and the published-path derivation.
- `shared/types.ts` — resource kinds, lifecycles, release states, the normalized API model.
- `control-plane/src/operations.ts` — publish, configure, promote and subscribe as durable
  operations.
- `control-plane/src/config-build.ts` — the environment's configuration document, built from the
  database.
- `control-plane/src/attention.ts` — what needs somebody's attention, across every capability.
- `ui/src/lib/routes.ts` — every address, with the title and sidebar entry the shell renders and the
  one-line purpose How this works lists. The only route table.
- `ui/src/screens.tsx` — which component answers each route id. The only screen registry.
- `ui/src/components.tsx` — the shared component vocabulary: the banner, the empty state, the two
  field shapes, the section (`Panel`), the modal, the typed confirmation and the two async hooks.
  The only one; `ui/src/portal/common.tsx` was the second and is gone.
- `ui/src/portal/brand.css` — the visual system, shared verbatim with the predecessor portal.

## Capability Index

| Capability | What it governs |
|---|---|
| `spec-governance` | The rule that binds all of this. Read it first. |
| `typed-code` | No untyped value in what ships; data from outside is `unknown` until checked |
| `runtime-configuration` | Configuration, boot validation, ceilings, the two configuration files, the control plane's compiled image and its commands |
| `auth-and-access` | Providers, sessions, the one authorization rule, audit, refusal shape |
| `portal-shell-navigation` | The shell, the two address shapes, the sidebar, the topbar |
| `frontend-visual-system` | Tokens, tone vocabulary, and the rules `ui/test/hygiene.test.ts` enforces |
| `control-plane-surface` | Durable operations, the reconciler, jobs, artifacts, retention |
| `data-plane-gateway` | The poll, fail-static, the pipeline order, limits, rate limit, quota, cache |
| `gateway-scale-qualification` | Reproducible large-estate delivery, recovery and backup exercises |
| `incremental-config` | Re-rendering only the routes a write touched, the delta a gateway is sent instead of the whole document, and the digest checks that keep both exact |
| `gateway-qualification` | The production gateway: its contract, bounded body validation, PROXY protocol ingress |
| `gateway-deployment` | Immutable Linux gateway and ingress bundles, host upgrades, verification and rollback |
| `ingress-client-certificates` | Client certificates from several private authorities at the NGINX ingress, and their CRLs kept current |
| `api-lifecycle-qualification` | The end-to-end suite: every lifecycle step through the management API, on the gateway behind NGINX |
| `gateway-settings` | The fleet's operational bounds, set centrally in three layers and applied without a restart |
| `workspace-api-catalog` | My APIs, the Catalog, visibility, facets, search, ownership |
| `api-publish-flow` | The three-step wizard and what a publish creates |
| `api-edit-properties` | The eight workspace panels, the definition, the description, the docs link |
| `api-policy-controls` | The closed vocabulary, the two tiers, the effective document |
| `api-subscription-management` | Products, subscriptions, approval, keys, usage |
| `usage-inactivity` | Usage observation, warnings, suspension, recovery and administrator deletion review |
| `api-versioning-and-stage` | Versions, revisions, releases, promotion, rollback, divergence |
| `api-testing-playground` | Calling a published API from the portal |
| `request-logs` | Per-request access logs, from ELK or the mock, and the hour-long body capture window |
| `ai-gateway-mcp-a2a` | The two RPC variants and the rewritten agent card |
| `mcp-from-rest` | An MCP server generated from a published REST API: its tools, their arguments, regeneration, and the gateway's answer to `tools/call` |
| `backend-integration-surface` | The backend pool, the breaker, named backend-auth schemes |
| `egress-governance` | What the platform may reach: the denied ranges, and the admin's deny rules |
| `app-certificates` | The client identity the estate presents, and rotation in place |
| `app-credentials` | Everything an application holds to prove who it is, and which references stay an admin's |
| `trust-store` | The CAs an environment trusts and the dated exceptions that relax them |
| `integration-operations` | Scoped management, integration map, quality checks, consumer impact and migration receipts |
| `dashboard-health` | Health Status (with FixMe's diagnose-and-repair section), uptime, telemetry, the application dashboard |
| `kafka-workspace` | Topics named by convention in Kafka's own stages, created in TEST and staged to PROD; their schema, size and per-principal grants |
| `kafka-rest-proxy` | A topic produced to over HTTP: its generated API, the portal's shared proxy, the portal's own key |
| `kafka-playground` | One bounded write or one group-less read, as one of the application's grants |
| `integrations-and-mocks` | The six surrounding systems and the durable outbox |
| `skonet-integration` | Approval requests and the decision that comes back |
| `leanix-integration` | Business metadata this portal quotes rather than owns |
| `notifications-and-mail` | The bell and the mailbox, as one query with two renderings |
| `platform-administration` | People, applications, gateways, replicas, audit |
| `release-notes-and-changelog` | `CHANGELOG.md`, the portal's version, and the modal |
| `post-build-smoke-tests` | The read-only Playwright pass over a running stack |

## Domain Vocabulary

| Term | Meaning |
|---|---|
| **Application** | The publishing *and* consuming identity, with developer memberships. There are no "teams". An application owns APIs, products, certificates and Kafka topics. |
| **Resource** | A published thing: a REST API, a SOAP API, an MCP server or an A2A agent. `kind` distinguishes them. |
| **Product** | An owner-application's explicit bundle of its own APIs. Subscriptions are to products, never directly to an API. |
| **Subscription** | A consumer application's access to a publisher's product in one environment, with purpose, approval state and two keys. |
| **Environment** | A stage of the promotion chain — `dev`, `test`, `prod` by default. |
| **Gateway** | A named data-plane deployment within an environment (`managed`, `onprem`). An environment may hold several. |
| **Instance / replica** | One running process behind a gateway, identified by a minted token. |
| **Operation** | One durable business action (publish, configure, promote, subscribe) with `queued → applying → waiting-for-gateways → complete`. |
| **Policy unit** | One entry from the closed native vocabulary in `shared/policy.ts`. Not XML. |
| **Revision** | One immutable version of a resource's definition. Releases point at revisions. |
| **Release** | A revision's standing in one environment. See *Release States*. |

## Portal Route Map

**One table**, in `ui/src/lib/routes.ts`, and one registry beside it in `ui/src/screens.tsx` saying
which component answers each `id`. Nothing else in the interface resolves an address or chooses a
screen; `ui/test/screens.test.ts` holds the two lists to each other in both directions.

Each entry carries `id`, `patterns`, `title`, `purpose`, `scope`, and optionally `environmentScoped`, `nav`, `adminOnly`
and `plainChrome`. Matching is longest-literal-prefix-first over every declared pattern, so
`/apis/new` is the publish wizard and not the API whose id is `new`.

`scope` decides the address shape. An `application` screen hangs off the selected application and
the sidebar writes it as `/:applicationId/<canonical>`; a `global` screen is the same for everybody.
**Both resolve with the prefix and without it**: a leading segment that names a known application is
stripped, and what is left is matched identically either way — so a bookmark, an attention row or a
"Used by" link written before the shell became application-scoped reaches the same screen.

The first pattern is canonical — the one the sidebar writes. The rest are addresses somebody
already has, kept because losing one costs a working link.

A resource's workspace lives under the listing of its kind: `/mcp/…` for an MCP server, `/a2a/…`
for an A2A agent, `/apis/…` for everything else. A link that knows the kind is written through
`resourceAddress` (`ui/src/lib/routes.ts`); one that does not — Trust, Audit, an attention row —
may write `/apis/…`, and the workspace replaces that address with its kind's once it has read the
resource, keeping the tab, the way it replaces a Kafka topic's proxy with `/kafka-proxy/…`.
An operation in `GET /api/operations` carries its resource's `resourceKind`, and a notification about
one links under that kind's listing, so Activity, a workspace's History and the bell are links that
know the kind. A head's **Publish** opens the wizard on the listing's kind (`?kind=mcp`,
`?kind=a2a`) through `publishAddress`.

| Route | Addresses | Title | Scope | Nav group |
|---|---|---|---|---|
| `dashboard` | `/dashboard` · `/` | Dashboard | application | Overview |
| `apis` | `/apis` | APIs | application | API |
| `mcp` | `/mcp` | MCP Servers | application | API |
| `a2a` | `/a2a` | A2A Agents | application | API |
| `api` | `/apis/:resourceId` · `/apis/:resourceId/:tab` · `/mcp/:resourceId` · `/mcp/:resourceId/:tab` · `/a2a/:resourceId` · `/a2a/:resourceId/:tab` | Resource *(the resource's name once loaded)* | application | — |
| `publish` | `/publish` · `/apis/new` | Publish an API | application | — |
| `products` | `/products` | Products | application | API |
| `subscriptions` | `/subscriptions` | Subscriptions | application | API |
| `subscription` | `/subscriptions/:subscriptionId` · `/products/subscriptions/:subscriptionId` | Subscription | application | — |
| `approvals` | `/approvals` | Approvals | application | API |
| `kafka` | `/kafka` | Kafka Topics | application | Kafka |
| `kafka-create` | `/kafka/new` | Create Kafka Topic | application | — |
| `kafka-topic` | `/kafka/:topic` · `/kafka/:topic/:tab` | Kafka Topic *(the topic's display name once loaded)* | application | — |
| `kafka-proxy` | `/kafka-proxy` | Kafka REST Proxy | application | Kafka |
| `kafka-proxy-edit` | `/kafka-proxy/:resourceId` · `/kafka-proxy/:resourceId/:tab` | Kafka HTTP Proxy | application | — |
| `credentials` | `/credentials` · `/certificates` | Credentials | application | API |
| `mail` | `/mail` | Mail | application | Overview |
| `activity` | `/activity` | Activity | application | Overview |
| `catalog` | `/catalog` · `/discover` | Catalog | global | Global |
| `listing` | `/catalog/:resourceId` | Resource | global | — |
| `subscribe` | `/catalog/:resourceId/subscribe` | Subscribe | global | — |
| `usage` | `/usage` | Usage | global | Global |
| `how` | `/how` | How this works | global | Global |
| `account` | `/account` | Your account | global | — *(the signed-in name in the sidebar footer)* |
| `fleet` | `/fleet` · `/health` · `/fixme` | Health Status | global | Global |
| `integrations` | `/integrations` | External systems | global | Administration |
| `gateways` | `/gateways` | Gateways | global | Administration |
| `gateway` | `/gateways/:environment/:gateway` | Gateway *(detail of Gateways; not in the sidebar)* | global | — |
| `gateway-settings` | `/gateway-settings` · `?layer=gateway:<id>` opens on one layer | Gateway settings | global | Administration |
| `applications` | `/applications` | Applications | global | Administration |
| `application` | `/applications/:applicationId` | Application | global | — |
| `users` | `/users` | People | global | Administration |
| `user` | `/users/:userId` | Person *(the person's name once loaded; a member's own id shows Your account)* | global | — |
| `telemetry` | `/telemetry` | Telemetry | global | Administration |
| `global-policy` | `/policy` | Global policy | global | Administration |
| `trust` | `/trust` | Trust | global | Administration |
| `audit` | `/audit` | Audit | global | Administration |
| `not-found` | *(no match)* | Not found | global | — |

Sidebar groups are drawn in the order **Overview · API · Kafka · Global · Administration**,
entirely from this table's `nav` field — there is no second list of labels. A screen leaves the
navigation by losing its `nav` and in no other way.

`adminOnly` gates the **link**, not the screen: every screen marked with it is in the Administration
group and every screen in that group is marked with it, so a member is never offered a control that
will refuse them. Authority itself is enforced by the control plane on every request, and a screen
that is open to everybody with an admin-only panel inside it — Health Status — says so itself.

`plainChrome` marks a screen written before the branded shell, which brings no table styling of its
own; the shell wraps it in `.native-legacy`. It is a styling fact, not a to-do list.

`/apis/:resourceId/:tab` names a panel of the workspace. The control plane writes those addresses
into attention rows — `policy`, `routing`, `publish` — and the workspace translates them to its own
panel names. A panel it does not have is ignored rather than left blank.

## Control-Plane Endpoint Map

Auth column: `pub` = public, `ses` = session cookie, `inst` = gateway instance token.

### Identity and sessions

| Method | Path | Auth |
|---|---|---|
| GET | `/api/auth/providers` | pub |
| POST | `/api/auth/login` | pub |
| POST | `/api/auth/dev-login` | pub |
| GET | `/auth/login` | pub |
| GET | `/auth/callback` | pub |
| POST | `/api/auth/logout` | ses |
| POST | `/api/auth/password` | ses |
| GET | `/api/me` | pub |
| GET | `/api/meta` | ses |
| GET | `/api/my/sessions` | ses |
| DELETE | `/api/my/sessions/:id` | ses |
| POST | `/api/my/sessions/revoke-all` | ses |

### Directory

| Method | Path | Auth |
|---|---|---|
| GET · POST | `/api/users` | ses |
| GET · PATCH | `/api/users/:id` | ses |
| POST | `/api/users/:id/password` | ses |
| PUT · DELETE | `/api/users/:id/applications/:applicationId` | ses |
| DELETE | `/api/users/:id/sessions` | ses |
| GET · POST | `/api/applications` | ses |
| GET · PATCH · DELETE | `/api/applications/:id` | ses |

### Resources, revisions and releases

| Method | Path | Auth |
|---|---|---|
| GET · POST | `/api/resources` | ses |
| GET · PATCH · DELETE | `/api/resources/:id` | ses |
| GET | `/api/resources/:id/editor` | ses |
| GET | `/api/resources/:id/environments` | ses |
| POST | `/api/resources/:id/configure` | ses |
| POST | `/api/resources/:id/owner` | ses |
| POST | `/api/resources/:id/regenerate` | ses |
| POST | `/api/resources/:restId/mcp-servers` | ses |
| GET · PUT | `/api/resources/:id/routes` | ses |
| GET · PUT | `/api/resources/:id/binding` | ses |
| GET · POST | `/api/resources/:id/revisions` | ses |
| GET · POST · DELETE | `/api/resources/:id/releases` | ses |
| POST | `/api/resources/:id/versions` | ses |
| GET | `/api/resources/:id/divergence` | ses |
| GET | `/api/resources/:id/promotion` | ses |
| GET | `/api/resources/:id/promotion-preview` | ses |
| GET, POST | `/api/resources/:id/promotion-schedules` | ses (owner) |
| DELETE | `/api/resources/:id/promotion-schedules/:schedule` | ses (owner) |
| POST | `/api/resources/:id/promote` | ses |
| GET · PUT | `/api/revisions/:id/spec` | ses |
| GET | `/api/revisions/:id/diff` | ses |
| POST | `/api/publish` | ses |

### Policy

| Method | Path | Auth |
|---|---|---|
| GET | `/api/resources/:id/policy` | ses |
| GET | `/api/resources/:id/policy/effective` | ses |
| PUT · DELETE | `/api/resources/:id/policy/units/:unitKey` | ses |
| POST | `/api/resources/:id/policy/copy-from` | ses |
| GET | `/api/policy/global` | ses |
| POST | `/api/policy/global/rules` | ses |
| PUT · DELETE | `/api/policy/global/rules/:ruleId` | ses |
| POST | `/api/policy/global/order` | ses |
| PUT · DELETE | `/api/policy/global/rules/:ruleId/exceptions/:id` | ses |
| POST | `/api/policy/global/copy-from` | ses |
| GET | `/api/governance/exceptions` | ses |
| GET | `/api/validation/downgrades` | ses |

Global rules and the exceptions to them are administrator-only to write. The resource-level writes
above refuse a value that a global rule outranks, whoever sends it — see *Policy Vocabulary* and
`api-policy-controls`. A write to a global rule that would open an API, change how its callers
authenticate or leave the rule out somewhere answers 409 with what it would do until it is confirmed.

### Catalogue, products and subscriptions

| Method | Path | Auth |
|---|---|---|
| GET | `/api/catalog` | ses |
| GET | `/api/catalog/facets` | ses |
| GET | `/api/catalog/:resourceId` | ses |
| POST | `/api/catalog/:productId/subscribe` | ses |
| GET · POST | `/api/products` | ses |
| DELETE | `/api/products/:id` | ses |
| PUT | `/api/products/:id/members` (`resourceIds`, and `was`: the list it was made from, 409 when that is no longer the product's) | ses |
| GET · POST | `/api/subscriptions` | ses |
| DELETE | `/api/subscriptions/:id` | ses |
| POST | `/api/subscriptions/:id/reveal` | ses |
| POST | `/api/subscriptions/:id/rotate` | ses |
| GET | `/api/subscriptions/:id/usage` | ses |
| GET | `/api/inactivity` | ses |
| POST | `/api/inactivity/targets/:id/review` | ses (admin) |
| POST | `/api/inactivity/:kind/:id/restore` | ses |
| POST | `/api/inactivity/api/:id/delete` | ses (admin) |

### Estate

| Method | Path | Auth |
|---|---|---|
| GET | `/api/environments` | ses |
| GET | `/api/environments/:environment/config` | ses |
| GET · POST | `/api/gateways` | ses |
| GET | `/api/gateways/:environment/:name/capacity` | ses |
| PATCH · DELETE | `/api/gateways/:environment/:name` | ses |
| GET · PATCH | `/api/gateway-settings` | ses |
| GET | `/api/targets` | ses |
| GET | `/api/targets/:environment/health` | ses |
| GET · POST | `/api/targets/:environment/instances` | ses |
| DELETE | `/api/instances/:id` | ses |
| GET | `/api/health/uptime` | ses |
| GET | `/api/health/synthetics` | ses |
| GET | `/api/telemetry/summary` | ses |
| GET | `/api/telemetry/hourly` | ses |
| GET | `/api/telemetry/resources` | ses |
| GET | `/api/telemetry/consumers` | ses |
| GET | `/api/telemetry/instances` | ses |
| GET | `/api/management/applications/:applicationId/integrations` | ses (owner) |
| GET · POST | `/api/management/admin/reconciliation` | ses (admin) |
| PUT | `/api/management/admin/poll-rollout` | ses (admin) |
| GET | `/api/management/admin/objectives` | ses (admin) |
| GET | `/api/management/admin/integrations` | ses (admin) |
| PUT | `/api/management/admin/quality` | ses (admin) |
| POST | `/api/management/applications/:applicationId/resources/:id/simulations` | ses (owner) |
| GET | `/api/management/applications/:applicationId/resources/:id/simulations/:job` | ses (owner) |
| POST | `/api/management/applications/:applicationId/resources/:id/migrations` | ses (owner) |
| POST | `/api/management/applications/:applicationId/resources/:id/acknowledgements` | ses (owner) |
| GET | `/api/dashboard` | ses |
| GET | `/api/dashboard/resources` | ses |
| GET | `/api/operations` · `/api/operations/:id` | ses |
| POST | `/api/operations/:id/cancel` | ses (owner) |
| POST | `/api/operations/:id/restore` | ses (owner) |
| GET | `/api/operations/:id/timeline` | ses (owner) |
| GET | `/api/jobs/:id` | ses |
| GET | `/api/audit` · `/api/audit/export` | ses (admin) |
| GET | `/api/logs` · `/api/logs/histogram` | ses |
| GET · POST | `/api/logs/body-capture` | ses |
| DELETE | `/api/logs/body-capture/:id` | ses |
| GET | `/api/notifications` | ses |
| POST | `/api/notifications/read` · `/api/notifications/:id/read` | ses |
| GET | `/api/integrations` · `/api/integration-events` (`?applicationId=` · `?integration=`) | ses |
| POST | `/api/integration-events/:id/decision` | ses |
| POST | `/api/applications/:id/integrations/:integration` | ses |

### Trust, certificates and credentials

| Method | Path | Auth |
|---|---|---|
| GET · POST | `/api/certificates` | ses |
| POST | `/api/certificates/:id/renew` | ses |
| DELETE | `/api/certificates/:id` | ses |
| GET · POST | `/api/credentials` | ses |
| POST | `/api/credentials/:id/rotate` | ses |
| DELETE | `/api/credentials/:id` | ses |
| GET · POST | `/api/trust/anchors` | ses |
| DELETE | `/api/trust/anchors/:id` | ses |
| POST | `/api/trust/anchors/preview` | ses |
| POST | `/api/trust/anchors/copy-from` | ses |
| GET · POST | `/api/trust/exceptions` | ses |
| POST | `/api/trust/exceptions/:id/check` | ses |
| DELETE | `/api/trust/exceptions/:id` | ses |
| GET · POST | `/api/trust/deny-rules` | ses |
| POST | `/api/trust/deny-rules/preview` | ses |
| DELETE | `/api/trust/deny-rules/:id` | ses |

### Playground and Kafka

| Method | Path | Auth |
|---|---|---|
| POST | `/api/playground` | ses |
| GET · POST | `/api/playground/checks` | ses (self) |
| POST | `/api/playground/checks/:id/run` | ses (self) |
| DELETE | `/api/playground/checks/:id` | ses (self) |
| GET | `/api/playground/form` | ses |
| GET · DELETE | `/api/playground/history` | ses |
| DELETE | `/api/playground/history/:id` | ses |
| GET · POST | `/api/kafka/topics` (`?name=` one topic's rows · `?summary=1` navigation fields only) | ses |
| PATCH · DELETE | `/api/kafka/topics/:id` | ses |
| POST | `/api/kafka/topics/:id/stage` | ses |
| GET | `/api/kafka/unowned` | ses (admin) |
| GET | `/api/kafka/limits` | ses |
| GET | `/api/kafka/connection` | ses |
| POST | `/api/kafka/topics/:id/subscribe` | ses |
| POST | `/api/kafka/topics/:id/playground` | ses |
| POST | `/api/kafka/topics/:id/proxy` | ses |
| GET | `/api/kafka/proxy` | ses |
| POST | `/api/kafka/proxy/shared` | ses (admin) |
| GET | `/api/kafka/access` (`?topicId=` every grant on one topic) | ses |
| DELETE | `/api/kafka/access/:id` | ses |

### The instance channel

| Method | Path | Auth |
|---|---|---|
| POST | `/api/gateway/poll` | inst |
| GET | `/api/gateway/chunks/:generation/:part` | instance |
| GET | `/api/gateway/artifacts/:digest` | inst |
| GET | `/api/gateway/certificates/:id` | inst |

### Liveness

| Method | Path | Auth |
|---|---|---|
| GET | `/healthz` · `/readyz` | pub |

## Data-Plane Endpoint Map

The data plane serves **only** published routes, plus two reserved paths:

| Method | Path | Meaning |
|---|---|---|
| GET | `/healthz` | always 200 with the health body |
| GET | `/readyz` | 200 when the instance has an activated config, 503 otherwise |

Neither is counted as traffic. Everything else is matched against the route table built from the
active configuration document; an unmatched path is a `404` in RFC-7807 shape.

## Data Model

Tables, by the capability that owns them:

- **Directory** — `principal`, `application`, `membership`, `session`, `auth_flow`. Schema 043 keys a
  session by the SHA-256 of its cookie and ends every session from before it.
- **Catalogue** — `resource`, `revision`, `route`, `route_gateway`, `binding`, `release`,
  `release_plan`, `artifact`. What is live is `release`; what a gateway has is the digest its
  replicas report on `gateway_instance`. Schema-019 dropped `applied`, a per-gateway copy of the
  first that nothing read.
- **Inactivity** — schemas 040–042 keep dedicated usage receipts, loss incidents, historical attribution, suspension checks, replica reporting intervals, verified quiet time, notice delivery and suspension confirmation. The 61-second pass checkpoints observation in either mode and advances up to 128 due subjects when enabled.
- **Selling** — `product`, `product_member`, `subscription`, `usage_counter`.
- **Policy** — `policy_entry`, `global_rule`, `global_rule_exception`, `global_rule_seed`.
  `global_rule` holds an environment's rules in the administrator's order (`position`), each with
  what an owner may do about it (`owner_may`); an exception switches one off or gives it another
  value for one API; `global_rule_seed` records that an environment was given its key rule, so a
  removed one stays removed. A `policy_entry` is `origin = 'local'` when it
  was set on its stage and `'seeded'` when a promotion carried it there (`seeded_from_env`); on the
  next promotion a `'seeded'` unit follows its predecessor (updated, or removed when dropped there)
  and a `'local'` one is never touched (`mergePromotedPolicy`; schema-018 dropped the
  `environment_override` copy the old whole-document rule read from).
- **Estate** — `target`, `gateway_instance`, `gateway_setting`, `telemetry_rollup`, `job`,
  `operation`. `gateway_setting` is sparse and keyed `(scope, scope_id, key)`: `scope_id` is `''`
  for the fleet, the environment's name, or a **target id**, so a gateway's overrides follow it
  through a rename and leave with it when it is deleted.
- **Trust** — `certificate`, `app_credential`, `trust_anchor`, `tls_exception`, `egress_deny_rule`.
  `egress_deny_rule` is estate-wide when its `environment` is `NULL`, and its removal is dated
  rather than destructive, like an anchor's. `app_credential` is the secret half of the reference
  vocabulary, owned per application and per environment: its `secret_enc` is KEK-encrypted and its
  `principal` — the username, the client id — is deliberately in the clear, so a listing can say
  which account a credential is without the key.
- **Kafka** — `kafka_topic`, `kafka_access`, `kafka_message`. A topic carries `schema_type`,
  `schema_json` and `certificate_id` (schema-016); schema-019 dropped `proxy_enabled`. Schema-017
  gives a topic its `display_name`, `replication`, `retention_days`, `min_insync_replicas`,
  `compatibility`, `schema_text` (an Avro or Protobuf definition; JSON stays in `schema_json`),
  `schema_version` and `wiki_link` (schema-026 adds `retention_bytes`, the cap per partition —
  `segment.bytes` is half of it); gives a grant its `principal`, `auth_type`, `operation`,
  `group_id` and `request_id` — one row per operation, the rows of one request sharing its id — and
  gives a playground record its `partition_no`, `msg_offset`, `msg_key` and `headers_json`
  (`kafka-workspace`, `kafka-playground`). A resource
  generated from a topic names it by `resource.kafka_topic`, and the portal's shared Kafka proxy is
  the resource whose `platform_role` is `kafka-proxy`, owned by the reserved application `platform`,
  which has no members (`kafka-rest-proxy`).
- **Logs** — `body_capture`. The lines themselves live in the log index, never here.
- **Mail** — `mail_read_state`: one row per reader and outbox event, the reader's own read marker
  (`notifications-and-mail`, schema-024). It holds no state machine; an absent row is unread.
- **Scale and recovery** — schema-035 adds `gateway_retirement`, `gateway_local_epoch`, `quota_report`, `quota_inbox`, `backup_generation` and queue, window and expiry indexes. The original `telemetry_rollup` table is a migration source. Server rollups live in `TELEMETRY_DB_PATH`. Profitable original definitions use gzip BLOBs alongside legacy TEXT.
- **Storage integrity** — schema-036 enforces revision and placement pairs, membership ownership and domain guards. It compacts policy entries, indexes catalog access and tracks uncompressed original_bytes. Model and index payloads may also use gzip BLOBs.
- **Large estates** — schema-038 retains FTS5 positions and unindexed lookup fields, adds subscription ordering and requires SQLite support for contentless_delete and contentless_unindexed. Schema-039 maintains retained request totals in both core and separate metrics stores. GET /api/resources accepts workspace, section, showing and q to page by family. For individual resources, counts=1 requests a total and candidate checks an exact name without case distinctions. GET /api/products accepts application, id, lifecycle, q and details=1. GET /api/subscriptions accepts id, resource, publisher, repeated products, state, q and counts=1 in addition to the existing scope and paging parameters.
- **Catalog and counter indexes** — schema-037 maps `resource_search_key.docid` to the FTS5 row for each resource, narrows artifact lookup to nonempty digests, removes the redundant window-start index and avoids rebuilding unchanged subscription projections on confirmation.
- **Simulated Kafka** — `kafka_partition_offset` (schema-034) holds the next offset per topic partition and counts automatic unkeyed writes. Their sum modulo the partition count chooses the next automatic partition independently of message eviction. Upgrades seed offsets from surviving records and start a fresh rotation.
- **Kafka value previews** — the wire client checks the complete value for NUL and invalid UTF-8 before taking a 64 KiB preview. Binary previews use base64 and text ends on a character boundary.
- **Poll rollout** — `poll_rollout` stores the environment’s revision, mode and paused membership (schema-033).
- **Promotion calendar** — `promotion_schedule` stores a reviewed fingerprint and encrypted command until cancellation or execution (schema-032), and when one that met a passing failure is tried again (`next_attempt_at`, schema-046).
- **Playground checks** — `saved_check` stores personal checks with encrypted assertions and the most recent result (schema-031).
- **Integration operations** — `quality_profile`, `migration_notice` and `migration_receipt` (schema-030).
- **Everything else** — `audit`, `integration_event`, `playground_call`, `schema_version`.

Migrations are numbered SQL files applied in order and recorded in `schema_version`. There is no
down-migration: a schema change is forward-only, because the database holds keys and audit history
that a rollback would have to invent.

A column nothing reads is dropped rather than kept "for later" (schema-012, schema-019). Schema-019
dropped `resource.derived_from`, `gateway_instance.last_ip`, `policy_entry.seeded_at` (always equal
to `updated_at`), `subscription.decision_reason` (the reason is on the SkoNET event's result),
`target.config_json`, and the session's `roles_json` and `applications_json`: a session carries a
pointer to the directory and nothing else (`auth-and-access`).

## Canonical Algorithms And Constants

### The Authorization Rule

One rule, enforced on the server on **every** request:

```
can(user, applicationId) = user.isAdmin || applicationId ∈ user.applications
```

You may change what your applications own, you may read everything, an administrator may change
anything. The application picker in the browser is context, not proof.

The control plane answers the question per object, as `capabilities: []` on the object itself:

```
capabilitiesFor(user, applicationId) =
  can(user, applicationId) ? ["read","update","delete","publish","policy"] : ["read"]
```

The portal turns that array into "enabled, or disabled with one sentence naming who can" —
`ui/src/lib/capabilities.ts`. **An action the caller cannot perform is disabled with a reason,
never hidden.**

Two writes inside an object the caller owns are still an administrator's, because they decide what
the platform *enforces* rather than what one application owns: whether an API requires a
subscription key, and everything about a global rule, its exceptions included. Both are listed in
`auth-and-access`; the set is kept small enough to enumerate.

### Error Shape

Every refusal is RFC 7807:

```json
{ "type": "about:blank", "title": "...", "status": 409, "detail": "...", "requestId": "..." }
```

served as `application/problem+json`, with `x-request-id` on every response. `detail` is the
sentence a human reads; nothing asserts on `title` alone.

The gateway's own refusals carry the same five fields, and so does every problem the data plane
writes: `title` is the status's word from one table (the status-title table the gateway's contract names), and `requestId` is the
`x-request-id` on the response. A JSON-RPC or SOAP error keeps its own shape and carries the same
sentence as its message or fault string (`data-plane-gateway`, *Answer every gateway-written error in
one shape*).

### Slug Normalisation

```
slugify(input) = input.trim().toLowerCase()
                      .replace(/[^a-z0-9]+/g, '-')
                      .replace(/^-+|-+$/g, '')

slugifyPath(input) = input.split('/').map(slugify).filter(Boolean).join('/')
```

`slugifyPath` exists because a sub-domain such as `Crm/leads` maps 1:1 onto two path segments, so
the slash has to survive normalisation.

### Published Path Derivation

Every published address is **derived, never typed**:

```
storedPath({domain, subdomain, name})   = '/' + [slugify(domain), slugifyPath(subdomain), slugify(name)]
                                                 .filter(Boolean).join('/')
versionSegment(apiVersion)              = slugify(apiVersion) ? '/' + slugify(apiVersion) : ''
publishedPath(parts)                    = storedPath(parts) + versionSegment(parts.apiVersion)
domainPrefix(domain, subdomain)         = '/' + [slugify(domain), slugifyPath(subdomain)]
                                                 .filter(Boolean).join('/')
```

- The **domain is the first segment of the address**, which is what makes the catalogue browsable
  by domain and a URL legible without looking anything up. `domainPrefix` is what the control
  plane enforces; a publisher may choose what follows, but not whether the domain is there.
- The **version is always a segment**, including `v1`. Segment versioning is the estate's
  convention, so a consumer reading a URL knows which contract they are on.
- The path is **stored without** its version segment, because the gateway appends it from the
  API's own `apiVersion`. `stripVersionSegment(path, apiVersion)` is the guard that keeps a
  hand-edited path from becoming `/sales/orders/v2/v2`.
- `API_VERSION_PATTERN = /^v[1-9][0-9]{0,30}$/` — a lowercase `v` followed by a positive integer,
  without leading zeroes; maximum 32 characters.
- API name pattern: `/^[a-z0-9][a-z0-9-]{1,60}$/`.

### The Taxonomy

`shared/domains.ts` holds the closed list of domains and their sub-domains — twelve domains, from
`Aftersales` to `Sales`. A closed list rather than free text, and shared rather than duplicated,
because the same table has to constrain the publish form, validate the write on the control plane
and bucket the catalogue. `domainError(domain, subdomain)` returns the one sentence both surfaces
say.

### Kafka Topic Names And Limits

`shared/kafka.ts` holds what the create form, the control plane and the playground all check, so
they say the same sentence:

- A topic's name is `buildTopicName({ domain, subdomain, application, displayName, version })` —
  `domain _ sub-domain _ application _ name _ version`, each part slugified, the sub-domain omitted
  when there is none. `TOPIC_NAME_PATTERN` is looser, because a name written before the convention
  still has to be addressable. A version is `v<n>`; a new version is a new topic.
- Sizes: `S` 8 partitions · 2 replicas · 1 day, `M` 16 · 2 · 3, `L` 32 · 2 · 5 (`TOPIC_SIZES`),
  each with at most 250 MiB per partition; the budget is `TOPIC_SIZE_RULES` — a partition's
  `retention.bytes` at most min(250 MiB, 16 000 MiB / (partitions × replication)), at least 16 MiB,
  `segment.bytes` half of it; size S (8 partitions, replication 2) while the cluster's free space
  cannot be read.
- Operations `read · write · describe · delete`; authentication `mtls · oauth`; compatibility
  `BACKWARD · FORWARD · FULL · NONE` or the registry's default.
- A READ grant's consumer group is `groupIdFor(topic, random)` — `<topic>-cg-<8 hex>`.
- The playground returns at most `PLAYGROUND_MAX_MESSAGES` (100) records and writes a value of at
  most `PLAYGROUND_MAX_VALUE` (32768) characters with at most `PLAYGROUND_MAX_HEADERS` (20) headers.
- A real-broker read holds at most 16 MiB decoded and 20 000 records across its whole run, and refuses
  a broker frame over 64 MiB before buffering it; a fetch asks for 1 MiB in all and 256 KiB per
  partition (`kafka-playground`, "A read holds a bounded amount").

### Base Path Matching

```
MAX_BASE_PATH_LENGTH   = 128
RESERVED_BASE_PATHS    = ['/healthz', '/readyz']
```

A base path must start with `/`, carry no query, fragment, whitespace or `//`, and has any
trailing slash stripped except at the root. `route` carries `UNIQUE(environment, host, base_path)`:
frontend routing is a row with a constraint, not an implication of a spec's `servers` block.

A path is under a base path **only at a segment boundary**, so `/petstoreXYZ` does not match
`/petstore`; the root base path `/` matches everything. Paths are matched case-sensitively (HTTP
paths are), hosts case-insensitively with the port stripped. A backend URL is joined by
**concatenation**, never `new URL(path, base)`, which would discard the backend's own path segment.

### Policy Vocabulary

A closed, declarative JSON vocabulary. No expressions, no XML, no `send-request`, and no URL an
owner writes is ever fetched: backends live in `binding`, and the two references that resolve to
something carrying a URL (`issuerRef`, `tokenProviderRef`) resolve through the admin-registered
integrations file. The references that are **only a secret** (`credentialRef`, `schemeRef`) resolve
through that file *or* through `app_credential`, the owning application's own store, written
`app:<applicationId>:<name>` — see `app-credentials`. The line is what resolving the reference makes
the gateway *do*: a password is compared or presented, an issuer is fetched from. A third form,
`platform:<name>`, is the portal's own credential — today only `platform:kafka-proxy` — which the
shape check accepts and the control plane refuses on every API but the ones it generates
(`kafka-rest-proxy`).

A **unit** is the smallest thing that can independently exist or be absent; everything beneath a
unit is its values and moves as one piece. Half a `rateLimit` is never merged.

A unit is declared **once**, as one entry in `shared/policy.ts`'s `UNITS` registry — its
validator, whether a per-operation override may carry it,
whether it authenticates the caller, and (for the catalogue the UI reads) its title, description,
default value, category and place in the gateway pipeline. `POLICY_UNITS`,
`OPERATION_OVERRIDABLE`, `AUTH_UNITS`, `UNIT_CATALOGUE` and `validateUnit`'s dispatch are all
derived from it, so adding a unit touches this one entry plus the pipeline stage that interprets
it, rather than the roughly ten places a hand-kept list per fact used to require (`kafkaProduce`,
commit 60f1a8a).

```
POLICY_UNITS = auth.subscriptionKey · auth.basic · auth.jwt · auth.introspection · auth.mtls ·
               ipAllow · cors · preconditions · validate · rewrite · headers.request ·
               headers.response · transform · kafkaProduce · cache · rateLimit · quota · timeoutMs ·
               retries · circuitBreaker · concurrency · backendAuth · passthrough · errorFormat
```

- Every unit may be a global rule. `EFFECTS` in `shared/policy-effects.ts` has an entry per unit, which
  the type requires, so a unit cannot be added without somebody deciding what it touches and whether
  "stricter" means anything for it.
- `kafkaProduce` — `{ clusterId }`, `rest` only: turns `POST <base>/topics/{topic}` into a
  Confluent REST Proxy v3 produce call, and excludes `rewrite` (an operation's own included) and
  `transform` on the same document. See `api-policy-controls`.
- `OPERATION_OVERRIDABLE` — `validate`, `rewrite`, `cache`, `rateLimit`, `quota`, `timeoutMs`
  (`UNITS[key].overridable`). An operation's `rewrite` replaces the route's whole rather than merging
  into it, because the migrated estate gave each operation its own backend path and query. A per-operation key is written `operations["getPet"].rateLimit`, and
  no global rule names an operation, because an operation id means nothing outside the API that
  declares it. The data plane's `operationPolicy` reads this same list rather than
  restating it.
- `disabled` is a reserved key holding the unit keys a document carries but the gateway must not
  apply — turning a policy off and losing its configuration are different things. It is subtracted
  in the control plane, in `activeDocument`, so a disabled unit never reaches the wire and no
  gateway has to know the concept exists. It covers the API's own units only: a global rule is
  switched off for one API by an administrator's exception.
- **Levels.** What the platform forces on the APIs it generates stands above the environment's global
  rules, and those above the API's own policy. Between two global rules the later one wins. Rules
  meet only where they touch the same thing: one header in any case, one query parameter, one scope,
  one limit's period. Everything else applies side by side. What an owner may do about a rule is the
  rule's own `ownerMay`: `fixed`, `stricter` or `replace`. A save is judged by what it *moves*, so
  a value that a newer rule outranks does not lock its owner out of the rest of their policy. See
  `api-policy-controls`.
- `rateLimit` and `quota` are one limit, or a list of limits of different periods or scopes where
  levels combine. A list exists on the wire only: nobody stores one.
- Bounds: `DEFAULT_TIMEOUT_MS = 120_000`, `MAX_TIMEOUT_MS = 240_000`,
  `MAX_PATTERN_LENGTH = 200`, `PATTERN_VALUE_MAX_BYTES = 1024`,
  `MAX_ROUTE_IN_FLIGHT = 100_000`.
  The two timeouts are migration constraints rather than engineering preferences: 120 s is what the
  APIM this platform replaces enforced, so an API brought across without restating its timeout
  behaves as it did before, and 240 s is the headroom legacy backends were given — synchronous
  batch and mainframe-fronting services that cannot answer faster or asynchronously. Both are high
  enough that `concurrency` stops being optional in practice; see the note on `timeoutMs` in
  `shared/policy.ts`.

Unknown unit keys and unknown fields are **rejected**, so nothing passes through unread. The
control plane validates on write; the data plane interprets.

### The Configuration Document

`shared/config-doc.ts` is the only contract between the planes. `CONFIG_VERSION = 8`, raised for the
policy forms that replace the predecessor's expressions (`api-policy-controls`, "Carry a migrated
policy without code"): an older gateway would render `${header.<name>}` as an empty string, read a
Bearer subscription key as the whole header, and ignore `transform.reshape` and an operation's own
`rewrite` — each a wrong answer rather than a refusal. Version 7 was raised for `mcp-from-rest`, whose
`mcp.generated` an older gateway would have served as a passthrough. The control
plane owns desired state; the document is the projection the data plane serves from.

```
GatewayConfig = { configVersion, environment, digest, generatedAt, limits, settings,
                  routes[], subscriptions[], certificates[], trustAnchors[], references, errors[] }
```

- `settings` is this gateway's operational bounds, **already resolved** from the three override
  layers — see *Gateway Settings* below. The layers do not travel: the instance is handed values,
  never a precedence rule, which is what keeps "the data plane never decides anything" true of its
  own configuration too. Two gateways in one environment can therefore differ, so a document is
  built per gateway and there is no such thing as an environment's digest.

- `routes[]` carries the **effective** policy document, already resolved from its levels — never the
  levels separately, so no gateway knows that there are any.
- Subscription keys travel as **sha256 hashes**. Plaintext keys never leave the control plane.
- Compiled validators travel on a **separate channel** as `artifacts[]` references, because
  schemas reach megabytes; a config whose artifacts an instance has not fetched is not activated.
- Certificate **material** travels on the instance channel keyed `<id>-<thumbprint>`, so a new
  thumbprint under the same id is the designed rotation path.
- Trust anchors travel **inline**: a CA certificate is 1–2 KiB, so the artifact channel would buy
  activation-gating complexity for nothing. `notAfter` travels with both anchors and TLS
  exceptions so an instance drops an expired one on its own clock — fail-static config must not
  keep a dead CA or an expired exception alive through a control-plane outage.
- `errors[]` names routes that could not be rendered. A route whose effective policy document is
  invalid is **omitted rather than served**: an API that does not answer is visible, an API
  answering under a document nobody validated is not.
- An instance offered a `configVersion` it does not understand refuses it, keeps serving what it
  has, and reports `activationBlocked`.

### The Gateway Poll Contract

```
PollRequest  = { wireVersion, acceptsChunks?, acceptsOrderReuse?, acceptsPollVersion?, simulationResult?, instance: { name, runId, startedAt, activeDigest, process,
                                          requestsTotal, activationBlocked?, acceptsDelta? },
                 telemetry, usage?: { seq, check, lost, more, calls: [{ api, subscription?, product? }] }, acceptsQuotaGzip?, quotaSnapshot?, quota?: { deltas[], seq? } }
PollResponse = { wireVersion, simulation?, unchanged, digest, acceptedWindows[], usageAck?, usageCheck?, config? | delta? | manifest?,
                 quotaAggregates?, quotaSnapshot?, quotaGzip?, quotaIncomplete?, quotaAck? }
Manifest     = { generation, bytes, hashes[] }
ConfigDelta  = { base, digest, generatedAt, set{}, unset[],
                 routes: { order[], reuseOrder?, upsert[] }, subscriptions: { order[], reuseOrder?, upsert[] } }
```

- With `acceptsOrderReuse`, an unchanged ID sequence travels as `order: []` with `reuseOrder: true`. The client reuses exactly the verified base sequence. Any other order remains explicit.
- With `acceptsChunks`, a full document above 4 MiB can travel as ordered 4 MiB parts up to 512 MiB. SHA-256 generation and part hashes cover the exact transmitted bytes. Live target authorization applies to every GET. One failed part invalidates assembly. The cache file including assets is limited to 1 GiB.
- `runId` is fresh per process, so a restart writes new rows instead of replacing.
- `activeDigest` is what the instance has **activated**, not what it is asking about.
- `delta` replaces `config` only for an instance that sent `acceptsDelta`, and only against a
  document this process served it. The instance rebuilds the whole document and activates it only if
  it hashes to `digest`; a whole document is held to the same check (`incremental-config`). The
  digest covers every member except `digest` and `generatedAt`.
- Usage pages are sequenced per replica and run. The server acknowledges a committed page with `usageAck`.
  Each completed round echoes the generation offered before that round began. The gateway retries the
  same page until acknowledged and drains remaining pages promptly. Loss holds the affected target
  and subjects for administrator review even if the membership or placement changes.
- `acceptedWindows` are the closed telemetry windows the control plane took responsibility for;
  the instance clears exactly those and no others.
- Quota reports are **sequenced** (review 2026-12-11 §Q3): `quota.seq` numbers each report per
  process (`runId`). The control plane counts each `(runId, seq)` once and answers `quotaAck` with
  the sequence it has applied. The gateway clears a report only up to that ack and otherwise sends
  the same report again. Extraction preserves the spent count locally and interleaved runs keep
  separate watermarks, so a lost answer under-counts nothing and never double-counts a consumer
  into a 403. A report without `seq` is an older gateway and is counted as before.

Upstream concurrency slots cover ordinary HTTP response transfer. Admitted SSE responses hand
off to the stream registry, which enforces the route and instance stream ceilings.
The WebSocket bridge can queue up to 32 messages and 1 MiB while opening the upstream socket
and uses a 16 MiB backlog watermark on established sockets.

Bounds (`TELEMETRY_DEFAULTS`): `maxSeries 2000`, `maxWindowsPerReport 15`,
`maxReportBytes 1 MiB`, `maxRunsPerInstanceWindow 16`, `flushIntervalSec 10`,
`retentionHours 48`, `jobRetentionHours 168`, `maxInstancesPerTarget 16`.

The independent metrics file uses its own SQLite user version. Version 1 stores windows, series and sources once, with one sample per integer key tuple. Sparse histogram BLOBs encode each nonzero bucket index as one byte followed by an unsigned base-128 little-endian count. Legacy JSON remains readable. Only expired detail contributes to optional hourly API history. Administrators read completed UTC hours for one environment and resource through `GET /api/telemetry/hourly?environment=dev&resourceId=…`. There is no subscription or instance dimension in that archive. Version 2 adds disposable `metric_block` summaries per ten-minute UTC interval. The server reads full retained windows on a dedicated reader, combining summaries with uncovered minutes in one snapshot. The partial flag indicates a failing or migrating metrics store. Series replacements and expiry invalidate affected blocks atomically.

### The Latency Histogram

`BUCKET_BOUNDS_MS` in `shared/telemetry.ts` is one array, read by the gateway that fills the
counters, by the control plane that folds them and by the screen that interpolates a percentile out
of them. It is upper bounds, and the array is one shorter than the counter array — the last bucket
is everything above the last bound.

```
0.25 · 0.5 · 1 · 2 · 5 · 10 · 25 · 50 · 100 · 250 · 500 · 1000 · 2500 · 5000 · 10000 · 30000
```

The first two bounds exist because the gateway's own cost is *below* the old floor. With `1 ms` as
the smallest bucket, a pipeline at 0.3 ms and one at 0.95 ms landed in the same cell and both
reported as "1 ms", so the screen could not tell a regression from noise and could not show that
the goal had been met. `0.25` and `0.5` were added at the bottom rather than everywhere, because
the resolution is only scarce at the end where the gateway lives; above a millisecond the number is
the backend's and the existing spacing is finer than the question.

Each series carries **two** histograms over the same requests:

| Array | Filled with | Answers |
|---|---|---|
| `buckets` | `durationMs` | what the caller waited |
| `gatewayBuckets` | `max(0, durationMs − backendMs)` | what this gateway cost |

The subtraction is per request, before bucketing, which is the whole point: the p95 of a difference
is not the difference of two percentiles, so subtracting an aggregate backend figure from an
aggregate total would produce a number that is not any request's experience. A request with no
backend leg — a `404`, a rejected key, a cache hit — attributes its whole duration to the gateway,
because that is where the whole duration was spent.

`backendMsSum` and `backendCount` travel beside them so the average backend leg is available
without a third histogram; `backendCount` is the requests that *had* a backend leg, not the series
total, so the average is not diluted by rejections.

Percentiles are interpolated within the bucket the rank falls in and are **labelled approximate**
everywhere they are shown. Durations are carried to three decimal places (`roundMs`) rather than
rounded to a whole millisecond, for the same reason the bounds were extended: `Math.round` on a
0.3 ms pipeline prints `0`.

Older rows and older gateways carry 15 counters. `widenBuckets` prepends two zeros to any array of
the previous length, which is correct rather than merely tolerant: nothing that was counted under a
`1 ms` ceiling can be known to have been under `0.5 ms`, and claiming otherwise would invent
precision the data never had. This is why the change needs no `configVersion` bump — a new gateway
reporting 17 and an old one reporting 15 both fold correctly, and an old gateway that does not know
`serverTiming` simply does not stamp the header.

### Resource Kinds

```
RESOURCE_KINDS = rest | soap | mcp | a2a
RPC_KINDS      = mcp | a2a          -- one endpoint, a JSON-RPC call, a selector
```

The set is closed and is extended by reviewed work in the codebase, never by configuration: a
variant carries a request shape and a validation model, which is more than a config file should be
able to introduce.

`OriginalFormat = swagger-2.0 | openapi-3.0 | openapi-3.1 | wsdl-1.1 | mcp-manifest |
a2a-agent-card`. Every one of them normalises into the single `ApiModel` in `shared/types.ts`, and
everything downstream reads that model rather than the upload.

### Release States

```
RELEASE_STATES        = pending · converging · converged · superseded · withdrawn · failed · stale
REACHED_FLEET_STATES  = converged · superseded · withdrawn
LIFECYCLES            = active · deprecated · retired
```

`superseded` and `withdrawn` are reachable only from `converged`, enforced by a database trigger,
which is what lets the promotion gate read "has this revision ever reached the fleet here" from
`release.state` alone.

`stale` is terminal and publishes nothing. A release goes `stale` when a release of the same API
into the same environment, confirmed after it, has already reached the fleet
(`api-versioning-and-stage`). A plan that changed before apply is re-computed, not staled. "Confirmed after" means release insertion
order, which promotion and the operation spine share. `formal/Formal/Release.lean` models every
writer of `release.state` and proves these rules.

### The Status Vocabulary

Every chip in the portal comes from `ui/src/lib/status.ts`, and **a state is named by what it
means for the reader**, not by the column value. `converged` is a word from the reconciler; a
person reading a list wants *Live*. The column value stays available as the chip's `title`.

`tone` is a small closed set, because colour has to mean one thing across the whole product:

| Tone | Meaning |
|---|---|
| `live` | good and current |
| `wait` | in progress |
| `stop` | broken or refusing |
| `past` | history |
| `warn` | fine today and not tomorrow |
| `neutral` | no news |

| Domain | State → chip |
|---|---|
| release | converged → **Live** `live` · pending/converging → **Publishing** `wait` · superseded → **Replaced** `past` · withdrawn → **Withdrawn** `past` · failed → **Failed** `stop` · stale → **Needs confirming** `stop` |
| lifecycle | active → *(no chip)* · deprecated → **Deprecated** `warn` · retired → **Retired** `stop` |
| releasedIn | live → **Live** `live` · previously → **Was live** `past` · never → **Never** `neutral` |
| operation | queued → **Queued** `wait` · applying → **Applying** `wait` · retrying → **Retrying** `wait` · blocked → **Blocked** `stop` · waiting-for-gateways → **Rolling out** `wait` · complete → **Done** `live` · superseded → **Replaced** `past` |
| subscription | pending → **Awaiting approval** `wait` · activating → **Activating** `wait` · active → **Active** `live` · revoking → **Revoking** `wait` · revoked → **Revoked** `stop` · rejected → **Rejected** `stop` · cancelled → **Cancelled** `past` |
| kafkaTopic | provisioning → **Creating** `wait` · ready → **Ready** `live` · deleted → **Deleted** `past` |
| kafkaGrant | the seven subscription states, worded about access rather than keys |
| integrationEvent | queued → **Queued** `wait` · retrying → **Retrying** `wait` · delivered → **Delivered** `live` · completed → **Completed** `live` · awaiting-decision → **Awaiting decision** `wait` · approved → **Approved** `live` · rejected → **Rejected** `stop` |
| instance | revoked → **Revoked** `stop` · stale → **Not reporting** `stop` · out of sync → **Catching up** `wait` · else **Healthy** `live` |

The state lists themselves are `as const` arrays in `shared/types.ts` — `RELEASE_STATES`,
`OPERATION_STATES`, `SUBSCRIPTION_STATES`, `KAFKA_TOPIC_STATES`, `KAFKA_GRANT_STATES`,
`INTEGRATION_EVENT_STATES` — because a list you cannot iterate cannot be checked for totality.

A test iterates `STATUS_DOMAINS` and asserts the vocabulary is **total** over every state, so a
new state cannot ship without a word for it. It also asserts no label is the column value with the
hyphens swapped for spaces: `waiting-for-gateways` is a phrase from the reconciler, and the reader
watching their own change go out wants *Rolling out*. `awaiting-decision` is the one state where
that swap lands on the right words anyway, and the test names it as the exception.

There is no second chip producer. A component that took a raw state string and mapped it to
`.chip ok|err|neutral` used to sit beside `StatusChip`; every state it covered has a `lib/status.ts`
function now, and `hygiene.test.ts` refuses a module exporting `Status` so it cannot come back.

### Date, Time and Duration Formatting

One format for the whole portal, in `ui/src/lib/datetime.ts`. Every timestamp the control plane
returns is ISO-8601 UTC; a timestamp with no zone is read as UTC, because guessing local would
shift every log line by the reader's offset. Every screen that shows a timestamp goes through one
of these — a screen that formatted its own would be the one whose clock disagrees with the audit
log.

| Helper | Format | Missing / unparseable |
|---|---|---|
| `formatDateTime` | `DD.MM.YYYY HH:MM:SS`, 24-hour, local | `n/a` |
| `formatDate` | `DD.MM.YYYY` | `n/a` |
| `formatDateTimeShort` | `DD.MM.YY HH:MM:SS` | `n/a` |
| `formatClock` | `HH:MM` | `""` |
| `formatDuration` | `125 ms` · `1.4 s` · `3 min` | `n/a` |
| `formatAgo` | `3 minutes ago`, falling back to `formatDate` past a month | `n/a` |
| `toDateTimeInput` / `fromDateTimeInput` | the editable `DD.MM.YYYY HH:MM:SS` round trip | `undefined` |

`n/a` rather than an empty cell: an empty cell reads as a layout bug, and the difference between
"never happened" and "we lost it" is worth a word. Date rollovers are **refused** rather than
normalised — `32.01.2026` is a typo, and a field that quietly turned it into 1 February would hide
it.

### The Access Log Line

One JSON object per line, one line per request, written by the gateway to stdout or to
`DP_ACCESS_LOG_PATH`, tailed by Logstash and shipped to the central ELK. Built in **one** place,
the exchange in `data-plane/src/exchange.rs`, so no field can be present on the
served path and missing on the refused one. Every field is always a key: `null` when the stage that
would have filled it was never reached — a `404` has no operation, a rejection at the key check has
no backend — because a field that sometimes disappears is a field the index maps inconsistently.
The only exceptions are the two body fields, which are absent unless there is a body to carry.

| Field | Meaning | ELK field it lands in |
|---|---|---|
| `ts` | when the request finished, ISO-8601 UTC with milliseconds | `at` |
| `requestId` | the `x-request-id` the gateway assigned; what a consumer quotes in a ticket | `requestId` |
| `traceId` · `spanId` · `parentSpanId` | W3C Trace Context: the trace continued or started, this hop's span, and the caller's | `traceId` · `spanId` · `parentSpanId` |
| `environment` · `gateway` · `instance` | where it was served | same |
| `method` · `path` · `query` · `host` | what was called. `query` is **redacted** — every credential-shaped parameter's value replaced, the names kept | same |
| `status` · `backendStatus` | what the caller got, and what the backend gave. They differ when the gateway shaped the answer | same |
| `outcome` | `ok`, `no-route`, `upstream-error`, `cache-hit`, … — the `Outcome` vocabulary telemetry counts in, so a line and a cell agree about what happened | same |
| `error` | why it failed, in words: the transport error's name, message and cause with the backend origin, or the gateway's own detail for a `5xx` it produced | same |
| `resourceId` · `resourceName` · `apiVersion` · `rev` · `operationId` | what matched. `operationId` is legitimately absent | same, `operationId` nullable |
| `subscriptionId` · `applicationId` | who called | `subscriptionId` · `consumerApplicationId` |
| `clientIp` | resolved through the trusted-proxy boundary, never as the caller claimed it | same |
| `durationMs` · `backendMs` | total, and the part spent waiting for the backend. Both to three decimal places, because the difference between them is the gateway's own cost and is usually under a millisecond | same |
| `note` | one sentence when the gateway has something to say about this line | — |
| `requestBody` · `responseBody` (+ `…Truncated`) | present **only** under an open capture window, or on a `5xx` the gateway generated, where the response body carries the transport reason | same |

**No header ever appears in a line**, at any time, under any setting — see `data-plane-gateway`
§ Never write a credential into a line for why the rule is the category rather than a list of names.

Two constants bound what a line may contain:

| Constant | Value | Where |
|---|---|---|
| `MAX_LOGGED_BODY_BYTES` | 8 KiB | `shared/config-doc.ts` — the cap the gateway enforces on a captured body and the portal quotes when a window is opened |
| `MAX_BODY_CAPTURE_MINUTES` | 60 | `control-plane/src/api/logs.ts` — the longest window the portal will open, refused rather than clamped past it |
| `MAX_EXPANDED_SCHEMA` · `MAX_XSD_NODES` | 100 000 | `shared/schema-bounds.ts` — schemas one body, and elements and attributes one WSDL, may become once references are written out |
| `MAX_REF_CHAIN` · `MAX_ARTIFACT_DEPTH` | 256 · 100 | `shared/schema-bounds.ts` — references one may lead through, and levels of JSON in one compiled schema |
| `AUDIT_EXPORT_MAX_ROWS` | 5000 | `control-plane/src/audit.ts` — the most events one audit CSV export will hold; a filter that matches more is refused, not truncated |

## Environment Variables

### Control Plane

Explicit values, no fallback chains. A wrong or missing value is a startup failure that names the
variable, never a silent downgrade.

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8080` | |
| `DB_PATH` | `.data/apim.sqlite` | |
| `NODE_USE_SYSTEM_CA` | `1` in the image | Bun's own switch: trust the operating system's certificate authorities beside the list compiled into it |
| `CONTROL_PLANE_STANDBY` | `0` | wait for the local writer lock on an existing database and key |
| `TELEMETRY_DB_PATH` | `DB_PATH.telemetry.sqlite` | Independent rollup store for the server |
| `CONTROL_PLANE_RECOVERY_ONLY` | `0` | inspect a restored standalone snapshot without launching services |
| `BACKUP_KEEP` | `48` | retained scheduled generations per destination, minimum 2 |
| `BACKUP_DIR` | unset | private directory for periodic verified database snapshots |
| `BACKUP_REPLICA_DIR` | unset | optional second mounted volume for verified copies |
| `BACKUP_INTERVAL_SEC` | `3600` | schedule interval in seconds, 60 to 86400 |
| `PUBLIC_URL` | `http://localhost:8080` | the origin the CSRF check and the OIDC callback are held to |
| `KEK_PATH` | `.data/kek.key` | the key-encryption key for stored secrets |
| `PROMOTION_CHAIN` | `dev,test,prod` | ordered, no duplicates, at least one |
| `AUTH_PROVIDERS` | **required** | ordered subset of `local,oidc,dev`; no default |
| `TARGETS_FILE` | `config/targets.json` | |
| `INTEGRATIONS_FILE` | `config/integrations.json` | |
| `UI_DIST` | `ui/dist` | |
| `UI_DEV_ORIGIN` | *(none)* | a second allowed `Origin` for the CSRF check |
| `SESSION_IDLE_MIN` | `60` | |
| `SESSION_LIFETIME_HOURS` | `8` | |
| `SESSION_PRUNE_AFTER_DAYS` | `30` | |
| `LOCAL_PASSWORD_MIN_LEN` | `12` | |
| `LOCAL_LOCKOUT_THRESHOLD` | `10` | |
| `LOCAL_LOCKOUT_MINUTES` | `15` | |
| `LOCAL_LOGIN_RATE_PER_MIN` | `60` | across all callers, in front of the argon2 hash |
| `BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD` | *(none)* | both or neither |
| `OIDC_ISSUER` · `OIDC_CLIENT_ID` · `OIDC_REDIRECT_URI` | **required with `oidc`** | |
| `OIDC_CLIENT_SECRET` | *(none)* | absent means a public PKCE client |
| `OIDC_SCOPE` | `openid profile email offline_access` | must include `openid` |
| `OIDC_ROLE_CLAIM` | `realm_access.roles` | dotted path |
| `OIDC_ADMIN_ROLE` | `apim-admin` | |
| `OIDC_GROUP_CLAIM` | `groups` | |
| `OIDC_CLAIMS_REFRESH_SEC` | `300` | |
| `OIDC_AUTO_CREATE` | `1` | |
| `OIDC_END_SESSION` | `0` | |
| `OIDC_DISPLAY_NAME` | `Single sign-on` | the sign-in button's label |
| `INSTANCE_STALE_AFTER_SEC` | `30` | when a replica reads as unhealthy on a screen |
| `INSTANCE_ABANDONED_AFTER_SEC` | `900` | when a silent replica stops holding convergence open |
| `SUBSCRIPTION_KEY_WARN_DAYS` | `365` | key age at which the portal starts asking for a rotation; clamped to the expiry |
| `SUBSCRIPTION_KEY_EXPIRE_DAYS` | `600` | key age at which the slot leaves the configuration document and the gateway refuses it |
| `MAX_SPEC_BYTES` | `5 MiB` | |
| `TELEMETRY_FLUSH_INTERVAL_SEC` | `10` | 1 to 2147483 |
| `TELEMETRY_RETENTION_HOURS` | `48` | Minute detail for dashboards, including subscriptions and replicas |
| `TELEMETRY_HOURLY_RETENTION_HOURS` | `0` | Total age of optional hourly API history. Set above minute retention to enable |
| `TELEMETRY_BUDGET_MIB` | `0` | SQLite main file growth limit in MiB, zero disables. Reserve space separately for WAL |
| `JOB_RETENTION_HOURS` | `168` | |
| `MAX_REPORT_BYTES` | `1 MiB` | |
| `MAX_INSTANCES_PER_TARGET` | `16` | |
| `MAX_RUNS_PER_INSTANCE_WINDOW` | `16` | |
| `ARTIFACT_MAX_BYTES` | *(see `artifacts.ts`)* | one compiled bundle's ceiling |
| `INACTIVITY_ENFORCE` | `0` | Enable owner notices, automatic suspension and admin deletion review |
| `INACTIVITY_MAIL_URL` | unset | HTTPS JSON mail relay required for enforcement |
| `INACTIVITY_MAIL_TOKEN` | unset | Relay bearer credential required for enforcement |
| `INACTIVITY_IDLE_DAYS` | `180` | Full observed days before a warning |
| `INACTIVITY_WARNING_DAYS` | `30` | Minimum warning before suspension |
| `INACTIVITY_SUSPENDED_DAYS` | `90` | Time suspended before final API notice |
| `INACTIVITY_FINAL_DAYS` | `30` | Minimum final notice before an administrator can confirm API deletion |
| `USAGE_FLUSH_INTERVAL_SEC` | `10` | consolidates acknowledged inbox rows and legacy pending usage, 1 to 2147483 |
| `MAX_QUOTA_ENTRIES` | *(see `shared/quota.ts`)* | live counters per environment, 200,000 by default and at most (100,000 for legacy polls), with an explicit incomplete flag above the entry limit or 64 MiB of decoded quota JSON |
| `CATALOG_PAGE_SIZE` | `24` | |
| `PLAYGROUND_MAX_BODY_BYTES` | `256 KiB` | |
| `PLAYGROUND_MAX_RESPONSE_BYTES` | `512 KiB` | |
| `PLAYGROUND_TIMEOUT_MS` | `30_000` | |
| `PLAYGROUND_RATE_PER_MIN` | `60` | per user; protects the control plane, not the quota |
| `PLAYGROUND_HISTORY_PER_RESOURCE` | `25` | |
| `PLAYGROUND_HISTORY_RETENTION_DAYS` | `7` | |
| `PLAYGROUND_HISTORY_BODY_BYTES` | `4096` | bounds what is *stored*, not what is sent |
| `REVISION_KEEP_COUNT` | `5` | at least 1 |
| `REVISION_KEEP_DAYS` | `365` | |
| `MAX_TRUST_ANCHORS` | `16` | at least 1 |
| `MAX_EGRESS_DENY_RULES` | `64` | at least 1; every rule is evaluated on every write and build |
| `DASHBOARD_DEFAULT_SINCE_MIN` | `1440` | at least 1 |
| `CONFIG_VERIFY` | `periodic` | `always`, `periodic` or `off`: how often the incremental gateway document is compared with a build from scratch (`incremental-config`); tests run `always` |
| `CONFIG_VERIFY_INTERVAL_SEC` | `600` | at least 1; the `periodic` interval |
| `LOGS_PROVIDER` | `mock` | `elk` or `mock`; **no fallback** from `elk` to `mock` |
| `ELK_URL` | *(none)* | required with `elk`, and must not resolve into a denied range |
| `ELK_AUTH_HEADER` *or* `ELK_API_KEY` *or* `ELK_USERNAME`/`ELK_PASSWORD` | *(none)* | one is required with `elk`; `ELK_AUTH_HEADER` is sent verbatim as `Authorization` and wins |
| `LEANIX_PROVIDER` | `mock` | `leanix` reads the real pathfinder API (`leanix-integration`) |
| `LEANIX_URL` | *(none)* | required with `leanix`: the pathfinder base, e.g. `<gateway>/portfolio/leanix-pathfinder/v5/`; must not resolve into a denied range |
| `LEANIX_SUBSCRIPTION_KEY` | *(none)* | required with `leanix`; sent under `LEANIX_SUBSCRIPTION_KEY_HEADER` (`Ocp-Apim-Subscription-Key`) |
| `LEANIX_CLIENT_CERT_FILE` / `LEANIX_CLIENT_KEY_FILE` / `LEANIX_CA_FILE` | *(none)* | PEM files; the certificate and key are set together |
| `LEANIX_TIMEOUT_MS` | `15_000` | |
| `ELK_SUBSCRIPTION_KEY` | *(none)* | for a cluster behind the estate's log transporter; sent under `ELK_SUBSCRIPTION_KEY_HEADER` |
| `ELK_SUBSCRIPTION_KEY_HEADER` | `Ocp-Apim-Subscription-Key` | |
| `ELK_FIELD_PREFIX` | *(empty)* | where the shipper nests the gateway's access line, e.g. `json.` or `vwg.structured_data.`; never applied to `@timestamp` |
| `ELK_INDEX` | `apim-access-*` | |
| `ELK_UPTIME_INDEX` | `heartbeat-*` | a separate index: Heartbeat writes one document per check |
| `ELK_TIMEOUT_MS` | `10_000` | |
| `ELK_MAX_RESULT_WINDOW` | `10_000` | |
| `LOGS_MAX_RANGE_HOURS` | `720` | |
| `KAFKA_ENVIRONMENTS` | `test,prod` | the stages with a Kafka cluster, a part of `PROMOTION_CHAIN` in its order; there is no DEV cluster, so topics, the shared Kafka proxy and topic APIs start in TEST (`kafka-workspace`, `kafka-rest-proxy`) |
| `KAFKA_BOOTSTRAP_<ENV>` | *(none)* | one Kafka stage's broker host, e.g. `KAFKA_BOOTSTRAP_PROD`; absent means the topic's Connection card says it is not configured rather than inventing an address |
| `KAFKA_REST_URL_<ENV>` | *(none)* | one Kafka stage's Confluent REST Proxy, behind its mTLS front, e.g. `KAFKA_REST_URL_TEST=https://127.0.0.1:8443`; set, that stage's topics and ACLs are created on a real broker — presenting the super-user certificate an administrator picks for the shared Kafka proxy there (`kafka-rest-proxy`) — and its playground connects to that broker natively; absent, the stage's broker is simulated (`kafka-workspace`) |
| `KAFKA_CLUSTER_ID_<ENV>` | *(discovered)* | the cluster id behind that REST Proxy; unset, the first of its `/v3/clusters` |
| `KAFKA_SCHEMA_REGISTRY_URL_<ENV>` | *(none)* | one real Kafka stage's Confluent schema registry, reached with the same trust and super-user certificate as its REST Proxy; set, a topic's schema is registered as its `<name>-value` subject with its compatibility level, an incompatible edit is refused, and the subject is deleted with the topic; absent, the schema is kept on the topic only. Needs that stage's `KAFKA_REST_URL_<ENV>` — set without it, the control plane refuses to start (`kafka-workspace`, "A topic's schema is registered where the stage has a registry") |
| `KAFKA_MTLS_PORT` | `9400` | the listener an mTLS grant connects to |
| `KAFKA_OAUTH_PORT` | `9800` | the listener an OAuth grant connects to |
| `KAFKA_OAUTH_TOKEN_URL_<ENV>` | *(none)* | one Kafka stage's identity provider token endpoint, where the playground exchanges an OAuth client's id and secret for a token (client credentials); absent, OAuth grants cannot be tried in that stage (`kafka-playground`, "OAuth testing is per stage") |
| `KAFKA_TIMEOUT_MS` | `10000` | the one deadline every connection, lookup and fetch of a playground request shares |
| `KAFKA_PLAYGROUND_MAX_MESSAGES` | `100` | the most records one playground read returns, at most 500 |
| `KAFKA_CAPACITY_INDEX` | `metrics-*` | the ELK index pattern holding the brokers' `kafka.partition` metrics (which map a broker's address to its metrics host) and `system.filesystem` readings, read through the logs provider's connection when `LOGS_PROVIDER=elk`; otherwise the free space is unavailable and only size S is allowed (`kafka-workspace`, "Topic size limits and cluster capacity gate") |

Refusals checked at boot, before anything serves:

- `AUTH_PROVIDERS` is required and closed. There is no default, because a control plane that
  guessed would either be unreachable or wide open.
- `dev` cannot be combined with `oidc`. A bypass beside a real directory is the worst of both: it
  looks configured and it is not.
- `DEV_AUTH` is retired; setting it without `AUTH_PROVIDERS` is a startup failure that says so.
- `OIDC_REDIRECT_URI`'s origin must equal `PUBLIC_URL`'s, or the callback sets the session cookie
  on an origin that is never sent back and the user completes sign-in and arrives signed out.
- `OIDC_ISSUER`, `ELK_URL` and every `gatewayUrls` entry are checked against the **denied ranges**
  at boot, on the string, without a request. A `gatewayUrls` host that does not resolve within a second is
  logged and checked when the playground uses it. An administrator's deny rules are deliberately not
  consulted here: these three are operator-set, and a rule created in the portal must not be able to
  prevent the next restart.
- Every target's environment must be in `PROMOTION_CHAIN`.
- `KAFKA_ENVIRONMENTS`, when set, must name stages of `PROMOTION_CHAIN` once each and in its order:
  staging a topic walks it, and a list out of order would stage one out of PROD.
- `REVISION_KEEP_COUNT`, `MAX_TRUST_ANCHORS`, `MAX_EGRESS_DENY_RULES` and
  `DASHBOARD_DEFAULT_SINCE_MIN` refuse `0` by name: zero is a legal integer and a destructive value
  for all four.

### Data Plane

Only what is true of **this container**. Everything the whole fleet should agree about is a gateway
setting instead — see the next section. A retired variable still set here is a startup failure that
names it and the setting that replaced it.

| Variable | Default | Notes |
|---|---|---|
| `DP_NAME` | `dev-1` | this instance's name |
| `DP_PORT` | `8081` | |
| `DP_BIND_IP` | `0.0.0.0` or `127.0.0.1` with `DP_UNIX_SOCKET` | bind to loopback for same-host NGINX with a shared network namespace |
| `DP_UNIX_SOCKET` | *(none)* | serve HTTP/1.1 from an absolute Unix socket path for a same-host proxy and reserve the loopback TCP listener for health probes |
| `TOKIO_WORKER_THREADS` | the CPUs it may use, from 2 to 4 | runtime worker threads, 1 through 64; empty is the default. The process's CPU set and quota count, not the host's CPUs |
| `APIM_RUST_BASELINE` | `0` | set to `1` to benchmark the baseline validation path |
| `APIM_RUST_REQUIRE_FULL_COVERAGE` | `1` | readiness requires complete route coverage by default |
| `APIM_RUST_VALIDATION_RESIDENCY` | `0` | enable per-phase validation buffer counters in gateway health |
| `APIM_RUST_PROXY_HTTP2` | `0` | set to `1` for clear HTTP/2 from a trusted same-host proxy when the gateway binds only to loopback TCP |
| `APIM_RUST_PROXY_PROTOCOL` | `0` | set to `1` to read a PROXY protocol v1/v2 header from a trusted TLS-only front on the loopback TCP listener: client address, scheme, and the verified client certificate from TLVs `0xE0`–`0xE3` |
| `APIM_RUST_HTTP2_CONN_WINDOW_MIB` | `16` | HTTP/2 connection receive window in MiB, from 1 to 64 |
| `APIM_RUST_HTTP2_STREAM_WINDOW_KIB` | `512` | HTTP/2 stream receive window in KiB, from 64 to 16384 and no larger than the connection window |
| `APIM_RUST_BODY_BUFFER_REUSE` | `1` | bounded reuse of allocation capacity for blocking validation of known-length bodies; `0` disables it |
| `APIM_RUST_GZIP_DIRECT_OUTPUT` | `0` | canary option to decode gzip into the blocking validation buffer |
| `APIM_RUST_VALIDATION_WAIT_MS` | `2000` | longest wait in milliseconds for a new request's blocking validation reservation while the shared budget is full, from 0 to 120000; `0` refuses at once. Responses always wait until the exchange deadline |
| `DP_STREAM_DRAIN_SEC` | `30` | how long a stopping gateway lets open event streams end by themselves before it breaks them off, from 0 to 240 |
| `APIM_RUST_WRITE_STALL_MS` | `30000` | how long an ingress connection, or an HTTP/2 stream carrying a validated response, may accept no response byte before it is closed or reset, from 1000 to 600000 |
| `DP_TLS_CERT_FILE`, `DP_TLS_KEY_FILE` | *(none)* | PEM chain and private key, both required to enable direct TLS 1.3 ingress |
| `DP_TLS_CLIENT_CA_FILE` | *(none)* | PEM CA bundle that verifies client certificates at the direct TLS handshake; with it, a verified certificate reaches `auth.mtls` on that connection |
| `DP_TLS_CLIENT_CERT` | `required` | `required` refuses a direct TLS connection without a client certificate for the whole listener; `optional` accepts one without, while a presented certificate must still chain to the CA. Any other value, or the variable without `DP_TLS_CLIENT_CA_FILE`, refuses startup |
| `GATEWAY_CP_TLS_KEY_EXCHANGE` | `hybrid-preferred` | key-exchange groups for the HTTPS control-plane connection alone, with the values of the `tlsKeyExchange` setting; any other value refuses startup. Deliberately not a central setting: it is the channel settings arrive on, so a mistake in it would cut off its own correction |
| `APIM_RUST_TLS_KEY_EXCHANGE` | *(retired)* | now the `tlsKeyExchange` gateway setting; set, it refuses startup and names the setting |
| `GATEWAY_CP_URL` | `http://localhost:8080` | |
| `GATEWAY_TOKEN` / `GATEWAY_TOKEN_FILE` | *(none)* | the minted instance token |
| `GATEWAY_MAX_UNCONFIRMED_SEC` | unset | optional positive live confirmation age limit, blocks admission on expiry |
| `GATEWAY_CONFIG_CACHE` | `.data/dp-<name>-config.json` | what fail-static serves from |
| `GATEWAY_ARTIFACT_CACHE` | `.data/dp-<name>-artifacts` | accepted and ignored: the gateway says at startup that it is ignored, and keeps each document's artifacts in the configuration cache |
| `POLL_INTERVAL_SEC` | `5` (the Compose file and the gateway's default) | the one cadence that is not a central setting: it is the channel the settings arrive on, so a mistake in it slows down its own correction |
| `TRUSTED_PROXY_CIDRS` | *(none)* | who may set forwarding headers. Deliberately not a central setting: whether a header counts as an identity is a fact about the network in front of one container, and getting it wrong fleet-wide is an authorization bypass |
| `TRUSTED_PROXY_CLIENT_CERT_HEADERS` | *(none)* | the headers a terminating proxy presents a client certificate in |
| `TRUST_SYSTEM_ROOTS` | `1` | `0` trusts only the environment's live anchors; with none, the platform roots apply |
| `DP_ACCESS_LOG_PATH` | *(none)* | empty writes to stdout, for the container's log driver. A path makes this process append to it and rotate it itself, for a shipper — Logstash, Filebeat — that tails the file. **One path per instance**, which is why it is not a fleet setting |
| `DP_REUSE_PORT` | `0` | `1` sets `SO_REUSEPORT` on the listener, so several instances can share one port |

### Gateway Settings

`shared/gateway-settings.ts` declares them; `gateway_setting` stores the sparse overrides; the
control plane resolves them per gateway and ships the result in the document's `settings` block;
the portal's Gateway settings screen is where they are set. Three scopes, most specific winning per
key: `gateway` over `environment` over `fleet`, with the defaults below under all three.

The entry criterion is that **a running instance can apply the key without restarting**, which is
why every one of these is a plain number, flag or choice on the process rather than preallocated
capacity. An out-of-range value is refused on write and clamped on read; a choice that is not one
of its options is refused on write and read as the default.

| Setting | Was | Default | Range |
|---|---|---|---|
| `maxConcurrentRequests` | `MAX_CONCURRENT_REQUESTS` | `4096` | 1 – 1 000 000 |
| `maxConcurrentUpgrades` | `MAX_CONCURRENT_UPGRADES` | `1024` | 1 – 1 000 000 |
| `maxBodyBytes` | `MAX_BODY_BYTES` | `48 MiB` | 1 KiB – 1 GiB |
| `blockingBufferBudgetBytes` | `BLOCKING_BUFFER_BUDGET_BYTES` | `512 MiB` | 1 MiB – 8 GiB; a gateway enforces at most a fifth of its container's memory limit, but room for two bodies of `maxBodyBytes` |
| `validatePoolSize` | `VALIDATE_POOL_SIZE` | `4` | 1 – 256 |
| `responseCacheMaxEntries` | `RESPONSE_CACHE_MAX_ENTRIES` | `10 000` | 0 – 10 000 000; `0` turns the cache off here |
| `responseCacheMaxBytes` | `RESPONSE_CACHE_MAX_BYTES` | `64 MiB` | 0 – 8 GiB |
| `jwksMinRefetchSec` | `JWKS_MIN_REFETCH_SEC` | `60` | 1 – 86 400 s |
| `telemetry` | `DP_TELEMETRY` | `on` | flag |
| `telemetryMaxSeries` | `TELEMETRY_MAX_SERIES` | `2000` | 1 – 1 000 000 |
| `telemetryMaxWindowsPerReport` | `TELEMETRY_MAX_WINDOWS_PER_REPORT` | `15` | 1 – 1440 |
| `accessLog` | `DP_ACCESS_LOG` | `on` | flag, **sensitive**: off switches the log off entirely. There is no setting that thins it — the lines are a compliance record, so "all of them" and "none" are the only two states, and the change is audited behind a typed confirmation |
| `accessLogMaxBytes` | `DP_ACCESS_LOG_MAX_BYTES` | `128 MiB` | 1 MiB – 8 GiB |
| `accessLogKeep` | `DP_ACCESS_LOG_KEEP` | `5` | 0 – 1000; the log's disk is `(max(keep, 1) + 1) × maxBytes`; at `0` one rotated generation is still kept |
| `serverTiming` | `DP_SERVER_TIMING` | `off` | flag; answers every request with `Server-Timing: gw;dur=…, backend;dur=…`. Off by default because it discloses a backend's timing to a caller, but **not sensitive**: it exists to be switched on for the length of a measurement and off again |
| `tlsKeyExchange` | `APIM_RUST_TLS_KEY_EXCHANGE` | `hybrid-preferred` | choice of `hybrid-preferred`, `classical`, `hybrid-only`: the key-exchange groups of the direct TLS listener and of every TLS origin connection: X25519MLKEM768 then P-384, P-384, or X25519MLKEM768. Not the control-plane connection, which is `GATEWAY_CP_TLS_KEY_EXCHANGE` |

## Configuration Files

### `TARGETS_FILE`

`{ targets: TargetDef[] }`. One entry per gateway per environment.

```
TargetDef = { environment, adapter, name?, enforce, paused, config,
              publicUrl?, intranetUrl?, label? }
```

- `name` defaults to `adapter`, matches `^[a-z0-9][a-z0-9-]{0,31}$`, and is unique within an
  environment. It is the identity a publish carries along the promotion chain, so "published on
  `managed`" still means something two environments later. Gateways are listed in name order.
- `publicUrl`, `intranetUrl` and `label` are **seeds only**: written when the target row is created
  and never again, because an administrator can change them on the Gateways screen and a file that
  reasserted itself at every boot would silently undo them.
- `config.gatewayUrls` is `[{label, url}]` — where the playground may send a request in that
  environment. Labels are unique within the environment; each URL is an origin with an optional
  path prefix, no query, no fragment, no trailing slash. Absent is legitimate and disables the
  playground there, which the endpoint says in as many words.

- `config.nginx` describes the HTTP front for this environment and gateway name. Omission
  (including a gateway created in the portal) uses the supplied edge configuration. An object
  overrides individual positive integer limits. Defaults are `clientMaxBodyBytes` 50331648,
  `clientBodyTimeoutSec` 180, `proxyReadTimeoutSec` 250 and `proxySendTimeoutSec` 250.
  `false` explicitly selects a gateway without an NGINX HTTP front. Invalid declarations and
  unknown fields fail startup. These are operator declarations, independent of gateway polls.

### `INTEGRATIONS_FILE`

The admin-registered references a policy may name, plus the estate's ceilings:
`denyCidrs[]`, `xml` limits, `validationCeilings`, `tlsExceptionMaxDays`, and the issuer /
token-provider / HMAC / secret registries. A dangling reference *within the file* is a **boot
failure** naming both the reference and where it is used — a `tokenProviders` entry pointing at a
missing secret would otherwise fail at the first request instead. `validationCeilings` carries
`maxBodyBytes` and `minSampleRate`; a file still carrying `maxConcurrent` or
`maxIncludeBodyExcerptBytes` there is a boot failure, since no gateway enforces either.
`validationCeilings.maxBodyBytes` and `xml.maxBytes` are 48 MiB and `xml.maxElements` 2 000 000 when the file does not
say (gateway-settings, "Defaults carry large bodies and slow backends").

It is no longer the only source. The references that are purely secret resolve through
`app_credential` as well, written `app:<applicationId>:<name>`, and those are owned and rotated by
the application in the portal rather than by editing this file and restarting. What stays here is
what carries a **URL the gateway itself fetches** — `issuers`, `tokenProviders` — plus the ceilings
and `denyCidrs`. `sharedSecrets` and `hmacSchemes` remain supported and are still the right place
for a credential shared across applications; they are no longer the only way to have one. An
application-owned reference is not validated at boot, because the database it resolves against
changes while the process is running; an unresolvable one is a 503 at the gateway and a refusal to
delete in the portal. See `app-credentials`.

`egressAllowlist[]` was retired in v1.4.0. The platform no longer requires a host to be registered
before it may be a backend; it denies networks here and denies hosts by administrator rule in the
portal. A file still declaring the key is a **boot failure** that says so and names the screen that
replaced it, because ignoring it would leave an operator trusting a list nothing reads. See
`egress-governance`.

`denyCidrs[]` is the half that stays here, because nothing clickable should be able to widen it. It
is applied **after** DNS resolution, to every owner-supplied URL. The deployable shape denies
`169.254.0.0/16` (the instance metadata service), loopback (`127.0.0.0/8`, `::1/128`) and the
control plane's own origin, which is derived from `PUBLIC_URL` rather than written down. It
deliberately does **not** deny RFC1918: this estate's backends are internal, and denying
`10.0.0.0/8`, `172.16.0.0/12` and `192.168.0.0/16` would refuse almost all of them. The
repository's `config/integrations.json` permits loopback so the local stack's backends on
`127.0.0.1` work, and says so in the file. The image carries that same copy at
`/app/config.sample/` as a sample to edit rather than a default it mounts — deny `127.0.0.0/8`
there before deploying.

## Visual Identity Summary

- The visual system lives in `ui/src/portal/brand.css`, loaded after the structural portal stylesheet.
  Legacy token names resolve to the same theme tokens. Prefer an existing class over a new one.
- Left navigation: neutral theme-aware surface with a subtle divider, dark-green brand row aligned with the topbar, rounded application picker with initials, grouped
  sections (Overview · API · Kafka · Global · Administration).
- Main content: white panels on a near-white canvas in light mode, subtle neutral borders, little card chrome except where a boundary
  means something. Inside a panel, a topic is a heading with a rule to the margin and a group of
  fields is a tinted surface — never a second card.
- Shared controls: mint primary buttons with dark-green text; compact segmented environment
  switchers; rounded rectangular inputs and selects; CodeMirror with a light theme for schema
  editing; a three-step `.stepper` for the publish wizard.
- Chip variants: bare `.chip` (neutral), `.ok`, `.warn`, `.err`, `.info`, `.violet`, `.accent` —
  driven by the tone vocabulary above, never by a colour written into a view.
- Two responsive breakpoints: at `1000px` the sidebar narrows and the page head stacks; at
  `700px` the sidebar becomes an off-canvas drawer behind the topbar's
  menu button and every two-column grid collapses to one.
- Colour is defined once, as `oklch` custom properties with a light and a dark set:
  `--bg` · `--surface` · `--border` · `--fg` (with `-muted`, `-subtle`, `-faint`) · `--accent` ·
  `--ok` · `--warn` · `--err` · `--info` · `--violet`, each with a `-soft` companion. Typefaces are
  `--font-sans` (Inter Tight) and `--font-mono` (JetBrains Mono).

## Interface House Rules

Enforced over the source by `ui/test/hygiene.test.ts`, not by review:

- **Every screen has a title and a one-line purpose**, declared in `ui/src/lib/routes.ts`. The shell
  renders the title, so a screen cannot exist without one; the purposes are listed on How this works
  rather than repeated under every title.
- No colour written into a view — no `#rrggbb` outside the stylesheet.
- No click handler a keyboard cannot reach: only `button`, `a` and capitalised components may
  carry `onClick`.
- No empty state without an action — over the whole interface, because there is one `EmptyState`
  and no second component that takes bare children and escapes the rule.
- **One shared component vocabulary**, in `ui/src/components.tsx`. No other module may export
  `Notice`, `EmptyState`, `Field`, `Panel`, `Card`, `Modal`, `DangerZone` or the async hooks, and no
  screen may write `className="empty"`, `"notice"`, `"banner"` or `"card"` itself — that is how a
  second vocabulary grows back.
- **One section shape**: `Panel` renders `.card` › optional `.card-head` › `.card-body`, and the
  outer `.card` carries no padding of its own so the head's rule reaches both edges.
- **Three levels, and only three**: a `Panel` is a boundary between subjects; a
  `section.workspace-section` with an `h4` is a topic inside one, drawn as a heading and a rule to
  the margin; a `div.field-group` is the tinted surface around a set of fields that are one
  decision. A `.card` that ends up inside another `.card` — which happens through composition, not
  on purpose — is flattened to the second of those by `brand.css`, so a component that is a card
  alone is a section when it is embedded. A tint never nests inside a tint.
- No `confirm()`, and no delete of a named object outside a typed confirmation (`DangerZone`).
- No request whose error is never rendered: every `useAsync` / `useAction` error reaches the page.
- Every `tone-*` class a view names must exist in the stylesheet.

## Rebuild Guidance

To recreate the system, implement in this order. The capability specs follow the same breakdown.

1. Runtime, configuration and the environment model — `runtime-configuration`
2. The router, sessions and the one authorization rule — `auth-and-access`
3. The shell, its route table and the status vocabulary — `portal-shell-navigation`,
   `frontend-visual-system`
4. The control plane's own surface: durable operations, the reconciler, audit —
   `control-plane-surface`
5. The configuration document and the gateway that applies it — `data-plane-gateway`
6. Publishing, and the catalogue it fills — `api-publish-flow`, `workspace-api-catalog`
7. Properties, definitions and the backend surface — `api-edit-properties`,
   `backend-integration-surface`
8. Policy, in two tiers — `api-policy-controls`
9. Products, subscriptions and keys — `api-subscription-management`
10. Versions and promotion — `api-versioning-and-stage`
11. The playground and per-request logs — `api-testing-playground`, `request-logs`
12. Health, telemetry and the dashboard — `dashboard-health`
13. Certificates, credentials and the trust store — `app-certificates`, `app-credentials`,
    `trust-store`, `ingress-client-certificates`
14. The RPC variants — `ai-gateway-mcp-a2a`
15. Kafka — `kafka-workspace`, `kafka-rest-proxy`, `kafka-playground`
16. The surrounding systems — `integrations-and-mocks`, `skonet-integration`,
    `leanix-integration`, `notifications-and-mail`
17. Administration — `platform-administration`
18. The change log and the smoke suite — `release-notes-and-changelog`,
    `post-build-smoke-tests`

## Specification Governance

`openspec/` is the functional source of truth for product behaviour. The rule is written out in
`openspec/specs/spec-governance/spec.md`; in summary:

- Every code change that alters user-visible behaviour, contracts, validation, routing, styling
  semantics, environment handling or external integrations updates the affected spec files **in the
  same change**.
- Every materially new capability either extends an existing capability spec or adds a new one
  under `openspec/specs/<capability>/spec.md`. When behaviour is deleted, its requirement is
  deleted.
- Spec drift is a defect. If the code and the spec disagree, the change is not finished.
- Accuracy is validated against source, tests and runtime behaviour — never against intent alone.
