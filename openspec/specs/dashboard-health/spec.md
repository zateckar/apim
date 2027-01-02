# dashboard-health Specification

## Purpose

Define the two screens that answer "how is it going": **Health Status**, which says whether the
estate is up, which part of it is not, and offers FixMe's diagnose-and-repair run for the selected
application, and the application **dashboard**, which says what needs attention and how much traffic
there has been, and the per-API health the APIs list draws beside each row. Plus the telemetry all of
them read from.

## Requirements

### Requirement: Match dashboard links to their destinations

The portal SHALL describe the wizard it opens and retain the environment of a health finding.

#### Scenario: A reader follows a dashboard shortcut

- GIVEN the general Publish API quick action
- WHEN a reader inspects the supported formats
- THEN it SHALL name REST with OpenAPI and SOAP with WSDL
- AND an explicit environment in a Health Status link SHALL open that environment's uptime strip when available without choosing a repair target
- AND observations under half a second old SHALL read as just now

### Requirement: Describe dashboard totals and recovery actions accurately

The platform SHALL describe dashboard totals and recovery actions accurately.

#### Scenario: The reader inspects totals or initiates recovery

- GIVEN the application dashboard or Health Status
- WHEN the reader inspects totals or initiates recovery
- THEN the dashboard SHALL label the cross-kind count and traffic table as resources, open application ownership from the count, and include truncated rows in the selected environment’s subscription total
- AND Refresh SHALL be the single retry control
- AND A failed read SHALL NOT imply an empty attention list
- AND Health Status SHALL name Telemetry and the diagnose and repair action and calculate rate limits only for answering replicas.

### Requirement: Keep displayed metrics tied to the selected window

The platform SHALL keep displayed metrics tied to the selected window.

#### Scenario: A time range changes

- GIVEN dashboard, telemetry or synthetic uptime data for one time range
- WHEN another range is selected
- THEN the previous metrics SHALL NOT be labelled as results for the new range

#### Scenario: Rate-limit arithmetic shows no live replicas

- GIVEN an environment reporting zero live replicas
- WHEN its fleet arithmetic renders
- THEN the multiplier SHALL be zero, without substituting one
- AND an unread replica inventory SHALL NOT be presented as zero replicas
- AND the arithmetic SHALL render as a collapsed aside rather than a panel of its own, because it
  is reference that reads the same whether or not anything is wrong, and as a card at the foot of a
  status page it carried the weight of the thing somebody came to read

### Requirement: Probe each component on its own timer

The platform SHALL probe each component on its own timer.

#### Scenario: A gateway is registered or removed while the control plane runs

- GIVEN a control plane that has been running for a while
- WHEN a gateway is registered
- THEN its probes SHALL start within one fleet-probe interval, without a restart or a manual refresh
- AND a removed gateway's probes SHALL stop

#### Scenario: The Health screen is opened

- GIVEN a caller opening Health Status
- WHEN the snapshot is assembled
- THEN it SHALL be assembled from the **latest result of each probe**, not by running every check on
  demand
- AND the reason SHALL be twofold: an expensive or hung check must not make the screen hang, and a
  screen being watched must not turn into a load generator against a gateway that is already
  struggling
- AND the server SHALL declare the polling interval, because it knows how often its own probes run
  and a browser polling faster would only re-read the same snapshot
- AND a poll that fails SHALL leave the last snapshot on screen with the error and the snapshot's own
  time, because this is the screen that is open during an outage

#### Scenario: A probe throws

- GIVEN a check that raises an unexpected error
- WHEN it is caught
- THEN the previous answer SHALL be kept
- AND every check SHALL map its **own** failures onto a `down` item with the reason, so the catch is
  only a safety net
- AND the honest thing for a safety net to do SHALL be to leave the last real observation alone
  rather than invent a verdict

#### Scenario: The database cannot be read when the monitor starts

- GIVEN a monitor that has not yet found the estate's gateways
- WHEN the database cannot be read
- THEN the database SHALL be reported `down` with the reason from the first round, because which fixed
  components are probed SHALL NOT depend on finding the gateways
- AND the gateways found last SHALL be kept while they cannot be read, and SHALL appear in the first
  round after the database answers again

#### Scenario: A gateway's published address answers

- GIVEN a gateway with a published address
- WHEN the address gives any HTTP answer
- THEN it SHALL be `up`, and the message SHALL say that the address answers, with the status, and that no
  route was called, because an ingress can answer by itself while the gateway behind it is unavailable

