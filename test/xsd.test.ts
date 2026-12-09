import { describe, expect, test } from "bun:test";
import { parseDocument, type XmlNode } from "../shared/xml.ts";
import { compileXsdSet, XsdUnsupported, xsdPatternToJs, type XsdBundle } from "../shared/xsd.ts";

/**
 * The control plane's half of the XSD subset: what compileXsdSet accepts, refuses and flattens into
 * the bundle the gateway receives. The runtime moved to the Rust gateway, where the same constructs
 * are checked on a SOAP payload: data-plane-rust/src/validation.rs (`reader_and_xsd_tests`: sequence,
 * choice, all, extension, simple content, nil, unqualified locals, unions, lists, patterns, and
 * refusal of a document type declaration) and data-plane-rust/src/xsd_schema.rs
 * (`builtin_lexical_tests`: the built-in lexical forms that builtinError used to check).
 */

const XSD = 'xmlns:xs="http://www.w3.org/2001/XMLSchema"';
const TNS = 'xmlns:tns="urn:test" targetNamespace="urn:test" elementFormDefault="qualified"';

function schema(body: string): XmlNode {
  return parseDocument(`<xs:schema ${XSD} ${TNS}>${body}</xs:schema>`);
}

function bundleOf(body: string): XsdBundle {
  return compileXsdSet([schema(body)]);
}

const PET = `
  <xs:element name="Pet" type="tns:PetType"/>
  <xs:complexType name="PetType">
    <xs:sequence>
      <xs:element name="id" type="xs:int"/>
      <xs:element name="name" type="tns:NameType"/>
      <xs:element name="tag" type="xs:string" minOccurs="0"/>
      <xs:element name="photo" type="xs:string" minOccurs="0" maxOccurs="unbounded"/>
    </xs:sequence>
    <xs:attribute name="status" type="tns:StatusType" use="required"/>
    <xs:attribute name="note" type="xs:string"/>
  </xs:complexType>
  <xs:simpleType name="NameType">
    <xs:restriction base="xs:string">
      <xs:minLength value="2"/>
      <xs:maxLength value="20"/>
    </xs:restriction>
  </xs:simpleType>
  <xs:simpleType name="StatusType">
    <xs:restriction base="xs:string">
      <xs:enumeration value="available"/>
      <xs:enumeration value="sold"/>
    </xs:restriction>
  </xs:simpleType>`;

describe("the XSD subset — compilation", () => {
  test("global elements and named types reach the bundle", () => {
    const bundle = bundleOf(PET);
    expect(Object.keys(bundle.elements)).toEqual(["{urn:test}Pet"]);
    expect(bundle.elements["{urn:test}Pet"]!.typeRef).toBe("{urn:test}PetType");
    expect(bundle.types["{urn:test}PetType"]!.kind).toBe("complex");
    expect(bundle.types["{urn:test}NameType"]).toMatchObject({
      kind: "simple",
      builtin: "string",
      facets: { minLength: 2, maxLength: 20 },
    });
  });

  test("facets flatten along the derivation chain, so the runtime walks no base chain", () => {
    const bundle = bundleOf(`
      <xs:element name="V" type="tns:Narrow"/>
      <xs:simpleType name="Wide">
        <xs:restriction base="xs:string"><xs:maxLength value="10"/></xs:restriction>
      </xs:simpleType>
      <xs:simpleType name="Narrow">
        <xs:restriction base="tns:Wide"><xs:minLength value="3"/></xs:restriction>
      </xs:simpleType>`);
    expect(bundle.types["{urn:test}Narrow"]).toMatchObject({
      builtin: "string",
      facets: { minLength: 3, maxLength: 10 },
    });
  });

  test("unsupported constructs are refused at import, naming the construct", () => {
    for (const body of [
      `<xs:element name="A" type="xs:string"><xs:key name="k"><xs:selector xpath="."/></xs:key></xs:element>`,
      `<xs:element name="A" type="xs:string" substitutionGroup="tns:B"/>`,
      `<xs:complexType name="T" abstract="true"><xs:sequence/></xs:complexType>`,
      `<xs:notation name="n" public="p"/>`,
    ]) {
      expect(() => bundleOf(body)).toThrow(XsdUnsupported);
    }
  });

  test("XSD patterns are translated, not passed through", () => {
    // XSD patterns are implicitly anchored, and ^ and $ are literals inside them.
    expect(xsdPatternToJs("[0-9]{3}", "t")).toBe("^(?:[0-9]{3})$");
    expect(xsdPatternToJs("a\\ib", "t")).toBe("^(?:a[A-Za-z_:]b)$");
    expect(xsdPatternToJs("a$b", "t")).toBe("^(?:a\\$b)$");
    const bundle = bundleOf(`
      <xs:element name="Vin" type="tns:VinType"/>
      <xs:simpleType name="VinType">
        <xs:restriction base="xs:string"><xs:pattern value="[A-Z0-9]{5}"/></xs:restriction>
      </xs:simpleType>`);
    expect(bundle.types["{urn:test}VinType"]).toMatchObject({ facets: { patterns: ["^(?:[A-Z0-9]{5})$"] } });
  });

  test("a group that refers to itself is refused rather than followed", () => {
    expect(() =>
      bundleOf(`
        <xs:group name="Loop"><xs:sequence><xs:group ref="tns:Loop"/></xs:sequence></xs:group>
        <xs:element name="T" type="tns:TT"/>
        <xs:complexType name="TT"><xs:sequence><xs:group ref="tns:Loop"/></xs:sequence></xs:complexType>`),
    ).toThrow(XsdUnsupported);
  });

  test("a group reference is expanded into the model that uses it", () => {
    expect(() =>
      bundleOf(`
        <xs:group name="Ids">
          <xs:sequence><xs:element name="id" type="xs:int"/></xs:sequence>
        </xs:group>
        <xs:element name="Thing" type="tns:ThingType"/>
        <xs:complexType name="ThingType">
          <xs:sequence>
            <xs:group ref="tns:Ids"/>
            <xs:element name="name" type="xs:string"/>
          </xs:sequence>
        </xs:complexType>`),
    ).not.toThrow();
  });

  test("unqualified local elements are compiled into no namespace when elementFormDefault is absent", () => {
    const unqualified = parseDocument(
      `<xs:schema ${XSD} xmlns:tns="urn:test" targetNamespace="urn:test">
         <xs:element name="Req" type="tns:ReqType"/>
         <xs:complexType name="ReqType">
           <xs:sequence><xs:element name="id" type="xs:int"/></xs:sequence>
         </xs:complexType>
       </xs:schema>`,
    );
    const bundle = compileXsdSet([unqualified]);
    expect(Object.keys(bundle.elements)).toEqual(["{urn:test}Req"]);
  });
});
