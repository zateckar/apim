# kafka-workspace Specification

## Purpose

Define Kafka topics as published things owned by an application: named by the estate's convention,
sized, carrying a schema of their type, created in TEST and staged to PROD, and consumed through
grants bound to a principal one operation at a time. A stage that names a Kafka REST Proxy has a
real broker, where topics and ACLs are created; any other stage's broker is simulated, and every
response says which. Trying a grant is `kafka-playground`'s; producing to a topic over HTTP is
`kafka-rest-proxy`'s.

## Requirements

### Requirement: Explain schema compatibility at creation

The portal SHALL explain compatibility in consumer terms.

#### Scenario: A publisher selects compatibility

- GIVEN the schema step of topic creation
- WHEN the compatibility field appears
- THEN its hint SHALL distinguish support for older messages and older readers

### Requirement: Compare claimed topics with broker observations

The control plane SHALL periodically inspect a bounded batch of ready topics with confirmed ownership on connected stages.

#### Scenario: An external change or outage occurs

- WHEN the observer reads broker metadata, literal topic ALLOW bindings and the latest value schema
- THEN the owner and administrator integration map SHALL show observation time, partition count, credential usability, grant differences and schema comparison
- AND a failed or incomplete read SHALL be unknown and a simulated stage SHALL be labelled
- AND observations SHALL NOT create, modify, adopt or delete broker resources
- AND changed intent during the read SHALL invalidate that observation

### Requirement: Keep topic navigation and reads independent

The platform SHALL keep topic navigation and reads independent.

#### Scenario: A tab is selected, data refreshes or a read fails

- GIVEN a topic or the topic list
- WHEN a tab is selected, data refreshes or a read fails
- THEN the topic SHALL use the guarded tab address for pointer and keyboard navigation
- AND Back and reload SHALL restore the requested panel when the stage is opened
- AND Published rows SHALL remain available if access fails
- AND Unknown access SHALL NOT appear as zero subscriptions or an empty playground
- AND Subscription counts SHALL name the acting application
- AND Saving a schema SHALL preserve success feedback across the version refresh and retain independent details and properties drafts.

### Requirement: A topic is named by the convention

The platform SHALL enforce the topic naming convention.

#### Scenario: A topic is created in the portal

- GIVEN a member of an application creating a topic
- WHEN it is created
- THEN its name SHALL be built, never typed, as
  `{domain}[_{sub-domain}]_{application}_{display name}_{version}` from the slugs of each part
  (`shared/kafka.ts`, `buildTopicName`) — for example `sales_orders_platform-apis_order-created_v1`
- AND the display name SHALL be 2–80 characters with at least one letter or digit, and the version
  SHALL be `v` and a number, defaulting to `v1`
- AND the reason SHALL be that the name is how every consumer, ACL and consumer group refers to the
  topic for its whole life, and free-typed names were where two applications' topics collided
- AND the built name SHALL still match `^[A-Za-z0-9][A-Za-z0-9._-]{1,100}$`, refused with the
  sentence "shorten the display name" past it

#### Scenario: A topic is created by an API client with its own name

- GIVEN a request carrying an explicit `name`
- WHEN it is validated
- THEN the name SHALL be accepted when it matches the pattern above
- AND its display name SHALL default to the name
- AND a name the broker already holds that this portal did not create SHALL NOT be adopted: the row
  stays `provisioning`, its event retries with the refusal as its error, and the broker's topic and
  its ACLs SHALL be left as they are; the owner ends it by deleting the row, which deletes nothing on
  the broker (review 2026-12-11 §K1)
- AND adopting an existing broker topic is an administrator's decision that the portal does not take;
  it SHALL be refused, not done on a retry — the only topic the portal adopts is one its own earlier
  create sent (`broker_claim`, migration 28)

#### Scenario: A name is taken

- GIVEN a name another application's topic has, in any stage
- WHEN a topic of that name is created
- THEN it SHALL be refused with `409` naming it as another application's
- AND a name deleted in a stage SHALL NOT be reused there: creating or staging it SHALL be refused
  with `409` saying so and suggesting another version, because the table keeps one row per stage
  and name for good

### Requirement: Kafka has its own stages

The platform SHALL use the Kafka stage chain for topics.

#### Scenario: The stages Kafka has are asked for

- GIVEN the promotion chain (`PROMOTION_CHAIN`, `dev,test,prod` by default)
- WHEN anything about Kafka names a stage
- THEN Kafka's stages SHALL be `KAFKA_ENVIRONMENTS`, defaulting to TEST and PROD — the chain's
  stages that have a Kafka cluster — and there SHALL be no DEV topic, grant, connection, shared
  proxy or topic API
- AND the reason SHALL be that there is no DEV cluster: a DEV topic would name something nobody can
  connect to, while an API still starts in DEV
