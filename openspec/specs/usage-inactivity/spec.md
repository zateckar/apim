# usage-inactivity Specification

## Purpose

Identify idle APIs and consumer subscriptions and let their owners recover access before irreversible cleanup.

## Requirements

### Requirement: Measure usage separately from quota and retention

The control plane SHALL retain the latest observed gateway use of each published REST or SOAP API version across environments and each active consumer subscription in its own environment.

#### Scenario: A product contains two APIs

- WHEN a gateway reports a positive served or upstream call to one member using a valid subscription
- THEN the call SHALL advance only that API and that subscription, even on replay or out-of-order delivery
- AND an anonymous served call SHALL count only for the API
- AND a refused key, unrelated product or other environment SHALL NOT supply evidence for a subscription

#### Scenario: Incomplete observation

- WHEN history is short, a selected gateway lacks recent reporting, dedicated evidence is unavailable or usage identities were lost
- THEN the inventory SHALL distinguish incomplete observation from inactivity and withhold automatic suspension
- AND a newly tracked, first published, activated or restored item SHALL receive a full observation period

### Requirement: Warn owners before reversible suspension

The service SHALL default to observation only and expose configurable positive day counts for inactivity, warning, suspension and final notice, defaulting to 180, 30, 90 and 30 respectively.

#### Scenario: A warning becomes due

- GIVEN enforcement enabled and sufficient quiet history
- WHEN a scheduled pass finds an idle subject
- THEN it SHALL notify the API publisher or subscription consumer once through Mail and the bell, including the minimum grace period and, once handed off, the earliest suspension date
- AND suspension and deletion SHALL require successful external mail handoff for the current warning and final notice respectively, with full grace from handoff
- AND renewed use or an authorized keep action SHALL cancel the warning
- AND while disabled the service SHALL NOT send warnings or final notices, suspend or delete

#### Scenario: The warning expires without use

- WHEN the full warning has elapsed and eligibility still holds
- THEN the gateway projection SHALL omit only the affected routes or subscription, preserving releases, approvals, key expiry and other product members
- AND the owner SHALL receive a suspension notice and be able to reactivate, even when enforcement is
  disabled after the suspension and before the notice was delivered
- AND reactivation SHALL NOT revive revoked grants or withdrawn releases
- AND policy transitions SHALL be audited and committed with their notices

### Requirement: Reserve deletion for explicit administrator review

An API SHALL remain recoverable after a final warning until an administrator confirms a currently eligible deletion.

#### Scenario: A suspended API reaches its retention limit

- GIVEN every required replica has confirmed the configuration removing access after the suspension request
- WHEN the suspension period measured from that confirmation elapses with fresh coverage
- THEN final notice and deletion SHALL both require current confirmation
- AND the owner SHALL receive a final notice with a fresh full grace period, even after scheduler downtime
- AND only after that period SHALL the administrator be able to confirm the same suspended version by name after seeing the impact
- AND no timer SHALL delete anything or move a subscription into deletion review

### Requirement: Make usage actionable

The portal SHALL show administrators a filtered, paged inventory and give owners access to their own items.

#### Scenario: A recipient follows a notice

- WHEN a recipient opens the usage page
- THEN they SHALL see the affected name, scope, owner, last use, stage, deadline and available action
- AND the server SHALL check the current owner or administrator for each action

### Requirement: Qualify evidence before taking action

The control plane SHALL store the latest control-plane receipt time of dedicated gateway usage. The initial observation horizon SHALL start at migration or creation. The service SHALL exclude platform applications, managed Kafka API proxies and unpublished drafts.

#### Scenario: A product spans placements

- WHEN computing the observation horizon
- THEN an API SHALL use all current placements across environments and selected targets, and a subscription SHALL use its product's published placements in its environment
- AND each required target SHALL have fresh coverage from every non-revoked replica and be unpaused
- AND the control plane SHALL durably accumulate verified quiet time per subject even with enforcement off, counting only the intersection of covered intervals since creation, first publication, recovery or last use
- AND the inventory SHALL show accumulated time once it reaches a whole day and flag incomplete reporting
- AND it SHALL call a decision paused only while enforcement is on, and tell only an administrator to check the gateways
- AND it SHALL list an item's environments in promotion order

