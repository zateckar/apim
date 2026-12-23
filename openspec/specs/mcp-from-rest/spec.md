# mcp-from-rest Specification

## Purpose

Let a publisher expose a published REST API to AI agents without writing an MCP server. The publisher
names a REST API they own and chooses its operations; the platform makes an MCP server whose **tools**
are those operations, and whose `tools/call` makes the one REST request the tool stands for, through the
same backend machinery, policy and telemetry as any other route. The generated server is an ordinary
`mcp` resource, so it routes, binds, releases, promotes and subscribes like one. Its definition is
derived rather than uploaded, and it follows its source only when someone asks for that.

## Requirements

### Requirement: An MCP server is generated from a REST API the caller can change

The platform SHALL require write access to the source API for generation.

#### Scenario: A server is created from a REST API

- GIVEN a REST API the caller's application owns, with a stored revision that is not pruned
- WHEN the caller posts to `/api/resources/:restId/mcp-servers` with a name and, optionally, an
  `apiVersion`, `domain`, `subdomain` and `operationIds`
- THEN the server SHALL be created as a resource of kind `mcp` owned by the REST API's application
- AND its revision 1 SHALL be written in the same transaction, with the MCP manifest format and
  provenance `copied` referring to the REST revision it was derived from
- AND the response SHALL be `201` carrying the server, its revision and one report per operation
- AND the server's address SHALL default to the REST API's domain, subdomain and version

#### Scenario: The caller does not own the REST API

- GIVEN a caller whose application does not own the REST API
- WHEN the caller creates a server from it
- THEN the response SHALL be `403`, under the one authorization rule
- AND an administrator SHALL be allowed, as for any other owner-scoped change

#### Scenario: The source is not a REST API

- GIVEN a SOAP, MCP or A2A API
- WHEN a server is generated from it
- THEN the response SHALL be `400`, because those already carry their own contract

#### Scenario: The source has no usable revision

- GIVEN a REST API with no revision, or whose latest revision has been pruned
- WHEN a server is generated from it
- THEN the response SHALL be `409`, naming the revision that is missing or pruned
- AND no server SHALL be created

#### Scenario: The operation selection is validated

- GIVEN a request with `operationIds`
- WHEN the selection is read
- THEN an absent or `null` selection SHALL mean every operation, and the server SHALL follow the REST
  API as it grows
- AND a selection SHALL be an array of strings, non-empty after trimming, and every id SHALL be an
  operation of the REST revision
- AND any other selection SHALL be refused as `400`, naming the ids that are not operations

#### Scenario: Nothing can become a tool

- GIVEN a selection from which no tool can be derived
- WHEN the server is requested
- THEN the response SHALL be `400`, and the message SHALL name each refused operation with its reason
- AND no server SHALL be created

### Requirement: Each operation becomes a tool with one argument object

The platform SHALL map each operation to a tool taking one object.

#### Scenario: A tool's name is derived from its operation

- GIVEN an operation with an `operationId`
- WHEN its tool name is derived
- THEN the name SHALL be the `operationId` with every character outside `[a-zA-Z0-9_-]` replaced
  and the result truncated to 64 characters
- AND a name already taken within the server SHALL be suffixed `_2`, `_3` and so on

#### Scenario: A tool's arguments are one object

- GIVEN an operation's parameters and request body
- WHEN its input schema is written
- THEN path and query parameters SHALL be top-level properties
- AND header parameters SHALL be under a `headers` object, keyed by their names
- AND a JSON request body SHALL be under a `body` property
- AND each required parameter SHALL be listed as required
- AND the object SHALL forbid additional properties, so a misspelt argument is refused rather than dropped

#### Scenario: A referenced schema is carried with the tool

- GIVEN a body or parameter schema that refers to `#/components/schemas` or `#/definitions`
- WHEN the tool's schema is written
- THEN every schema it refers to, transitively, SHALL be carried under `$defs` of the tool, with its
  references rewritten to match
- AND a schema the rules cannot honour SHALL become a permissive object rather than refuse the tool

#### Scenario: An operation that cannot be a tool is reported, and left out

- GIVEN an operation that uses a cookie parameter, a `formData` parameter, a non-JSON request body, a
  reserved argument name (`body` or `headers` used as a parameter), or a reserved header name
- WHEN the tools are derived
- THEN that operation SHALL NOT be a tool
- AND its report SHALL carry the reason
- AND the other operations SHALL still be derived

#### Scenario: The schema dialect is stated

- GIVEN a derived model
- WHEN it is written
- THEN its schema dialect SHALL be JSON Schema 2020-12
- AND an OpenAPI 3.0-only keyword such as `nullable` SHALL NOT be honoured, and the publisher SHALL
  be able to see that from the stored schema

### Requirement: The derived definition is not uploaded and not edited

