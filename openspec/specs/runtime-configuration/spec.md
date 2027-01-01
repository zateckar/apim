# runtime-configuration Specification

## Purpose

Define how both planes and the portal are configured, what is validated before anything serves,
and what a misconfiguration is allowed to do. The governing rule is that **a wrong or missing
value is a startup failure that names the variable, never a silent downgrade** — see *Environment
Variables* in `openspec/project.md` for the complete tables.

It also defines the other end of a process's life: how each plane stops when something asks it to.

## Requirements

### Requirement: Require an external mail relay for inactivity enforcement

The service SHALL default to observation only.

#### Scenario: An operator enables enforcement

- WHEN INACTIVITY_ENFORCE is enabled
- THEN startup SHALL require INACTIVITY_MAIL_URL with HTTPS and INACTIVITY_MAIL_TOKEN
- AND the bearer token SHALL stay out of responses, logs and outbox payloads

### Requirement: The gateway deployment runs the data-plane image

The gateway Compose file SHALL run the `data-plane` image, which is the only gateway image this repository builds.

#### Scenario: The production gateway starts on a read-only root

- WHEN Compose runs the digest-based distroless runtime
- THEN the gateway SHALL run as 1000:1000 with system CA certificates and a private writable cache volume at `/var/lib/apim` compatible with existing volumes
- AND the runtime SHALL contain no shell, package manager or curl

#### Scenario: Docker checks the HTTP gateway behind ingress

- WHEN the image runs `apim-gateway healthcheck`
- THEN it SHALL issue a bounded HTTP HEAD to `/readyz` on the configured listener port without reading a token or starting the gateway
- AND it SHALL exit successfully only for HTTP 200
- AND the connection, and each read and write on it, SHALL take at most one second

#### Scenario: Docker checks a gateway that terminates TLS itself

- GIVEN `DP_TLS_CERT_FILE` is set, so the listener speaks TLS and nothing else
- WHEN the image runs `apim-gateway healthcheck`
- THEN it SHALL ask the same question over TLS 1.3, with the same limits and the same single success, offering groups that every `tlsKeyExchange` policy has one of
- AND it SHALL load no token, private key, client certificate or trust store
- AND it SHALL take the certificate the listener at the gateway's own address presents, whatever its name, issuer or dates, provided the listener proves it holds the key; no other connection of the gateway SHALL be verified this way
- AND a certificate replaced on disk before the restart that loads it SHALL NOT make a serving gateway unhealthy

#### Scenario: The checked listener requires a client certificate

- GIVEN a listener with `DP_TLS_CLIENT_CA_FILE`, and `DP_TLS_CLIENT_CERT` unset or `required`
- WHEN the image runs `apim-gateway healthcheck`
- THEN it SHALL fail, because readiness cannot be asked without a certificate, and SHALL name `DP_TLS_CLIENT_CERT` as the reason
- AND with `optional` it SHALL be answered like any caller without a certificate

#### Scenario: A gateway deployment polls a remote control plane

- **WHEN** the operator configures an HTTPS control-plane origin
- **THEN** the gateway SHALL verify the server name and chain against the host trust store
- **AND** credentials SHALL only be sent over the verified connection

#### Scenario: An assigned release has unsupported operations

- **WHEN** a default deployment activates an incomplete snapshot
- **THEN** readiness SHALL fail and health SHALL report the unsupported route and operation counts
- **AND** the instance SHALL report the coverage failure to the control plane on its next successful poll
- **AND** the activated routes SHALL refuse unsupported traffic without sending it to the origin
- **AND** requests admitted by a fully supported prior snapshot SHALL finish under that snapshot

### Requirement: The control plane image is one compiled program

The control plane image SHALL hold one compiled program, the built interface, the sample configuration and a
base with a C library, CA certificates and time zones. It SHALL NOT hold a shell, a package manager, a
JavaScript runtime or the sources.

#### Scenario: A deployment runs something beside the server

- WHEN the image is started with `healthcheck`, `mint-instance`, `backup`, `restore-drill` or `archive-audit`
- THEN the program SHALL do that one thing with the arguments after it and exit, non-zero when it failed
- AND with no argument it SHALL serve, and with any other it SHALL exit 2 and name the commands there are

#### Scenario: The health check

