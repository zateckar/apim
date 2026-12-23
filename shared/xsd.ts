/**
 * An XSD 1.0 compiler and validator over a documented subset, on top of `shared/xml.ts`.
 *
 * Deviation D12′. The design budgets libxml2 for this and calls it "**1** + a C library"; there is
 * no binding available to this runtime, and design section 13 calls validation "the dominant
 * sizing variable" for an estate that is half SOAP. Shipping no schema validation for half the
 * estate is the worse answer, so the subset below is implemented and **everything outside it is
 * rejected at import**, naming the construct. That is the difference between a validator with a
 * subset and a validator that lies: a WSDL this cannot fully check never becomes a published API
 * that claims to be checked.
 *
 * Content-model matching is greedy and driven by element names. That is correct rather than
 * approximate because XSD's Unique Particle Attribution constraint makes every legal content model
 * deterministic: at any point, the next element name selects at most one branch. A model that
 * violates UPA is not a legal schema.
 *
 * Compilation produces plain JSON — the `xsd-set` artifact of design section 8.7 — so the data
 * plane never parses a WSDL.
 */
import { lintPattern } from "./policy.ts";
import { jsonDepth, MAX_ARTIFACT_DEPTH, MAX_XSD_NODES } from "./schema-bounds.ts";
import { childrenNamed, parseDocument, qnameOf, resolveQName, XmlError, type XmlNode } from "./xml.ts";

export const XSD_NS = "http://www.w3.org/2001/XMLSchema";


export class XsdUnsupported extends Error {
  constructor(
    readonly construct: string,
    readonly where: string,
    reason: string,
  ) {
    super(`${where}: ${construct} is not supported — ${reason}`);
    this.name = "XsdUnsupported";
  }
}

// --------------------------------------------------------------------------- the compiled bundle

export interface XsdFacets {
  enumeration?: string[];
  /** Alternatives: a value matches one of them. */
  patterns?: string[];
  /** The patterns of the types this one was derived from, a list per step. A value matches one of each. */
  basePatterns?: string[][];
  length?: number;
  minLength?: number;
  maxLength?: number;
  minInclusive?: string;
  maxInclusive?: string;
  minExclusive?: string;
  maxExclusive?: string;
  totalDigits?: number;
  fractionDigits?: number;
  whiteSpace?: "preserve" | "replace" | "collapse";
}

export interface XsdSimpleType {
  kind: "simple";
  /** The ultimate built-in, resolved at compile time so the runtime never walks a base chain. */
  builtin: string;
  variety: "atomic" | "list" | "union";
  facets: XsdFacets;
  itemRef?: string;
  memberRefs?: string[];
}

export interface XsdAttribute {
  qname: string;
  typeRef: string;
  use: "optional" | "required" | "prohibited";
  fixed?: string;
}

export interface XsdElementDecl {
  qname: string;
  typeRef: string;
  nillable: boolean;
  fixed?: string;
}

export type XsdParticle =
  | { kind: "sequence" | "choice" | "all"; min: number; max: number; items: XsdParticle[] }
  | { kind: "element"; min: number; max: number; decl: XsdElementDecl }
  | { kind: "any"; min: number; max: number };

export interface XsdComplexType {
  kind: "complex";
  particle: XsdParticle | null;
  attributes: XsdAttribute[];
  anyAttribute: boolean;
  /** Present for `simpleContent`: the element carries text of this simple type plus attributes. */
  textTypeRef?: string;
  mixed: boolean;
}

export type XsdType = XsdSimpleType | XsdComplexType;

export interface XsdBundle {
  kind: "xsd-set";
  /** `{ns}local` → global element declaration. */
  elements: Record<string, XsdElementDecl>;
  /** `{ns}name` for named types, `#N` for inline ones. */
  types: Record<string, XsdType>;
}

/** The built-ins that are lists, and what they are lists of. */
const BUILTIN_LISTS: Record<string, string> = { NMTOKENS: "NMTOKEN", IDREFS: "IDREF", ENTITIES: "ENTITY" };

