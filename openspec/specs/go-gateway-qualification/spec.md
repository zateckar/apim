# Go gateway qualification

## Purpose

Compare an independently deployable Linux Go instance with the Bun gateway on the same
control-plane catalog and blocking REST and SOAP workloads.

## Requirements

### Requirement: Activate a verified control-plane snapshot

The candidate SHALL activate a verified control-plane snapshot as one routing index.

#### Scenario: An instance receives a changed v6 poll document

- GIVEN a Go qualification instance has an authorized instance token
- WHEN the control plane sends the changed configuration
- THEN the instance SHALL fetch and verify the SHA-256 digests of the required compiled validation artifacts
- AND publish the new route index atomically without a process restart
- AND retain the current snapshot while a required artifact cannot be retrieved or verified
- AND stop accepting new exchanges if its credentials are rejected

### Requirement: Enforce blocking validation on the qualified contract subset

The candidate SHALL enforce the compiled blocking validation settings of a qualified operation.

#### Scenario: A request matches a qualified operation

- GIVEN an active SOAP 1.1 or REST route has one upstream and supported blocking body policies
- WHEN a request selects a supported operation
- THEN the instance SHALL check the request body against its compiled JSON Schema or WSDL-derived XSD before forwarding
- AND apply the operation's configured blocking validation to a successful response before sending it
- AND enforce the policy body cap for the decoded body and a shared inspection buffer budget
- AND return HTTP 400 for a schema-invalid request and HTTP 502 for a schema-invalid upstream response

#### Scenario: A route needs an unimplemented policy or schema construct

- GIVEN a deployed configuration contains policy units or required schema constructs outside the qualified subset
- WHEN a request matches an unsupported route or selected operation
- THEN the instance SHALL refuse it before sending it to the upstream

The qualification subset covers exact REST operation paths with typed closed JSON objects and
SOAP 1.1 simple sequences with built-in string elements. The qualification deployment
exercises identity and gzip origin responses. Fleet parity requires the Bun gateway's
additional policies, schemas, trust modes, telemetry and persistent offline startup.

### Requirement: Verify HTTPS backend identity and isolate client credentials

The candidate SHALL build a dedicated verified backend transport for each client identity.

#### Scenario: TLS or mTLS is configured by the control plane

- GIVEN a route requires backend verification and names an HTTPS URL
- WHEN the instance activates the route
- THEN it SHALL validate the server name and chain using system roots and current environment anchors
- AND wait for the configured client certificate material and matching leaf fingerprint before activating a changed snapshot
- AND isolate connections by snapshot trust and client identity
- AND refuse to use pools whose configured anchor or identity has expired

### Requirement: Forward explicitly unvalidated REST streams

The candidate SHALL stream exact REST operations with explicitly disabled request and response validation.

#### Scenario: Both validation directions are explicitly disabled

- WHEN a qualified exact REST operation forwards a request or response body
- THEN the gateway SHALL forward data incrementally while enforcing the configured request byte cap and exchange deadline
- AND reject unsupported WebSocket upgrades and passthrough policies
