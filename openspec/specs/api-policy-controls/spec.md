# api-policy-controls Specification

## Purpose

Define policy as a closed, declarative JSON vocabulary in two tiers — the environment's global
tier and the resource's own — and the form that edits it. See *Policy Vocabulary* in
`openspec/project.md`.

## Requirements

### Requirement: Name the full population affected by global units

The platform SHALL name the full population affected by global units.

#### Scenario: An environment contains several resource kinds

- GIVEN REST, SOAP, MCP or A2A resources
- WHEN a reader checks counts, overrides or validation downgrades
- THEN the screen SHALL refer to resources and SHALL report an empty downgrade list without claiming that every request was validated.

### Requirement: Invalidate a copy preview when its source changes

The platform SHALL invalidate a copy preview when its source changes.

#### Scenario: A different source environment is selected

- GIVEN a global-policy copy preview
- WHEN the source changes
- THEN the preview SHALL be cleared and applying SHALL require a new preview
- AND the source control SHALL be disabled while previewing or applying

#### Scenario: Policy data cannot be read

- GIVEN a loading or failed global-policy or downgrade read
- WHEN its page renders
- THEN it SHALL NOT claim there are zero policies or that no route is downgraded

### Requirement: Policy is a closed vocabulary, not a language

The platform SHALL restrict policies to the native vocabulary.

#### Scenario: A policy document is written

- GIVEN any policy write, on either tier
- WHEN it is validated
- THEN every key SHALL be one of the twenty-four declared unit keys, or an
  `operations["<id>"].<unit>` key
- AND an unknown unit key or an unknown field within a unit SHALL be **rejected**, so nothing
  passes through unread
- AND there SHALL be no expressions, no XML, no request-sending unit, and no URL an owner writes
  that is ever fetched

#### Scenario: A reference is named

- GIVEN a unit naming an `issuerRef`, `credentialRef`, `tokenProviderRef` or `schemeRef`
- WHEN it is validated
- THEN a reference that resolves to something carrying a URL — `issuerRef`, `tokenProviderRef` —
  SHALL resolve through the administrator-registered integrations file, and a dangling one SHALL be
  a boot failure naming both the reference and where it is used
- AND a reference that is only a secret — `credentialRef`, `schemeRef` — SHALL resolve through that
  file **or** through the owning application's own credentials, per `app-credentials`
- AND no unit SHALL let an owner name a URL the gateway will call

#### Scenario: A unit is edited

- GIVEN any unit
- WHEN it is changed
- THEN the whole unit SHALL move as one piece
- AND half a unit SHALL never be merged, because half a `rateLimit` is not a `rateLimit` anyone
  wrote

### Requirement: Merge two tiers by whole unit, with the resource winning

The platform SHALL merge two tiers by whole unit, with the resource winning.

#### Scenario: The effective document is computed

- GIVEN an environment's global units and a resource's own units
- WHEN the effective document is computed
- THEN a unit the resource carries SHALL be the resource's value, and any other globally attachable
  unit SHALL be the environment's
- AND this SHALL be computed by **one function**, so a resource write, a global write, a release
  plan and the configuration build cannot disagree about what an API's policy actually is
- AND the global tier SHALL be the weaker side of every conflict

#### Scenario: A unit is not globally attachable

- GIVEN a global entry for `rewrite`, `transform`, `kafkaProduce`, `backendAuth`, `cache`,
  `passthrough` or `errorFormat`
- WHEN the effective document is computed
- THEN it SHALL be excluded
- AND attaching one globally SHALL be refused, because they are per-API by nature: `errorFormat` is
  derived from the variant, five of them describe one backend and one contract, and `passthrough`
  changes what a route *is*

#### Scenario: A per-operation unit is attached globally

- GIVEN a key of the form `operations["getPet"].rateLimit`
- WHEN a global attachment is attempted
- THEN it SHALL be refused, because an operation id means nothing outside the API that declares it

### Requirement: Only an administrator may override a global unit, and nobody may remove one

The server SHALL refuse removal and require an administrator for overrides.

#### Scenario: Editing effective policy

- WHEN an API inherits a global unit
- THEN the server SHALL refuse removal and require an administrator for overrides

Attaching a unit to the environment is a decision about the environment, undone in the one place it
was made. Two different rules meet on one API's workspace, and they are not the same rule.

**Removing** a globally attached unit from one API is refused for everybody, an administrator
included: the unit is not stored on that API, so removing it stores nothing and the environment's
value merges back in at the next read.

**Overriding** one — giving it a different value here, or switching it off here — is refused for
everybody except an administrator. Whoever may do it may exempt their own API from an
environment-wide `auth.jwt`, `ipAllow` or `rateLimit`, which is the whole reason one was attached;
the tier and every per-API departure from it therefore belong to the same person. The owning
application keeps every unit the environment does not define, which is almost all of them.

Both have to be enforced on the server rather than assumed, because the workspace edits the
**effective** document: an inherited unit is on the page looking exactly like one the owner wrote,
and the raw-document editor beside the cards has no locks at all.