- WHEN the image's health check, or `/app/control-plane healthcheck`, runs
- THEN it SHALL ask `/readyz` on `PORT` and exit 0 only when the answer is a success

#### Scenario: The newest backup is rehearsed

- WHEN `restore-drill` runs without arguments
- THEN it SHALL restore the newest snapshot in `BACKUP_DIR` with `KEK_PATH`, because nothing in the image
  could look for it

#### Scenario: An existing volume meets the image

- GIVEN volumes written by an earlier image
- THEN the program SHALL run as UID and GID 1000, which own them

### Requirement: Configuration is explicit, with no fallback chains

Configuration SHALL be read once at boot into a single typed object per plane, and a value that
cannot be resolved SHALL fail startup rather than resolve to a weaker default.

#### Scenario: A required variable is absent

- GIVEN `AUTH_PROVIDERS` is not set
- WHEN the control plane starts
- THEN it SHALL refuse to start
- AND the error SHALL name the variable, list the three legal values `local`, `oidc`, `dev`, and
  explain what each one means
- AND it SHALL NOT default to any provider, because a control plane that guessed would either be
  unreachable or wide open

#### Scenario: A retired variable is still set

- GIVEN `DEV_AUTH` is set and `AUTH_PROVIDERS` is not
- WHEN the control plane starts
- THEN it SHALL refuse to start and say that `DEV_AUTH` is retired and what replaces it
- AND it SHALL NOT interpret the old variable, because reading it silently is how a development
  bypass survives an upgrade into production

#### Scenario: A variable that moved into the configuration document is still set

- GIVEN a gateway container that still sets one of the variables the settings table replaced —
  `MAX_BODY_BYTES`, `MAX_CONCURRENT_REQUESTS`, `DP_ACCESS_LOG` and the rest
- WHEN the data plane starts
- THEN it SHALL refuse to start, naming every one of them and the setting that replaced it, and
  saying where to set them instead
- AND it SHALL NOT read the value, for both reasons: honouring it would keep a fleet's
  configuration in as many places as it has containers, and ignoring it would quietly *lower* the
  limits of an estate whose compose file set one above the code default
- AND the requirements for the settings themselves are in `gateway-settings`

#### Scenario: An integer bound is given a destructive value

- GIVEN `REVISION_KEEP_COUNT`, `MAX_TRUST_ANCHORS` or `DASHBOARD_DEFAULT_SINCE_MIN` is `0`
- WHEN the control plane starts
- THEN it SHALL refuse to start and name the variable
- AND the message SHALL say what the value would mean — no revision kept, no anchor registrable,
  no window to report on

#### Scenario: A flush interval is one a timer cannot keep

- GIVEN `TELEMETRY_FLUSH_INTERVAL_SEC` or `USAGE_FLUSH_INTERVAL_SEC` is `0` or more than `2147483`
- WHEN the control plane starts
- THEN it SHALL refuse to start, naming the variable and the range, because such a timer runs every
  millisecond

#### Scenario: A non-negative integer is malformed

- GIVEN an integer-valued variable is set to a non-integer or a negative number
- WHEN it is read
- THEN startup SHALL fail with `<NAME>: expected a non-negative integer`

#### Scenario: A boolean is malformed

- GIVEN a boolean-valued variable is set to anything other than `1` or `0`
- WHEN it is read
- THEN startup SHALL fail with `<NAME>: expected 1 or 0, got "<value>"`

### Requirement: Every ceiling has a defined behaviour past it

Each configured bound SHALL have a documented behaviour when it is exceeded, so a limit is
arithmetic rather than a hope.

#### Scenario: A compiled validator bundle exceeds its ceiling

- GIVEN an imported definition compiles to more than `ARTIFACT_MAX_BYTES`
- WHEN the import is processed
- THEN the import SHALL be refused rather than the bundle shipped
- AND the reason SHALL be that every gateway in the environment downloads it, so an unbounded
  bundle is a fleet-wide cost

#### Scenario: A playground request or response exceeds its ceiling

- GIVEN a playground request body exceeds `PLAYGROUND_MAX_BODY_BYTES`
- WHEN the caller sends it
- THEN the request SHALL be refused, and the editor SHALL say so before sending
- AND WHEN a response exceeds `PLAYGROUND_MAX_RESPONSE_BYTES` THEN the body SHALL be truncated and
  the response SHALL state that it was

