# Integration Portal Change Log

Every user-visible change ships here. This file is the single source of truth for the in-portal
Change Log — [`shared/changelog.ts`](shared/changelog.ts) parses it, the portal and the
GitHub release page render whatever comes out, and the **newest heading is the portal's version number**. There is deliberately no
second copy of the version anywhere else for this one to disagree with.

Conventions, enforced by [`test/changelog.test.ts`](test/changelog.test.ts):

- Version headings are `## <version> - <DD.MM.YYYY>`. Both halves are required. Pre-release
  suffixes (`-rc.1`, `-beta`) are kept verbatim.
- Inside a version, every bullet sits under one of five headings: `### Added`, `### Changed`,
  `### Fixed`, `### Deprecated`, `### Removed`. `### Retired` is a synonym for Removed. Omit a
  category that has nothing in it rather than writing `(none)`.
- One bullet is one short sentence about something a person can **see or do** in the portal.
  Refactors, build changes, dependency bumps, container plumbing and internal test coverage belong
  in the commit message, not here.
- Two inline forms reach the screen: `**bold**` for a screen, a setting or a feature by name, and
  `` `code` `` for a key, a path or a header. Nothing else is interpreted — a link written in a
  bullet arrives as its brackets. This preamble is not an entry, so it may use whatever it likes.
- Newest version first.

## 1.6.4 - 29.12.2026

Upgrade the gateways and the ingress with this version. If callers send a subscription key in the query, look into the
ingress's old logs: until now NGINX wrote the whole address into its errors, so a key may stand there. Replace such a key.
An NGINX of your own needs the same setting, which is in the gateway guide.

### Changed

- The ingress writes one JSON line for each request it answers itself, with the path, the status and the `requestId`, in place of NGINX's own errors about requests.

### Fixed

- A subscription key or a token sent in the query no longer gets into the ingress's log when no gateway answers.
- A call no longer fails because DNS is silent for a moment. The gateway uses the address it last got, for up to an hour, unless DNS says the name is gone.
## 1.6.3 - 29.12.2026

Upgrade the gateways with this version. The memory fault is theirs, and one refused call with a body of about 20 MB is
enough to end a gateway in a small container. A gateway whose container has less than 2.5 GiB now also buffers less at
once and answers `503` when that is full. `/healthz` shows the budget it keeps to.

### Changed

- **Body buffer budget** is held to a fifth of the memory limit of the gateway's container, with room for two bodies of the largest size. A lower setting stays as it is.
- An XML body with more than 1,000 attributes on one element is refused when it is validated.

### Fixed

- A gateway no longer runs out of memory when it says what is wrong with a large JSON body, or checks one against `uniqueItems` or an `enum`.
- A large JSON body that is refused now gets the reason. Some were told only that the evaluation budget was exceeded.
## 1.6.2 - 27.12.2026

Upgrade the portal first, then the gateways. Before that, look for an API whose event streams or WebSockets are passed
through while one of its operations has a **validate** of its own: response validation beside event streams, request
validation beside WebSockets. The check never ran there, and such an API is now left out of the configuration and
reported until one of the two is removed.

### Changed

- An event stream or a WebSocket beside validation that could never read it is refused on one operation too, not only on the whole API.
- A change is **Done**, and a new subscription **Active**, once the gateways that serve the API have it. Neither waits for the other gateways of the environment.

### Fixed

- A gateway that was given a token but never reached the portal no longer keeps changes and subscriptions of its environment waiting.
- A gateway with a cache no longer runs out of room for validating bodies. Every cached answer took a share of it, and calls could be refused with `503`.
- A bearer token or a password checked by the gateway is no longer sent to the backend when only a subscription key in a header of its own is to be passed on.

## 1.6.1 - 27.12.2026

Upgrade the gateways with this version. The fix is theirs, and a gateway of an earlier version that has lost its log
stays out of date until it is restarted.

### Fixed

- A gateway keeps receiving changes when its container log can no longer be written. It went on with its last configuration and refused every new subscription until a restart.

## 1.6.0 - 27.12.2026

The portal's image is now one compiled program with nothing else in it: no shell, no `curl`, no `bun`. It is half the
size, starts sooner and needs about half the memory. If your Compose file, jobs or monitoring run something inside that
container, change them with the upgrade: the health check is `/app/control-plane healthcheck`, and minting a gateway
token, a backup, the restore drill and the audit archive are commands of the same program (see the README).

