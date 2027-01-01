# kafka-playground Specification

## Purpose

Define the Kafka playground: one read or one write against a topic, from inside the portal, as one
of the application's own grants on it and with the credential the broker would check for that
grant. In a stage with a real broker (`kafka-workspace`, "The broker is real where a stage names
one") the control plane speaks the Kafka protocol to it itself, as that grant's principal; elsewhere
the broker is simulated. Every response says which.

## Requirements

### Requirement: Give each read one message limit

The platform SHALL give each read one message limit.

#### Scenario: The reader switches between Latest and another position

- GIVEN a grant that permits reads
- WHEN the reader selects Latest
- THEN How many SHALL set both the latest count and the maximum returned, initially 20
- AND the other positions SHALL show Max messages instead and retain their independent limit
- AND either limit SHALL be a whole number from one through the playground maximum

### Requirement: Distinguish failures from a policy decision

The platform SHALL distinguish failures from a policy decision.

#### Scenario: The result or its history entry renders

- GIVEN a failed request including a timeout or broker error
- WHEN the result or its history entry renders
- THEN the status SHALL say Failed and preserve the available error summary.

### Requirement: The playground is a tab of the topic

The platform SHALL embed the playground in the topic workspace.

#### Scenario: The playground is opened

- GIVEN a topic page (`kafka-workspace`)
- WHEN its Playground tab opens
- THEN it SHALL list the selected application's READ and WRITE grants on the topic in that stage,
  each with its principal, authentication, operation and state, and only an active one SHALL be
  selectable
- AND an application with no such grant SHALL be offered asking for one rather than an empty console
- AND a subscribed row of the topic list SHALL open this tab directly (*Test in Playground*)

### Requirement: Operate only as an active grant, with its credential

The platform SHALL operate only as an active grant, with its credential.

#### Scenario: A request names its grant

- GIVEN `POST /api/kafka/topics/:id/playground`
- WHEN it is called
- THEN it SHALL name the grant (`accessId`), which SHALL be the application's own on this topic and
  `active`, refused with `409` otherwise
- AND a write SHALL need a WRITE grant and a read a READ grant, refused with `409` naming the one it
  needs, because the grant is who is asking
- AND the caller SHALL be a member of the application named, the picker being context and not proof
- AND a topic that is not ready SHALL be refused with `409` saying it is unavailable

#### Scenario: An mTLS grant is used

- GIVEN a grant whose authentication is `mtls`
- WHEN the playground is used
- THEN the request SHALL name one of the application's certificates in the topic's stage, not
  expired, whose subject is the grant's DN — compared part by part, in any order and case, by
  `dnMatches` — refused with `409` saying which of those it is not
- AND the portal SHALL offer only the certificates that match, and say when none does with a way to
  the Certificates screen

#### Scenario: An OAuth grant is used

- GIVEN a grant whose authentication is `oauth`
- WHEN the playground is used
- THEN against a simulated broker the portal SHALL check the grant by client id and SHALL ask for no
  secret
- AND against a real broker the request SHALL carry `clientId`, which SHALL be the grant's principal
  (`409` otherwise), and `clientSecret` (`400` without one); the control plane SHALL exchange them for
  a token at the stage's identity provider (`KAFKA_OAUTH_TOKEN_URL_<ENV>`, client credentials) and
  SHALL keep neither the secret nor the token past the request — not in the audit, not in a log
- AND the portal SHALL hold the secret in the page's state only, masked, never in the history or in
  browser storage

#### Scenario: OAuth testing is per stage

- GIVEN a stage with a real broker and no `KAFKA_OAUTH_TOKEN_URL_<ENV>`
- WHEN an OAuth grant is used there
- THEN it SHALL be refused with `409` and `code: "oauth_disabled"`, before any connection
- AND `GET /api/kafka/connection` SHALL say so (`oauthTesting: false`), and the tab SHALL say that
  OAuth testing isn't enabled for this environment yet rather than ask for a secret

#### Scenario: Whose identity reaches a real broker

- GIVEN a stage with a real broker
- WHEN the playground reads or writes there, after every check above
- THEN the control plane SHALL connect to the stage's bootstrap host (`KAFKA_BOOTSTRAP_<ENV>`) as the
  grant's own principal: over TLS presenting the chosen certificate and its private key on the mTLS
  listener (`KAFKA_MTLS_PORT`), or with SASL OAUTHBEARER and the client's token on the OAuth listener
  (`KAFKA_OAUTH_PORT`), trusting the stage's trust anchors
- AND the private key SHALL be decrypted for that request only and never cached
- AND the reason SHALL be that the broker's own ACLs then decide, so a refusal here is the refusal the
  consumer would get; a super user's success would say nothing about the grant
- AND no bootstrap host SHALL be refused with `409` naming the variable

#### Scenario: A real broker refuses or fails

- GIVEN a stage with a real broker
- WHEN a read or a write fails there
- THEN it SHALL be answered with `502`, `code: "kafka_error"` and the `stage` it failed at — `tls`,
  `auth`, `authorization`, `timeout`, `network` or `unknown` — attributed by what the failure says, so
  a refused connection on a TLS port is `network`, not `tls`
- AND the tab SHALL show that stage beside the message
- AND every connection, lookup and fetch of one request SHALL share one deadline (`KAFKA_TIMEOUT_MS`,
  default 10000), and a read SHALL answer with what it assembled when the deadline passes
- AND at most four playground requests SHALL talk to brokers at once across the control plane; past
  that the request SHALL be refused at once with `429` and `code: "too_many_requests"`, taken only
  after every check above so a refused request never holds a place

### Requirement: Write one record, bounded

The platform SHALL write one record, bounded.

#### Scenario: A record is written

- GIVEN a write
- WHEN it is submitted
- THEN exactly one record SHALL be written, with an optional key of at most 1024 characters, at most
  20 headers, and a value of at most 32768 characters refused by name past that
- AND its headers SHALL be written in the order given, every repeat of a key included, and the answer SHALL
  name the headers that were written; a `null` value SHALL be a header without one, not an empty text
- AND the request body SHALL be capped at 64 KiB
- AND it SHALL land on the partition asked for, else on the key's hash, else round-robin, at that
  partition's next offset, and the response SHALL say which partition and offset
- AND the simulated broker SHALL advance rotation only on automatic unkeyed writes. Evicting records from its 100-record window SHALL neither restart rotation nor reuse offsets, even for an emptied partition
- AND a partition outside the topic SHALL be refused with `400` naming the range
- AND the portal SHALL ask for an explicit confirmation before a write to Kafka's last stage, PROD,
  where real consumers read
- AND a confirmation SHALL cover only one attempt with that grant and the displayed record. Changing credentials, grant or record SHALL require a fresh confirmation
- AND changing grant, topic, application or environment SHALL clear the entered OAuth secret

#### Scenario: A record is written to a real broker

- GIVEN a stage with a real broker
- WHEN a record is written
- THEN it SHALL be produced as one uncompressed record batch (magic 2) with `acks=all` to the
  partition's leader, the key's partition chosen as Kafka's Java producer chooses it (murmur2), so a
  key's records land where a real producer's would
- AND the response SHALL carry the partition and offset the broker answered with, the time it took,
  and `simulated: false`
- AND the portal SHALL mark a write without a valid record acknowledgement as unconfirmed, even on HTTP success
- AND it SHALL NOT suggest repeating a write to recover a missing or omitted response

#### Scenario: The topic's stored records accumulate

- GIVEN repeated writes to a simulated broker
- WHEN a record is written
- THEN only the newest 100 records per topic SHALL be retained
- AND the reason SHALL be that this is a console's scratch buffer, not a broker

### Requirement: Read without a group, bounded by the server

The platform SHALL read without a group, bounded by the server.

#### Scenario: Records are read

- GIVEN a read
- WHEN it runs
- THEN it SHALL read one partition or all of them, from a position — the latest N (default 20), the
  earliest, an offset of one partition, or a time — returning at most the maximum asked for and never
  more than the server's cap (`KAFKA_PLAYGROUND_MAX_MESSAGES`, default 100, at most 500), each record
  with its partition, offset, key, headers, value and timestamp
- AND headers SHALL be a list in the record's order with every repeat of a key, a header without a value as
  `null`, and a value that is not text as base64, saying so
- AND an offset without a partition SHALL be refused with `400`, because an offset is one partition's
- AND there SHALL be no consumer group joined and no cursor moved; the response and the portal SHALL
  name the grant's consumer group as not used by the test
- AND the reason SHALL be that a console read must not be able to disturb a real consumer's position

#### Scenario: Records are read from a real broker

- GIVEN a stage with a real broker
- WHEN a read runs
- THEN it SHALL look up each partition's leader and watermarks, resolve the position — a time through
  the broker's offsets-for-times — and fetch from the leaders directly, joining no consumer group and
  committing nothing
- AND it SHALL read records compressed with gzip, snappy, lz4 or zstd, skip transaction markers, and
  refuse a batch that fails its CRC rather than show it
- AND it SHALL read as a `read_committed` consumer does (review 2026-12-11 §W7): for each partition,
  the fetch's aborted transactions SHALL be applied, and a transactional batch of an aborted
  transaction SHALL NOT be shown — from the first batch of that transaction, for its producer, until
  the ABORT marker that ends it; a later transaction of the same producer SHALL be shown
- AND the answer SHALL hold at most the count asked for (review 2026-12-11 §W11): for a latest N, the
  newest N of the records read across the partitions, newest first, approximate across several
  partitions in that each is asked for its newest share of N, rounded up, before the answer is cut to N
- AND a value SHALL be shown as text when it is text, and as base64 — saying so — when it starts with
  the schema registry's magic byte, holds a NUL or contains invalid UTF-8. At most the first
  64 KiB SHALL be returned, ending text at a complete character, with `valueTruncated` saying
  when there was more

### Requirement: A read holds a bounded amount

The control plane is one process for every portal user, so a read SHALL NOT be able to make it
allocate without limit (review 2026-12-11 §W5).

#### Scenario: A broker's frame is refused before it is buffered

- GIVEN a broker's answer whose frame declares more than 64 MiB, or a negative length
- WHEN the playground reads its length
- THEN the frame SHALL be refused from its four length bytes, before it is buffered, with stage
  `unknown`, and the connection SHALL close

#### Scenario: Decoding is bounded across a read

- GIVEN a read over one or more partitions
- WHEN its records are decoded
- THEN the decoded bytes SHALL be at most 16 MiB and the decoded records at most 20 000, shared by
  every fetch and partition of that read
- AND a compressed batch SHALL be refused before its output is allocated when its size is known
  (snappy's preamble, a zstd frame's content size) and SHALL be decompressed under a ceiling otherwise
  (gzip, zstd, LZ4, snappy's blocks as they expand)
- AND when a bound is reached the decoding SHALL stop and the records decoded so far SHALL be the
  answer, as a read at its deadline is

#### Scenario: A fetch asks a broker for no more than it can hold

- GIVEN a fetch of a read
- WHEN it is sent
- THEN it SHALL ask for at most 1 MiB in all and 256 KiB per partition; a single batch Kafka sends
  whole is still read, and the frame ceiling above covers it

#### Scenario: An unknown action is requested

- GIVEN an action other than `produce` or `consume`
- WHEN it is submitted
- THEN it SHALL be refused with `400` naming both legal values

### Requirement: Check a Kafka read without replaying it

The playground SHALL let a user save named assertions for reads scoped to the same user, application, environment and topic as history.

#### Scenario: An operator selects a read

- WHEN a completed or historical read is selected
- THEN checks SHALL compare the minimum number of records and optional required header and JSON field types across every returned record
- AND missing, failed, omitted or incomplete data SHALL never pass an assertion that depends on it
- AND missing records or malformed header lists in browser history SHALL fail the check without interrupting the playground
- AND at most 25 checks SHALL be kept in the browser and cleared with that user's history on sign-out
- AND a check SHALL store no record, credentials or producer input, send no request and never replay a write

### Requirement: Keep a request history in the browser

The platform SHALL keep a request history in the browser.

#### Scenario: A request is sent

- GIVEN a read or a write, answered or refused
- WHEN it completes
- THEN it SHALL be added to a history of at most 25, newest first, kept in the browser only and
  cleared on request
- AND an entry SHALL hold what was asked and what came back, naming a certificate by its name and
  never holding credential material

#### Scenario: The history belongs to one user and one application

- GIVEN a history kept in one browser (review 2026-12-11 §W13)
- WHEN it is kept or shown
- THEN it SHALL be kept under the signed-in user, the application, the stage and the topic, so one
  person's requests never show for another user, nor for another application
- AND when browser storage is inaccessible the playground SHALL still open and show the current result without persisting it
- AND it SHALL ignore malformed history metadata and show an incomplete response as unavailable without hiding other entries
- AND a read with missing or malformed records SHALL be identified as incomplete. An explicit empty list SHALL count as a successful empty read
- AND when the application or the user changes, the tab SHALL show that one's history and not the
  one it was showing, and a request that completes after the change SHALL be kept under the key it
  was sent with, and shown nowhere else

#### Scenario: The history is bounded in bytes

- GIVEN a history entry
- WHEN it is stored
- THEN an entry SHALL hold at most 16 KiB of JSON; one that is larger SHALL keep what was asked and
  its outcome, with the response omitted and the tab saying it was too large to keep
- AND the whole history under one key SHALL hold at most 128 KiB, the oldest entries going first

#### Scenario: Sign-out clears the playground's history

- GIVEN a signed-in user with playground history in the browser
- WHEN they sign out from the portal
- THEN every playground history in that browser SHALL be removed before the session ends,
  including when signing out from the forced password change screen
- AND a request started before sign-out SHALL NOT restore history when it completes, even in another tab

### Requirement: Say whether every result is simulated

The platform SHALL say whether every result is simulated.

#### Scenario: Any playground response is returned

- GIVEN a read or a write
- WHEN it answers
- THEN the response SHALL carry `simulated`, `false` only in a stage with a real broker
- AND the tab SHALL say which, in words, beside the request: a simulated broker, or the stage's
  broker as the grant's principal

#### Scenario: A playground action is audited

- GIVEN a read or a write
- WHEN it completes
- THEN one audit row SHALL record the action, the topic, the application and the grant
- AND the detail SHALL record whether it was simulated, and for a failure the stage it failed at
