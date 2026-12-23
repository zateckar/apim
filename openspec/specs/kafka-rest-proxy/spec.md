# kafka-rest-proxy Specification

## Purpose

Define how a Kafka topic is produced to over HTTP: through an ordinary REST API **generated from the
topic's JSON schema**, owned by the topic's application, whose backend is a **shared Kafka proxy**
owned by the portal itself, whose backend in turn is a Confluent REST Proxy (v3).

Both are resources on the ordinary spine — published, configured and promoted through the same
operations as any API, served by the same gateways, subscribed to through the same products. What
this capability adds is who owns each, what the platform derives rather than lets anybody type, and
the one credential only the platform may present.

```
consumer ──(its subscription key)──▶ gateway: the topic's API      validates the record against the schema
                                       │  backendAuth: the portal's key, client certificate: the topic's
                                       ▼
                                     gateway: the shared Kafka proxy  kafkaProduce { clusterId }
                                       │
                                       ▼
                                     Confluent REST Proxy  POST /v3/clusters/{cluster}/topics/{topic}/records
```

The topic's schema, type and certificate are `kafka-workspace`'s; the `kafkaProduce` unit is
`api-policy-controls`'; the simulated Confluent REST Proxy is `integrations-and-mocks`'.

## Requirements

### Requirement: Offer only actions supported by the selected Kafka stage

The platform SHALL offer only actions supported by the selected Kafka stage.

#### Scenario: A reader opens the workspace

- GIVEN a topic or its HTTP proxy
- WHEN a reader opens the workspace
- THEN the proxy heading SHALL use the topic name from the list, with its kind shown by the badge
- AND Outside Kafka stages the reader SHALL be offered a Kafka stage before seeing any editor or callable address
- AND A non-JSON topic SHALL explain the JSON requirement to its owner
- AND An owner with an existing proxy and unusable certificate SHALL be able to select an unexpired certificate of the owning application in this stage and save it on the topic without creating another proxy.

### Requirement: Kafka's stages bound the proxy

The platform SHALL restrict proxy routing to Kafka stages.

#### Scenario: A stage is named for the shared proxy or a topic's API

- GIVEN Kafka's stages (`kafka-workspace`, "Kafka has its own stages") — TEST and PROD
- WHEN the shared proxy or a topic's API is published, promoted or listed
- THEN both SHALL exist only in those stages: each SHALL start in TEST, not the API chain's DEV, and
  be promoted to PROD, and any other stage SHALL be refused with `400` saying Kafka has TEST and PROD
  only
- AND the reason SHALL be that there is no DEV cluster for either to produce to
- AND promotion to PROD SHALL be the ordinary promotion from TEST, which is where the API is

### Requirement: The shared Kafka proxy is the portal's, and only an administrator changes it

The platform SHALL reserve changes to the platform proxy for administrators.

#### Scenario: The platform application exists

- GIVEN any database at schema 16 or later
- WHEN it is read
- THEN an application with id `platform`, named "Integration Portal", SHALL exist
- AND it SHALL have no members: `grantMembership` SHALL refuse it, identity-provider group mapping
  SHALL report a group that would resolve to it as unmapped rather than match or provision it, and
  the application directory (`GET /api/applications`) SHALL NOT list it
- AND the reason SHALL be that, under the one authorization rule, an application nobody belongs to
  is one only an administrator can change — which is exactly who should change what every topic's
  API depends on

#### Scenario: An administrator sets the shared proxy up in an environment

- GIVEN an administrator, a Kafka REST Proxy URL and a cluster id (1–255 letters, digits, dots,
  underscores or hyphens, as `kafkaProduce` validates it)
- WHEN `POST /api/kafka/proxy/shared` is called with an `Idempotency-Key` and an environment
- THEN with no shared proxy yet it SHALL publish one in Kafka's first stage, TEST, and SHALL refuse
  PROD with `409`
- AND in a later environment it SHALL promote the shared proxy there, and in an environment it is
  already in it SHALL reconfigure its backend and `kafkaProduce.clusterId`, keeping its other units