/** `xs:anyType` — accepts anything, which is what an undeclared type means. */
export const ANY_TYPE = `{${XSD_NS}}anyType`;

// --------------------------------------------------------------------------- compilation

const UNSUPPORTED: Record<string, string> = {
  key: "identity constraints are not evaluated, so accepting one would claim a check we do not make",
  keyref: "identity constraints are not evaluated",
  unique: "identity constraints are not evaluated",
  redefine: "xs:redefine rewrites another schema's components",
  notation: "xs:notation has no validation effect this implements",
};

interface SchemaSource {
  node: XmlNode;
  targetNamespace: string;
  elementFormQualified: boolean;
  attributeFormQualified: boolean;
}

export function compileXsdSet(schemaNodes: XmlNode[]): XsdBundle {
  const compiler = new XsdCompiler(schemaNodes);
  return compiler.compile();
}

class XsdCompiler {
  private readonly bundle: XsdBundle = { kind: "xsd-set", elements: {}, types: {} };
  private readonly sources: SchemaSource[] = [];
  private readonly namedTypeNodes = new Map<string, { node: XmlNode; source: SchemaSource }>();
  private readonly globalElementNodes = new Map<string, { node: XmlNode; source: SchemaSource }>();
  private readonly groupNodes = new Map<string, { node: XmlNode; source: SchemaSource }>();
  private readonly attributeGroupNodes = new Map<string, { node: XmlNode; source: SchemaSource }>();
  private readonly attributeNodes = new Map<string, { node: XmlNode; source: SchemaSource }>();
  private readonly inProgress = new Set<string>();
  private inline = 0;
  /**
   * What an element's or attribute's type still has to be compiled for. A reference needs only the
   * type's name, so it waits here; a derivation needs the base's content and compiles it on the spot.
   * Compiled where it was named instead, a base whose own content held the derived type was still in
   * progress when the derived one asked for it, and lost its whole content model without a word: which
   * order the document listed them in decided it (review 2026-12-23, slice 5).
   */
  private readonly deferred: Array<() => void> = [];

  constructor(schemaNodes: XmlNode[]) {
    for (const node of schemaNodes) {
      const source: SchemaSource = {
        node,
        targetNamespace: node.attributes.targetNamespace ?? "",
        elementFormQualified: node.attributes.elementFormDefault === "qualified",
        attributeFormQualified: node.attributes.attributeFormDefault === "qualified",
      };
      this.sources.push(source);
      this.index(node, source);
    }
  }

  /**
   * Every unsupported construct is refused wherever it appears, not only at the top level: an
   * `xs:key` nested inside an element declaration is exactly as unevaluated as a global one, and
   * the point of refusing is that a contract this cannot fully check never becomes a published
   * API that claims to be checked.
   */
  private assertSupported(node: XmlNode, depth = 0): void {
    if (depth > 128) throw new XsdUnsupported("schema", "schema", "nested deeper than 128 elements");
    if (node.ns === XSD_NS) {
      const reason = UNSUPPORTED[node.local];
      if (reason) throw new XsdUnsupported(`xs:${node.local}`, node.attributes.name ?? "schema", reason);
      if (node.attributes.substitutionGroup) {
        throw new XsdUnsupported(
          "substitutionGroup",
          node.attributes.name ?? "element",
          "substitution groups are not resolved",
        );
      }
      if (node.attributes.abstract === "true") {
        throw new XsdUnsupported(
          "abstract",
          node.attributes.name ?? node.local,
          "abstract declarations need xsi:type resolution, which is not implemented",
        );
      }
    }
    for (const child of node.children) this.assertSupported(child, depth + 1);
  }

