# gateway-deployment Specification

## Purpose

Upgrade one Linux Compose gateway host at a time behind an operator's traffic director.
The control plane and site secrets have independent lifetimes.

## Requirements

### Requirement: Publish the tested gateway and ingress together

Each release SHALL distribute the same archive qualified by CI, its SHA-256 and a host command.

#### Scenario: A candidate reaches publication

- WHEN CI packages a version
- THEN the manifest SHALL bind the version, immutable gateway and NGINX image references, Compose files, ingress template, njs filter and host command by digest
- AND CI SHALL exercise that archive before promotion, including a real request through TLS
- AND the two services SHALL retain separate CPU weights, health checks and mounts
- AND site settings, keys, token and persistent state SHALL stay outside the archive

#### Scenario: Qualifying a gateway runtime change

- WHEN the runtime base changes
- THEN qualification SHALL compare image sizes, software inventories, vulnerability scans and request performance using the same gateway workload
- AND a rolling rehearsal SHALL send continuous traffic through a second healthy replica during replacement

### Requirement: Verify one host before returning traffic

The host command SHALL serialize changes and support upgrade, status and rollback without a checkout.

#### Scenario: An operator selects a release

- WHEN given a version or local archive and trusted checksum
- THEN the command SHALL verify the archive, version and supported compatibility generation before using its contents
- AND it SHALL validate Compose, stage missing images and check the rendered ingress and TLS material before draining
- AND it SHALL require a successful site drain hook before applying changes, preserve gateway state and leave unchanged services running
- AND it SHALL require healthy containers and a successful site probe through this host's HTTPS ingress before requesting traffic again
- AND status SHALL identify current and previous releases and show service status

#### Scenario: Replacement fails or the host command is interrupted

- WHEN application or verification fails after draining
- THEN the command SHALL report failure and restore and verify the last compatible installed bundle before returning traffic
- AND without a verified fallback it SHALL leave the host drained
- AND an interrupted deployment SHALL remain visible in status and require explicit recovery before another upgrade

#### Scenario: Resuming traffic has an uncertain result

- WHEN the resume hook fails after verification
- THEN the command SHALL retain recovery information, return a failure and require another drain before replacing any service
- AND recovery SHALL target the last committed release or retry the pending installation if there is none

#### Scenario: An operator rolls back

- WHEN a previous compatible bundle is available
- THEN rollback SHALL use the same checks, drain and verification as upgrade without depending on the release server
- AND it SHALL never restore control-plane databases, change site credentials or delete volumes