- AND the resource SHALL be a REST API named `kafka-rest-proxy`, version `v1`, owned by `platform`,
  with `platform_role = 'kafka-proxy'`, visibility `unlisted`, domain IT / Operation, a contract of
  one operation `POST /topics/{topic}` accepting any JSON body, and a policy of the default
  subscription key and `kafkaProduce`
- AND it SHALL take the platform's super-user certificate for that stage (`certificateId`), required
  for an `https` address and refused with `400` without one, and stored as the shared proxy's
  backend identity (`clientCertRef`)
- AND it SHALL take the stage's OAuth issuer (`oauthIssuerRef`), one the integrations file
  registers (`400` otherwise), stored as `kafkaProduce.oauth.issuerRef`; empty means the stage's
  topics have mTLS writers only
- AND `GET /api/kafka/proxy` SHALL answer an administrator with each stage's certificate and issuer
  and the issuers the integrations file registers, and SHALL NOT answer anybody else with them
- AND a non-administrator SHALL be refused with `403`

#### Scenario: A proxy published before the current contract takes it on reconfigure

- GIVEN a shared proxy whose stored contract predates a change to the contract the platform generates
  (the batch endpoint, `POST /topics/{topic}/batch`)
- WHEN an administrator reconfigures it in an environment with the same or a changed address
- THEN the stored contract SHALL be replaced by the current one as a new revision of the resource,
  through the normal revision path
- AND a reconfigure over a proxy whose contract is already current SHALL write no revision, so the
  call is idempotent
- AND the reason SHALL be that a topic's API advertises the batch endpoint from the moment it is
  published, while an existing proxy that never took the new contract would leave every topic's
  batch call without a proxy to reach (review 2026-12-11 §K10)

### Requirement: The REST Proxy is reached as the platform's super-user, through its mTLS front

The platform SHALL connect to the REST Proxy as the platform identity over mutual TLS.

#### Scenario: The control plane manages topics and ACLs on a real broker

- GIVEN a stage whose `KAFKA_REST_URL_<ENV>` is `https`
- WHEN the broker runner creates, resizes or deletes a topic, or creates or deletes ACLs, there
- THEN it SHALL present the certificate and key of the shared proxy's `clientCertRef` in that stage,
  trusting the stage's trust anchors, because the REST Proxy has no authentication of its own and
  its front admits only the platform's super-user
- AND that certificate SHALL belong to the `platform` application and be unexpired; otherwise the
  call SHALL fail with `503` saying an administrator picks it for the shared Kafka proxy in that
  stage, and the outbox event SHALL be retried like any broker failure
- AND a plain-HTTP REST Proxy (a lab or the local stack) SHALL be called without one

#### Scenario: The super-user certificate is uploaded in place

- GIVEN an administrator on the shared Kafka proxy's form in a stage
- WHEN the certificate to pick is not there yet, or is being replaced
- THEN the form SHALL offer *Upload a certificate* beside the picker, which asks for a name
  (default `kafka-super-user`), the certificate, optional intermediates and the private key in PEM
- AND the upload SHALL be the ordinary `POST /api/certificates` for the `platform` application in that
  stage — the same checks, the key encrypted on arrival — and the new certificate SHALL be picked
  in the form, which still has to be saved to take effect
- AND the reason SHALL be that the platform is nobody's application to select, so its Certificates
  page is not where an administrator setting up the proxy is
- AND the dialog SHALL say what is missing before it can upload — a name by the certificate store's
  rule and not already the platform's here, a PEM certificate, a PEM private key — and render the
  server's refusal, a key that does not match included

#### Scenario: The shared proxy produces a record

- GIVEN the shared proxy in a stage
- WHEN it produces a record to the REST Proxy
- THEN it SHALL present the same super-user certificate, which its backend identity names, over HTTPS
  only (`A topic's API presents its identity over HTTPS and nowhere else`)

### Requirement: The shared proxy produces only for a topic's writers

The platform SHALL require write access before producing through the shared proxy.

#### Scenario: The writers reach the gateway