### Changed

- The portal starts within a second when the name of a gateway cannot be looked up. It waited up to five seconds for each one.

## 1.5.8 - 26.12.2026

A gateway that is told to stop now waits up to 30 seconds for open event streams. If it is the only gateway of its
environment, that is also how much longer a restart can take: set `DP_STREAM_DRAIN_SEC` to `0` there to stop at once.

### Changed

- A stopping gateway lets event streams finish for up to 30 seconds, and breaks off the rest so a client can tell the answer is not whole.
- A gateway that restarts while the portal is unreachable serves its saved configuration after two seconds. It took ten.
- An operation whose bodies are not JSON and which types no parameter is listed as **No schema**, because nothing in it is checked.

### Fixed

- Uploads and downloads pass validation when the definition declares them and **validate** accepts their content type. They were refused as invalid JSON.
- A body declared without a schema, or as Swagger 2.0 form fields, is accepted. It was refused as unexpected.
- A second stop signal ends a gateway at once.

## 1.5.7 - 26.12.2026

### Fixed

- A gateway met directly, without the ingress, answers 400 to a request with several `Host` headers, or with none over HTTP/1.1.

## 1.5.6 - 24.12.2026

The ingress no longer says what it runs on. Take the new `docker-compose.ingress.yml` and the whole of `config/ingress`,
and recreate the ingress container.

### Changed

- The ingress answers `Server: APIM` and no longer names NGINX, in the header or on an error page.

### Fixed

- The ingress answers an over-long address with 414. It answered 500.

## 1.5.5 - 23.12.2026

Defaults for large bodies and slow backends. A gateway container needs 2.5 GiB of memory. In one of 1.5 GiB set **Body
buffer budget** to 256 MB and **Concurrent requests** to 1,024: version 1.5.4 could be killed there under overload as well.

### Changed

- **Concurrent requests** is 4,096 by default instead of 2,048, and **Body buffer budget** 512 MB instead of 256 MB.
- **Request body cap** is 48 MB by default instead of 8 MB, the same as the ingress. An API still takes 1 MB unless its
  own limit says more.
- The XML and validation ceilings in `INTEGRATIONS_FILE` are 48 MB when the file does not say. A file that says
  `8388608` keeps 8 MB until it is changed.
- A gateway uses up to four CPUs without being told, instead of two. `TOKIO_WORKER_THREADS` still decides when it is set.
- **Health Status** names the gateways that refused their current configuration, to every reader.
- Definitions that stood above every table are in the glossary, and a control that cannot be used now appears when it can.

### Fixed

- An API's own body limit between 8 and 48 MB takes effect. The portal accepted it and the gateway answered 413.
- An ended subscription no longer shows keys, limits or **Revoke**, and offers to subscribe again.
- A resource that does not exist says so, and every failed read offers another try.

## 1.5.4 - 23.12.2026

Large bodies, slow backends and overload. Update both, and take the new `config/ingress/nginx.conf.template`.

### Changed

- A gateway carries about twice as many large validated requests before it has to refuse any.
- A gateway uses about a third of the memory with large bodies, and gives it back when the traffic is over.
- Checking a JSON or SOAP body is much cheaper where the contract has a `pattern`, a `format` or typed XML fields.
- When the gateway is full, a quarter of its buffer is kept for answers from backends that have already done the work.

### Fixed

- A call that ran out of time because the gateway's buffer was full gets a 503 that says so, instead of a 504
  that blamed the backend.
- That 503 has `Retry-After` when the request is safe to repeat, and otherwise says that the backend has already
  answered.
- A caller that is still uploading when a full gateway refuses it receives the refusal, not a dropped connection.
- When no gateway can be reached the ingress answers within seconds, in JSON and with `Retry-After`, instead of an
  HTML page after up to a minute.
- A valid JSON document with more than a million values is no longer refused for its size when its contract has a
  `pattern`.

## 1.5.3 - 23.12.2026

Fixes and savings from load-testing 1.5.2. Update both.

### Changed

- A gateway uses about 12 % less CPU for each request.
- The portal refuses to start when `INTEGRATIONS_FILE` gives an identity or token provider an address that is not
  `https`. The gateways refused every API that used one, and reported themselves as not ready.

### Fixed