#### Scenario: Stored playground history is larger than its ceiling

- GIVEN a call is recorded in history
- WHEN the stored request body or response preview exceeds `PLAYGROUND_HISTORY_BODY_BYTES`
- THEN only the stored copy SHALL be bounded, and what was actually sent SHALL be unaffected

### Requirement: Validate the promotion chain and the targets against each other

The environment model SHALL be internally consistent at boot.

#### Scenario: The chain is empty or repeats an environment

- GIVEN `PROMOTION_CHAIN` is empty, or names an environment twice
- WHEN the control plane starts
- THEN startup SHALL fail, saying the chain must be an order

#### Scenario: A target names an environment outside the chain

- GIVEN `TARGETS_FILE` declares a target whose `environment` is not in `PROMOTION_CHAIN`
- WHEN the control plane starts
- THEN startup SHALL fail, naming the target, the environment and the chain
- AND the reason SHALL be that a target nothing can be released to is a misconfiguration

### Requirement: Parse the targets file at boot, not at first use

`TARGETS_FILE` SHALL be fully validated at startup.

#### Scenario: A gateway name is malformed or duplicated

- GIVEN a target's `name` does not match `^[a-z0-9][a-z0-9-]{0,31}$`, or two targets in one
  environment share a name
- WHEN the file is parsed
- THEN startup SHALL fail, naming the file, the environment and the offending name
- AND the message SHALL show the expected shape with an example

#### Scenario: An operator declares HTTP proxy limits

- GIVEN a target with `config.nginx` as defined in the project baseline
- WHEN the control plane reads the file
- THEN it SHALL resolve the declared overrides over the supplied NGINX defaults or accept `false` for direct access
- AND a malformed value, unknown limit, fraction or non-positive integer SHALL fail startup naming the file and gateway
- AND the metadata and gateway listings SHALL expose resolved limits or null for direct access

#### Scenario: Public and intranet URLs are seeds only

- GIVEN a target row already exists for `<environment>/<name>`
- WHEN the control plane restarts with a changed `publicUrl`, `intranetUrl` or `label` in the file
- THEN the stored row SHALL NOT be overwritten
- AND the reason SHALL be that an administrator can change these on the Gateways screen, and a
  file that reasserted itself at every boot would silently undo them

#### Scenario: Playground gateway URLs are validated

- GIVEN a target declares `config.gatewayUrls`
- WHEN the file is parsed
- THEN every entry SHALL have a non-empty `label` unique within the environment, and an absolute
  `http`/`https` URL with no query string and no fragment
- AND any trailing slash SHALL be stripped, because the route's base path is appended
- AND an absent `gatewayUrls` SHALL be legitimate, disabling the playground in that environment,
  which the playground endpoint SHALL say in as many words and name `TARGETS_FILE`

### Requirement: Check every outbound host against the denied ranges at boot

Any host the control plane will itself fetch SHALL be checked at startup, on the configured string,
without a network call beyond resolving it. The ranges and rules themselves are `egress-governance`'s;
what this capability owns is that the check happens before the first request rather than during it.

#### Scenario: The identity provider is denied

- GIVEN `AUTH_PROVIDERS` includes `oidc` and `OIDC_ISSUER`'s host resolves into a denied range
- WHEN the control plane starts
- THEN startup SHALL fail, quoting the refusal and naming `INTEGRATIONS_FILE`
- AND no discovery request SHALL be made during this check, because fetching here would make the
  control plane refuse to start while the identity provider restarts

#### Scenario: The log cluster is denied

- GIVEN `LOGS_PROVIDER=elk` and `ELK_URL`'s host resolves into a denied range
- WHEN the control plane starts
- THEN startup SHALL fail naming `ELK_URL` and the integrations file

#### Scenario: A playground gateway URL is denied

- GIVEN a `config.gatewayUrls` entry names a host the denied ranges refuse
- WHEN the control plane starts
- THEN startup SHALL fail, listing every refused entry with its environment and label
- AND the reason SHALL be that a playground that can reach nothing should say so at startup, not
  at the first click

#### Scenario: A playground gateway does not resolve yet