  private index(schema: XmlNode, source: SchemaSource): void {
    this.assertSupported(schema);
    for (const child of schema.children) {
      if (child.ns !== XSD_NS) continue;
      const name = child.attributes.name;
      const qname = name ? qnameOf(source.targetNamespace, name) : null;
      switch (child.local) {
        case "element":
          if (qname) this.globalElementNodes.set(qname, { node: child, source });
          break;
        case "complexType":
        case "simpleType":
          if (qname) this.namedTypeNodes.set(qname, { node: child, source });
          break;
        case "group":
          if (qname) this.groupNodes.set(qname, { node: child, source });
          break;
        case "attributeGroup":
          if (qname) this.attributeGroupNodes.set(qname, { node: child, source });
          break;
        case "attribute":
          if (qname) this.attributeNodes.set(qname, { node: child, source });
          break;
        default:
          break;
      }
    }
  }

  compile(): XsdBundle {
    for (const [qname] of this.globalElementNodes) this.globalElement(qname);
    // Named types nobody references are compiled too: a WSDL may point at one from a message part.
    for (const [qname] of this.namedTypeNodes) this.namedType(qname);
    for (let next = this.deferred.pop(); next; next = this.deferred.pop()) next();
    return this.bundle;
  }

  private globalElement(qname: string): XsdElementDecl {
    const existing = this.bundle.elements[qname];
    if (existing) return existing;
    const entry = this.globalElementNodes.get(qname);
    if (!entry) throw new XsdUnsupported("element", qname, "is referenced but not declared");
    // Registered before its type is compiled, so a self-referential element terminates.
    const decl: XsdElementDecl = { qname, typeRef: ANY_TYPE, nillable: false };
    this.bundle.elements[qname] = decl;
    Object.assign(decl, this.elementDecl(entry.node, entry.source, qname));
    return decl;
  }

  private namedType(qname: string): string {
    if (this.bundle.types[qname]) return qname;
    if (qname.startsWith(`{${XSD_NS}}`)) return qname; // a built-in needs no compilation
    const entry = this.namedTypeNodes.get(qname);
    if (!entry) throw new XsdUnsupported("type", qname, "is referenced but not declared");
    // Only a derivation, a list or a union gets here while its type is being compiled, and none may be of itself.
    if (this.inProgress.has(qname)) throw new XsdUnsupported("type", qname, "is derived from itself");
    this.inProgress.add(qname);
    try {
      this.bundle.types[qname] =
        entry.node.local === "simpleType"
          ? this.simpleType(entry.node, entry.source, qname)
          : this.complexType(entry.node, entry.source, qname);
    } finally {
      this.inProgress.delete(qname);
    }
    return qname;
  }

  private inlineType(node: XmlNode, source: SchemaSource, where: string): string {
    const ref = `#${++this.inline}`;
    this.bundle.types[ref] =
      node.local === "simpleType"
        ? this.simpleType(node, source, where)
        : this.complexType(node, source, where);
    return ref;
  }

  private typeRefOf(node: XmlNode, source: SchemaSource, where: string): string {
    const declared = node.attributes.type;
    if (declared) {
      const qname = resolveQName(node, declared);
      if (!qname.startsWith(`{${XSD_NS}}`)) {
        if (!this.namedTypeNodes.has(qname)) throw new XsdUnsupported("type", qname, "is referenced but not declared");
        this.deferred.push(() => this.namedType(qname));
      }
      return qname;
    }
    const inlineComplex = childrenNamed(node, XSD_NS, "complexType")[0];
    if (inlineComplex) {
      const ref = `#${++this.inline}`;
      this.deferred.push(() => {
        this.bundle.types[ref] = this.complexType(inlineComplex, source, where);
      });
      return ref;
    }
    const inlineSimple = childrenNamed(node, XSD_NS, "simpleType")[0];
    if (inlineSimple) return this.inlineType(inlineSimple, source, where);
    return ANY_TYPE;
  }

  private elementDecl(node: XmlNode, source: SchemaSource, qname: string): XsdElementDecl {
    return {
      qname,
      typeRef: this.typeRefOf(node, source, `element ${qname}`),
      nillable: node.attributes.nillable === "true",
      ...(node.attributes.fixed === undefined ? {} : { fixed: node.attributes.fixed }),
    };
  }

