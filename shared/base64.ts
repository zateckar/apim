/**
 * Base64 in the one canonical form the gateway's strict decoder accepts: padded or unpadded, with the
 * final bits zero. A round trip through the decoder is the check, so an input with stray characters
 * (which a lenient decoder would skip) or non-zero trailing bits fails it. Used where a value the
 * gateway will decode as a key is written: an application's HMAC key (credentials) and the operator's
 * SA-Key-Lite scheme (validateIntegrations). The gateway refuses a scheme whose key does not decode
 * (rust-gateway-qualification, "A backend signing key that is not base64").
 */
export function isCanonicalBase64(value: string): boolean {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0) return false;
  const encoded = bytes.toString("base64");
  return encoded === value || encoded.replace(/=+$/, "") === value;
}