- GIVEN a `config.gatewayUrls` entry whose host name has no address when the control plane starts
- WHEN the control plane starts
- THEN startup SHALL succeed and log a warning naming the environment and the label
- AND the playground SHALL check the address against the denied ranges on each request, because a
  gateway starts after the control plane it polls and its name may exist only while it runs

#### Scenario: The resolver does not answer

- GIVEN any number of `config.gatewayUrls` entries and a resolver that does not answer
- WHEN the control plane starts
- THEN it SHALL look the names up together, wait one second at most for all of them, and treat a name without
  an answer by then as one that does not resolve yet

#### Scenario: An administrator's deny rule cannot prevent a restart

- GIVEN any set of deny rules an administrator has created in the portal
- WHEN the control plane starts
- THEN these three checks SHALL consider the denied **ranges** only, and SHALL ignore the rules
- AND the reason SHALL be that `OIDC_ISSUER`, `ELK_URL` and the playground targets are set by the
  operator in the environment, not written by an owner — running them through an owner-facing control
  would let a rule created in the portal brick the next restart

### Requirement: Refuse a dangling integration reference at boot

`INTEGRATIONS_FILE` SHALL be validated as a whole, including references from policy.

#### Scenario: A registered reference does not resolve

- GIVEN a policy names an `issuerRef`, `credentialRef` or `tokenProviderRef` that the integrations
  file does not define
- WHEN the control plane starts
- THEN startup SHALL fail, naming both the reference and where it is used
- AND the reason SHALL be that a policy pointing at a missing secret would otherwise fail at the
  first request instead

#### Scenario: An issuer or token provider is registered at an address the gateway refuses

- GIVEN a `jwksUrl`, `introspectionUrl` or `tokenUrl` that is not `https`, or that carries a user name
- WHEN the control plane starts
- THEN startup SHALL fail naming the entry, because a gateway refuses every route that uses it and withdraws
  its readiness
- AND `http` to a loopback address SHALL be accepted

#### Scenario: An older integrations file omits the ceilings

- GIVEN the file has no `xml`, `validationCeilings` or `tlsExceptionMaxDays`
- WHEN it is read
- THEN the documented defaults SHALL be merged in
- AND the file SHALL remain valid, because the ceilings are administrator configuration with safe
  defaults rather than required keys

#### Scenario: The integrations file still carries a retired ceiling

- GIVEN `validationCeilings` declares `maxConcurrent` or `maxIncludeBodyExcerptBytes`
- WHEN it is read
- THEN startup SHALL fail, naming each key and saying it is retired, because no gateway enforces it
- AND the reason SHALL be that a ceiling an operator believes is in force and is not is the failure
  to prevent, as for `egressAllowlist`

### Requirement: Log provision never silently falls back

`LOGS_PROVIDER` SHALL be honoured exactly.

#### Scenario: The provider is `elk` and the cluster is unreachable

- GIVEN `LOGS_PROVIDER=elk`
- WHEN a log query fails
- THEN the failure SHALL be reported to the caller
- AND the control plane SHALL NOT fall back to the mock provider, because a portal that quietly
  invented traffic when the log cluster was down would present fiction as observation

#### Scenario: The provider is `elk` with no credential

- GIVEN `LOGS_PROVIDER=elk` with none of `ELK_AUTH_HEADER`, `ELK_API_KEY` or `ELK_USERNAME` set
- WHEN the control plane starts
- THEN startup SHALL fail, saying an unauthenticated log cluster is not assumed

#### Scenario: The provider is `mock`

- GIVEN `LOGS_PROVIDER` is unset or `mock`
- WHEN a log query is served
- THEN the results SHALL be deterministic and derived from the estate
- AND the response SHALL be marked `simulated`, and every screen showing them SHALL say so

### Requirement: Stop on a signal, in bounded time, without losing buffered work

Each plane SHALL install its own handler for `SIGTERM` and `SIGINT` and wind down when one
arrives. A handler SHALL NOT be treated as optional on the grounds that the default disposition
would terminate the process: a container's main process is PID 1, and the kernel does not deliver
a signal to PID 1 when no handler is installed for it, so a plane without one is not stopped by
`docker stop` or `podman stop` at all — it is hard-killed after the runtime's grace period.

#### Scenario: A stop signal arrives