#### Scenario: A save omits a unit the environment defines

- GIVEN an API workspace whose loaded document carries a globally attached unit
- WHEN a save omits that unit
- THEN the save SHALL be refused, naming the unit and saying that its value is the environment's
- AND the refusal SHALL apply to an administrator as well, because the tier is not a per-API
  setting that an administrator happens to be allowed to change
- AND the reason SHALL be that the alternative is silent: nothing is stored, so the environment's
  value merges straight back in at the next read and the edit appears to have worked

#### Scenario: A save carries a unit at the environment's own value

- GIVEN a save whose document contains a globally attached unit with exactly the environment's
  value — which is what the editor sends whenever it loaded the effective document
- WHEN the configuration is applied
- THEN that unit SHALL NOT be stored as one of the resource's own
- AND the reason SHALL be that storing it freezes this API's copy at today's value and detaches it
  from the tier, so a later change on the global screen reaches every API except the ones somebody
  has saved

#### Scenario: A member of the owning application gives a global unit its own value

- GIVEN a caller who is not an administrator
- WHEN their write would give a globally attached unit a value other than the environment's — a
  unit write, a `configure`, a `publish`, a `promote` or a `copy-from` that lands one here
- THEN it SHALL be refused with `403`, naming the unit, naming the environment, and saying that an
  administrator can grant the exception and that the Global policy screen changes it for every API
- AND the environment's value SHALL still be what reaches the gateway afterwards, because the
  refusal is a refusal rather than an edit that is quietly dropped

#### Scenario: An administrator gives a global unit its own value

- GIVEN an administrator
- WHEN their save gives a globally attached unit a value of its own
- THEN it SHALL be stored as the resource's unit and SHALL win over the environment's, now and
  after the environment's value changes again

#### Scenario: A member switches a globally attached unit off

- GIVEN a caller who is not an administrator
- WHEN their write would add a globally attached unit to the document's reserved `disabled` list
- THEN it SHALL be refused with `403` and the unit SHALL keep reaching the gateway
- AND the reason SHALL be that `disabled` is subtracted from the **merged** document, so naming an
  inherited unit there takes the environment's decision off one API without touching the tier —
  the same act as overriding it, said in a way that used to pass unread

#### Scenario: A member undoes an exception an administrator granted

- GIVEN a resource carrying an administrator's override of a globally attached unit
- WHEN a caller who is not an administrator detaches it, changes its value, or switches it back on
- THEN it SHALL be refused with `403`
- AND the reason SHALL be that an exception is the administrator's to revise, and a caller who
  could revise one could first widen it

#### Scenario: A save leaves every globally attached unit where it is

- GIVEN a resource carrying an administrator's override, and a caller who is not an administrator
- WHEN they save a change to any other part of the document
- THEN it SHALL be applied
- AND the reason SHALL be that the rule is about what a save **moves**, not about what the document
  contains: the editor sends the whole effective document back on every save, so an owner locked
  out whenever any exception existed would be locked out of their own API

#### Scenario: The editor draws an inherited unit

- GIVEN a policy editor showing a unit the environment defines
- WHEN the card renders
- THEN it SHALL be marked as the environment's
- AND for an administrator its fields SHALL stay editable and switching it off SHALL be available,
  because that is the exception only they may grant
- AND for everybody else its fields SHALL be read-only and switching it off SHALL be disabled, each
  saying that only a platform administrator can override it and that the value is readable here
- AND remove SHALL be disabled for both, because nobody may take a global unit off one API
- AND the workspace read SHALL name which units are the environment's, because the document alone
  cannot say

#### Scenario: The raw document editor is open beside the cards

- GIVEN the advanced JSON editor, which is the same document with the card-level locks off
- WHEN a caller who is not an administrator opens it on an API with inherited units
- THEN it SHALL say before they type that changing those units, or naming them in `disabled`, is
  refused on save and who can do it
- AND the editor SHALL NOT be treated as the enforcement point, because the control plane refuses
  the write whatever produced it

#### Scenario: A per-operation override is written

- GIVEN a per-operation key
- WHEN it is validated
- THEN its unit SHALL be one of `validate`, `rewrite`, `rateLimit`, `quota`, `timeoutMs`, `cache`
- AND the named operation SHALL exist in the resource's current operation index

### Requirement: Turning a policy off is not deleting it

The platform SHALL preserve the configuration of disabled policies.

#### Scenario: A unit is switched off

- GIVEN a configured unit
- WHEN it is disabled
- THEN its key SHALL be added to the document's reserved `disabled` list, and its configuration
  SHALL be kept
- AND re-enabling it SHALL restore the same values
- AND the reason SHALL be that an operator suppressing a rate limit during an incident wants the
  numbers back afterwards, and deleting the unit is how they get lost
- AND a `disabled` list naming a unit the environment defines SHALL be an override of the global
  tier and SHALL be admin-only, because the list is subtracted from the merged document

#### Scenario: A disabled unit reaches the gateway