#### Scenario: An older control plane or gateway is upgraded

- WHEN upgrading from schema 40 or 41
- THEN the migration SHALL preserve positive usage and existing suspensions, discard simulated deadlines and start verified accumulation from the first qualifying report
- AND a gateway without dedicated reporting SHALL still contribute positive calls but SHALL NOT provide evidence of silence

#### Scenario: Rolling restart, replica retirement or repeat publication

- GIVEN 179 verified quiet days
- WHEN a process restarts, a replica is replaced or retired, counters drop, reporting stops or an existing version is redeployed
- THEN prior verified time SHALL survive and only new verified intervals SHALL accrue
- AND a process replacement SHALL checkpoint the previous fresh intersection even between scheduler passes
- AND a healthy peer SHALL NOT backfill the blind interval of a retired replica
- AND one additional verified day SHALL satisfy the default inactivity threshold
- AND an existing warning SHALL remain actionable during a gap without advancing toward suspension

#### Scenario: A decision overlaps a report

- WHEN a warning expires
- THEN the timer SHALL allow two additional minutes and require fresh, matching active configuration and a new acknowledged usage barrier from every required replica
- AND an unconfirmed barrier or an unresolved usage loss SHALL block enforcement
- AND any increase to the last known use after a warning SHALL cancel the warning or automatically reverse a workflow suspension when still permitted
- AND a transfer SHALL clear the former owner's actionable notice and restart retention without lifting an existing suspension

#### Scenario: The usage inventory is filtered

- WHEN an administrator drills into a version
- THEN the server SHALL filter product relationships by membership before paging and label use as product-wide
- AND individual filters SHALL support kind, ID, usage stage and a name, environment or application search
- AND restoration SHALL reject an obsolete notice and restart observation without fabricating a call
- AND administrator confirmation SHALL bind the current notice, resource identity, name, version, application, releases, last use, deadline, affected product counts and all revisions including drafts and edits

### Requirement: Separate admission evidence from metrics

A capable replica SHALL report admitted backend attempts and cache hits with the API version and, when authorized, subscription and product from the serving snapshot. The service SHALL validate the authenticated target and environment and retain historical placement and membership relationships for delayed reports.

#### Scenario: An exchange crosses a poll or product edit

- WHEN a stream remains open, a route moves or a member leaves a product before delivery
- THEN use SHALL protect the original API and active grant even before completion
- AND a refused key or CORS preflight SHALL NOT count
- AND retries SHALL NOT overwrite newer calls or advance last use on duplicate receipt

#### Scenario: Busy or changing fleet

- WHEN chart aggregation overflows, runs behind, is disabled, or reports a skewed clock, or an unrelated edit changes the digest
- THEN quiet time SHALL accumulate using control-plane time between healthy dedicated reports, independently of chart delivery and configuration convergence
- AND partial batches SHALL preserve the last completed checkpoint
- AND the review timer SHALL vary its position within the minute so periodic updates cannot always coincide with the decision check
- AND unresolved loss SHALL block automation and target deletion until an administrator reviews it and starts fresh observation on the affected subjects, even after a membership change
- AND administrators SHALL see stale replicas requiring recovery or explicit retirement after draining traffic

#### Scenario: A call races suspension

- WHEN a warning expires and sufficient verified grace has accrued
- THEN each required replica SHALL complete a fresh usage round requested after eligibility before suspension
- AND positive evidence SHALL cancel pending removal and automatically lift only a workflow overlay on still-authorized grants and valid publications
- AND a failed publication check SHALL preserve suspension and block deletion
- AND an inactive or withdrawn release SHALL NOT be republished by late evidence