- GIVEN either plane running as a container's main process
- WHEN the runtime sends `SIGTERM`
- THEN the process SHALL stop accepting new connections, wind down, and exit of its own accord
- AND it SHALL NOT rely on the signal's default disposition, which PID 1 does not have

#### Scenario: The wind-down does not finish

- GIVEN a wind-down that blocks — a connection that will not drain, a disk that will not write
- WHEN the grace period passes
- THEN the process SHALL exit anyway, saying that it did not finish
- AND the configured container stop timeout SHALL exceed the process grace period, so the exit is
  the process's own rather than a kill
- AND the reason SHALL be that a shutdown which hangs is the same outage as no handler at all,
  except that it looks handled

#### Scenario: A second signal arrives during the wind-down

- GIVEN a wind-down already in progress
- WHEN a second `SIGTERM` or `SIGINT` arrives
- THEN the process SHALL exit immediately without finishing
- AND the reason SHALL be that an operator pressing Ctrl-C twice means it, and one made to wait
  out a grace period they are trying to skip learns to reach for `SIGKILL` instead

#### Scenario: The gateway winds down

- GIVEN a gateway with buffered access-log lines and open passthrough streams
- WHEN it winds down
- THEN it SHALL stop accepting, stop polling, so that no new document activates while it drains, wait a
  bounded time for what is in flight, and **flush and close the access log last**
- AND an event stream SHALL have `DP_STREAM_DRAIN_SEC` of that time to end by itself, 30 seconds by default and
  from 0 to 240, because an answer that is being generated has an end worth waiting for
- AND an event stream still open after that SHALL be broken off, not ended: the format carries no mark of its own
  end, so a clean one would pass part of an answer off as the whole
- AND a WebSocket SHALL be closed at once with `1000 shutdown`: it has no end to wait for, and its close frame
  tells the client to connect again
- AND the wait SHALL end as soon as nothing is open
- AND the drain budget SHALL be the maximum route timeout plus five seconds, with a further five
  seconds of process grace for cleanup
- AND the data-plane Compose deployment SHALL give the process at least 255 seconds to stop
- AND the wait for in-flight work SHALL be bounded rather than graceful-until-done, because a
  passthrough stream may stay open for as long as its own ceilings allow and the log's final
  flush must not wait for it
- AND a drain that runs out SHALL be said on standard error

#### Scenario: The control plane winds down

- GIVEN buffered telemetry and quota counters
- WHEN the control plane winds down
- THEN the job runner, the uptime monitor and both flush timers SHALL be stopped, the telemetry
  and quota buffers SHALL be flushed, and the database SHALL be closed
- AND the reason SHALL be that an interval's worth of counters is the RPO a crash costs, and a
  stop somebody asked for should not also pay it

### Requirement: The key-encryption key belongs to one database

The control plane SHALL refuse to start with a key that does not belong to the database it opens, and
SHALL generate a key only for an empty installation.

#### Scenario: Encrypted contents and no key file

- GIVEN a database holding encrypted contents (a subscription key, a certificate's private key, a
  refresh token or an application credential) and a `KEK_PATH` with no file
- WHEN the control plane starts
- THEN it SHALL refuse to start, naming the file, and SHALL NOT generate a key
- AND the reason SHALL be that a generated key cannot open those contents, and that before this rule
  `/readyz` answered `200` while every gateway poll that needed a subscription key failed (review
  2026-12-11 §R1)

#### Scenario: A key that does not open the database

- GIVEN a key file that does not decrypt the database's verifier
- WHEN the control plane starts
- THEN it SHALL refuse to start, naming the file

#### Scenario: An empty installation

- GIVEN an empty database and no key file
- WHEN the control plane starts
- THEN it SHALL generate a key and write a verifier under it, so every later start can check the key

#### Scenario: An installation that predates the verifier

- GIVEN a database with encrypted contents and no verifier
- WHEN the control plane starts with a key file
- THEN the key SHALL be accepted, and a verifier written, only if it opens one of those contents
- AND a key that opens none of them SHALL be refused, because a verifier written under it would accept
  the wrong key from then on

### Requirement: Fence local database writers

Control-plane servers using the same local database SHALL acquire an exclusive SQLite transaction on a dedicated adjacent writer file before opening the application database, starting workers or listening.

#### Scenario: Another local writer is active