- GIVEN the shared proxy's route in a stage's document
- WHEN it is built
- THEN `kafkaProduce.writers` SHALL carry, for every topic of the stage that is not deleted, the
  principals of its `active` WRITE grants — `subjects` the mTLS DNs, `clients` the OAuth client ids —
  and a topic with none SHALL be absent
- AND a grant without a principal SHALL stand for nobody, as it stands for no ACL
- AND the writers SHALL be derived on every build and never stored: a stored document naming
  `writers` SHALL be refused by the unit's validation
- AND any insert, update or delete of a grant SHALL move the configuration epoch and mark the shared
  proxy's route (schema-025), so a grant activated or revoked reaches the gateways on their next poll

#### Scenario: A record reaches the shared proxy

- GIVEN a produce to `POST <shared proxy>/topics/{topic}` with the platform's key
- WHEN it arrives, after the platform's key and an empty body are refused and before its body is read,
  as any authentication unit runs before validation
- THEN a topic absent from `writers` SHALL be refused with `403` naming it, whoever asks
- AND a client certificate whose subject DN equals one of the topic's `subjects` — compared part by
  part, in any order and case — SHALL be admitted; the certificate SHALL be read only where the
  gateway trusts its source (a trusted proxy's verified-certificate headers, or its own TLS
  handshake with a client CA), so on this route it is the topic's certificate the topic's API
  presented
- AND otherwise a bearer token SHALL be checked against the stage's issuer as `auth.jwt` checks one,
  and admitted when its principal claim (`sub`, or `kafkaProduce.oauth.principalClaim`) is one of
  the topic's `clients`
- AND a request with neither, to a topic with OAuth writers and an issuer, SHALL be refused with
  `401` asking for the client's bearer token; every other refusal SHALL be `403` saying what was
  presented and that it holds no active WRITE grant
- AND a refusal SHALL be counted as `bad-credential`, and nothing SHALL reach the REST Proxy
- AND the token SHALL NOT travel past the shared proxy: its subscription key strips `Authorization`
- AND the reason SHALL be that the REST Proxy reaches Kafka as a super user, so this is the one place
  the topic's ACLs can be applied to an HTTP producer

#### Scenario: The platform's own key reaches a stage with the shared proxy

- GIVEN the shared proxy being published or promoted to an environment
- WHEN its operation is queued
- THEN in the same transaction the `platform` application SHALL be given a subscription to the
  shared proxy's product in that environment, `activating` until the fleet has it like any
  own-product subscription
- AND this SHALL NOT go through `createSubscription`, which requires a member of the subscribing
  application

### Requirement: A topic's API is generated from the topic and owned by the topic's owner

The platform SHALL assign the generated API to the topic owner.

#### Scenario: A topic can have an API

- GIVEN a topic
- WHEN whether it can have an API is asked (`topicApiBlockers`)
- THEN it SHALL need to be `ready`, of schema type `json` with a schema, and to name a client
  certificate that is still usable in its environment
- AND each missing condition SHALL be stated as a sentence its owner can act on, in the order they
  would be fixed, and the control plane SHALL refuse with the first

#### Scenario: A topic's owner creates its API

- GIVEN a member of the topic's application, a topic that can have an API, in a Kafka stage (TEST or
  PROD), with the shared proxy published there
- WHEN `POST /api/kafka/topics/:id/proxy` is called with an `Idempotency-Key`
- THEN a REST API SHALL be published, owned by the topic's application, with `kafka_topic` set to
  the topic's name, named `kafka-` and the topic's name folded to `[a-z0-9-]` (cut to 61 characters
  with a short hash of the whole name when it is longer), version `v1`, listed, in the topic's
  domain and sub-domain
- AND its base path SHALL be `/kafka-proxy/<application>/v1/<code>` (`topicApiBasePath`): the
  owning application's name as a slug, and the predecessor portal's `topicUrlCode` — the text after
  the topic's last `-` when it is 4 to 12 letters or digits (a live topic's own hash, which keeps the
  address traceable to it), otherwise a six-digit code (`31`-multiplier string hash modulo
  1 000 000, zero-padded) — so one topic has the same address in both portals and a record is
  posted to `/kafka-proxy/<application>/v1/<code>/topics/<topic>`, under the platform's Kafka proxy
  space rather than the domain's