- More than 4,096 open requests and streams on one gateway no longer delay every further request by 100 ms and
  leave it out of the access log.
- A `GET`, `HEAD` or `OPTIONS` request no longer fails with 502 because the backend had dropped an idle
  connection.
- The ingress works under Podman as well as Docker.

## 1.5.2 - 23.12.2026

Fixes from a line-by-line review of the control plane and the gateway. Update both.

### Changed

- An API that presents its owner's client certificate, or has a generated MCP server, says so when you try
  to move it to another application, instead of moving and breaking.
- **Health Status** shows members each gateway's replica counts and sync state. The replicas themselves are
  for administrators.
- A backup that has not finished in an hour is stopped and reported as failed.
- Traffic a gateway could only count, not classify, no longer appears as failed upstream.

### Fixed

- Importing a definition over HTTPS works again once a CA is registered in **Trust**.
- A new configuration no longer makes every gateway ask the identity provider for keys and tokens again.
- One disconnected client no longer leaves other callers' tokens refused while signing keys are loading.
- A backend name that resolves to an IPv6 form of a denied IPv4 address is refused.
- An IP range written without a prefix length is refused instead of allowing everybody.
- An XSD whose types refer to each other is checked in full, whichever order they are written in.
- A SOAP message with an empty body is no longer matched to what follows the body.
- Changing several of a person's details at once saves all of them or none.
- Example `curl` commands can be pasted into a shell safely, whatever the API's path contains.
- A pruned revision says it was pruned, and uploading its definition again restores it.
- Responses of a CORS route carry `Vary: Origin` even when the request had no origin.
- A Kafka topic resized while its schema waits for the registry is resized on the broker too.

## 1.5.1 - 23.12.2026

The gateway image has a new name. Change it wherever you name the image yourself.

### Changed

- The gateway image is called `data-plane`. It was `data-plane-rust`, which gets no more versions.
- Each version's notes are also on its GitHub release page, with the same text as here.

## 1.5.0 - 23.12.2026

Global rules an administrator can enforce, relax or except one resource from, and stricter checks on
tokens and query parameters.

### Added

- **Global policy** holds an ordered list of rules of any type. Each says whether an owner may leave it,
  make it stricter or replace it, and every change shows which resources it affects before it is made.
- An administrator can make an exception from a global rule for one resource, with a reason, on its
  **Policies** tab. **Trust** lists every exception.
- The **Policies** tab lists the global rules that apply and marks each own policy one of them decides.
- **Promote** lists the settings a global rule of the next stage will decide instead.
- **Usage** shows which APIs and subscriptions have gone unused, and an administrator can have them
  suspended after a warning.
- **TLS key exchange** on **Gateway settings** chooses post-quantum hybrid, hybrid-only or classical
  key exchange for a fleet, an environment or one gateway, and takes effect without a restart.
- **Health Status** shows each replica's direct TLS handshakes by key exchange, so the clients
  hybrid-only would refuse can be counted before choosing it.
- Administrators see the topics on the Kafka broker that no application owns, below **Kafka Topics**.
- A deleted Kafka topic shows **Deleting** until the broker has confirmed it is gone.

### Changed

- **New subscription** opens the one subscribe form everywhere, with the environment you are looking at
  already chosen. Its button reads **Request access** when the publisher must approve, and **Subscribe**
  when your own application owns the product.
- A global rule comes before a resource's own policies, on promoted resources too. It used to give way.
- Rules are compared by what they do: two that set different headers both apply, and a header name is
  the same in any case.
- A rate limit or quota set both globally and on a resource applies twice, each counted on its own.
- A signed token with no expiry is refused on a route that authenticates by JWT.
- Every value of a repeated query parameter is checked, not only the first.
- An identity-provider group takes over the manually created application of the same name.
- Deleting a Kafka topic whose creation was never confirmed also removes it from the broker.
- A rule, precondition or authentication unit that names the hop's own framing or encoding header
  is refused when it is saved, not when the configuration reaches a gateway.
- A passthrough combination the gateway cannot serve is refused when it is saved.
- `auth.basic` beside `auth.introspection`, or beside an `auth.jwt` that reads `Authorization`, is
  refused when it is saved: a request carries one `Authorization`, so no caller could pass both.
- The policy editor warns when a **Response cache** can never answer because an authentication unit
  makes every request private.