- AND `KAFKA_ENVIRONMENTS`, when set, SHALL name stages of the chain once each in the chain's order,
  refused at boot otherwise, because staging walks it and a list out of order would stage a topic
  out of PROD; unset on a chain with neither TEST nor PROD it SHALL be the whole chain
- AND `/api/meta` SHALL carry them as `kafkaChain`, and every Kafka screen — the topics, a topic,
  the REST proxy list and a proxy's own page — SHALL draw its stages from it rather than from the
  chain, decided by one predicate over the route table (`onKafkaStages`) so a new Kafka screen
  cannot be left offering DEV
- AND a topic row in a stage outside them — written before Kafka had its own stages — SHALL NOT be
  listed, and SHALL NOT be staged

### Requirement: A topic starts in TEST and is staged to PROD

The platform SHALL stage topics from TEST to PROD.

#### Scenario: A topic is created elsewhere than Kafka's first stage

- GIVEN a create request naming an environment other than Kafka's first stage
- WHEN it is submitted
- THEN a stage Kafka does not have SHALL be refused with `400` saying Kafka has TEST and PROD only,
  and PROD with `400` saying a topic is created in TEST and staged onward from its page
- AND an absent environment SHALL mean TEST

#### Scenario: A topic is staged

- GIVEN a ready topic in one stage, and its owner
- WHEN `POST /api/kafka/topics/:id/stage` is called
- THEN a row SHALL be written in Kafka's next stage with the same name, display name,
  domain, partitions, replication, retention, retention size, min.insync.replicas, compatibility,
  schema, description and wiki link, in `provisioning`, created there by the broker integration like
  any topic
- AND it SHALL be checked against the size budget and the next stage's own free space first, a topic
  from before the rule being given the largest cap its shape allows
- AND its schema SHALL start as that stage's version 1
- AND the certificate SHALL NOT be carried, because a certificate belongs to one stage, and grants
  SHALL NOT be carried, because each stage's access is asked for and approved on its own
- AND staging SHALL be refused with `409` for a topic that is not ready, at the last stage, or
  already in the next stage, and with `403` for anybody but the owner or an administrator
- AND the stage and the audit SHALL be recorded as `kafka.stage`
- AND a topic already in the next stage SHALL be told to open it to stage it further only when there is a
  stage after that one

### Requirement: A topic is sized

The platform SHALL record capacity settings for each topic.

#### Scenario: A topic is sized at creation

- GIVEN a topic being created
- WHEN its size is chosen
- THEN it SHALL be one of S (8 partitions, 2 replicas, 1 day), M (16, 2, 3 days) or L (32, 2, 5
  days), defaulting to S, or custom numbers with a retention size
- AND partitions SHALL be 1–60, replication 1–3, retention 1–7 days or the broker's default, and
  min.insync.replicas the broker's default or 1 to max(1, replication − 1), so one replica can be
  down and writes still succeed
- AND the topic SHALL be held to the size budget and the cluster's free space (Requirement: Topic
  size limits and cluster capacity gate)

#### Scenario: A topic's size is changed

- GIVEN a topic's owner
- WHEN its properties are saved
- THEN partitions SHALL only increase, because a broker cannot take a partition away
- AND replication SHALL be refused as fixed at creation, because changing it is a reassignment, not a
  setting
- AND retention and min.insync.replicas MAY change within their limits, or return to the broker's
  default; the retention size MAY change within the budget
- AND more partitions with an unchanged retention size SHALL shrink the cap to what the new count
  allows, and a topic from before the rule SHALL be given the largest cap the first time it is resized
- AND a change to partitions, retention, retention size or min.insync.replicas SHALL queue a `topic.configure`
  event in the same transaction as the write, so a real broker is told about every change that was
  saved and about none that was not

#### Scenario: Two edits of one topic overlap

- GIVEN a topic being configured
- WHEN a second configuration of the same topic arrives before the first is written
- THEN the second SHALL wait for the first, and SHALL be checked and written against the topic as the
  first left it — so partitions checked against 3 cannot write 4 over a 6, and two schema edits
  SHALL be two versions rather than one number published twice
- AND the reason SHALL be that a configuration writes every column back, and between reading the
  topic and writing it there is the configure of its API, which cannot be dropped: refusing the
  second edit at the write would leave its API configure queued with the topic unchanged
  (`formal/Formal/StaleWrite.lean`)

#### Scenario: A topic is resized while its schema waits for the registry

- GIVEN a topic that exists on the broker and is still being provisioned
- WHEN its size is changed
- THEN the broker's topic SHALL be changed as well

### Requirement: Topic size limits and cluster capacity gate

The platform SHALL check topic size and cluster capacity.

A topic's disk use is bounded the way the predecessor portal bounds it, as agreed with the Kafka
infra group; a bigger topic is an exception the infra group makes on the cluster, never the portal.

#### Scenario: The size budget

- GIVEN a topic of P partitions and replication R
- WHEN its retention size (`retention.bytes`, per partition) is chosen
- THEN it SHALL be at least 16 MiB and at most min(250 MiB, 16 000 MiB / (P × R)), defaulting to that
  limit — a preset never above 250 MiB