- AND its definition SHALL be OpenAPI 3.1 titled `(Kafka Proxy) <topic>`, with two operations:
  `POST /topics/<topic>`, operationId `produceKafkaMessage`, summarised "Produce a JSON message to
  <topic>", whose request body is the topic's JSON Schema with `$schema` and `$id` removed and
  `$defs` (or `definitions`) moved to `components.schemas` with every `$ref` into them rewritten —
  because inside an OpenAPI document a `#/…` pointer resolves against the document — and
  `POST /topics/<topic>/batch`, operationId `produceKafkaMessages`, whose body is
  `{ type: "array", minItems: 1, maxItems: 500, items: <that schema> }`
- AND validation SHALL be at its default, blocking, so a record — or any element of a batch — the
  topic would not accept is refused at the first gateway and never reaches Kafka
- AND its backend SHALL be every published address of the shared proxy in that environment, as a
  `failover` pool, and its client certificate the topic's
- AND the API SHALL be published in the topic's own stage — never the API chain's DEV, so DEV never
  holds an API with no topic behind it — PROD's made from the PROD topic with no TEST proxy first,
  as the predecessor portal's proxies are per stage
- AND when the API is already in the stage before, the call SHALL promote it into this one rather
  than make a second API of the same name; with the API already here, or made in a later stage
  first (the chain only carries an API forward), it SHALL be refused with `409`

#### Scenario: The `/kafka-proxy` space is reserved

- GIVEN any publish, configure or promote
- WHEN the API's base path is under `/kafka-proxy`
- THEN it SHALL be accepted only for a topic's API, and refused with `400` for any other API, saying
  the portal publishes topic proxies there
- AND a topic's API SHALL be exempt from the domain prefix an API's base path otherwise starts with
- AND a configure of a topic's API that changes its base path, other than the platform's own
  regeneration, SHALL be refused with `409`, because consumers post to it

#### Scenario: The API is created from the topic's page

- GIVEN the owner on a JSON topic's page (`kafka-workspace`)
- WHEN *Create HTTP Proxy* is chosen
- THEN the *New HTTP Proxy* modal SHALL open on that topic, saying that it creates an HTTP API in
  the stage that produces JSON messages to the topic, so consumers can POST JSON instead of speaking
  the Kafka protocol, and that only JSON topics can be proxied
- AND it SHALL ask for a client certificate — from the application's usable certificates in the
  topic's stage, saved on the topic — only when the topic has none, list whatever else still blocks
  the API, and offer Cancel and *Create HTTP Proxy*
- AND once the API exists in the stage being viewed the same control SHALL read *HTTP Proxy exists*
  and open the proxy's page in that stage, because the topic page is where the certificate is chosen
  and the proxy's page is where its traffic is read; a proxy in TEST only, viewed on PROD, SHALL
  still offer *Create HTTP Proxy* for PROD

### Requirement: The proxy's own page

A topic's HTTP proxy SHALL open on a page of its own, `/<application>/kafka-proxy/<id>[/<tab>]`
(route `kafka-proxy-edit`, under Kafka REST Proxy): the API workspace in its proxy mode, as the
predecessor portal's dedicated proxy page is.

#### Scenario: A proxy is opened

- GIVEN a topic's API
- WHEN its page opens, or any address of it as an API (`/apis/<id>…`), which SHALL be replaced by the
  proxy's own
- THEN its head SHALL show the KAFKA PROXY badge, a *Published* chip, Kafka stage controls and
  Refresh. Unavailable stages SHALL be disabled. A proxy has no version, *New version* or *Promote*
- AND a loaded, published proxy SHALL host the screen's sole environment selector as local Kafka chevrons beside Refresh, with the active stage pressed and unavailable stages explained on hover and focus (D16)
- AND during loading, failure, missing publication or recovery from a non-Kafka stage, the shell selector SHALL remain the only selector
- AND its tabs SHALL be Definition, Overview, Logs, Policies and Subscriptions, opening on Overview;
  an address naming any other panel SHALL land on Overview