- GIVEN a document with disabled units
- WHEN the configuration document is built
- THEN the reserved key and every unit it names SHALL be subtracted first
- AND no gateway SHALL have to know the concept exists

#### Scenario: A disabled unit is counted or rendered

- GIVEN a screen showing the number of active units, or a cross-check over a document
- WHEN it computes
- THEN it SHALL read the same subtracted document the gateway sees, so "off" cannot mean one thing
  on a screen and another at the gateway

### Requirement: The gateway's base path is the gateway's, and comes off before the backend is called

The gateway SHALL strip the published base path before forwarding.

The route base path is the address this platform publishes an API at. The backend has its own base,
which is what `binding` holds. Concatenating both would send a backend a path built from the
gateway's naming convention — a domain, a sub-domain, an API name and a version segment — that it
has never served.

#### Scenario: An API carries no `rewrite` unit

- GIVEN a route with base path `/business-support/events/orders/v1` bound to `https://example/v2`
- WHEN `GET /business-support/events/orders/v1/pets` arrives and the policy has no `rewrite` unit
- THEN the backend SHALL be called at `https://example/v2/pets`
- AND the reason SHALL be that an API published without touching policy at all is the common case,
  and it SHALL work

#### Scenario: The base path is deliberately kept

- GIVEN the same route with `rewrite.stripBasePath` set to `false`
- WHEN the same request arrives
- THEN the backend SHALL be called at `https://example/v2/business-support/events/orders/v1/pets`
- AND this SHALL be the only way to get that, because it is useful only when the backend is mounted
  at the very path the gateway publishes

#### Scenario: A path template is rendered

- GIVEN `rewrite.path` set to a template over the matched operation's parameters
- WHEN the request matches that operation
- THEN the rendered path SHALL replace the relative path, and SHALL be appended to the base path
  only when `stripBasePath` is `false`

### Requirement: Produce to Kafka through the Confluent REST Proxy

The gateway SHALL use the Confluent REST Proxy contract.

#### Scenario: Handling a produce operation

- WHEN the shared proxy receives a batch
- THEN the gateway SHALL use the Confluent REST Proxy contract

`kafkaProduce` exists for the platform's shared Kafka proxy API, whose backend is a Confluent REST
Proxy. Per-topic APIs call that one route at `POST <base path>/topics/<topic>` with a JSON body,
and the gateway — not every caller — speaks the proxy's v3 produce contract: `POST
/v3/clusters/<clusterId>/topics/<topic>/records` with the record envelope
`{"value":{"type":"JSON","data":…}}`. Its value is `{ clusterId }`, and the stage's OAuth issuer
for topics whose writers authenticate with OAuth (`oauth: { issuerRef, audience?, principalClaim? }`):
the path, the method and the envelope are the proxy's contract rather than choices, the topic comes
from the called path, and no URL is written into the unit. It applies to `rest` APIs only, and it is
neither globally attachable nor overridable per operation. On the shared Kafka proxy's route the
configuration build adds the topics' writers (`writers`, kafka-rest-proxy, "The shared proxy
produces only for a topic's writers"), which nobody writes.

#### Scenario: The unit is validated

- GIVEN a `kafkaProduce` value
- WHEN it is validated
- THEN `clusterId` SHALL be required, 1–255 characters of letters, digits, `.`, `_` and `-`
- AND `oauth`, when present, SHALL name an issuer reference (an administrator's, as `auth.jwt`'s),
  with an optional list of audiences and an optional principal claim name
- AND any other field SHALL be refused, as in every unit — `writers` included, which only the
  configuration build writes
- AND on an API whose kind is not `rest` the document SHALL be refused, naming the unit and the kind

#### Scenario: It is attached beside `rewrite` or `transform`

- GIVEN a document carrying `kafkaProduce` and `rewrite`, `kafkaProduce` and an operation's own
  `operations["<id>"].rewrite`, or `kafkaProduce` and `transform`
- WHEN it is validated
- THEN it SHALL be refused, with a sentence saying that `kafkaProduce` owns the upstream path and body
- AND the reason SHALL be that two units writing the same upstream request cannot both apply, and
  refusing the pair is honest where silently ignoring one of them is not

#### Scenario: A record is produced

- GIVEN a route with `kafkaProduce.clusterId` `c1`, bound to `https://proxy.example/kafka`, whose
  matched operation is `POST /topics/{topic}`
- WHEN `POST <base path>/topics/orders` arrives with an `application/json` (or `+json`) body
- THEN request validation SHALL first run against the caller's body, as on any route
- AND the backend SHALL be called with `POST https://proxy.example/kafka/v3/clusters/c1/topics/orders/records`,
  `content-type: application/json`, and exactly `{"value":{"type":"JSON","data":<the body>}}`
- AND the topic SHALL be URL-encoded into the path, and the operation's own path and the base path
  SHALL play no part in the upstream path
- AND authentication, header rules, backend authentication, the client certificate, the timeout,
  retries, the circuit breaker and telemetry SHALL apply as on any route
- AND the proxy's response SHALL be returned unchanged — status, body and content type — subject to
  the usual response steps