- WHEN a second server starts
- THEN normal startup SHALL fail on contention and `CONTROL_PLANE_STANDBY=1` SHALL wait without starting the application
- AND a standby SHALL require an existing database and key and SHALL refuse any lock error other than contention
- AND after the primary exits or crashes the standby SHALL acquire the lock before starting normally
- AND neither elapsed time nor a failed health check SHALL allow takeover while a writer holds the lock
- AND the mode SHALL require one host and one private local volume with working SQLite file locks. Separate backup volumes and other hosts require external fencing

### Requirement: A backup is taken consistently and checked against its key

The backup of a running database SHALL be a consistent copy, and SHALL be verified under the key that
goes with it before it is reported as a backup.

#### Scenario: Recovery rehearsal

- WHEN a backup is taken or a standalone drill runs
- THEN the source SHALL remain unmodified and the supplied key SHALL never be generated
- AND the script SHALL restore to a disposable database, run migrations, check SQLite integrity and foreign keys, verify every encrypted value and exercise a rolled-back write
- AND it SHALL report duration and counts without exposing plaintext
- AND publication SHALL refuse an existing destination and occur only after a successful rehearsal

#### Scenario: An operator enables periodic recovery drills

- GIVEN a configured `BACKUP_DIR` and `BACKUP_INTERVAL_SEC` (default 3600, range 60 to 86400)
- WHEN the service starts and after each interval
- THEN a separate process SHALL create a uniquely named verified snapshot without overlapping the preceding job
- AND when `BACKUP_REPLICA_DIR` is set the job SHALL copy the verified snapshot there and drill that copy before reporting replication
- AND the health report SHALL distinguish a configured replica destination from successful replication of the reported recovery point
- AND a failed job SHALL preserve previous backups, report failure and retry on the next interval
- AND the administrator view SHALL report the last successful recovery point, age and drill duration separately from full service recovery time
- AND the job SHALL never copy the KEK, start a standby or dispatch restored work

#### Scenario: A backup while the portal is serving

- GIVEN a database in WAL mode with the portal running
- WHEN the backup script runs
- THEN the copy SHALL be written with `VACUUM INTO`, so it is one point in time and a single file
- AND the copy's verifier SHALL be opened under the key file given, read-only
- AND a copy the key does not open SHALL be removed and the script SHALL fail
- AND the key SHALL NOT be written by the script, and the operator SHALL keep it apart from the copy
- AND the reason SHALL be that a file copy of the live database can miss committed pages in its
  write-ahead log, and a backup that cannot be restored is found out at restore time otherwise

#### Scenario: A periodic backup is stuck or was interrupted

- GIVEN a backup that has not ended an hour after it started
- WHEN the hour is over
- THEN it SHALL be stopped and reported as failed, and the next interval SHALL start another
- AND a temporary copy an interrupted backup left in either backup directory SHALL be removed once it is
  two hours old, because no rotation counts it

### Requirement: Publish the ports on loopback unless told otherwise

The Compose files SHALL publish the portal and the gateway on the loopback interface by default.

#### Scenario: A deployment is brought up with no BIND_ADDRESS

- GIVEN either Compose file and no `BIND_ADDRESS`
- WHEN its services start
- THEN the published port SHALL be bound to `127.0.0.1`
- AND reaching it from another host SHALL require `BIND_ADDRESS` to name an interface, which is the
  operator's decision to make
- AND the reason SHALL be that the intended public path is the TLS ingress in front, and a published
  port on every interface is a path around it (review 2026-12-11 §R2)

### Requirement: Serve the portal and the API from one process

The control plane SHALL serve the built SPA alongside `/api/**`.

#### Scenario: A client-side route is loaded directly

- GIVEN a user opens `/{applicationId}/apis/{resourceId}` in a fresh tab
- WHEN the request reaches the control plane
- THEN `UI_DIST`'s `index.html` SHALL be served, so a client-side route survives a hard refresh
- AND paths under `/api/`, `/auth/`, `/healthz` and `/readyz` SHALL NOT be served by that fallback

#### Scenario: An HTTP/1.0 control-plane probe omits Host

- GIVEN a request whose origin-form target lacks an HTTP authority
- WHEN it is `GET /healthz` or `GET /readyz`
- THEN the control plane SHALL dispatch the probe and return its normal response
- AND any other request without an authority SHALL return `400` before API or SPA routing