- AND a proxy with no release in any configured Kafka stage SHALL show the topic name and offer Kafka Topics as recovery without linking to a potentially absent record
- AND otherwise Overview SHALL name the topic it produces to, linked to the topic's page, and its gateway
  publication, and nothing else: its name and address are the topic's, its backend the shared proxy
- AND the head SHALL omit the URL. On Overview, Gateway publication SHALL show one complete
  `POST <gateway address><base path>/topics/<topic>` per gateway and network, with a copy control
  for the URL alone. A missing address SHALL NOT produce a relative fallback (D17)
- AND Policies' *Add* SHALL offer the predecessor's curated proxy set in this vocabulary —
  `auth.mtls`, `auth.jwt`, `rateLimit`, `ipAllow`, `headers.request`, `cors` — while every unit the
  proxy already carries, or the environment sets for every API, stays on the page as a card; the
  predecessor's seventh, the backend client certificate, is the topic's here (`editor` returns
  `kafka.certificateValid`)
- AND wherever the page names its Overview tab — Save, the save-blocked bar, the unsaved-changes
  prompt — it SHALL say "Overview", the name on the tab, not the API workspace's "Properties"

#### Scenario: A proxy is opened in a stage it is not in

- GIVEN a proxy that exists in TEST and not in PROD
- WHEN its page is opened in PROD
- THEN it SHALL say the proxy is created on the topic one stage at a time, and offer the topic's page
- AND it SHALL NOT offer to open an earlier stage and promote, because a proxy is not promoted and
  Kafka's first stage has nothing before it

#### Scenario: The topic's certificate is gone

- GIVEN a published proxy whose topic's certificate in that stage is missing or no longer usable
- WHEN its page opens
- THEN Overview SHALL be its only panel, under an error saying the proxy needs a valid client
  certificate to produce and cannot reach the shared Kafka proxy without one, linking to the topic,
  where the certificate is chosen
- AND once the certificate is usable again the full set of panels SHALL return with no notice

### Requirement: A batch is one record per element

The platform SHALL produce one record for each batch element.

#### Scenario: A batch is produced

- GIVEN a JSON array of 1 to 500 records, each one the topic accepts
- WHEN it is posted to `…/topics/<topic>/batch` on the topic's API
- THEN the first gateway SHALL validate every element and call the shared proxy's
  `POST /topics/{topic}/batch` the same way as a single record
- AND the shared proxy's gateway SHALL check the writers as for one record, then produce one
  streamed request to `/v3/clusters/<cluster>/topics/<topic>/records`: each element as
  `{"value":{"type":"JSON","data":<element>}}`, one per line, in array order — the REST Proxy's
  streamed produce, because its `records:batch` takes at most ten
- AND it SHALL answer the REST Proxy's one JSON object per line as one JSON array, in record order,
  each element keeping its own `error_code`, so a `200` can carry a record that failed
- AND a body that is not a JSON array of 1 to 500 elements SHALL be refused with `400` before Kafka
  is asked; a REST Proxy answer that is not `200`, or not lines of JSON, SHALL be passed on as sent

#### Scenario: A topic's API reaches the shared proxy

- GIVEN a topic's API
- WHEN any document it is part of is built
- THEN it SHALL carry `backendAuth` `{ type: "api-key", credentialRef: "platform:kafka-proxy",
  in: "header", name: "X-Api-Key" }`, which the configuration build SHALL resolve to the `platform`
  application's primary key to the shared proxy in that environment
- AND it SHALL carry `auth.subscriptionKey` `{ in: "header", name: "X-Api-Key",
  forwardCredentials: true }`, forced like `backendAuth` and never refused as an owner's change to
  the subscription key, so a consumer's bearer token reaches the shared proxy, which decides; the
  consumer's own key does not, because `backendAuth` writes the platform's into the same header
- AND that reference resolving to nothing SHALL be reported like any unresolved reference

#### Scenario: A consumer produces a record