#### Scenario: The body is not JSON

- GIVEN a `kafkaProduce` route
- WHEN the request's content type is neither `application/json` nor a `+json` type
- THEN it SHALL be refused with `415`, and nothing SHALL reach the backend
- AND the refusal SHALL say what the route accepts: "this route produces a JSON record, so it accepts
  application/json (got "<media type>")", with `nothing` where the request named no content type
- AND a request with an empty body SHALL be refused `400` with "the request body is not acceptable
  JSON: unexpected end of input"

#### Scenario: The body does not parse

- GIVEN a `kafkaProduce` route and a JSON content type
- WHEN the body is empty or does not parse as JSON within the route's limits
- THEN it SHALL be refused with `400`, and nothing SHALL reach the backend
- AND the body SHALL be read buffered, under the same size cap and buffer budget as any body the
  gateway reads whole

#### Scenario: The contract has no topic

- GIVEN a `kafkaProduce` route, and an operation of its contract that is not a `POST` with a `{topic}`
  path parameter, the record having nowhere to go
- WHEN the policy is written, or a definition is uploaded or published against a route carrying the
  unit
- THEN the write SHALL be refused, naming the operation and what it is, so the control plane never
  stores a route the gateway cannot write a record for
- AND a gateway handed such a document anyway SHALL NOT call the proxy for that operation: it SHALL
  answer `503` for it, because the fault is the route's and not the caller's
  (rust-gateway-qualification, "A Kafka produce operation without a topic")

### Requirement: Edit policy as units, not as a document

The platform SHALL edit policy as units, not as a document.

#### Scenario: Global policy values are inspected

- GIVEN an attached global unit whose editor is closed
- WHEN the global policy page renders
- THEN its current configuration SHALL be said in the same one-line summary the API workspace uses
  for that unit, and only a unit with no summary SHALL show its document, in a disclosure, keeping
  the list of units scannable
- AND opening the editor SHALL show the API workspace's own form for that one unit — the same
  number-and-period, choice and picker controls — without the add, remove and switch-off controls
  of the whole-document editor, which the global tier does not have
- AND its credential and issuer pickers SHALL offer only the names an administrator registered,
  because no one application's credential can be a whole environment's default
- AND the draft SHALL be checked before Save — that it has the shape of the unit's default — with
  the reason shown under the form and Save disabled until it passes, and disabled while nothing has
  changed; everything past that stays the control plane's to refuse
- AND an unsaved draft SHALL be guarded against navigating away, as the per-API editor is
- AND a reader who may not change the tier SHALL see the editor controls disabled, with one sentence
  at the top of the page saying so, rather than hidden

#### Scenario: A global unit is detached

- GIVEN an attached global unit
- WHEN an administrator detaches it
- THEN a dialog SHALL ask first, naming the unit and the environment, how many APIs stop receiving
  it, that the ones overriding it keep their own value, and that its configuration is discarded
- AND it SHALL NOT be a typed confirmation, because attaching again undoes it

#### Scenario: The global policy screen chooses its environment

- GIVEN the environment-scoped Global policy route
- WHEN it renders
- THEN it SHALL show the shell's selected environment and SHALL NOT draw an environment picker of
  its own

#### Scenario: The policy panel renders

- GIVEN a resource in an environment
- WHEN the policy panel opens
- THEN every effective unit SHALL be listed with **where it came from** — the resource, or the
  environment's global tier
- AND a globally inherited unit SHALL be shown as such, with the option to override it here
- AND each unit SHALL be edited through a structured form rather than a free-text document

#### Scenario: A unit is added

- GIVEN the add-unit picker
- WHEN it opens
- THEN the available units SHALL be grouped in gateway pipeline order — inbound, upstream,
  outbound — and each SHALL carry a description and a category icon
- AND each available row SHALL be a keyboard-accessible button that adds the unit to the local draft and opens its editor
- AND unavailable choices SHALL retain a visible explanation
- AND a unit already present SHALL remain in the attached list rather than be offered twice

#### Scenario: Header rules are edited

- GIVEN `headers.request` or `headers.response`
- WHEN its form opens
- THEN it SHALL offer a list of rules, each naming its action in the reader's words — remove,
  overwrite, append, set if missing — rather than exposing the document's four maps
- AND every one of the four actions SHALL be reachable from the form, so no part of the unit is
  editable only through the raw document
- AND a rule whose action takes no value SHALL NOT present an empty value control
- AND the order the gateway applies them in SHALL be stated once for the unit rather than implied
  by the order the rows were added
- AND the collapsed row's summary SHALL count every action present, not only two of them

#### Scenario: A duration is edited

- GIVEN a unit carrying a period, a window, a timeout or a lifetime — rate limit, quota, cache,
  introspection, CORS preflight, backend timeout, circuit breaker, concurrency retry, streaming
- WHEN its form renders
- THEN the duration SHALL be typed as an amount and a unit (seconds, minutes, hours, days; or
  milliseconds, seconds and minutes for a timeout), and stored as a whole number of the unit the
  vocabulary uses
