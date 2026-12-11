/**
 * What a resource is called, and where its page is, decided from its kind in one place.
 *
 * Both used to be written out wherever somebody needed them: the listing a resource opens under was
 * remembered by the publishing wizard and the catalogue and forgotten everywhere else, so an A2A
 * agent opened from its product, its activity row or its notification landed under APIs; and the
 * noun was "API" in about forty strings that also render for MCP servers, A2A agents and Kafka
 * HTTP proxies. The control plane and the portal both read them from here, so a server-written
 * link or sentence cannot disagree with a screen (ui-review, "Patterns").
 */

/** The listing a resource of this kind is opened under: MCP and A2A have their own. */
export function resourceSection(kind: string | null | undefined): "apis" | "mcp" | "a2a" {
  return kind === "mcp" || kind === "a2a" ? kind : "apis";
}

/**
 * What one resource of this kind is called in a sentence. A Kafka topic's HTTP proxy is a REST
 * resource underneath, so the caller says whether it is one.
 */
export function resourceNoun(kind: string | null | undefined, kafkaProxy = false): string {
  if (kafkaProxy) return "HTTP proxy";
  return kind === "mcp" ? "MCP server" : kind === "a2a" ? "A2A agent" : "API";
}

/** The same noun with its article — "an API", "an MCP server", "an A2A agent", "an HTTP proxy". */
export function aResourceNoun(kind: string | null | undefined, kafkaProxy = false): string {
  // Every noun this returns starts with a vowel sound: A, M ("em"), H ("aitch").
  return `an ${resourceNoun(kind, kafkaProxy)}`;
}
