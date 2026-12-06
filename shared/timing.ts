import { timingSafeEqual } from "node:crypto";

/**
 * Whether two strings are equal, in time that does not depend on where they first differ (design
 * section 5.6: the estate's `!=` on a header is timing-variable; this one is not).
 *
 * The length is compared first, because `timingSafeEqual` refuses buffers of unequal length, so the
 * length is what an unequal comparison can leak; the credential checks compare fixed-length sha256
 * hex, where it leaks nothing. There were four identical copies of this — two in the gateway, two
 * in the control plane with no callers — and a fifth written inline for the OIDC nonce; a
 * comparison that has to be right should have one.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