#### Scenario: A manual refresh is requested

- GIVEN the Refresh action
- WHEN it is pressed
- THEN a fresh probe round SHALL be requested explicitly
- AND requests that arrive during a round SHALL share it, and one within five seconds of its end SHALL
  be given its results, because anybody signed in can ask and each round calls every external system
- AND the button SHALL say it is probing while in flight
- AND the periodic re-read SHALL NOT change or disable the button, and SHALL pause while the page
  is hidden, because a button that turns into "Probing…" on its own every thirty seconds cannot be
  pressed when somebody reaches for it

### Requirement: `disabled` is a third state, and it is not `down`

The platform SHALL distinguish disabled systems from unreachable systems.

#### Scenario: A gateway has no address registered

- GIVEN a gateway nobody has given a public address
- WHEN it is probed
- THEN it SHALL be `disabled`, with a message saying so
- AND it SHALL be excluded from the environment's verdict
- AND the reason SHALL be that rolling it into "down" produces a red environment nobody can fix

### Requirement: Roll each environment up into one verdict

The platform SHALL roll each environment up into one verdict.

#### Scenario: An environment is summarised

- GIVEN an environment's components
- WHEN the rollup is computed
- THEN the verdict SHALL be `healthy`, `degraded`, `down` or `unknown`
- AND the components that are down SHALL be listed by label under the verdict
- AND the count SHALL read "`up`/`probeable` components up", with any disabled components named
  separately

#### Scenario: A gateway refuses its configuration while it answers

- GIVEN a live replica that reports it could not activate its gateway's current configuration
- WHEN the environment's card renders, for any signed-in reader
- THEN it SHALL name the gateway and say that recent changes may not be live there
- AND the verdict SHALL NOT change, because it answers whether the components respond
- AND the reason for the refusal SHALL stay on the replica list, which is an administrator's (ui-review D24)

#### Scenario: An environment has nothing to probe

- GIVEN a chain stage with no gateway registered
- WHEN its verdict is computed
- THEN it SHALL be `unknown`, presented as "Not deployed"
- AND `unknown` SHALL be understood as the honest answer rather than a failure to compute

### Requirement: Name components in the estate's own vocabulary

The platform SHALL name components in the estate's own vocabulary.

#### Scenario: The component matrix renders