  /** A local element's name is qualified only when the schema (or the element) says so. */
  private localElementQName(node: XmlNode, source: SchemaSource): string {
    const name = node.attributes.name;
    if (!name) throw new XsdUnsupported("element", "particle", "a local element needs a name or a ref");
    const form = node.attributes.form;
    const qualified = form ? form === "qualified" : source.elementFormQualified;
    return qnameOf(qualified ? source.targetNamespace : "", name);
  }

  // ------------------------------------------------------------------ simple types

  private simpleType(node: XmlNode, source: SchemaSource, where: string): XsdSimpleType {
    const restriction = childrenNamed(node, XSD_NS, "restriction")[0];
    const list = childrenNamed(node, XSD_NS, "list")[0];
    const union = childrenNamed(node, XSD_NS, "union")[0];

    if (list) {
      const itemType = list.attributes.itemType;
      const itemRef = itemType
        ? this.namedType(resolveQName(list, itemType))
        : this.inlineType(childrenNamed(list, XSD_NS, "simpleType")[0]!, source, `${where}/list`);
      return { kind: "simple", builtin: "string", variety: "list", facets: {}, itemRef };
    }
    if (union) {
      const memberRefs: string[] = [];
      for (const raw of (union.attributes.memberTypes ?? "").split(/\s+/).filter(Boolean)) {
        memberRefs.push(this.namedType(resolveQName(union, raw)));
      }
      for (const child of childrenNamed(union, XSD_NS, "simpleType")) {
        memberRefs.push(this.inlineType(child, source, `${where}/union`));
      }
      return { kind: "simple", builtin: "string", variety: "union", facets: {}, memberRefs };
    }
    if (!restriction) {
      throw new XsdUnsupported("simpleType", where, "expected a restriction, list or union");
    }

    const baseAttr = restriction.attributes.base;
    const inlineBase = childrenNamed(restriction, XSD_NS, "simpleType")[0];
    const base = baseAttr
      ? this.simpleOf(this.namedType(resolveQName(restriction, baseAttr)))
      : this.simpleOf(inlineBase ? this.inlineType(inlineBase, source, `${where}/restriction`) : `{${XSD_NS}}string`);
    return this.restricted(base, restriction, where);
  }

  /** The simple type a reference names, with the built-ins written out as one. */
  private simpleOf(ref: string): XsdSimpleType {
    if (ref.startsWith(`{${XSD_NS}}`)) {
      const builtin = ref.slice(XSD_NS.length + 2);
      const item = BUILTIN_LISTS[builtin];
      return item
        ? { kind: "simple", builtin: "string", variety: "list", facets: { minLength: 1 }, itemRef: `{${XSD_NS}}${item}` }
        : { kind: "simple", builtin, variety: "atomic", facets: {} };
    }
    const type = this.bundle.types[ref];
    return type?.kind === "simple" ? type : { kind: "simple", builtin: "string", variety: "atomic", facets: {} };
  }