- A client identity over an origin that is not HTTPS, a non-base64 backend signing key, and a
  `kafkaProduce` operation that is not a POST with a `{topic}` are refused when they are saved.

### Fixed

- Signing in no longer fails when a group in the token has the name of an application somebody created
  by hand under a different id.
- Deleting an already deleted Kafka topic no longer removes a newer topic of the same name.

### Removed

- `APIM_RUST_TLS_KEY_EXCHANGE` stops a gateway at startup: set **TLS key exchange** on **Gateway
  settings**, and `GATEWAY_CP_TLS_KEY_EXCHANGE` for the connection to the control plane.
- The gateway settings `validateQueueDepth` and `artifactCacheMaxBytes`, and the `validate` keys
  `maxConcurrent`, `onSaturated` and `logEvents`, which no gateway read.
## 1.4.1 - 21.09.2026

The refusals that were not happening: a rate limit past its first hour, a backend that resolves
inward over IPv6, a token that has expired, and a credential that is not there.

### Fixed

- A **rate limit** longer than an hour is enforced for the whole of its period. A limit written as
  so many calls per day had its counter cleared every hour, so a subscription was handed a fresh
  allowance twenty-four times over and the figure on the screen meant nothing.
- A backend whose hostname resolves to an internal IPv6 address is refused when it is saved. Only
  the IPv4 answers were being checked, so a name pointing at `::1` or at an internal range — or one
  with no IPv4 answer at all — passed a check that had examined nothing. A name that resolves to an
  ordinary public IPv6 address is still accepted.
- An **expired token** is refused on a route that authenticates by token introspection. A token
  that expired within the cache's window kept working until the entry aged out, so the cache's
  lifetime stood in for the token's own.
- A credential reference that resolves to nothing in this environment is reported against the API,
  instead of the route serving and answering `503` to every call with nothing anywhere to say why.
  That is what a promotion produces when the policy names a credential nobody has created in the
  destination environment yet.
- A credential an application has deleted no longer resolves to an administrator's entry that
  happens to share its name. A reference is answered by its own shape or by nothing at all.
- A response whose backend stops mid-body says so, on an API with an open body-capture window. It
  was answered as an empty `200`, so a backend that died halfway through looked exactly like one
  that had succeeded and had nothing to return.

### Changed

- The **Credentials** screen reads the environment's policy once rather than once per credential,
  so it stays quick on an estate with hundreds of APIs.

## 1.4.0 - 21.09.2026

An application keeps its own credentials, a backend is allowed unless a rule forbids it, and the
gateway is measured in fractions of a millisecond.

### Added

- **Credentials**, a new screen under Other. The passwords, API keys and HMAC pairs an
  application's APIs need are added, rotated and deleted here, per environment, without an
  administrator — they used to live in a file on the control plane's disk that only an operator
  could edit and only a restart could reload.
- A credential is encrypted the moment it arrives and is never shown again, to anybody. Losing one
  means rotating it, which every policy that names it survives untouched.
- Every reference field in the policy editor is now a picker rather than a free-text box, with the
  application's own credentials and the administrator-registered names in two labelled groups. A
  reference that no longer resolves is kept, marked and warned about rather than silently reset.
- **Blocked backends**, a new section on Trust. An administrator forbids a backend host or address
  range there with a reason, and the rule is checked both when a backend is written and again at
  every configuration build — so it reaches backwards: a route that has served for months stops
  within one poll, and its owner reads the reason on the dashboard where they already look.
- **Server-Timing**, a gateway setting that makes every answer carry
  `Server-Timing: gw;dur=…, backend;dur=…`. It is off by default, takes effect on a running gateway
  with no republish and no restart, and omits the backend segment entirely when no backend was
  reached rather than reporting a zero.
- Subscribing to an API from its own workspace, offered in the Subscriptions panel's head and from
  its empty state, with only the products that contain that API. The answer to "how do I get a key
  for this" used to be a trip to the Catalog to search for the thing already on screen.
- A promotion chooses which of the destination environment's gateways the API lands on, and
  previews the addresses it will answer at there. The only way to narrow it used to be promoting
  onto every gateway and then taking some away.
- An icon on every navigation entry, declared in the route table beside the label it belongs to.

### Changed

- A **client certificate is a credential**, and lives with the rest of what an application holds.
  Uploading, renewing and retiring one happens on Credentials, beside the passwords and the keys,
  with its subject, issuer and expiry on the row; Trust keeps the administrator's reading of the
  same list. `/certificates` still opens, so a link in a ticket lands on the screen that now
  answers the question.