- GIVEN a snapshot
- WHEN the matrix renders
- THEN components SHALL be grouped as **Gateways** (the fleet and each gateway's published address),
  **Platform** (the control plane and its database), **External systems** (the log index and the six
  surrounding systems), and **Other** for anything a group did not claim
- AND an "Other" group SHALL exist so a probe added later shows up somewhere rather than vanishing
- AND each row SHALL show its status, its environment where it has one, its label, its latency or its
  failure message, and how long ago it was checked
- AND the status SHALL be written *Up*, *Down* or *Not configured*, the last in the hero's own words
  for `disabled`, rather than the column value in capitals
- AND the groups SHALL be **sections of one panel** — a heading and a rule each, not a panel nested
  in a panel: they are one subject — every probe the control plane ran — and four cards in a page
  of cards read as four subjects

#### Scenario: A component was not really contacted

- GIVEN a simulated probe
- WHEN it renders
- THEN it SHALL be tagged as simulated
- AND it SHALL never be counted as evidence

#### Scenario: Latency is shown

- GIVEN a component that answered
- WHEN its latency renders
- THEN it SHALL be toned: at or above one second is a failure signal, at or above 300 ms is a
  warning, below that is fine
- AND the reason SHALL be that a gateway answering in over a second is not down, and is not fine

### Requirement: Open Health Status to everybody, and gate only the error text

The platform SHALL open Health Status to everybody, and gate only the error text.

#### Scenario: A non-administrator opens Health Status

- GIVEN any signed-in user
- WHEN they open Health Status
- THEN the hero verdicts, the uptime strips and the component matrix SHALL be shown
- AND the reason SHALL be that which environment is healthy is what decides whether a publisher
  promotes this afternoon, and a screen only administrators can read makes them ask in chat

#### Scenario: The page's links are offered

- GIVEN Health Status
- WHEN its toolbar renders
- THEN *Traffic & errors* (Telemetry) and *Manage gateways* (Gateways) SHALL be offered to an
  administrator only, as links drawn as buttons, beside Refresh
- AND a member SHALL be offered Refresh alone, because both destinations are administrators' screens
  and a link that ends in "this screen is for administrators" is not somewhere to go

#### Scenario: A failed check quotes an internal host

- GIVEN a `down` component whose error text names an internal address
- WHEN it is served
- THEN that text SHALL be shown only to an administrator
- AND the gate SHALL be applied on the **server**

#### Scenario: The convergence detail is read

- GIVEN Health Status
- WHEN it renders below the matrix
- THEN what configuration each gateway's replicas are running, and anything one has refused, SHALL
  be shown to administrators only
- AND the gate SHALL be on the server as well: `GET /api/targets/:environment/instances`, which lists
  each replica with its process report, SHALL be an administrator's read, as `/api/telemetry/instances`
  is. A member keeps the counts `/api/environments` carries
- AND `GET /api/targets/:environment/health` SHALL give a member the same counts and each gateway's sync
  state, with no replicas, no gateway digests and no names of the replicas that are behind
- AND the replicas SHALL be listed under the gateway they belong to, each gateway a section of its
  environment's panel with its sync state, whether it is paused, its routes and its digest, because a
  disagreement between replicas lives in one gateway rather than in the environment
- AND a replica's state SHALL be the chip `platform-administration` defines
- AND each gateway's name SHALL link to that gateway's page, which is where its replicas are minted and
  revoked and its settings are read (`platform-administration`, *A gateway has a page of its own*);
  the replica table itself SHALL be the one component the gateway's page also draws

### Requirement: Show availability over a window, and say when it is simulated

The platform SHALL show availability over a window, and say when it is simulated.

#### Scenario: The uptime panel renders

- GIVEN a chosen environment and a range of `1h`, `6h`, `24h` or `48h`
- WHEN the panel renders
- THEN each monitor SHALL show an availability strip, and its availability percentage; the average
  response time SHALL be in each bucket's description rather than in an *avg · peak* line that
  restated the strip (ui-review D5)
- AND a bucket with no data SHALL say "no data" rather than a count, because the difference between
  "nobody checked" and "every check passed" is the one thing a grey mark has to convey
- AND a failed bucket's error text SHALL be shown only to administrators
- AND the strip and the response-time chart SHALL each have a text alternative that summarises them,
  and the failed intervals SHALL be listed for a screen reader, because a tooltip is reachable only
  with a pointer
- AND the environment and the range SHALL each be one segmented control, the portal's shared one,
  with the environment written as its label (`DEV`) and the range as `1 h`, `6 h`, `24 h`, `48 h`
- AND every stage of the chain SHALL be offered, one with no gateway disabled with the reason written
  under the control, so an estate with two gateways does not read as an estate with two environments

#### Scenario: The history is generated rather than observed

- GIVEN the mock provider
- WHEN the uptime panel renders
- THEN it SHALL say the strips are simulated, that nothing was checked, and that the history is
  generated from the registered gateways
- AND to an administrator only it SHALL name `LOGS_PROVIDER=elk` with `ELK_URL` as what reads the
  real uptime index, because the fix is a variable on the control plane's host and a member told to
  set it has been handed somebody else's task
- AND the uptime index SHALL be separate from the access index, because a heartbeat writes one
  document per check and mixing them would make every request-count aggregation wrong

#### Scenario: The environment has no gateway

- GIVEN an estate with nothing registered
- WHEN the uptime panel renders
- THEN it SHALL say so rather than showing an empty chart
- AND an administrator SHALL be offered *Add a gateway*; a member SHALL be told that an
  administrator adds one, with no action they cannot take

### Requirement: Serve the application dashboard from one endpoint

The platform SHALL serve the application dashboard from one endpoint.

#### Scenario: Explore dependencies

- WHEN a reader opens Integrations on demand
- THEN the separate management view SHALL show the application map, quality and migrations for the selected environment
- AND administrators SHALL also be able to select the estate and configure its checks
- AND selecting the estate SHALL keep dependencies first and SHALL NOT load upgrade controls or outbox repair

#### Scenario: The dashboard identifies work

- WHEN an owned resource has a revision
- THEN the never-released warning SHALL require no release in any environment, irrespective of the selected stage
- AND a failed release SHALL keep its own stage-specific diagnostic
- AND a nonzero attention count SHALL focus the attention heading below the sticky bar, before traffic detail and integrations
- AND a zero or unread count SHALL offer no jump
- AND an empty traffic table SHALL offer the widest window, and nothing once that is the one shown (ui-review D22)

#### Scenario: The dashboard is loaded

- GIVEN an application and an environment
- WHEN the dashboard loads
- THEN **one** endpoint SHALL answer, with a block per role the reader has
- AND the reason SHALL be that five endpoints a screen fans out to are five chances for two numbers
  on one page to disagree about what "now" means

#### Scenario: Traffic is summarised

- GIVEN a window
- WHEN traffic is summarised
- THEN it SHALL be **three** numbers — served, refused by the gateway, and failed upstream — with
  the error rate defined beside them
- AND *failed upstream* SHALL mean a `4xx` or `5xx` the backend itself answered, and *refused by the
  gateway* any answer the gateway wrote, including the one for a backend that timed out or could not
  be reached; every screen that names them SHALL say so in the same terms
- AND a single "errors" figure SHALL NOT be used, because a gateway `429` and a backend `500` are
  different signals and one figure hides which is happening

#### Scenario: A trend is shown

- GIVEN a window whose preceding window is not fully inside retention
- WHEN the trend is computed
- THEN the previous figure SHALL be `null` rather than wrong, the response SHALL say the trend is
  unavailable, and the screen SHALL omit the delta
- AND an unchanged figure SHALL show no trend, one that was zero SHALL say *new*, and one that was
  below ten or changed tenfold or more SHALL name the figure it started from instead of a percentage

#### Scenario: A list is long

- GIVEN attention rows, top APIs or subscriptions
- WHEN they are returned
- THEN each list SHALL be bounded — at most 50 attention rows per block, 10 top APIs, 50
  subscriptions — with a truncation count beside it

#### Scenario: The reader's roles are described

- GIVEN an application that owns nothing
- WHEN the dashboard renders
- THEN the blocks SHALL describe the **data** the reader has, and the navigation SHALL still offer
  publishing
- AND the reason SHALL be that an application which owns nothing still needs the screen that
  publishes its first API

### Requirement: Make traffic drillable

The platform SHALL make traffic drillable.

#### Scenario: A traffic row is followed

- GIVEN the dashboard's per-API traffic table
- WHEN a row is activated
- THEN it SHALL open that API's workspace on the Logs panel, filtered to the same environment and
  window
- AND the row SHALL be a link whose address carries both, as
  `/{application}/apis/{resourceId}?tab=logs&sinceMin={window}`, so the window survives a new tab
  and a copied address as well as a click

#### Scenario: The window is changed

- GIVEN the dashboard's window control
- WHEN it changes
- THEN every figure, trend and list on the page SHALL be recomputed against the same window
- AND `DASHBOARD_DEFAULT_SINCE_MIN` SHALL be the default: until a reader chooses a window the
  request SHALL name none, and the control SHALL show the window the response reports
- AND a chosen window SHALL be remembered in the browser as a display preference
- AND the time-range control SHALL sit above the dashboard figures, since it governs the whole page rather than only the traffic table

#### Scenario: Attention is listed on the dashboard

- GIVEN attention rows for the reader, or a first-run *Start here* list
- WHEN the dashboard renders them
- THEN both SHALL use the portal's one attention list, grouped by severity with each row's call to
  action, rather than a second rendering of the same rows

#### Scenario: The dashboard greets and offers where to start

- GIVEN the application dashboard
- WHEN it renders
- THEN under the shell's heading it SHALL greet the reader as the predecessor did — *Good morning*,
  *afternoon* or *evening* and a first name taken from the email's local part (skipping markers such
  as `ext.` and numbers), else the display name, else the username — with a **Refresh** that re-reads the dashboard; it
  SHALL NOT restate the application and environment, which the picker and the switcher beside it
  already say (ui-review D2)