  /**
   * `base` with the facets `restriction` states. They are flattened along the derivation chain at compile
   * time, so the runtime never walks a base chain and a cycle cannot exist in the compiled form. A list
   * stays a list and a union a union: read as a string, "at most 3 items" was 3 characters, and a union of
   * numbers took any text (review 2026-12-23, rounds 5 and 6).
   */
  private restricted(base: XsdSimpleType, restriction: XmlNode, where: string): XsdSimpleType {
    const facets: XsdFacets = { ...base.facets };
    // The base's arrays belong to the base, which other types derive from too: these are lists of their own.
    const enumeration: string[] = [];
    const patterns: string[] = [];
    for (const facet of restriction.children) {
      if (facet.ns !== XSD_NS) continue;
      const value = facet.attributes.value;
      if (value === undefined) continue;
      switch (facet.local) {
        case "enumeration":
          enumeration.push(value);
          break;
        case "pattern":
          patterns.push(safePattern(value, where));
          break;
        case "length":
          facets.length = facetCount(facet, where);
          break;
        case "minLength":
          facets.minLength = facetCount(facet, where);
          break;
        case "maxLength":
          facets.maxLength = facetCount(facet, where);
          break;
        case "minInclusive":
          facets.minInclusive = value;
          break;
        case "maxInclusive":
          facets.maxInclusive = value;
          break;
        case "minExclusive":
          facets.minExclusive = value;
          break;
        case "maxExclusive":
          facets.maxExclusive = value;
          break;
        case "totalDigits":
          facets.totalDigits = facetCount(facet, where);
          break;
        case "fractionDigits":
          facets.fractionDigits = facetCount(facet, where);
          break;
        case "whiteSpace":
          facets.whiteSpace = value as XsdFacets["whiteSpace"];
          break;
        default:
          break;
      }
    }
    // This step's values are the ones that are left. Its patterns are alternatives to each other, and what
    // the base's patterns ask is still asked.
    if (enumeration.length > 0) facets.enumeration = enumeration;
    if (patterns.length > 0) {
      if (facets.patterns) facets.basePatterns = [...(facets.basePatterns ?? []), facets.patterns];
      facets.patterns = patterns;
    }
    return { ...base, facets };
  }

  // ------------------------------------------------------------------ complex types

  private nodes = 0;

  /**
   * A group is copied where it is referenced, so groups that name the next one twice double at every
   * level: 2 KB of WSDL became 47 MB of artifact (review 2026-12-23 §H3). The whole definition draws
   * on one budget, checked as it is spent rather than once the copy exists.
   */
  private spend(count: number, where: string): void {
    this.nodes += count;
    if (this.nodes > MAX_XSD_NODES) {
      throw new XsdUnsupported(
        "group",
        where,
        `the definition expands to more than ${MAX_XSD_NODES} elements and attributes`,
      );
    }
  }

  private complexType(node: XmlNode, source: SchemaSource, where: string): XsdComplexType {
    const out = this.complexTypeOf(node, source, where);
    if (jsonDepth(out) > MAX_ARTIFACT_DEPTH) {
      throw new XsdUnsupported("complexType", where, "the content model is nested deeper than a gateway reads");
    }
    return out;
  }