- AND `segment.bytes` SHALL be half of it, because Kafka deletes only closed segments
- AND a shape outside the budget, or a min.insync.replicas above max(1, R − 1), SHALL be refused
  with `400` and `code: "kafka-limit"`, the message naming the limit in MiB rounded down to 0.1, so
  the figure shown typed back in is accepted, and naming Kafka Advanced Support SKODA for a bigger
  topic
- AND the broker SHALL be given both settings on create, and on a change the shrinking one first,
  so between the two writes a segment is never more than half its cap

#### Scenario: The cluster's free space

- GIVEN a create, a stage, or a change that adds bytes — footprint (cap + segment) × P × R, the
  growth for a change — in a stage whose broker is real
- WHEN the request is checked
- THEN each broker the REST Proxy lists SHALL be mapped to the host it reports metrics as — the
  `host.name` of the last thirty minutes' documents carrying its address as `kafka.broker.address`
  (the `kafka.partition` metrics), the port ignored — in ELK (index `KAFKA_CAPACITY_INDEX`, default
  `metrics-*`)
- AND the free space SHALL be the newest `system.filesystem` reading of that host's filesystem holding
  each of the broker's log directories — `log.dirs` (or `log.dir` where that is what the broker has),
  each the longest mount point that holds it — summed over the brokers; a reading without `available`
  SHALL count `total − used.bytes`
- AND a broker whose log directories cannot be read — neither `log.dirs` nor `log.dir` has a value —
  SHALL make the reading unavailable; no directory SHALL be assumed (in particular not `/`), because
  that would measure a disk the broker may not write to (review 2026-12-11 §K9)
- AND a change needing more than that SHALL be refused with `400` and `code: "kafka-capacity"`
- AND while the free space cannot be read — the logs provider is not ELK, the whole check takes longer
  than five seconds (one deadline, shared by every broker and every query in it, not five per call),
  a broker's log directories cannot be read, a broker has no metrics host or two brokers share one, a
  broker has no reading, one with neither available nor used space, or one older than thirty minutes —
  only size S SHALL be allowed: at most 8 partitions and replication 2
- AND an available reading SHALL be kept five minutes per stage and an unavailable one not at all
- AND a simulated stage has no disks: only the budget SHALL apply there
- AND the caller's authority SHALL be judged again once the gate has answered, before the row is
  written: a membership lost while the request waited on the gate SHALL refuse the create, stage or
  edit it was making, with nothing written (review 2026-12-11 §K3)

#### Scenario: The wizard and the topic's page say it first

- GIVEN `GET /api/kafka/limits?environment=` — the limits, the presets, the rules, and the stage's
  free space or `null` with the reason
- WHEN the create wizard or a topic's Properties is shown
- THEN a retention size in MiB SHALL be offered beside the other numbers, with the limit for the
  shape, the segment size and the footprint on disk
- AND while the free space cannot be read M and L SHALL be disabled with the reason, and a warning
  SHALL say only size S can be created

### Requirement: A topic carries a schema of its type

The platform SHALL require a schema matching the topic type.

#### Scenario: A schema is set

- GIVEN a topic being created or changed by its owner
- WHEN its schema is set
- THEN the type SHALL be one of `json`, `avro` or `protobuf`
- AND the definition SHALL be text of that type, at most 256 KiB, checked by `schemaCheck` in
  `shared/kafka.ts`: JSON against the gateway's own schema compiler (the one `kafka-rest-proxy`'s
  generated API is compiled with), Avro for the shape a registry would refuse, Protobuf for balanced
  braces and at least one message, enum or service — a missing `syntax` line warned about, not
  refused
- AND a JSON definition SHALL be stored as JSON and an Avro or Protobuf one as the text written
- AND a new type with no new definition SHALL clear the old definition, because it was another
  language's
- AND the compatibility SHALL be one of `BACKWARD`, `FORWARD`, `FULL`, `NONE`, or empty for the
  registry's default
- AND the API SHALL still accept a topic with no schema, while the portal's wizard SHALL require one

#### Scenario: A schema changes

- GIVEN a topic's definition or type changes
- WHEN it is saved
- THEN its schema version SHALL be the next number, the way a registry numbers a subject's versions,
  and the response SHALL say which
- AND saving the same definition again SHALL NOT be a new version
- AND the subject SHALL be `<name>-value`, which the schema card SHALL name under its Save
- AND the schema itself SHALL NOT be written to the audit detail, only the version it became

#### Scenario: A schema edit on a topic with an HTTP API

- GIVEN a topic whose API (`kafka-rest-proxy`) is published in its stage
- WHEN its schema or certificate changes
- THEN the API SHALL be regenerated as described in `kafka-rest-proxy`
- AND a change to a non-JSON type, or taking the schema or certificate off, SHALL be refused with
  `409` while the API exists