- GIVEN a consumer subscribed to a topic's API and a record that matches the topic's schema
- WHEN it is posted to the topic's API with the consumer's key
- THEN the first gateway SHALL validate it and call the shared proxy with the portal's key, the
  topic's certificate and the consumer's `Authorization`, and the shared proxy's gateway SHALL admit
  it only for one of the topic's writers and produce it as
  `{"value":{"type":"JSON","data":<record>}}` to the Kafka REST Proxy, returning its answer
- AND a record that does not match SHALL be refused with `400` by the first gateway
- AND a consumer's own key SHALL be refused by the shared proxy (`403`), because nobody but the
  platform subscribes to it

### Requirement: What the platform derives, nobody writes

The platform SHALL protect derived configuration from direct edits.

#### Scenario: The platform's key is presented only where the platform put it

- GIVEN any publish, configure or promote, by anybody, administrators included — or any write of a
  global rule or an exception
- WHEN its policy names a `platform:` reference in any `…Ref` field of a unit the platform does not
  manage on that API
- THEN it SHALL be refused with `403` saying only the portal writes one
- AND on a topic's API the managed `auth.subscriptionKey` and `backendAuth` SHALL be the platform's,
  above every global rule and whatever the request sent, rather than refused — a save about a rate
  limit should not fail over a unit the owner never touched

#### Scenario: A topic's API's definition, backend or certificate is edited

- GIVEN a topic's API
- WHEN a configure other than the platform's own regeneration sends a definition, a backend URL or
  pool, or a client certificate
- THEN it SHALL be refused with `409` naming the topic, because each is derived from the topic or
  the shared proxy and an edit here would be undone by the next change there
- AND the workspace SHALL say so where each would be edited: the definition read-only with a notice
  linking Kafka Topics, the backend fields disabled with a notice, and the policy panel saying that
  backend authentication is the portal's

#### Scenario: A schema edit regenerates the topic's API

- GIVEN a topic whose API is published in the topic's environment
- WHEN its owner saves a new schema or a new certificate
- THEN a configure SHALL be queued before the topic row changes — a new definition for a new
  schema, a new client certificate for a new certificate — so a schema the compiler refuses leaves
  both as they were
- AND the response SHALL carry that operation, and the portal SHALL say the API is being
  regenerated
- AND taking the schema, the JSON type or the certificate off while the API exists SHALL be refused
  with `409`

#### Scenario: A topic's API is promoted

- GIVEN a topic's API promoted to an environment, from Kafka REST Proxy or from its workspace
- WHEN the promotion is requested
- THEN its backend and certificate SHALL be that environment's — the shared proxy's addresses there,
  and the certificate of that environment's topic of the same name — and anything the request sent
  for them SHALL be ignored
- AND it SHALL be refused with `409`, naming what is missing, when that environment has no topic of
  that name, the topic belongs to another application, the topic cannot have an API, or the shared
  proxy is not published there

### Requirement: The platform's key never expires out from under a topic

The platform SHALL preserve the lifetime of the platform key while the topic needs it.

#### Scenario: The key-expiry job runs

- GIVEN the `platform` application's subscription to the shared proxy
- WHEN `runKeyExpiry` runs
- THEN it SHALL NOT be marked expired
- AND once its primary key is `SUBSCRIPTION_KEY_WARN_DAYS` old it SHALL be replaced with a fresh
  one, and the rotation audited
- AND the reason SHALL be that nobody holds this key — the gateway is handed its hash and its value
  in the same document — so expiry would only break every topic's API at once, while a rotation
  reaches every gateway in one document with no moment where one half is new and the other old

### Requirement: The Kafka REST Proxy screen

The platform SHALL provide a dedicated Kafka REST Proxy view.

#### Scenario: The screen is opened

- GIVEN the sidebar's Kafka group and a selected environment
- WHEN Kafka REST Proxy opens
- THEN its head SHALL offer Refresh and *New HTTP Proxy*, which opens the modal above over the
  selected application's JSON topics in that environment that have no proxy yet — offering a topic
  to choose — with the shared proxy's absence the reason it is disabled
- AND it SHALL list the selected application's topic proxies, one row per topic family: a KAFKA
  PROXY badge, the topic name linking to the proxy's page and a version and stage picker over Kafka's stages opening the proxy in the chosen one