- AND below the figures it SHALL offer the predecessor's *Quick actions*, grouped APIs (Publish API,
  Subscribe to a product) and Kafka (Publish topic, Subscribe to topic), each a link resolved through the route table; *Subscribe to a product* SHALL lead to
  the Catalog and say so, because a subscription is to a product chosen there, never to one API
  (ui-review D11)
- AND it SHALL NOT offer the predecessor's Global group (Browse the Catalog, Check health), which were
  the sidebar's Catalog and Health Status under other names (ui-review D6)
- AND the page head SHALL NOT carry a second *Publish* link beside the quick action that already
  offers it

### Requirement: Serve per-API health for one application's list

The platform SHALL serve per-API health for one application's list.

#### Scenario: The APIs list asks for its health

- GIVEN an application and one environment
- WHEN the APIs, MCP Servers or A2A Agents list loads
- THEN `GET /api/dashboard/resources?applicationId=&environment=&sinceMin=` SHALL answer once, with
  one item per API the application publishes, including the ones with no traffic, restricted to the requested identifiers when supplied
- AND `environment` SHALL be required and SHALL be one of the promotion chain, never `all`, because a
  total across the chain matches no row on the list
- AND `sinceMin` SHALL default to 1440 — or to telemetry retention when retention is shorter — and an
  explicit value past retention SHALL be a `400` naming the ceiling, never a clamp