The platform SHALL reject uploads and edits to derived definitions.

#### Scenario: An upload is refused for a generated server

- GIVEN a generated server
- WHEN a revision is uploaded, a version is created, its spec is written, or its definition is
  configured with a spec, spec URL or discovery URL
- THEN the response SHALL be `409`, naming the REST API it is generated from
- AND the server's revisions SHALL change only by generation or regeneration

#### Scenario: The server's routes, binding, policy and release are ordinary

- GIVEN a generated server
- WHEN its routes, backend binding, policy units, releases and product are written
- THEN they SHALL be the ordinary commands, unchanged
- AND none of them SHALL make a consumer able to call the server, because a subscription still gates it

### Requirement: Regeneration follows the REST API, and says what it dropped

The platform SHALL report removals when regenerating from the source.

#### Scenario: The REST API changed

- GIVEN a generated server and a newer revision of its REST API
- WHEN the server is regenerated through `POST /api/resources/:id/regenerate`
- THEN a new **unreleased** revision of the server SHALL be written when the derived tools differ,
  with status `201`
- AND the same revision SHALL be returned, with status `200`, when they do not
- AND the server's record of its source revision SHALL be updated either way

#### Scenario: The server selected some operations

- GIVEN a server whose selection named operations
- WHEN it is regenerated
- THEN the selection SHALL be kept
- AND an operation the REST API no longer has SHALL be reported as `removed` and SHALL NOT be kept
  silently

#### Scenario: Nothing the server exposes remains

- GIVEN a server whose every operation has gone from the REST API
- WHEN it is regenerated
- THEN the response SHALL be `409`, naming the removed operations
- AND the server's current revision SHALL stay as it was

### Requirement: The gateway answers the protocol itself and makes one REST request per tool call

The platform SHALL terminate the protocol at the gateway and issue one REST request per tool call.

#### Scenario: A generated route is served by the gateway

- GIVEN a route whose configuration carries `mcp.generated`
- WHEN the gateway serves it
- THEN `initialize` SHALL be answered by the gateway, with the requested protocol version when it is
  one the gateway supports and the newest supported version otherwise
- AND `ping` SHALL be answered with an empty result, and `tools/list` with the tools in the document
- AND a notification SHALL be accepted with `202` and no body
- AND the gateway SHALL NOT open a session, so `GET` and `DELETE` SHALL be refused with `405` and
  `Allow: POST`

#### Scenario: A tool call becomes one REST request

- GIVEN a `tools/call` whose arguments pass the tool's schema
- WHEN the gateway maps the arguments
- THEN the method and path SHALL come from the tool's REST call, with each path argument percent-encoded
  as one segment, so an argument can never add a `/`, a `?` or a `#`
- AND a path segment of `.` or `..` SHALL be refused
- AND query arguments SHALL be encoded with arrays repeated
- AND header arguments SHALL be sent as scalars, and a reserved header SHALL be refused
- AND a JSON body SHALL be sent with `Content-Type: application/json`
- AND the request SHALL go through the route's normal backend pool, breaker, policy and telemetry

#### Scenario: The arguments cannot be sent faithfully

- GIVEN a `tools/call` whose arguments cannot be mapped to the REST request
- WHEN the gateway maps them
- THEN it SHALL answer a JSON-RPC error `-32602`
- AND the backend SHALL NOT be called

#### Scenario: The backend answers

- GIVEN the backend's response to a tool call
- WHEN it is turned into the tool's result
- THEN a 2xx status SHALL be a result with `isError` false, and any other status a result with
  `isError` true, carrying the body as text
- AND a JSON object body SHALL also be carried as `structuredContent`
- AND a body that is coded, or too large to read whole, SHALL be refused as a bad gateway
  rather than passed through, because its bytes would be read as a result they are not
- AND a transport failure or timeout SHALL be the same JSON-RPC error the gateway gives any RPC route

#### Scenario: An instance meets a generated route it does not answer

- GIVEN a generated route on an instance that does not answer generated servers itself
- WHEN a request arrives for it
- THEN it SHALL be refused `503` with the same wording as the gateway's refusal of an unsupported
  route, rather than forwarded as a passthrough
- AND the configuration version SHALL be one the gateway speaks, because an older gateway would
  serve the generated server as a passthrough

#### Scenario: A regenerated tool makes a different REST request

- GIVEN a tool whose schema is unchanged and whose method or path is not
- WHEN the two revisions are compared
- THEN the difference SHALL be listed, and SHALL NOT be breaking, because the caller's contract is the
  tool's schema

## Constraints

- The derivation is pure: the same REST revision and selection SHALL always derive the same tools, so a
  regeneration that changed nothing produces the same definition
- The configuration version is `7`. Every gateway in the fleet SHALL speak it before a generated server
  is released to it