- A policy unit set for a whole environment **cannot be taken off one API**. Its card says so and
  its remove control is disabled; give the API its own value to override it, or change it for
  everybody on Global policy. Removing the card used to look like it worked, and a save from any
  panel quietly detached that API from the environment's defaults for good.
- The API workspace's **Properties** panel is three headed sections rather than three cards inside
  the workspace's own card, each group of fields on one tinted surface. The derived public path now
  looks derived, and the gateway chooser lists the **final** addresses once — it used to print every
  URL twice, bare above and with the path appended below.
- The **version selector** sits in the workspace head beside New version, sized to its value,
  instead of stretching across the page among the API's properties.
- Wherever a screen's panel holds something that is a panel on its own page — the workspace's
  Playground, Logs and Revisions panels, Health's component groups — the inner one is drawn as a
  section rather than as a box inside a box.
- **Health Status** groups every probe under one panel instead of four, and the rate-limit
  arithmetic is a collapsed aside rather than a card competing with the status above it.
- **Products** states once, at the top, what publishing a product entitles you to. It used to
  repeat the same two sentences under every product's subscriber table.
- The environment switcher does not offer a stage the API on screen has not reached. The stages it
  is not in are disabled and say that a version arrives by being promoted into it from the one
  before; the whole chain is still drawn, so an estate does not look like it has fewer stages.
- Everything that starts a subscription is called **New subscription**, wherever it appears. It
  said "Subscribe to this API", which names the one thing the model denies — a subscription is
  held against a product, which is what the dialog then asks you to choose.
- The Subscriptions panel offers one subscribe control, not two. The empty state already names the
  next step, so the button above it was a second control doing the same thing.
- Deleting a credential a policy still names is refused, naming each route and the policy unit
  that names it.
- A **JWT issuer** and an **OAuth 2 token endpoint** are still registered by an administrator, and
  the editor now says so instead of offering an empty box. Both resolve to a URL the gateway itself
  calls; everything else is only a secret.
- The **request and response header** policies are edited as a list of rules, each saying what it
  does — remove, overwrite, append, or set if missing. All four were always in the document; three
  of them were only reachable through the raw JSON, under a sentence reading "remove → set →
  append → skip, in that order".
- The **Definition** panel puts the document and the operations it declares side by side, and the
  editor is capped and scrolls within itself instead of growing to the length of whatever is
  pasted into it.
- A subscription is one line — product, state, holder and purpose read across it — rather than
  four.
- A backend no longer has to be registered anywhere before an API may use it. Egress is allowed by
  default and forbidden by rule; the address ranges the platform refuses outright stay in the
  operator's file, where nothing clickable can widen them.
- Latency is measured below a millisecond. The histogram started at 1 ms, so a gateway whose own
  work costs a few hundred microseconds could only ever be reported as "1 ms"; there are now three
  buckets under one, durations are kept at microsecond resolution, and every figure derived from
  them says it is approximate.
- The **Catalog** is one compact row per resource — name, kind, version, publisher, summary, live
  environments, and whether you are subscribed or may subscribe — with one clear action to open the
  listing. Domain grouping stays for browsing; a search, a filter or a chosen sort shows one flat
  scannable list instead, and the publisher and tag filters sit behind a single disclosure.
- The Catalog is about resources, not just APIs: REST and SOAP APIs, MCP servers and A2A agents are
  listed, and Kafka topics are counted in the domain figures and linked to Kafka.
- Subscribing from the Catalog is one form rather than a wizard, for the application selected in
  the main menu. There is no application picker and no inline application creation, not even for an
  administrator, and the environment defaults to the one being viewed.
- An application's own **APIs** list is flat and ordered by name, each row carrying its domain and
  at most one line of description as plain text. It used to be folded into domain groups, which
  bought a screenful of four APIs for a reader who owns them and knows their names.
- The **Playground** offers a gateway's own published address ahead of any replica address, and
  shows the whole URL it is about to call rather than a bare path.
- The gateway forwards every header the caller sent. Only the ones it owns are overridden — the
  hop-by-hop headers, `Host` and `Content-Length`, the credential the route authenticated with, and
  the forwarding and trace headers — so a backend feature that depends on a header of the
  consumer's own is no longer quietly lost on the way through.