- AND the response SHALL name the application, the environment and the window it answered
- AND the address SHALL sit under `/api/dashboard` rather than `/api/resources`, because
  `/api/resources/:id` is matched first and would read `health` as an id

#### Scenario: Each API's figures are the dashboard's

- GIVEN a window
- WHEN an item is computed
- THEN it SHALL be aggregated through the shared traffic reader, so a row
  and the dashboard's traffic table cannot disagree
- AND it SHALL carry requests, gateway rejections and upstream errors as **separate** counts
- AND it SHALL carry the gateway-rejected share and the upstream-failed share, each `null` when there
  are no requests, because a share of nothing is not 0%
- AND it SHALL carry a series of 24 request counts, one per equal slice of the window
- AND the reason is that a 429 the gateway produced and a 500 the backend produced are different
  signals, and one combined figure hides which one an owner has to act on

#### Scenario: A caller outside the application

- GIVEN a signed-in caller who is neither a member of the application nor an administrator
- WHEN they request its health
- THEN the response SHALL be `200` with `visible: false`, and every figure SHALL be the telemetry
  scope's zero
- AND an unknown application SHALL be `404`, and a missing `applicationId` SHALL be `400`
- AND the reason is the one authorization rule: the endpoint is readable by anyone, and the traffic
  is hidden by the telemetry scope, which `visible` names so a zero is not read as a quiet API

#### Scenario: The list is not bounded by the dashboard's caps

- GIVEN an application that publishes more APIs than the dashboard's top ten
- WHEN its health is returned
- THEN every owned API SHALL be an item, because the list it serves is not capped
- AND `truncated` SHALL signal incomplete evidence during a store failure or migration

### Requirement: Aggregate telemetry on the control plane, bounded

The platform SHALL aggregate telemetry on the control plane, bounded.

#### Scenario: Instances report

- GIVEN telemetry arriving on the gateway poll
- WHEN it is accepted
- THEN it SHALL be flushed into rollups on `TELEMETRY_FLUSH_INTERVAL_SEC`
- AND only the windows the control plane names in `acceptedWindows` SHALL be considered taken over
- AND a closed window SHALL be named there only once it is stored, on a later poll than the one that
  brought it, so a control plane that stops before its flush loses nothing
- AND runs past `MAX_RUNS_PER_INSTANCE_WINDOW` SHALL share one row to which each adds its closed window
  once, however often it is re-sent
- AND that shared row SHALL be exact only while one control plane process lives: a restart of it within
  the hour of such a crash loop MAY lose or repeat the shared runs' counts, which is accepted

#### Scenario: A telemetry worker stops answering

- GIVEN the worker that writes or reads the telemetry file does not answer within its deadline
- WHEN the deadline passes
- THEN it SHALL be replaced, the unwritten batch SHALL be kept for the next flush, and a waiting query
  SHALL fail rather than wait

#### Scenario: A telemetry flush rolls back

- GIVEN a batch of accepted windows that SQLite could not commit
- WHEN subsequent reports arrive
- THEN the control plane SHALL retain the failed batch and acknowledge no further telemetry windows
  until that batch commits, so a prolonged write failure cannot grow the buffer without bound
- AND configuration polling and quota reporting SHALL continue independently

#### Scenario: Telemetry is queried

- GIVEN a telemetry query
- WHEN it runs
- THEN it SHALL aggregate all matching retained minutes in the selected window and bound memory by streaming uncovered detail
- AND rows older than `TELEMETRY_RETENTION_HOURS` SHALL have been pruned

#### Scenario: The estate's telemetry is read

- GIVEN an administrator
- WHEN they open Telemetry
- THEN calls per minute across the estate SHALL be shown, split into served, refused by the gateway
  and failed upstream, with breakdowns by resource, by consumer and by instance