  private complexTypeOf(node: XmlNode, source: SchemaSource, where: string): XsdComplexType {
    const out: XsdComplexType = {
      kind: "complex",
      particle: null,
      attributes: [],
      anyAttribute: false,
      mixed: node.attributes.mixed === "true",
    };

    const simpleContent = childrenNamed(node, XSD_NS, "simpleContent")[0];
    const complexContent = childrenNamed(node, XSD_NS, "complexContent")[0];

    if (simpleContent) {
      const derivation =
        childrenNamed(simpleContent, XSD_NS, "extension")[0] ??
        childrenNamed(simpleContent, XSD_NS, "restriction")[0];
      if (!derivation) throw new XsdUnsupported("simpleContent", where, "expected extension or restriction");
      const base = resolveQName(derivation, derivation.attributes.base ?? "xs:string");
      out.textTypeRef = base.startsWith(`{${XSD_NS}}`) ? base : this.namedType(base);
      this.collectAttributes(derivation, source, out, where);
      const from = this.bundle.types[out.textTypeRef];
      if (from?.kind === "complex") {
        // The base is itself text with attributes: the text is of its type, and its attributes come along.
        out.textTypeRef = from.textTypeRef ?? `{${XSD_NS}}string`;
        this.inheritAttributes(from, out, where);
        if (derivation.local === "extension") out.anyAttribute ||= from.anyAttribute;
      }
      if (derivation.local === "restriction") {
        // Its facets are about the text, which is then of a type of its own.
        const inner = childrenNamed(derivation, XSD_NS, "simpleType")[0];
        if (inner) out.textTypeRef = this.inlineType(inner, source, where);
        const ref = `#${++this.inline}`;
        this.bundle.types[ref] = this.restricted(this.simpleOf(out.textTypeRef), derivation, where);
        out.textTypeRef = ref;
      }
      return out;
    }

    if (complexContent) {
      const extension = childrenNamed(complexContent, XSD_NS, "extension")[0];
      const restriction = childrenNamed(complexContent, XSD_NS, "restriction")[0];
      const derivation = extension ?? restriction;
      if (!derivation) throw new XsdUnsupported("complexContent", where, "expected extension or restriction");
      const baseQName = resolveQName(derivation, derivation.attributes.base ?? "");
      const own = this.particleOf(derivation, source, where, 0);

      if (extension && !baseQName.startsWith(`{${XSD_NS}}`)) {
        const baseRef = this.namedType(baseQName);
        const base = this.bundle.types[baseRef];
        if (base && base.kind === "complex") {
          // The base's model is written out again inside this one, so it is paid for again.
          this.spend(base.attributes.length + particleCount(base.particle), where);
          out.attributes.push(...base.attributes);
          out.anyAttribute = out.anyAttribute || base.anyAttribute;
          out.mixed = out.mixed || base.mixed;
          // Extension is "the base's content model, then the derived one" — a sequence of both.
          out.particle =
            base.particle && own
              ? { kind: "sequence", min: 1, max: 1, items: [base.particle, own] }
              : (own ?? base.particle);
        } else {
          out.particle = own;
        }
      } else {
        // Restriction: the derived content model replaces the base's, and the instance is checked
        // against the derived one — which is the stricter of the two by construction.
        out.particle = own;
      }
      this.collectAttributes(derivation, source, out, where);
      // A restriction keeps the attributes it does not mention; only `prohibited` takes one away. A base
      // from a schema nobody uploaded, such as SOAP's own array, has none to give.
      if (restriction && this.namedTypeNodes.has(baseQName)) {
        const base = this.bundle.types[this.namedType(baseQName)];
        if (base?.kind === "complex") this.inheritAttributes(base, out, where);
      }
      return out;
    }

    out.particle = this.particleOf(node, source, where, 0);
    this.collectAttributes(node, source, out, where);
    return out;
  }

  /** The base's attributes that the derived type does not declare itself. */
  private inheritAttributes(base: XsdComplexType, into: XsdComplexType, where: string): void {
    this.spend(base.attributes.length, where);
    const own = new Set(into.attributes.map((attribute) => attribute.qname));
    into.attributes.push(...base.attributes.filter((attribute) => !own.has(attribute.qname)));
  }

  private collectAttributes(
    holder: XmlNode,
    source: SchemaSource,
    into: XsdComplexType,
    where: string,
    depth = 0,
  ): void {
    if (depth > 16) throw new XsdUnsupported("attributeGroup", where, "reference nesting beyond 16");
    for (const child of holder.children) {
      if (child.ns !== XSD_NS) continue;
      if (child.local === "anyAttribute") {
        into.anyAttribute = true;
        continue;
      }
      if (child.local === "attributeGroup") {
        const ref = child.attributes.ref;
        if (!ref) continue;
        const entry = this.attributeGroupNodes.get(resolveQName(child, ref));
        if (!entry) throw new XsdUnsupported("attributeGroup", where, `${ref} is not declared`);
        this.collectAttributes(entry.node, entry.source, into, where, depth + 1);
        continue;
      }
      if (child.local !== "attribute") continue;
      this.spend(1, where);

      const use = (child.attributes.use ?? "optional") as XsdAttribute["use"];
      const ref = child.attributes.ref;
      if (ref) {
        const qname = resolveQName(child, ref);
        const entry = this.attributeNodes.get(qname);
        if (!entry) throw new XsdUnsupported("attribute", where, `${ref} is not declared`);
        into.attributes.push({
          qname,
          typeRef: this.typeRefOf(entry.node, entry.source, `attribute ${qname}`),
          use,
          ...(child.attributes.fixed === undefined ? {} : { fixed: child.attributes.fixed }),
        });
        continue;
      }
      const name = child.attributes.name;
      if (!name) continue;
      const form = child.attributes.form;
      const qualified = form ? form === "qualified" : source.attributeFormQualified;
      into.attributes.push({
        qname: qnameOf(qualified ? source.targetNamespace : "", name),
        typeRef: this.typeRefOf(child, source, `attribute ${name}`),
        use,
        ...(child.attributes.fixed === undefined ? {} : { fixed: child.attributes.fixed }),
      });
    }
  }