### Requirement: A topic's schema is registered where the stage has a registry

The platform SHALL register schemas in stages with a configured registry.

A stage with a real broker may name a Confluent schema registry; there a topic's schema is the
registry's subject, not only a column, and the registry enforces its compatibility level the way the
predecessor portal relies on it to.

#### Scenario: A stage names a schema registry

- GIVEN `KAFKA_SCHEMA_REGISTRY_URL_<ENV>` set to an http(s) address for a stage whose
  `KAFKA_REST_URL_<ENV>` is also set — set without it, the control plane SHALL refuse to start
- WHEN that stage's topic events are delivered (`control-plane/src/kafka-broker.ts`)
- THEN the subject SHALL be `<name>-value`, reached with the same trust and super-user certificate as
  the stage's REST Proxy
- AND `topic.create` SHALL, after the topic exists and before the row is written `ready`, set the
  subject's compatibility — `PUT /config/<subject>`, or `DELETE /config/<subject>` for the registry's
  default — and then register the definition, `POST /subjects/<subject>/versions` with `schema` and
  `schemaType` (`JSON`, `AVRO` or `PROTOBUF`), the level first because the registry checks a version
  against the subject's current level
- AND the event's result SHALL name the subject and the registry's latest version
  (`GET /subjects/<subject>/versions/latest`)
- AND a change of a topic's definition, type or compatibility SHALL queue a `topic.configure`, which
  SHALL set the level and register the definition the same way; a cleared definition SHALL leave the
  subject as it is, because the registry keeps what it had
- AND `topic.delete` SHALL delete the subject after the topic, a subject never registered being success
- AND a topic with no schema SHALL register nothing
- AND a registry that refuses or does not answer SHALL leave the event `retrying` with its answer, a
  `409` said as an incompatible version with the way out — choose `NONE`, or make the change
  compatible

#### Scenario: An incompatible definition is saved

- GIVEN a topic in a stage with a registry, whose compatibility level the edit does not change
- WHEN its owner saves a new definition
- THEN the registry SHALL be asked first —
  `POST /compatibility/subjects/<subject>/versions/latest?verbose=true` — and a definite
  `is_compatible: false` SHALL refuse the edit with `409`, naming the level, the way out and the
  registry's reasons, before the row changes
- AND a subject with no version yet, or a registry that cannot be asked, SHALL NOT refuse it: the
  outbox carries the decision and says why it is retrying
- AND an edit that also changes the level SHALL NOT be pre-checked, because the registry's answer
  would be about the old level

#### Scenario: A stage without a registry

- GIVEN a simulated stage, or a real one with no `KAFKA_SCHEMA_REGISTRY_URL_<ENV>`
- WHEN a topic's schema is set or changed
- THEN the schema SHALL be kept on the topic only, and a change of schema or compatibility alone SHALL
  queue no event

### Requirement: A topic's classification is fixed

The platform SHALL keep topic classification immutable.

#### Scenario: A topic is classified

- GIVEN a topic being created
- WHEN it is saved
- THEN a domain SHALL be **required**, validated against the same taxonomy an API is, with an
  optional sub-domain
- AND topics SHALL be counted in the catalogue's domain facets in the same taxonomy as APIs

#### Scenario: A topic is reclassified

- GIVEN an existing topic
- WHEN a change to its domain or sub-domain is submitted
- THEN it SHALL be refused with `400`, because the name carries the domain, and a moved topic would
  keep a name that says the wrong thing on every consumer's configuration

### Requirement: The topic list shows each topic's versions and stages

The platform SHALL list versions and stages alongside each topic.

#### Scenario: The Kafka Topics section is opened

- GIVEN a selected application
- WHEN `/:application/kafka` renders
- THEN it SHALL list one row per topic family and owner — every version of one topic — with its
  schema badge (JSON, AVRO, PROTO or NO SCHEMA), display name, name, and "N partitions · N replicas
  · N consumers", where consumers are the applications holding a live READ
- AND each row SHALL carry the version picker and one chevron per Kafka stage — TEST and PROD — each enabled
  when the chosen version is in that stage and opening the topic there
- AND the list SHALL NOT be scoped by the shell's environment switcher, because each row says which
  stages it is in
- AND a toggle SHALL show either the topics the application publishes or the ones it holds a live
  grant on without owning, each with its count, and a search SHALL narrow either by title, name,
  owner or domain
- AND a subscribed row SHALL say whose it is, offer only the versions the application holds a live
  grant on, and offer *Test in Playground*; an owned row SHALL offer deleting the version in the
  stage it opens on
- AND the page head SHALL offer Refresh, *Subscribe to Topic* and *Create Topic*
- AND a topic's state SHALL be shown only when it is not `ready`

#### Scenario: An administrator sees the broker's other topics

- GIVEN a stage with a real broker, holding topics no row of the portal's stands for
- WHEN an administrator opens the Kafka Topics section
- THEN those topics SHALL be listed below the application's, with their stage, partitions and
  replicas and Kafka's own marked, whichever application is selected