- AND the window SHALL be chosen with the shared segmented control above everything it governs, and
  a window with no traffic SHALL say so with an action rather than draw an empty chart
- AND a quiet window SHALL omit confirmed empty resource and consumer breakdowns while retaining replica evidence and independent read errors
- AND the chart's time labels SHALL be in the reader's local time, as every other time in the portal
  is, rather than cut out of the UTC timestamp
- AND the per-instance breakdown SHALL be titled **By replica** and give each replica's gateway,
  grouped by gateway, because it counts replicas and was titled as though it counted gateways; a
  replica whose gateway the fleet read cannot place SHALL be listed last with no gateway rather
  than a guessed one
- AND the screen SHALL disclose incomplete evidence during migration or a storage failure

#### Scenario: Validation at the gateways is read

- GIVEN replicas reporting validation counters on their poll
- WHEN Telemetry renders
- THEN it SHALL sum them across the environment's replicas: refused in blocking mode, passed with a
  warning, not sampled, shed at the blocking validation budget, answered by the backend with more than
  the body limit, and without a compiled schema
- AND it SHALL say that these are counts since each replica's last report rather than figures for the
  selected window, because every other number on the page is governed by the window
- AND a shed or schema-less request SHALL be raised as an error naming where to act — Gateway
  settings for the budget, Health Status for a replica's activation
- AND an answer over the body limit SHALL be a warning that gives that reason and names the limit, not the
  budget, as what to change
- AND the reason it lives here rather than on Global policy SHALL be that it is a reading of the
fleet at run time, and among the global rules it read as one of them

#### Scenario: Latency is shown

- GIVEN a set of rollup rows
- WHEN their latency is summarised
- THEN the total the caller waited and the share spent inside the gateway SHALL both be offered,
  each as its own percentile over its own histogram rather than one subtracted from the other
- AND the gateway's share SHALL be shown beside the total wherever the total is — the dashboard's
  latency figure, the Telemetry totals, and every breakdown row — so "is it us or the backend" is
  answered on the screen rather than by exporting the numbers
- AND a percentile SHALL be labelled approximate, because it is interpolated inside a bucket
- AND the screen SHALL say that the smallest bucket is 0.25 ms, so a gateway faster than that reads
  as a floor rather than as a measurement
- AND where a figure is computed over only the requests that carried a backend duration, the count
  it was computed over SHALL be stated rather than the series total

#### Scenario: A gateway folded series past its cap

- GIVEN traffic a gateway reported in its overflow series
- WHEN totals are read
- THEN it SHALL count as requests and as `unclassified`, and SHALL NOT count as served, refused or failed
- AND the error rate SHALL be the share of the requests whose outcome is known, and SHALL be unknown rather
  than zero when there are requests and no outcome of any is known
- AND the screen SHALL give their number as a figure of its own

### Requirement: Diagnose and repair a deployment from Health Status

The platform SHALL diagnose and repair a deployment from Health Status.

#### Scenario: Health Status renders its FixMe section

- GIVEN any signed-in user on Health Status
- WHEN the page renders
- THEN below the verdicts, the uptime strips and the component matrix it SHALL carry a *Diagnose and
  repair* section for the selected application, as `integrations-and-mocks` defines it
- AND the section SHALL sit above the administrators' convergence detail, because it is the part of
  the page a member acts on
- AND every result SHALL be marked simulated while the surrounding systems are mocked

#### Scenario: A member runs FixMe

- GIVEN a member of the selected application
- WHEN they start a run
- THEN it SHALL be accepted, under the one authorization rule — a member may change what their
  application owns, and its deployment is that
- AND a caller who is not a member of the application SHALL be refused by the control plane
- AND a reader in no application SHALL be told so, with a link to their account, rather than offered
  a control that would be refused

#### Scenario: FixMe is run in the last stage

- GIVEN the last environment of the chain chosen in the *Diagnose and repair* section
- WHEN a run is started
- THEN a dialog naming the application and the environment SHALL ask first, because a run repairs
  as well as diagnoses and the last stage is where real consumers call
- AND earlier stages SHALL start on one click

### Requirement: Keep dashboard and telemetry context consistent with the shell

The platform SHALL keep dashboard and telemetry context consistent with the shell.

#### Scenario: A person belongs to several applications