- An idle portal stops asking. The shell's clock slows by an order of magnitude while nothing is
  reaching the gateways, speeds back up while a promotion converges, and stops altogether in a
  hidden tab, refreshing once when you return to it.
- Primary buttons are mint with dark-green text, and the brand row runs continuously with the
  topbar above the sidebar.

### Fixed

- The empty Subscriptions panel no longer explains the stage you are standing in by naming a
  different one. It said an application subscribed in DEV has nothing here until it subscribes in
  this one too — read in DEV, which is where it is most often read.
- The **Public path** in the New version dialog is derived and read-only, as it is everywhere else.
  It was a text box, so a version could be published at a path outside its own domain — an address
  that contradicts the catalog it is filed under.
- The **Change Log** dialog reads with real emphasis. A screen's name and a setting's key were
  written as Markdown in the file and rendered as one plain string, so every line of every entry
  carried visible asterisks and backticks.
- A backend URL written with an IPv6 literal host — `http://[::1]:9000` — is refused outright. The
  platform's address check is IPv4-only by construction, so such a URL would have walked straight
  past a denied loopback range.

### Removed

- The **Deployment progress** table no longer appears on every panel of an API workspace. It is on
  History, where it belongs; the other panels carry one sentence saying how many changes are still
  reaching the gateways, and the bell says when one lands.
- `egressAllowlist`. A configuration file that still declares it now fails startup, naming the key
  and the screen that replaced it: an operator trusting a list nothing reads is worse off than one
  who knows there is no list.

## 1.3.1 - 11.09.2026

A gateway is its name and where it is, not a word from a list.

### Removed

- The **Kind** field is gone from the Gateways screen. `Managed`, `On-premise` and `Other` had to
  be chosen when a gateway was added, could never be changed afterwards, and nothing in the portal
  ever read the answer — no routing, no policy, no promotion, no icon.
- With it goes the only thing it reached: gateways were listed with the managed ones first. They
  are now listed by name, everywhere they appear.

### Changed

- A gateway now says what it is with the two fields that mean something: its **name**, which a
  publish travels under, and its **Locality**, which is where the deployment physically is.

## 1.3.0 - 10.09.2026

What a gateway enforces is set in the portal, for the fleet, an environment or one gateway.

### Added

- **Gateway settings**, a new administration screen. The concurrency ceilings, the request body
  cap, the validation pool and buffer budget, the response and artifact cache sizes, the JWKS
  refetch floor, the telemetry bounds and the access log are set here — for every gateway, for one
  environment, or for a single gateway, with the most specific value winning for each setting on
  its own.
- Each setting shows the value in force, the layer it came from, the bounds it accepts and the
  environment variable it replaced, so an upgrade is a transcription rather than a search.
- Saved values reach every replica on its next poll, within seconds and without restarting
  anything. A change is saved as one set or refused as one.
- Health Status reports the settings a replica is actually enforcing, which is how a replica that
  refused a change is told apart from one that has not received it yet.

### Changed

- Turning the access log off is now a typed confirmation and a named audit entry. It is still the
  only thing that can be done to it: nothing thins the lines.
- A replica whose container cannot honour a centrally-set concurrency ceiling refuses the whole
  configuration, keeps serving what it had, and says why on Health Status. Lowering the setting is
  enough to recover it — nothing has to be restarted.

### Removed

- Sixteen environment variables on the gateway. A container that still sets one refuses to start
  and names it, together with the setting that replaced it. **Set the values on the new screen
  before rolling gateways** — see Upgrading in `README.md`.

## 1.2.4 - 08.09.2026

The APIs you call sit beside the APIs you publish, a key has an age, and a definition is checked
where it is written.

### Added

- **APIs**, **MCP Servers** and **A2A Agents** also list what this application subscribes to. A
  subscribed row names the publisher, says which products and environments the access covers, and
  opens the read-only catalogue listing rather than an editor that would refuse every control.
- A filter over published-here and subscribed appears on those screens when there is something on
  both sides of it.
- A subscription's keys show how old each one is and the date it stops working, and **either** key
  can be rotated — the primary used to be unreplaceable from the subscriptions list.
- A subscription key now expires. The portal asks for a rotation once it is a year old and the
  gateway stops accepting it at 600 days; an administrator can set both ages.
