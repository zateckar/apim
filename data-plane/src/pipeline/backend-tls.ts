import type { ConfigRoute } from "../../../shared/config-doc.ts";
import type { PipelineDeps } from "../pipeline.ts";

export type BackendTls = Bun.TLSOptions & {
  checkServerIdentity?: (hostname: string, certificate: { fingerprint256?: string }) => Error | undefined;
};

/** TLS exceptions self-expire even when the gateway is using its last-known-good configuration. */
export function backendTlsOptions(route: ConfigRoute, deps: PipelineDeps): BackendTls | undefined {
  const material = route.backend.clientCertRef
    ? deps.table.certificateFor(route.backend.clientCertRef, deps.artifacts)
    : null;
  const tls = route.backend.tls;
  const mode = tls.expiresAt !== undefined && Date.parse(tls.expiresAt) <= Date.now() ? "verify" : tls.mode;
  const anchors = mode === "insecure" ? null : deps.table.trust.bundle();
  if (mode === "verify" && !material && !anchors) return undefined;

  const options: BackendTls = { rejectUnauthorized: mode !== "insecure" };
  if (material) {
    // Intermediates are presented with the client leaf. Only environment anchors can extend the
    // trust store used to verify the server.
    options.cert = material.chainPem ? `${material.certPem}\n${material.chainPem}` : material.certPem;
    options.key = material.keyPem;
  }
  if (anchors) options.ca = anchors;
  if (mode === "skip-hostname") options.checkServerIdentity = () => undefined;
  if (mode === "pin" && tls.pinThumbprint) {
    // Bun calls the identity check only with verification enabled. Check the trusted chain
    // first, then compare the verified leaf with the configured pin.
    const expected = tls.pinThumbprint.replace(/:/g, "").toUpperCase();
    options.checkServerIdentity = (_hostname, certificate) => {
      const presented = (certificate.fingerprint256 ?? "").replace(/:/g, "").toUpperCase();
      return presented === expected ? undefined : new Error("the backend certificate does not match the pinned thumbprint");
    };
  }
  return options;
}