- GIVEN a selected application in the portal
- WHEN its dashboard is loaded
- THEN the request SHALL include `applicationId` and the owner and consumer blocks SHALL be scoped to that application
- AND platform attention SHALL remain available to administrators
- AND an unknown application SHALL return 404, and a non-administrator requesting an application outside their memberships SHALL receive 403
- AND omitting `applicationId` SHALL retain the existing caller-wide aggregation for API clients

#### Scenario: The Telemetry environment changes

- GIVEN Telemetry is open
- WHEN the shell environment changes
- THEN its summary and all breakdowns SHALL query that environment
- AND the page SHALL have no independent environment picker that could disagree with the shell

### Requirement: Filter traffic before bounding it

Resource ownership SHALL restrict aggregation before any result limit and unavailable or incomplete evidence SHALL be signalled.

#### Scenario: Filter traffic before bounding it

- WHEN a member requests traffic for a time range
- THEN resource ownership SHALL restrict all traffic figures before the top-ten limit

#### Scenario: The earlier comparison period is incomplete

- WHEN metrics are migrating or unavailable
- THEN the response SHALL flag partial coverage even when no authorized samples remain and suppress the previous figure and trend

### Requirement: Count visible subscriptions before limiting the dashboard

The dashboard SHALL count every subscription in the selected scope and apply its active-state attention limit independently.

#### Scenario: An active subscription behind terminal history

- GIVEN one active subscription behind 220 newer revoked subscriptions for the same consumer
- WHEN the consumer reads the dashboard
- THEN the subscription list SHALL show 50 rows, report 171 more and still evaluate the active subscription for attention

### Requirement: Expose pending fleet projections

Fleet status SHALL expose pending summaries and their generation timestamps. Retained telemetry totals SHALL track inserts, updates and retention deletes.

#### Scenario: Expose pending fleet projections

- WHEN the dashboard lacks a current projection
- THEN it SHALL request refresh in the background and mark convergence pending until current counts and digests are available

#### Scenario: Request health for the visible API versions

- WHEN a list supplies repeated `resource` identifiers to the application health endpoint
- THEN the server SHALL restrict results to those identifiers within the specified application before aggregating traffic or route errors
- AND the selection SHALL preserve the caller's existing visibility restrictions

### Requirement: Preserve exact minute evidence in compact telemetry storage

The separate metrics database SHALL store minute samples with integer dimension keys and lossless sparse histograms. Configuration, quota and usage observation SHALL remain independent.

#### Scenario: An absolute sample is retried or upgraded

- WHEN a series arrives again or is copied from either legacy store
- THEN the latest absolute values SHALL count once and migration SHALL never replace a newer sample
- AND the dashboard SHALL retain minute boundaries, application scope, outcome and status splits, bytes, maxima, both histograms and backend denominators throughout detail retention
- AND a failed store or unfinished transfer SHALL signal partial evidence

#### Scenario: Minute detail expires

- WHEN longer hourly retention is configured
- THEN only expired detail SHALL feed separate per-API UTC hour totals without subscription or replica identifiers
- AND completed hours SHALL be available to administrators without adding them to minute queries or popularity
- AND replay of expired samples SHALL never inflate the archive
- AND a configured SQLite page budget SHALL limit database growth and surface a failed write as partial evidence without evicting current detail

### Requirement: Read complete retained traffic windows

The dashboard, API health, service objectives and telemetry breakdowns SHALL use all matching retained samples. Request volume SHALL NOT shorten the requested window. The production server SHALL perform large detail reads outside the control-plane request thread.

#### Scenario: An estate exceeds 200,000 matching samples

- WHEN a reader selects one or all environments and a window up to detail retention
- THEN totals, the minute series and rankings SHALL reflect all authorized samples in that window
- AND the platform SHALL merge histogram counts before computing approximate percentiles
- AND top APIs SHALL be ranked after combining the selected environments
- AND a preceding period within retention SHALL use the same snapshot with no overlap

#### Scenario: Summary data is missing or changes

- WHEN a minute arrives late, is replaced, is migrated or expires
- THEN affected summaries SHALL be invalidated in the same transaction
- AND readers SHALL use exact minute evidence for any uncovered portion without double counting
- AND a configured storage budget SHALL prioritize detail over rebuildable summaries

#### Scenario: Membership changes after aggregation

- WHEN a reader selects an application or requests API health
- THEN current resource ownership SHALL restrict both periods, rankings and sparklines
- AND the no-route bucket and deleted resources SHALL remain visible only to unfiltered administrators