#### Scenario: A development portal runs on its own origin

- GIVEN `UI_DEV_ORIGIN` names the Vite dev server
- WHEN a mutating request arrives with that `Origin`
- THEN the CSRF origin check SHALL accept it
- AND this SHALL NOT be gated on how people sign in, because whether a dev server is running is
  not a fact about authentication

### Requirement: Bound every request body

The control plane SHALL cap what it will read.

#### Scenario: A JSON body exceeds the cap

- GIVEN a request body larger than the route's cap (1 MiB by default)
- WHEN it is read
- THEN the request SHALL be refused with a `400` whose `detail` states the cap in bytes

#### Scenario: A body is not valid JSON

- GIVEN a non-empty body that does not parse
- WHEN it is read
- THEN the request SHALL be refused with `body is not valid JSON: <parser message>`
- AND an empty body SHALL be read as `{}`

### Requirement: Two planes are configured independently

The data plane SHALL take from its own environment only what is true of this container — how to
reach the control plane, who this instance is, where its files are, and what the network in front
of it is — and hold no copy of the control plane's configuration.

#### Scenario: An instance is given its identity

- GIVEN `GATEWAY_TOKEN` or `GATEWAY_TOKEN_FILE` and `GATEWAY_CP_URL`
- WHEN the instance starts
- THEN it SHALL poll the control plane with that bearer token
- AND everything else it serves SHALL come from the configuration document, not from its own
  environment — including its own bounds, which are the document's `settings` block since
  `configVersion` 6

#### Scenario: The instance has never reached the control plane

- GIVEN no cached configuration at `GATEWAY_CONFIG_CACHE`
- WHEN `/readyz` is called
- THEN it SHALL answer `503`
- AND `/healthz` SHALL still answer `200` with the health body

#### Scenario: The instance restarts while the control plane does not answer

- GIVEN a configuration saved at `GATEWAY_CONFIG_CACHE`, and a control plane that neither answers nor refuses the
  connection, as one whose host is gone
- WHEN the instance starts
- THEN its first poll SHALL be abandoned after two seconds instead of the ordinary ten, and the saved configuration
  SHALL serve
- AND the control plane SHALL be asked again at once with the ordinary limit, so one that is only slow is still heard
- AND with nothing saved the first poll SHALL have the ordinary limit, because there is nothing to serve sooner

### Requirement: Isolate metric storage and fence recovery

Telemetry failure SHALL leave configuration available, retention SHALL preserve verified recovery points and recovery inspection SHALL start no live workers.

#### Scenario: Isolate metric storage and fence recovery

- WHEN a deployment separates rollups, rotates snapshots or rehearses recovery
- THEN telemetry failure SHALL leave configuration available, retention SHALL preserve verified recovery points and recovery inspection SHALL start no live workers

#### Scenario: Upgrading an existing core database

- WHEN the server opens the rollup database
- THEN legacy absolute rows SHALL be copied in transactions of at most 1,000 before deleting those rows from core
- AND repeats SHALL preserve a newer destination sample
- AND an unavailable destination SHALL prevent telemetry acknowledgements without preventing configuration polls
- AND background writes SHALL use a separate worker with one in-flight batch and a pending ceiling of 100,000 series

#### Scenario: Protect recovery points and audit evidence

- WHEN a scheduled backup and any requested replica have passed their restore drills
- THEN each destination SHALL retain the configured number of present, recognized generations and SHALL exclude manual and replaced files from deletion
- AND recovery-only mode SHALL require only the snapshot and key, inspect a disposable copy and exit before loading authentication settings, acquiring the writer, accepting traffic or dispatching jobs
- AND independent audit export SHALL verify the complete file by rereading it and SHALL NOT overwrite a destination or remove core evidence

### Requirement: Verify compact revision storage during recovery

Recovery SHALL verify revision readability on the isolated migrated copy before publishing a backup or replica.

#### Scenario: A database passes page checks with an unreadable revision

- WHEN a retained revision cannot be decoded, its normalized model or operation index has invalid JSON structure, or the original length disagrees with its recorded byte count
- THEN the drill SHALL fail without publishing the damaged copy or logging the payload
- AND successful rehearsal SHALL report the count of checked unpruned revisions, allowing legacy rows without a byte count and pending compilation without an index