- AND a stored value SHALL open in the largest unit it is a whole number of, so a month-long quota
  reads "30 days" rather than 2592000 in a box labelled seconds
- AND the collapsed row's summary SHALL use the same short units ("30d", "2h", "90s")

#### Scenario: A unit's note explains its arithmetic

- GIVEN a unit counted per gateway (rate limit, concurrency, circuit breaker) or across all of them
  (quota)
- WHEN its note renders
- THEN it SHALL say which, and the total with the number of gateways running, in the reader's
  words — "per gateway", "in total", "across all gateways" — without naming the configuration poll,
  the fleet or an instance
- AND a reference that names nothing registered SHALL say that every request through the route is
  refused until it does, and what to do — choose another, add a credential, or ask an administrator
  — without naming the file an administrator registers it in

#### Scenario: A unit is detached

- GIVEN an attached resource-level unit
- WHEN it is detached
- THEN the effective value SHALL fall back to the environment's global tier where one exists
- AND detaching SHALL not go through a typed confirmation, because the same click re-attaches it
- AND where the unit it falls back to is one the environment defines, detaching SHALL be
  administrator-only, because that unit is an exception rather than a value of the API's own

#### Scenario: Policy is copied from another environment

- GIVEN a resource live in two environments
- WHEN `copy-from` is used
- THEN the difference SHALL be shown before it is applied, unit by unit
- AND the global tier SHALL never be promoted automatically, so copying it between environments is
  an explicit, diffed act
- AND a copied unit that would depart from what the **target** environment defines globally SHALL
  be subject to the same administrator-only rule, because the two environments' tiers differ and a
  unit inherited in the source arrives here as an override

### Requirement: Validate a policy document against the resource's kind

The platform SHALL validate a policy document against the resource's kind.

#### Scenario: A unit does not apply to the kind

- GIVEN an MCP or A2A resource
- WHEN a unit that only makes sense for a path-and-method API is attached
- THEN the write SHALL be refused, naming the unit and the kind

#### Scenario: A bound is exceeded

- GIVEN `timeoutMs` above `MAX_TIMEOUT_MS`, a pattern longer than `MAX_PATTERN_LENGTH`, or a
  pattern value above `PATTERN_VALUE_MAX_BYTES`
- WHEN it is validated
- THEN it SHALL be refused, naming the bound
- AND a per-route `validate` value above the environment's ceilings SHALL be clamped to them

### Requirement: Never serve a route whose policy does not validate

The platform SHALL never serve a route whose policy does not validate.

#### Scenario: An effective document is invalid at build time

- GIVEN a route whose merged document fails validation
- WHEN the configuration document is built
- THEN the route SHALL be omitted and an entry added to `errors[]` naming the resource and the
  reason
- AND the error SHALL be visible on the estate's screens rather than only in a log

### Requirement: Report the exceptions somebody has to decide about

The platform SHALL report the exceptions somebody has to decide about.

#### Scenario: Validation is downgraded

- GIVEN a `validate` unit whose `request` mode is set and is not blocking
- WHEN the downgrades report is read
- THEN that resource and environment SHALL be listed with the mode, who set it, when, and any
  recorded reason
- AND the reason SHALL be stated plainly: a non-blocking mode observes and never rejects, so an
  invalid request reaches the backend
- AND the same fact SHALL appear as an attention row for the owning application
- AND on the Global policy screen each mode SHALL be a status chip in words — Blocking, Warning only,
  Off — with who changed it and when, and the report SHALL be the selected environment's alone
- AND the fleet's validation counters SHALL be read on Telemetry (`dashboard-health`), not here

#### Scenario: The governance report is read

- GIVEN an administrator
- WHEN they open the governance exceptions report
- THEN every unexpired, unrevoked TLS exception SHALL be listed with its resource, environment,
  backend, mode, reason, who created it and when it expires, ordered by expiry
- AND the report SHALL be administrator-only

### Requirement: Attach policy to a whole environment, and say what it affects

The platform SHALL attach policy to a whole environment, and say what it affects.

#### Scenario: A global unit is written

- GIVEN an administrator attaching a unit to an environment
- WHEN it is saved
- THEN it SHALL be refused unless the unit is globally attachable
- AND the screen SHALL list every resource in that environment the change reaches, because a global
  write with an unnamed blast radius is a write nobody can review
- AND the explanation of *why* some units may not be attached SHALL be a collapsed aside, with the
  count computed from the vocabulary and the allowlist rather than written into the sentence, so it
  cannot go stale when either changes

#### Scenario: A resource overrides a global unit

- GIVEN a global unit and a resource that carries the same unit
- WHEN the global policy screen renders
- THEN the resources overriding each global unit SHALL be listed
- AND the reason SHALL be that a global policy whose overrides are invisible is a policy nobody can
  reason about

### Requirement: Do not lose an unsaved policy edit

The platform SHALL do not lose an unsaved policy edit.

#### Scenario: The reader navigates away mid-edit