- AND the list SHALL offer no way to change, delete or take over any of them
- AND a topic whose creation was refused because the name was taken SHALL be listed, and one whose
  deletion the broker has not confirmed SHALL NOT, because it is still the portal's
- AND a stage whose broker does not answer SHALL say so instead of looking empty
- AND `GET /api/kafka/unowned` SHALL answer `403` to anybody else, because such a topic belongs to no
  application, and the section SHALL NOT be drawn for them (owner decision 2026-12-23)

#### Scenario: The list cannot be read

- GIVEN the topics or the grants cannot be read
- WHEN the list renders
- THEN the failure SHALL be shown, and SHALL NOT appear as an empty list

### Requirement: A topic is created by a wizard

The platform SHALL guide topic creation through a wizard.

#### Scenario: The wizard is opened

- WHEN the creation page names its task
- THEN the first panel SHALL identify the initial environment without repeating the page title

#### Scenario: Complete the topic wizard

- GIVEN a member of an application
- WHEN `/:application/kafka/new` opens
- THEN it SHALL walk three steps — Schema, Topic, Review — each reachable only when the ones before
  it are answered, with what is still needed said in a sentence
- AND the Schema step SHALL offer the type, the compatibility, uploading a file, pasting into an
  editor, a chip saying whether the text is valid, and a blank template of the chosen type
- AND the Topic step SHALL offer the display name, the version, the domain and sub-domain, the
  resulting name as it will be built, the size, a Markdown description and a wiki link
- AND a name that already exists, or was deleted, SHALL be refused on the Topic step rather than by
  the server
- AND the Review step SHALL state everything that will be created and that it is created in TEST
- AND leaving a started wizard SHALL ask first, and creating SHALL open the new topic

### Requirement: A topic is one page, per stage

The platform SHALL present one topic workspace per stage.

#### Scenario: A topic is opened

- GIVEN a topic name
- WHEN `/:application/kafka/:topic` opens
- THEN it SHALL show the row of the stage the shell's switcher names, the switcher offering Kafka's
  stages only — TEST and PROD, not DEV — and enabling only the ones the topic is in
- AND arriving with the shell on a stage Kafka does not have SHALL say so, with a control to open the
  topic where it is
- AND the head SHALL identify the owner when different from the selected application, even for a member of both, and show the badge, domain and state, the name with a copy control, the
  version with the family's other versions to switch to, the wiki link, and — for the owner — the
  HTTP proxy and *Stage to <next>*, disabled with its reason when staging is not possible
- AND a stage the topic is not in SHALL say where it is, with a control to open it there
- AND anybody who is not a member of the owning application SHALL see everything read-only, with a
  sentence naming the owner
- AND the page SHALL load what it shows and no more (review 2026-12-11 §K12): the topic's rows in each
  stage by name (`GET /api/kafka/topics?name=`, in full), its grants by the topic's id for any reader
  (`GET /api/kafka/access?topicId=`, selected in the database), and the versions the head offers from
  the light list (`GET /api/kafka/topics?summary=1`, which carries no schema and no API) — so a reader
  of another application's topic sees all of its subscriptions, and opening one topic does not load
  the estate's schemas or its whole access list

#### Scenario: The Schema & Properties tab

- GIVEN a topic page
- WHEN its first tab renders
- THEN it SHALL show the schema (type, compatibility, definition, validity, version), the properties
  (partitions, replication, retention, min.insync.replicas) and the details (Markdown description,
  wiki link), each with its own Save for the owner
- AND an unsaved edit SHALL be guarded against navigation

### Requirement: Access is granted to a principal, one operation at a time

The platform SHALL grant each operation separately to a principal.

#### Scenario: An application asks for access

- GIVEN a ready topic in a stage and a consuming application
- WHEN `POST /api/kafka/topics/:id/subscribe` is called
- THEN it SHALL name an authentication — `mtls` or `oauth` — and a principal: a certificate's DN
  that includes its CN, or an OAuth client id
- AND it SHALL name one or more operations of `read`, `write`, `describe` and `delete`, and a
  purpose of 3 to 500 characters
- AND one grant row SHALL be written per operation, sharing one request id, and a READ SHALL get a
  consumer group of its own, `<topic>-cg-<8 random hex>` — the estate's convention, random so two
  grants are two groups even for one application
- AND the rows SHALL be `activating` for the owner's own request and `pending` otherwise, with one
  approval raised with the owner for the whole request
- AND the reason SHALL be that a broker binds an ACL to a principal and grants READ and WRITE
  separately, so one row per application said nothing a broker would enforce
- AND a principal SHALL be written as the broker sees it: an mTLS DN in RFC 2253 form, the order
  `openssl x509 -noout -subject -nameopt RFC2253` prints, because the broker's default principal
  mapping compares the DN as a string

#### Scenario: Access is asked for in the portal