- Definitions are checked on the page where they are written. Problems appear in the workspace and
  in the publish wizard as you edit, with a one-click conversion from YAML to JSON.
- The API workspace's tabs can be moved through with the arrow keys, and its definition editor
  wraps long lines instead of scrolling sideways.

### Changed

- Publishing an API creates a product for it, named after the API, so the wizard no longer asks for
  one. A later version of the same API joins that product. Bundling several APIs into one is still
  on **Products**.
- The publish wizard's third step is **Route** rather than "Route and sell", and asks only where
  traffic goes.
- **Subscriptions** offers what each state actually allows: cancel a request that is still waiting,
  keys and revocation while it is active, subscribe again once it is over, and a sentence saying
  what is being waited on while the gateways catch up.
- Ending a request nobody has decided yet is called cancelling it, not withdrawing access that was
  never granted.
- What is in a product is chosen from a list of checkboxes instead of a multiple-selection box.
- A catalogue card says how far along the promotion chain an API has got.
- The catalogue heads an API by the name its publisher chose, not by whatever the title inside its
  definition says.
- Request timeouts accept 120 seconds by default and 240 at most.
- An application is provisioned from the group in your token rather than mapped by hand.
- The application picker stacks an application's name above its LeanIX id instead of running the
  two together.
- Dates and times read the same way across every screen.

### Fixed

- Buttons on sixteen screens drew as flat text, because two stylesheets disagreed about what a
  button is.
- A subscription could sit on **Revoking** for minutes. A replica that had been shut down rather
  than restarted still counted as one the change was waiting for, which was silently holding up
  publishing too.
- An API refuses a path its definition does not declare instead of forwarding it to the backend
  unchecked — and unvalidated, which was the same traffic nobody was checking.
- The base path an API is published at is removed before the backend is called.
- The API workspace opens a definition indented, and no longer counts a whitespace change as an
  edit you have to save.
- **MCP Servers** says "MCP server" where it used to say "API", and a single published version is
  no longer drawn as a control that does nothing.
- An empty certificate table is an empty state with an action rather than a bare heading.
- The subscribe dialog asks for the purpose the request has to carry, and stops promising a key it
  never had.
- Environments in a listing are ordered along the promotion chain.
- Adding a sign-in provider is a change to `.env` alone, and an empty value no longer defeats the
  default.
- A caller arriving over a dual-stack listener matches the IPv4 range that names it.

## 1.2.3 - 06.09.2026

Every state on every screen says what it means, in one set of colours.

### Changed

- Subscriptions, Approvals, Kafka and Activity name a state by what it means to you rather than by
  the word in the database. A change on its way out says **Rolling out** instead of "waiting for
  gateways", a request nobody has decided says **Awaiting approval** instead of "pending", and a new
  topic says **Creating** instead of "provisioning". Hovering any of them still shows the underlying
  value and a sentence explaining it.
- Those four screens now use the same status colours as the rest of the portal: in progress reads as
  in progress, finished as finished, and history as history. Eleven states that all looked identical
  are now told apart at a glance.

### Fixed

- **Subscriptions** no longer shows a request that is waiting for its publisher as **Revoked**. A
  pending request said the publisher had taken your access away while it was still sitting in their
  approvals queue.
- Status chips follow the dark theme instead of staying pale boxes on a dark page.

## 1.2.2 - 06.09.2026

Every section of every screen is the same box, drawn the same way.

### Fixed

- The line under a section's heading reaches both edges of the section it divides, instead of
  stopping twenty pixels short on each side. It was drawn that way on every panel in the portal.
- Sections that hold a table or a list of rows — Operations on an API, Traffic by API on the
  dashboard — let it reach the edges rather than floating it inside the padding.

## 1.2.1 - 06.09.2026

One catalog instead of two, and the same box in the same place on every screen.

### Changed

- **Catalog** in the sidebar is one screen now. It is the one that searches the contract itself —
  operation ids, MCP tool names, A2A skills — counts what each filter would return, files Kafka
  topics beside APIs in the same domains, and says so when the estate is larger than one ranking
  pass reads. Opening an API from it shows the read-only listing, with Getting started, Try it and
  the versions, and subscribing walks through the application, the environment and the rate limit
  and quota being agreed to. The address the old cross-application list answered on still works.
- APIs, MCP Servers and A2A Agents are unchanged: your own list, with the version picker, the
  environment chevrons, and the transfer and delete only an owner has.