- GIVEN unsaved policy changes
- WHEN the reader navigates away
- THEN they SHALL be warned first
- AND the warning SHALL NOT use `confirm()`

#### Scenario: The panel is open in the background

- GIVEN the policy panel open
- WHEN time passes
- THEN it SHALL NOT silently refresh underneath the editor, which would discard what is being typed

### Requirement: Refuse a header name that belongs to the hop

The validator SHALL reject reserved transport headers.

#### Scenario: Checking transport headers

- WHEN a policy names a header
- THEN the validator SHALL reject reserved transport headers

A policy that names a header SHALL NOT name one of the hop's own framing or encoding headers, and the
control plane SHALL refuse the document when it does. The names are `Connection`, `Keep-Alive`, `TE`,
`Trailer`, `Transfer-Encoding`, `Upgrade`, `Content-Length`, `Content-Encoding`, `Host`,
`Proxy-Authenticate`, `Proxy-Authorization` and `Proxy-Connection`. Those describe the connection and
the body the gateway itself sends, and a rule that wrote one would let the backend read a different
message from the one this gateway validated. The same names are refused by the Rust gateway, which is
the production one, so a publish cannot succeed and then be uncovered at activation.

The units that name a header are `headers.request` and `headers.response` (every action and `remove`),
`preconditions` (`deny.headers`), `auth.jwt` (`headerName`), `auth.subscriptionKey` (`name` when `in`
is `header`), `backendAuth` (`name` of an `api-key` in a header, and `dateHeader` of
`hmac-sa-key-lite`).

#### Scenario: A rule sets a framing header

- GIVEN a `headers.request` unit that sets `Transfer-Encoding` or removes `Connection`
- WHEN the document is validated
- THEN the refusal SHALL name the header and say it is a framing or encoding header
- AND the publish SHALL NOT succeed

#### Scenario: A rule names an end-to-end header

- GIVEN a rule naming `Content-Type`, `X-Request-Id` or any other end-to-end header
- WHEN the document is validated
- THEN it SHALL be accepted, because the backend reads those headers and the gateway forwards them

### Requirement: Refuse a passthrough combination the gateway cannot serve

The validator SHALL reject incompatible policy combinations.

#### Scenario: Checking stream compatibility

- WHEN a route enables passthrough
- THEN the validator SHALL reject incompatible policy combinations

A `passthrough` unit SHALL be refused, at write time and at activation, in the combinations that would
either never run or would run in a way no caller can rely on:

- `passthrough.websocket` on a `soap`, `mcp` or `a2a` API. An upgrade is a REST operation: the SOAP
  route never has a `GET` operation to upgrade, and on `mcp` and `a2a` nothing checks the messages after
  the upgrade against the declared operations.
- `passthrough.sse` or `passthrough.websocket` with a route-level `cache`, or with a per-operation
  `operations["<id>"].cache`. A cache hit replays a stored body in place of the live stream, and a
  cached non-stream answer on the same route would mask the stream for the whole TTL.

The combinations that run are these, and SHALL NOT be refused:

- `passthrough.sse` on a `soap` API, whose response is then streamed unvalidated, as on a REST API. The
  request is still enveloped, matched to its operation and validated first.
- `passthrough.sse` on `mcp` and `a2a` APIs, which serve the server-to-client stream and streamed methods.

#### Scenario: A websocket passthrough on a SOAP, MCP or A2A API

- GIVEN a document with `passthrough.websocket` and an API of kind `soap`, `mcp` or `a2a`
- WHEN it is validated
- THEN the refusal SHALL say that only a REST API can be upgraded
- AND the same route SHALL be refused by the gateway as an unsupported stream policy combination

#### Scenario: A stream beside a cache

- GIVEN `passthrough.sse` or `passthrough.websocket` with a `cache` unit, route-level or on an operation
- WHEN it is validated
- THEN it SHALL be refused with "cache cannot be attached"

### Requirement: Refuse two authentication units that no request can both satisfy

The validator SHALL reject mutually exclusive credentials.

#### Scenario: Checking credential compatibility

- WHEN more than one authentication unit applies
- THEN the validator SHALL reject mutually exclusive credentials

Every attached authentication unit SHALL pass for a request to be served, and a request carries one
`Authorization` value. `auth.basic` reads it as `Basic`; `auth.introspection` always reads it as a
bearer token, and `auth.jwt` does unless its `headerName` names another header. The effective
document SHALL therefore be refused when `auth.basic` is active beside `auth.introspection`, or beside
an `auth.jwt` whose `headerName` is absent or `Authorization` in any case — a route that would refuse
every caller while looking configured. `auth.jwt` and `auth.introspection` beside each other check one
bearer token twice and SHALL be accepted.

#### Scenario: Basic and a bearer unit share Authorization

- GIVEN `auth.basic` and either `auth.introspection` or an `auth.jwt` with no `headerName`
- WHEN the document is validated, on any write path or with the environment's global tier merged in
- THEN it SHALL be refused, naming both units and the `Authorization` header

#### Scenario: The token has its own header