- AND the generated contract SHALL retain its full title. On narrow screens the picker SHALL wrap below the topic name
- AND *New HTTP Proxy* SHALL offer a topic in any Kafka stage, creating its proxy there, or
  promoting it when the stage before has it
- AND each row the owner may change SHALL carry a delete, behind a typed confirmation of the topic's
  name, targeting the proxy's most-promoted stage: a proxy in one stage SHALL be deleted; one in two
  SHALL be refused there with the reason, because it is one API carried through the stages and a
  stage is not taken back out of the chain one at a time (the predecessor deletes PROD's and keeps
  TEST's, which are separate APIs there)
- AND with no proxies, the empty state SHALL explain the JSON topic prerequisite and link to *Open Kafka Topics* in the selected application
- AND the page head SHALL hold the only *New HTTP Proxy* button, even with eligible topics (D14)
- AND while the shared proxy is not published in that environment, a panel above the list SHALL say
  so — to an administrator with the form for its Kafka REST Proxy URL and cluster id, whose button
  says what it will do: publish it, promote it here, or save; to anybody else as a sentence naming
  a platform administrator. It SHALL be the only statement of it, and the reason *New HTTP Proxy* is
  disabled refers to it
- AND once it is published, the form SHALL stay reachable to an administrator below the list, folded
  away, because it is changed rarely and the list is what the screen is for
- AND anybody but an administrator SHALL NOT be returned the far end
- AND it SHALL say that other applications' topic APIs are in the Catalog, and SHALL NOT offer
  creating a topic
- AND its environment switcher SHALL offer Kafka's stages only, TEST and PROD
- AND arriving with the shell on a stage Kafka does not have, it SHALL say so, with a control to open
  TEST, rather than a form that could only be refused

#### Scenario: A legacy shared resource has no first-stage release

- GIVEN an existing shared proxy without a release in the first configured Kafka stage
- WHEN an administrator opens that stage
- THEN setup SHALL remain blocked and identify the first release to restore
- AND it SHALL NOT suggest promoting from the stage into itself

#### Scenario: Proxies are kept out of the catalog unless asked for

- GIVEN a topic's API
- WHEN `GET /api/catalog` or `/api/catalog/facets` is called without `includeKafkaProxies=true`
- THEN it SHALL NOT be listed or counted
- AND with it, it SHALL be listed with `kafkaProxy: true`; the Catalog screen (the predecessor's
  Discover) SHALL ask, and draw it with the KAFKA PROXY badge and a "Kafka topic" chip naming the
  topic, subscribed to like any API
- AND the listing, new subscription form and individual call targets SHALL retain the KAFKA PROXY badge even though the protocol is REST
- AND an application's own APIs list SHALL leave it out whatever is asked, because it is listed on
  Kafka REST Proxy
- AND the shared proxy SHALL NOT be listed to anybody but an administrator, because it is unlisted
  and nobody else owns it

### Requirement: A topic's API presents its identity over HTTPS and nowhere else

The topic's API is bound to the shared proxy through the gateway's own published address, and it
presents the topic's certificate there. A client identity is presented only over HTTPS
(backend-integration-surface, "A client identity is never written over plain HTTP"), so the platform
SHALL NOT bind a topic's API to a proxy address that is not `https`.

#### Scenario: The shared proxy is published over plain HTTP

- GIVEN a TEST or PROD gateway whose published address is `http`
- WHEN a topic's API is promoted there
- THEN the promotion SHALL be refused, naming the address that must become HTTPS
- AND the shared proxy itself, which carries no identity, MAY still be published over HTTP

#### Scenario: A record's topic is named by Kafka's rule at the gateway

- GIVEN a produce to `…/topics/{topic}`
- WHEN the topic name is one Kafka itself allows (1 to 249 characters of letters, digits, `.`, `_`,
  `-`, and not `.` or `..`)
- THEN the gateway SHALL forward it to the proxy's topic path
- AND a name Kafka does not allow SHALL be refused by the gateway before the proxy is called, with a
  `400`
- AND every topic the platform creates SHALL match the stricter platform pattern, so the gateway
  refuses no topic the platform could have made