- Every empty list on every screen now names something to do about it, rather than half of them.
  Boxes that were waiting for a request show a placeholder instead, and boxes that were explaining
  why a control cannot be used are notices.
- Warnings and errors look the same everywhere, follow the dark theme, and announce themselves.
- Filter and search boxes on the catalog and elsewhere are properly labelled for a screen reader.

### Fixed

- **New version** refuses an identifier the API already has, before publishing rather than after,
  and says which versions are taken. Case is not a difference: `V2` and `v2` are one version.

## 1.2.0 - 06.09.2026

One route table behind the whole portal, and the links that quietly went to the wrong place now
arrive.

### Changed

- Every screen says what it is for, in one line under its title.
- Switching application keeps you on the screen you were reading. A screen that is the same for
  everybody — Trust, the catalog, your account — stays put instead of sending you to a dashboard.
- Health Status, Gateways and Telemetry no longer repeat their own title inside the page.

### Fixed

- A link that names a panel of an API's workspace opens that panel. What needs your attention about
  a policy that will not compile, a missing route or a missing backend now lands where the fix is,
  instead of on the definition every time.
- **Try it from here instead**, at the end of subscribing, opens the playground.

## 1.1.0 - 05.09.2026

The surfaces the Azure-backed predecessor had, rebuilt on our own control plane and our own
gateways — with nothing Azure-shaped carried across.

### Added

- Request logs for an API, searched over an ELK index with a histogram, a status filter and the
  single request's own trace. Where the index is simulated the screen says so.
- Health Status is open to everybody and reads in three layers: a verdict per environment, an
  uptime strip per gateway, and the component matrix underneath. A gateway is two separate
  probes — what its own replicas report, and what an HTTP call from outside sees.
- The dashboard shows each figure against the previous window with a sparkline, and the traffic
  table opens the logs for the API you click.
- An API can change hands. The whole version family moves at once, products that sell only that
  family travel with it, and a product shared with other APIs refuses rather than splitting a
  subscriber off from what they bought.
- A revision can be rolled back from the Revisions tab, dry run first, with the plan shown before
  anything is released.
- Descriptions are written as Markdown, with a toolbar for the syntax and a Preview that renders
  exactly what the catalog will show.
- One documentation link per API — the wiki page, usually — offered as **Open wiki** wherever the
  API is read. A new version inherits it, along with the rest of the catalog card.
- A notifications bell, counting what you have not read, and a Mail screen with the message behind
  each headline. Delivery is simulated in this phase and every message says so.
- A client certificate can be renewed in place, keeping its name and every binding that names it.
  A certificate for a different subject is refused: that is a substitution, and it has to be made
  one binding at a time.
- This Change Log, reachable from the version in the top bar.

### Changed

- The catalog, the dashboard and the API workspace are back in the branded layout: domains that
  fold, one row per API family, and a version-and-environment picker on each.
- The count in the top bar is deployments in flight and opens Activity. What you have not read is
  the bell's job, next to it.

### Fixed

- Deleting an application no longer refuses forever because the portal's own LeanIX lookup counted
  as something the application still owns.
- A link to one subscription opens that subscription — its keys, what it may call and what it has
  spent — instead of the list of all of them with the name dropped.
- **Publish an API** on How this works opens the wizard rather than the list of APIs.

## 1.0.0 - 04.09.2026

The portal on its own two planes: a control plane that owns every decision, and gateways that poll
it and apply one complete configuration document.

### Added

- Publish a REST, SOAP, MCP or A2A resource, promote it along `dev` → `test` → `prod`, and watch
  each deployment converge on every gateway.
- Products, subscriptions with two keys, and an approval flow with a purpose and a decision.
- Policy as a closed native vocabulary rather than XML, per environment, with a diff before
  anything is released.
- The playground, the certificate store, trust anchors, Kafka topics and the six external systems,
  each simulated and each marked as such.

### Changed

- Everything is owned by an **application** — APIs, products, certificates, Kafka topics — and
  membership of that application is the only thing that decides what you may change.
- An environment may hold several gateways, and an API says which of them it answers on.
- Every catalog item has a domain, and the domain is the first segment of its address while the
  version is the last.

### Removed

- Azure API Management, in every form: ARM shapes, policy XML, APIM revision semantics, Key Vault
  and tag-derived teams.