- GIVEN `auth.basic` beside `auth.jwt` whose `headerName` is `X-Token`
- WHEN the document is validated
- THEN it SHALL be accepted, and a caller sending both credentials SHALL pass both

#### Scenario: One of the pair is switched off

- GIVEN the pair, with one of them listed in `disabled`
- WHEN the document is validated
- THEN it SHALL be accepted, because only the active document runs

### Requirement: Say when a cache can never answer

The editor SHALL flag cache policies that cannot serve a hit.

The gateway bypasses its cache for an exchange carrying `Authorization` or a verified client
certificate, and for a subscription key it forwards (`data-plane-gateway`, "An exchange requires
private handling…"). A `cache` unit beside `auth.basic`, `auth.introspection`, `auth.jwt` on the
`Authorization` header, `auth.mtls`, or an `auth.subscriptionKey` with `forwardCredentials` therefore
never serves a hit.

#### Scenario: A cache beside a unit that makes every exchange private

- GIVEN a document with `cache` and one of those units
- WHEN it is linted
- THEN a warning SHALL say the cache will never answer and name the unit that makes it so
- AND the document SHALL still be accepted, as every lint finding is

### Requirement: Accept a transform that changes nothing

The validator SHALL accept the identity transform.

#### Scenario: Validating an empty transform

- WHEN no edits are configured
- THEN the validator SHALL accept the identity transform

A `transform` unit whose `request` and `response` are each absent or `none`, and which carries no
`reshape`, SHALL be accepted on every kind of API, and changes nothing: `{}` and `{"response":"none"}`
are as valid as the explicit form. The gateway reads only the response side, and only `soap-to-json`
and `reshape` do anything, so a no-op value never reaches it as a transform. `soap-to-json` on the response SHALL be accepted only on a `soap` API, and
any request-side value other than `none` SHALL be refused.

#### Scenario: A transform with no effect is published

- GIVEN a `transform` of `{}` on a `rest` API, or `{"request":"none","response":"none"}` on an `mcp` API
- WHEN the document is validated
- THEN it SHALL be accepted
- AND the gateway SHALL serve the route with no transform

### Requirement: Carry a migrated policy without code

The platform SHALL use native policy units.

#### Scenario: Representing migrated policy

- WHEN an upstream policy requires request or response edits
- THEN the platform SHALL use native policy units

The predecessor estate wrote policy as code over the request and response. What that code did in the
estate brought across is a short list, and each item SHALL have a declarative form in the closed
vocabulary rather than an expression language: a value read from a caller's header, a subscription
key sent as `Authorization: Bearer <key>`, an operation that calls its own backend path and query,
and a JSON answer cut down and stamped (the next requirement). A path parameter checked against a
pattern is not one of them: the OpenAPI `pattern` on the parameter is already enforced by request
validation, and answers 400 where the predecessor's code threw and answered 500.

#### Scenario: A policy value reads a caller's header

- GIVEN a policy string that renders templates — a `rewrite` query value, a `headers.request` or
  `headers.response` rule — containing `${header.<name>}`
- WHEN a request arrives
- THEN it SHALL render as the caller's header as it arrived, a repeated header's values joined with
  `", "`, and an absent header as the empty string
- AND `<name>` SHALL be an HTTP token, matched case-insensitively, or the document SHALL be refused
- AND a name in `FRAMING_HEADERS` (`content-length`, `content-encoding`, `connection`, `host` and
  the rest) SHALL be refused, because no policy may name a framing header and reading one is no
  different from writing it
- AND a name that is the credential an authentication unit consumes and strips (the subscription
  key's header, `Authorization` under `auth.basic`, `auth.jwt` or introspection) SHALL be refused
  with a sentence pointing at `forwardCredentials`, because copying a stripped credential to the
  backend under another name undoes the strip; with `forwardCredentials` it SHALL be accepted
- AND a gateway SHALL refuse the route the same way at activation, and copy the caller's headers
  only on a route whose policy names one

#### Scenario: A policy value reads the query the gateway forwards

- GIVEN a policy string that renders `${query.<name>}`, such as a `rewrite` query value
- WHEN a request arrives whose subscription key rides in the query, and `forwardCredentials` is off
- THEN the template SHALL read the query as the gateway forwards it, with the stripped key removed, so
  the key SHALL NOT be copied into the backend's query or any other rendered value (review 2026-12-11 §G2)

#### Scenario: A policy value reads the subscription key's query parameter

- GIVEN `auth.subscriptionKey` with `in: "query"` and `name: "<key>"`, and a policy string containing
  `${query.<key>}`
- WHEN the document is saved
- THEN it SHALL be refused, naming the unit, because the gateway takes that parameter out of the
  request before a template reads the query, so the reference would copy the key the strip removed
- AND with `forwardCredentials` on the key unit it SHALL be accepted, as it is for a header
- AND any other `${query.<name>}` SHALL be accepted, and the name SHALL be matched exactly, because
  query names are case-sensitive

#### Scenario: The subscription key is a Bearer token

- GIVEN `auth.subscriptionKey` with `in: "header"`, `name: "Authorization"` and `scheme: "Bearer"`
- WHEN a request carries `Authorization: Bearer <key>`, the scheme in any case
- THEN the key SHALL be what follows the scheme, and SHALL be checked as any subscription key is
- AND a header without the scheme, under another scheme, or with nothing after it SHALL be no key
  at all, and the 401 SHALL say the key goes in the header as `"Bearer <key>"`
- AND `scheme` SHALL be refused on a query-parameter key and SHALL accept no value but `Bearer`
- AND a document SHALL be refused when the subscription key and `auth.basic`, `auth.jwt` on
  `Authorization`, or introspection would all read `Authorization`
- AND `cache` beside it SHALL be warned about, because every accepted request carries the header
- AND the playground, the subscription's example and the marketplace listing SHALL show the header
  as `Bearer <key>`

#### Scenario: An operation calls its own backend path

- GIVEN a route `rewrite` and an `operations["token"].rewrite` with its own `path`,
  `copyUnmatchedParams: false` and `query.set` built from `${header.<name>}`
- WHEN a request matches `token`
- THEN the operation's `rewrite` SHALL replace the route's whole, not merge into it, so a field the
  operation omits takes the unit's default rather than the route's value
- AND an operation without its own SHALL keep the route's
- AND a per-operation `rewrite` beside `kafkaProduce` SHALL be refused, as the route's is

### Requirement: Reshape a JSON response

The gateway SHALL resolve edits using JSON Pointer.

#### Scenario: Editing a JSON response

- WHEN reshape is configured
- THEN the gateway SHALL resolve edits using JSON Pointer

`transform.reshape` edits a JSON answer by JSON Pointer (RFC 6901), in place of the predecessor's
code that picked one element out of an envelope, stamped constants into it, shortened a field and
renamed another. It is `{ onStatus?, select?, remove?, rename?, set?, truncate? }`, and its edits
SHALL run in that fixed order — `select`, `remove`, `rename`, `set`, `truncate` — every pointer after
`select` relative to what `select` chose. On a `soap` API it SHALL run after `soap-to-json`, so a
converted body can be reshaped.

#### Scenario: A vehicle lookup is cut down

- GIVEN `{"select":"/data/0","set":{"/brandId":"C"},"truncate":{"/country":2},"rename":{"/motorNumber":"motorNr"}}`
- WHEN a 2xx JSON answer `{"data":[{"vin":"TMB1","country":"CZE","motorNumber":"M-1"}, …]}` returns
- THEN the caller SHALL receive `{"vin":"TMB1","country":"CZ","motorNr":"M-1","brandId":"C"}`
- AND `truncate` SHALL count characters, not bytes
- AND the response's `Content-Length` SHALL be the new body's, and `Content-Encoding`, `ETag`,
  `Content-MD5` and `Content-Digest` SHALL be dropped, because they described the backend's body

#### Scenario: A reshape does not apply

- GIVEN a route with a reshape
- WHEN the status is not in `onStatus` (every 2xx when `onStatus` is absent), the body is not JSON,
  the body exceeds the inspection budget, or `select` names nothing
- THEN the answer SHALL go as it was read, and the gateway SHALL NOT answer a failure
- AND an edit whose target is absent SHALL change nothing
- AND the reason for the 2xx default SHALL be that an error body is the backend's account of a
  failure, not the contract being reshaped

#### Scenario: A reshape that cannot work is written

- GIVEN a reshape with neither `select` nor an edit, a pointer that is not empty and does not start
  with `/`, an edit naming the root, an empty new name, an `onStatus` outside 100–599, a truncation
  outside 0–1000000, or more than 64 edits
- WHEN the document is validated, or a gateway activates it
- THEN it SHALL be refused
- AND a reshape on a route that streams (`passthrough.websocket` or `passthrough.sse`) SHALL be
  refused, because a streamed answer is never read whole
- AND a reshape on a kind other than `rest` or `soap` SHALL be refused, because an RPC answer is the
  protocol's own envelope

### Requirement: The validate vocabulary holds only keys a gateway applies

A `validate` unit, at route or operation level, SHALL accept only the keys a gateway reads: `request`,
`response`, `downgradeReason`, `headers`, `body`, `always`, and `sample`. The three keys
`maxConcurrent`, `onSaturated` and `logEvents` were removed because neither gateway read them, and a
key that is accepted and ignored tells an owner a limit is in force when it is not.

#### Scenario: A removed validate key is refused

- GIVEN an operation-scoped or route-level `validate` unit carrying `maxConcurrent`, `onSaturated` or
  `logEvents`
- WHEN the unit is written or validated
- THEN it SHALL be refused naming the key as unknown, and the configuration document SHALL never carry it

#### Scenario: A stored removed key is stripped on upgrade

- GIVEN a stored `validate` unit, route-level or operation-scoped, carrying one of those keys
- WHEN the control plane starts the schema migration that removed them
- THEN the key SHALL be removed from the stored unit, and the route SHALL keep being served, so that
  upgrading does not drop a route from the configuration document