- GIVEN a topic page, or the list's *Subscribe to Topic*
- WHEN the *Subscribe To Topic* modal opens
- THEN it SHALL say whether the access is the application's own — granted at once — or another
  application's, which the owner approves
- AND it SHALL show the topic (display name, version, built name, owner) and the stage read-only,
  offering a stage only when none was chosen and Kafka has several
- AND it SHALL ask how the application authenticates — *mTLS (client certificate)* or *OAuth
  (client credentials)* — and take a certificate DN, offering the application's certificates'
  subjects and the `openssl` command that prints one in RFC 2253 form, or an OAuth client id
- AND it SHALL offer the access as four tiles: Read and Write chosen by the reader, Describe and
  Delete marked AUTO and locked — Describe added with Read or Write, Delete with Write — because a
  consumer that cannot describe its topic cannot find its partitions, and the estate's convention
  pairs the producer's Write with Delete
- AND a purpose SHALL be asked for only from another application; the owner's request SHALL send one
  naming it as the application's own access, because nobody reads it
- AND the server SHALL still accept any set of operations, because an API client asks for what it
  needs

#### Scenario: Access is requested twice

- GIVEN a live grant (`pending`, `activating`, `active` or `revoking`) for the same topic,
  application, principal and operation
- WHEN it is asked for again
- THEN it SHALL be refused with `409` naming the operations already requested or granted

#### Scenario: A request is decided

- GIVEN a pending request
- WHEN its owner approves or rejects it
- THEN every pending row of the request SHALL be decided together, and each approved row granted by
  the broker integration
- AND Approvals SHALL show the principal, its authentication and every operation being decided

#### Scenario: Access is taken away

- GIVEN a grant
- WHEN `DELETE /api/kafka/access/:id` is called by either side
- THEN a pending request SHALL be cancelled whole, every operation asked for with it
- AND a granted operation that is not a companion SHALL be revoked on its own, so a consumer can drop
  WRITE and keep READ, or drop a DELETE asked for alone (review 2026-12-11 §K2)
- AND in the portal it SHALL sit behind the typed confirmation, and a request pending on the owner's
  topic SHALL link to Approvals instead

#### Scenario: Read and Write bring their companions

- GIVEN `POST` of a Kafka access request naming READ or WRITE, from the wizard or any other client
- WHEN its operations are read
- THEN the server SHALL add DESCRIBE with READ or WRITE, and DELETE with WRITE, unless the request
  already names them or the principal already holds them live
- AND the reason SHALL be that a consumer's metadata request needs DESCRIBE on the topic, and a
  client of the API that sent READ alone used to get a grant the broker could not serve — the
  predecessor added them on the server for the same reason

#### Scenario: Companions follow their parent

- GIVEN a principal's DESCRIBE and DELETE grants on a topic that came with its READ or WRITE — a
  companion is a DESCRIBE written with a READ or WRITE in its request, or a DELETE written with a WRITE
  in its request, whether the server added it or the client named it
- WHEN the principal's last live (`pending`, `activating` or `active`) READ or WRITE of that
  application on the topic is revoked
- THEN its DESCRIBE SHALL be revoked in the same transaction; and with its last WRITE, its DELETE
- AND a companion SHALL NOT be revoked on its own: `DELETE /api/kafka/access/:id` on an active
  DESCRIBE or DELETE that is a companion SHALL answer `409` naming the parent to revoke instead
- AND the reason SHALL be the predecessor's: DESCRIBE alone is access nobody asked for, and left
  behind it would outlive every grant it came with

#### Scenario: A DESCRIBE or DELETE asked for on its own

- GIVEN a request naming DELETE, or DESCRIBE, with no READ or WRITE that it comes with
- WHEN it is granted
- THEN that grant SHALL be an ordinary grant, not a companion: it SHALL be listed with its own state
  and revoked on its own by `DELETE /api/kafka/access/:id`, which SHALL answer `200`
- AND it SHALL NOT be revoked when the principal's READ or WRITE is revoked, because nothing it came
  with has gone
- AND while it is granted it SHALL block the topic's deletion, as any grant does, until it is revoked
  (review 2026-12-11 §K2: a standalone DELETE was once neither revocable nor released)
- AND the flag SHALL be recorded with the grant when it is written, and rows written before the flag
  were given it by the same rule, applied to the request they were asked for in (migration 28)

#### Scenario: A grant written before principals existed

- GIVEN a grant row from before this version
- WHEN it is shown
- THEN it SHALL be a principal-less READ, said as "granted before principals" rather than given an
  invented principal

### Requirement: The Subscriptions tab shows who may do what

The platform SHALL list principal permissions under Subscriptions.

#### Scenario: The Subscriptions tab

- GIVEN a topic page
- WHEN the Subscriptions tab renders
- THEN it SHALL head with how many grants the selected application holds here and a *New
  subscription* control