  private particleOf(
    holder: XmlNode,
    source: SchemaSource,
    where: string,
    depth: number,
  ): XsdParticle | null {
    if (depth > 32) {
      throw new XsdUnsupported("group", where, "content model nested deeper than 32 (or a group cycle)");
    }
    for (const child of holder.children) {
      if (child.ns !== XSD_NS) continue;
      if (child.local === "sequence" || child.local === "choice" || child.local === "all") {
        return this.modelGroup(child, source, where, depth);
      }
      if (child.local === "group") {
        const ref = child.attributes.ref;
        if (!ref) continue;
        const entry = this.groupNodes.get(resolveQName(child, ref));
        if (!entry) throw new XsdUnsupported("group", where, `${ref} is not declared`);
        const inner = this.particleOf(entry.node, entry.source, where, depth + 1);
        if (!inner) return null;
        return { ...inner, min: occurs(child, "minOccurs", 1), max: occurs(child, "maxOccurs", 1) };
      }
    }
    return null;
  }

  private modelGroup(
    node: XmlNode,
    source: SchemaSource,
    where: string,
    depth: number,
  ): XsdParticle {
    const items: XsdParticle[] = [];
    for (const child of node.children) {
      if (child.ns !== XSD_NS) continue;
      this.spend(1, where);
      switch (child.local) {
        case "element": {
          const min = occurs(child, "minOccurs", 1);
          const max = occurs(child, "maxOccurs", 1);
          const ref = child.attributes.ref;
          const decl = ref
            ? this.globalElement(resolveQName(child, ref))
            : this.elementDecl(child, source, this.localElementQName(child, source));
          items.push({ kind: "element", min, max, decl });
          break;
        }
        case "sequence":
        case "choice":
        case "all":
          items.push(this.modelGroup(child, source, where, depth + 1));
          break;
        case "group": {
          const ref = child.attributes.ref;
          if (!ref) break;
          const entry = this.groupNodes.get(resolveQName(child, ref));
          if (!entry) throw new XsdUnsupported("group", where, `${ref} is not declared`);
          const inner = this.particleOf(entry.node, entry.source, where, depth + 1);
          if (inner) {
            items.push({
              ...inner,
              min: occurs(child, "minOccurs", 1),
              max: occurs(child, "maxOccurs", 1),
            });
          }
          break;
        }
        case "any":
          items.push({
            kind: "any",
            min: occurs(child, "minOccurs", 1),
            max: occurs(child, "maxOccurs", 1),
          });
          break;
        default:
          break;
      }
    }
    return {
      kind: node.local as "sequence" | "choice" | "all",
      min: occurs(node, "minOccurs", 1),
      max: occurs(node, "maxOccurs", 1),
      items,
    };
  }
}

/** A facet that counts something. Anything else became `null` in the artifact, and the limit was gone. */
function facetCount(facet: XmlNode, where: string): number {
  const value = (facet.attributes.value ?? "").trim();
  if (!/^\+?\d{1,9}$/.test(value)) throw new XsdUnsupported(facet.local, where, `"${value}" is not a whole number`);
  return Number(value);
}

function particleCount(particle: XsdParticle | null): number {
  if (!particle) return 0;
  return "items" in particle ? particle.items.reduce((sum, item) => sum + particleCount(item), 1) : 1;
}

