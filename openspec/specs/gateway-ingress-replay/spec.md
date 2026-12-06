# Gateway ingress replay

## Purpose

Recover bounded POST requests from gateway transport failure when the operation has an explicit, atomic origin idempotency contract.

## Requirements

### Requirement: Replay bounded requests on explicit operation paths

The NGINX qualification ingress SHALL enable POST replay only for explicit operation paths whose origin atomically records the operation and its idempotency key. Those paths SHALL require a valid key and buffer the complete request within a configured size limit.

#### Scenario: An opted-in gateway dies before sending response headers

- GIVEN another gateway is reachable and the retry budget remains
- WHEN NGINX observes a connection or response-header transport failure after forwarding a buffered request
- THEN NGINX SHALL be able to send the same request and key to another gateway
- AND the origin SHALL return the recorded outcome for the same key and payload without repeating the side effect
- AND the origin SHALL refuse reuse of the key for a different payload

#### Scenario: An ordinary write or an active response stream is interrupted

- WHEN a request lacks an applicable route replay contract or response bytes have already reached the client
- THEN the ingress SHALL preserve the streaming path and SHALL NOT replay a sent POST or splice a second response into the stream
- AND the qualification report SHALL distinguish wire attempts, client completions and duplicate origin commits

#### Scenario: An upstream HTTP/1.1 gateway connection becomes idle

- GIVEN the NGINX qualification ingress pools connections to a Rust gateway with a ten-second header deadline
- WHEN a completed connection goes idle in that pool
- THEN the ingress SHALL expire the connection after five seconds so its configured pool deadline precedes the gateway deadline
- AND active requests and streams SHALL retain their configured transfer deadlines