- AND it SHALL list them in three sections: Read (principal, consumer group with a copy control,
  authentication, state), Write (principal, authentication, state), and Delete / Describe — one
  row per principal with its companion permissions and no state or action of its own, because a
  companion goes with its parent — and, beside them, each DESCRIBE or DELETE asked for on its own as
  a grant with its state and its revoke action (review 2026-12-11 §K2), the State column being drawn
  only when such a grant is listed; the section says, when empty,
  that companions come with Read and Write and go with the last of them
- AND an *Other apps' subscriptions* section SHALL list every other application's grants on the
  topic in the same three sections with an Application column, to anybody — one topic's grants are
  everybody's to read (`GET /api/kafka/access?topicId=`); the estate-wide list stays the caller's own
- AND the topic's owner SHALL be able to revoke those grants, or open Approvals for a pending one,
  because a topic cannot be deleted while anybody holds it; to anybody else the section SHALL say it
  is read-only and offer no action

#### Scenario: The connection is shown

- GIVEN a topic page's Subscriptions tab
- WHEN `GET /api/kafka/connection?environment=` answers
- THEN it SHALL show the stage's public bootstrap host on the mTLS port and on the OAuth port, from
  `KAFKA_BOOTSTRAP_<ENV>`, `KAFKA_MTLS_PORT` (9400) and `KAFKA_OAUTH_PORT` (9800)
- AND a stage with no host SHALL say "not configured" rather than show an address that would not answer,
  naming the variable that sets it to an administrator and telling anybody else to ask one

### Requirement: Delete a topic only when nothing is consuming it or producing through it

The platform SHALL delete a topic only when nothing is consuming it or producing through it.

#### Scenario: A topic with live access is deleted

- GIVEN a topic with any grant in `pending`, `activating`, `active` or `revoking`
- WHEN deletion is attempted
- THEN it SHALL be refused with `409` saying to revoke or cancel the topic's subscriptions first

#### Scenario: A topic is deleted while access to it is being requested

- GIVEN a request for access to a topic whose body is still arriving
- WHEN the topic is deleted before it is in — finding no grant to refuse on, because this one does
  not exist yet
- THEN the request SHALL be refused with `409` saying the topic is not ready, and no grant SHALL be
  written
- AND the topic SHALL be read after the body, with nothing awaited between that read and the insert
  (`formal/Formal/Revocation.lean`)

#### Scenario: A topic with an HTTP API is deleted

- GIVEN a topic whose API (`kafka-rest-proxy`) is published in the topic's stage
- WHEN deletion is attempted
- THEN it SHALL be refused with `409` saying to retire the API first

#### Scenario: A topic is deleted

- GIVEN a topic nothing is consuming, in one stage
- WHEN it is deleted
- THEN that stage's row SHALL be marked deleted rather than removed, and the deletion SHALL be audited
- AND a `topic.delete` event SHALL be queued in the same transaction, so a real broker drops the
  topic and the ACLs left on it — the portal's own topic only; a name the broker held before the
  portal's create is not the portal's to drop (see "The broker is real where a stage names one")
- AND on a real broker the topic SHALL be listed as `deleting`, not `deleted`, until that event is
  delivered, so the portal never says a topic is gone while the broker may still hold it
- AND deleting it again SHALL change nothing and queue no second event, because by then the name may
  belong to somebody else
- AND the control SHALL sit behind the typed confirmation and name the stage

### Requirement: The broker is real where a stage names one

The platform SHALL use the configured broker for each connected stage.

#### Scenario: A stage names a Kafka REST Proxy