function occurs(node: XmlNode, attribute: "minOccurs" | "maxOccurs", fallback: number): number {
  const raw = node.attributes[attribute];
  if (raw === undefined) return fallback;
  if (raw === "unbounded") return -1;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * A pattern facet, translated and held to the rule every other pattern is (review 2026-12-23 §H2).
 * The text it is matched against is the caller's, on the gateway: `([a-z]+)+X` took a second at 26
 * characters and doubled with each one more, and the JSON path had always refused it.
 */
function safePattern(value: string, where: string): string {
  const pattern = xsdPatternToJs(value, where);
  const errors = lintPattern(pattern, "it");
  if (errors.length > 0) throw new XsdUnsupported("pattern", where, errors.join("; "));
  return pattern;
}

/**
 * XSD regular expressions are implicitly anchored and carry a few multi-character escapes JS does
 * not have. Translating rather than passing through is the difference between enforcing the
 * author's constraint and enforcing a different one.
 */
export function xsdPatternToJs(pattern: string, where: string): string {
  // A class body is copied as it is: brackets of its own around \i closed the class early, and an escaped
  // leading `^` took exactly what the author had excluded (review 2026-12-23, round 6).
  let out = "";
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[++i];
      if (next === undefined) throw new XsdUnsupported("pattern", where, "ends with a dangling backslash");
      const body = XSD_CLASSES[next];
      const outside = XSD_CLASSES[next.toLowerCase()];
      if (body !== undefined) out += inClass ? body : `[${body}]`;
      else if (outside !== undefined) {
        if (inClass) throw new XsdUnsupported("pattern", where, `\\${next} inside a character class`);
        out += `[^${outside}]`;
      } else if (next === "p" || next === "P") {
        // A general category is written the same in both. A block, `\p{IsBasicLatin}`, is not one there and
        // was matched as those letters.
        const category = /^\{(?:L[ultmo]?|M[nce]?|N[dlo]?|P[cdseifo]?|S[mcko]?|Z[slp]?|C[cfno]?)\}/.exec(pattern.slice(i + 1))?.[0];
        if (!category) throw new XsdUnsupported("pattern", where, `\\${next} with anything but a general category`);
        out += `\\${next}${category}`;
        i += category.length;
      } else if (/[a-zA-Z0-9]/.test(next) && !/[nrtdD]/.test(next)) {
        throw new XsdUnsupported("pattern", where, `\\${next} is not an escape of XSD`);
      } else out += /[a-zA-Z^$\\.*+?()[\]{}|/]/.test(next) || (inClass && next === "-") ? "\\" + next : next;
      continue;
    }
    if (inClass && ch === "[") {
      throw new XsdUnsupported("pattern", where, "one character class taken from another");
    }
    if (ch === "[") {
      inClass = true;
      if (pattern[i + 1] === "^") {
        out += "[^";
        i++;
        continue;
      }
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "^" || ch === "$") {
      // Literal in XSD; anchors in JS.
      out += "\\" + ch;
      continue;
    } else if (ch === "." && !inClass) {
      // JavaScript's also leaves out U+2028 and U+2029.
      out += "[^\\n\\r]";
      continue;
    }
    out += ch;
  }
  const js = `^(?:${out})$`;
  // The gateway reads it with the `u` flag. What is no pattern there would be read as another one.
  try {
    new RegExp(js, "u");
  } catch (err) {
    throw new XsdUnsupported("pattern", where, (err as Error).message);
  }
  return js;
}

/**
 * XSD's classes, which are about Unicode where JavaScript's are about ASCII: `\w+` refused "Škoda" and
 * `\s` took a no-break space (review 2026-12-23, round 7). `\i` and `\c` are the characters of an XML
 * name, by category. `\d` stays the ten digits.
 */
const XSD_CLASSES: Record<string, string> = {
  i: "\\p{L}_:",
  c: "\\p{L}\\p{M}\\p{Nd}_:.\\-\u00b7",
  w: "\\p{L}\\p{M}\\p{N}\\p{S}",
  W: "\\p{P}\\p{Z}\\p{C}",
  s: " \\t\\n\\r",
};
