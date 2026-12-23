/**
 * How large a definition's compiled schemas may be (review 2026-12-23 §H3, `validation-artifacts`).
 *
 * Size of the upload does not bound size of the result: a schema that names the next one twice
 * doubles at every level, so two kilobytes of definition asked every gateway for gigabytes. These are
 * enforced when a definition is compiled, where the person who wrote it is there to read the answer.
 */

/** Schemas one body becomes with its references written out. Hand-written ones are in the hundreds. */
export const MAX_EXPANDED_SCHEMA = 100_000;

/** Elements, groups and attributes in one WSDL's types, after groups and bases are written out. */
export const MAX_XSD_NODES = 100_000;

/** Distinct components one reference may lead through, each naming the next. */
export const MAX_REF_CHAIN = 256;

/**
 * Levels of JSON in one compiled schema. The gateway's reader stops at 128 for the whole artifact, and
 * an artifact it cannot read keeps it from taking the document it is part of — every API on it, not
 * only the one with the deep schema. The room left is for what the artifact wraps around a schema.
 */
export const MAX_ARTIFACT_DEPTH = 100;

/** Levels of objects and arrays in a value: `0` for a scalar, `1` for `{}`. */
export function jsonDepth(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  let deepest = 0;
  for (const member of Object.values(value)) deepest = Math.max(deepest, jsonDepth(member));
  return deepest + 1;
}