- GIVEN `KAFKA_REST_URL_<ENV>` set to an http(s) address for a Kafka stage, and optionally
  `KAFKA_CLUSTER_ID_<ENV>` (discovered from the proxy's `/v3/clusters` when unset)
- WHEN that stage's Kafka events are delivered
- THEN they SHALL be delivered to the broker through the Confluent REST Proxy's v3 API by
  `control-plane/src/kafka-broker.ts`, and the simulated integration SHALL leave them alone
- AND `topic.create` SHALL complete broker discovery and verify the name is absent before recording
  a new attempt. A failed lookup SHALL NOT authorize adoption. Legacy unverified claims (1) SHALL
  undergo the same checks as unsent rows (0). Immediately before POST the worker SHALL record
  `sent` (4) only if the row is still provisioning. A definite rejection SHALL clear the attempt.
  An ambiguous outcome retains it for retry, assuming no other creator takes the name in that interval.
- AND it SHALL create the topic with its partitions, its replication — capped at the broker's broker
  count, the asked figure kept in the event's result — and its retention, retention size, segment size
  and min.insync.replicas
- AND a topic that already exists on the broker SHALL be configured instead ONLY when `broker_claim`
  was `sent` before this attempt, that is when this topic's own earlier create was sent — a create whose
  answer was lost is finished that way (review 2026-12-11 §K1)
- AND a topic that already exists when no earlier create of this topic was sent SHALL NOT be adopted:
  the row's `broker_claim` SHALL become `refused` (3), the event SHALL retry with the refusal as its
  error, and every later attempt SHALL fail with that refusal without calling the broker
- AND a refused row SHALL leave the broker alone, and SHALL stay `provisioning` until its owner deletes
  it (`topic.delete` then does nothing on the broker)
- AND a confirmed create SHALL persist ownership (2) before registry work, even if the owner has
  deleted the row. A deleted row SHALL trigger the durable delete event immediately. Failed cleanup
  SHALL retry through that event, including the registry subject and ACLs.
- AND `topic.create` SHALL register its schema where the stage has a registry ("A topic's schema is
  registered where the stage has a registry"); then write `UPDATE kafka_topic SET state='ready' WHERE id=? AND state='provisioning' AND broker_claim=2`
  (`formal/Formal/KafkaClaim.lean`: a ready topic is one this portal created)
- AND `topic.configure` SHALL set the retention size before it raises partitions (never lowering
  them), and set or delete retention and min.insync.replicas
- AND `topic.delete` SHALL delete the topic, a topic already gone being success, and then every ACL
  left on it and on its grants' consumer groups, and the subject in the registry, ONLY when the row's
  `broker_claim` is `ours` — Kafka keeps a deleted topic's ACLs, and the next topic of that name would
  inherit them. A row whose claim is `none` or `refused` SHALL leave the broker's topic, its
  ACLs and its subject untouched, because that name may be someone else's (review 2026-12-11 §K1)
- AND a deleted row whose claim is still `sent` SHALL be settled by asking the broker (owner decision
  2026-12-23): a topic carrying the size settings every portal create sends — `retention.bytes` above
  zero and `segment.bytes` half of it — SHALL be claimed as `ours` and deleted; a topic without them
  SHALL be left alone with the reason in the event's result; and with no topic there the event SHALL
  retry for 60 seconds, because the lost create may still arrive, and then finish
- AND after a successful broker deletion or confirmed absence the worker SHALL record that result
  on the delete event before registry or ACL work. Retrying cleanup SHALL NOT issue another topic
  delete. A completed subject deletion SHALL likewise be remembered before ACL cleanup.
- AND if the broker name has been reused before a cleanup retry, the worker SHALL leave the new
  topic, subject and grants alone and record the skipped cleanup in the event result
- AND `access.grant` SHALL create, per grant, `User:<principal>` ALLOW on the topic for its operation,
  for a READ also READ on its consumer group, and DESCRIBE on the cluster (`kafka-cluster`) — which
  SHALL never be revoked, because it is read-only metadata shared by every grant the principal holds
  on every topic, and the topic ACLs stay the gate; then write
  `UPDATE kafka_access SET state='active' WHERE id=? AND state='activating'`
- AND `access.revoke` SHALL delete the grant's bindings, except one another `activating` or
  `active` grant on the topic still needs; then write
  `UPDATE kafka_access SET state='revoked' WHERE id=? AND state='revoking'`
- AND a grant written before principals SHALL get no binding, because there is nobody to bind it to
- AND every handler SHALL re-read its row first and do nothing when it is no longer in the state the
  event was queued for, so an event retried after its row moved on cannot undo the later decision
- AND a broker that refuses or does not answer SHALL leave the event `retrying` with its error, on the
  outbox's back-off

#### Scenario: Two events of one grant cross

- GIVEN a grant whose `access.grant` is waiting on the broker
- WHEN its owner revokes it
- THEN the revoke SHALL NOT start until the grant's handler has written its row, because the broker
  runner delivers one event at a time and one pass at a time per control plane
- AND once nothing is queued, the broker SHALL hold a grant's binding exactly when its row is
  `active` (`formal/Formal/KafkaAcl.lean`)

#### Scenario: The broker identity and the principals

- GIVEN a real broker
- WHEN anything reaches it
- THEN the control plane SHALL reach it only through the REST Proxy, which authenticates to the broker
  as a super user; consumers and producers SHALL connect to the broker directly, on the mTLS or
  OAuth listener, where the ACLs above are enforced with `allow.everyone.if.no.acl.found=false`

### Requirement: Say whether Kafka is simulated

The platform SHALL say whether Kafka is simulated.

#### Scenario: Any Kafka response is returned

- GIVEN any Kafka endpoint
- WHEN it answers
- THEN the response SHALL carry `simulated` — `false` for a stage with a real broker, `true`
  otherwise, and for a list across stages `true` unless every Kafka stage is real
- AND each topic row SHALL carry its own stage's `simulated`
- AND the shell SHALL say, on every screen, that the external systems are simulated while any of them
  is

#### Scenario: A Kafka action is audited

- GIVEN a topic created, changed, staged or deleted, or a grant requested or revoked
- WHEN it is audited
- THEN the audit detail SHALL record whether it was simulated in that stage
- AND the reason SHALL be that an audit trail that cannot distinguish a simulated action from a real
  one is an audit trail nobody can use afterwards
