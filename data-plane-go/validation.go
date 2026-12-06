package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"encoding/json/jsontext"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"unicode/utf8"
)

type jsonRule struct {
	Type                           []string
	Ref                            string `json:"$ref"`
	Properties                     map[string]json.RawMessage
	Additional                     json.RawMessage `json:"additionalProperties"`
	Items                          json.RawMessage
	Required                       []string
	MaxLength, MinLength, MaxItems *int
	fields                         map[string]jsonField
	items                          *jsonRule
}

type jsonField struct {
	rule     *jsonRule
	required bool
}

func buildJSON(defs map[string]json.RawMessage, raw json.RawMessage, nesting int) (*jsonRule, error) {
	if raw == nil || nesting > 48 {
		return nil, errors.New("missing or recursive JSON schema")
	}
	var rule jsonRule
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&rule); err != nil {
		return nil, err
	}
	if rule.Ref != "" {
		var keys map[string]json.RawMessage
		if json.Unmarshal(raw, &keys) != nil || len(keys) != 1 {
			return nil, errors.New("unsupported schema reference with siblings")
		}
		return buildJSON(defs, defs[rule.Ref], nesting+1)
	}
	if len(rule.Type) != 1 {
		return nil, errors.New("expected one JSON schema type")
	}
	switch rule.Type[0] {
	case "object":
		if string(rule.Additional) != `{"not":{}}` {
			return nil, errors.New("object must declare a closed set of properties")
		}
		rule.fields = make(map[string]jsonField, len(rule.Properties))
		for key, child := range rule.Properties {
			sub, err := buildJSON(defs, child, nesting+1)
			if err != nil {
				return nil, err
			}
			rule.fields[key] = jsonField{rule: sub}
		}
		for _, required := range rule.Required {
			field := rule.fields[required]
			if field.rule == nil || field.required {
				return nil, errors.New("invalid required JSON property")
			}
			field.required = true
			rule.fields[required] = field
		}
	case "array":
		child, err := buildJSON(defs, rule.Items, nesting+1)
		if err != nil {
			return nil, err
		}
		rule.items = child
	case "integer", "number", "string", "boolean", "null":
	default:
		return nil, errors.New("unsupported JSON schema type")
	}
	return &rule, nil
}

func jsonValidator(defs map[string]json.RawMessage, ref string, depth, length int64) (func([]byte) error, error) {
	if depth < 1 || length < 1 {
		return nil, errors.New("invalid JSON limits")
	}
	rule, err := buildJSON(defs, defs[ref], 0)
	if err != nil {
		return nil, err
	}
	return func(body []byte) error {
		// jsontext reads a bytes.Buffer in place and rejects duplicate decoded keys.
		dec := jsontext.NewDecoder(bytes.NewBuffer(body))
		if err := rule.read(dec, depth, length); err != nil {
			return err
		}
		if _, err := dec.ReadToken(); err != io.EOF {
			return errors.New("trailing JSON data")
		}
		return nil
	}, nil
}

func (r *jsonRule) read(dec *jsontext.Decoder, depth, length int64) error {
	if depth <= 0 {
		return errors.New("JSON depth exceeded")
	}
	if r.Type[0] == "string" {
		if dec.PeekKind() != '"' {
			return errors.New("expected JSON string")
		}
		raw, err := dec.ReadValue()
		if err != nil {
			return err
		}
		if r.MinLength == nil && r.MaxLength == nil {
			return nil
		}
		value := raw[1 : len(raw)-1]
		if bytes.IndexByte(value, '\\') >= 0 {
			value, err = jsontext.AppendUnquote(nil, raw)
			if err != nil {
				return err
			}
		}
		n := utf8.RuneCount(value)
		if (r.MinLength != nil && n < *r.MinLength) || (r.MaxLength != nil && n > *r.MaxLength) {
			return errors.New("JSON string length out of range")
		}
		return nil
	}
	token, err := dec.ReadToken()
	if err != nil {
		return err
	}
	switch r.Type[0] {
	case "object":
		if token.Kind() != '{' {
			return errors.New("expected JSON object")
		}
		required := len(r.Required)
		for dec.PeekKind() != '}' {
			key, err := dec.ReadToken()
			if err != nil {
				return err
			}
			field := r.fields[key.String()]
			if field.rule == nil {
				return errors.New("unknown JSON property")
			}
			if field.required {
				required--
			}
			if err = field.rule.read(dec, depth-1, length); err != nil {
				return err
			}
		}
		if required != 0 {
			return errors.New("missing JSON property")
		}
		return jsonEnd(dec, '}')
	case "array":
		if token.Kind() != '[' {
			return errors.New("expected JSON array")
		}
		limit := length
		if r.MaxItems != nil {
			limit = min(limit, int64(*r.MaxItems))
		}
		for n := int64(0); dec.PeekKind() != ']'; n++ {
			if n >= limit {
				return errors.New("JSON array too long")
			}
			if err := r.items.read(dec, depth-1, length); err != nil {
				return err
			}
		}
		return jsonEnd(dec, ']')
	case "number", "integer":
		if token.Kind() != '0' {
			return errors.New("expected JSON number")
		}
		f, err := token.Float()
		if err != nil || (r.Type[0] == "integer" && math.Trunc(f) != f) {
			return errors.New("invalid JSON number")
		}
	case "boolean":
		if token.Kind() != 't' && token.Kind() != 'f' {
			return errors.New("expected JSON boolean")
		}
	case "null":
		if token.Kind() != 'n' {
			return errors.New("expected JSON null")
		}
	}
	return nil
}

func jsonEnd(dec *jsontext.Decoder, delim jsontext.Kind) error {
	t, err := dec.ReadToken()
	if err != nil {
		return err
	}
	if t.Kind() != delim {
		return errors.New("invalid JSON container end")
	}
	return nil
}

const xsdString = "{http://www.w3.org/2001/XMLSchema}string"
const soap11 = "http://schemas.xmlsoap.org/soap/envelope/"

type xsdDecl struct {
	QName, TypeRef string
	Nillable       bool
	Fixed          *string
}
type xsdParticle struct {
	Kind     string
	Min, Max *int
	Items    []xsdParticle
	Decl     xsdDecl
}
type xsdBundle struct {
	Elements map[string]xsdDecl
	Types    map[string]struct {
		Kind, TextTypeRef   string
		Particle            *xsdParticle
		Attributes          []json.RawMessage
		AnyAttribute, Mixed bool
	}
}
type xmlRule struct {
	name     string
	text     bool
	children []*xmlRule
}

func buildXML(bundle *xsdBundle, decl xsdDecl, depth int) (*xmlRule, error) {
	if decl.QName == "" || decl.Nillable || decl.Fixed != nil || depth > 32 {
		return nil, errors.New("unsupported XSD declaration")
	}
	rule := &xmlRule{name: decl.QName, text: decl.TypeRef == xsdString}
	if rule.text {
		return rule, nil
	}
	t := bundle.Types[decl.TypeRef]
	if t.Kind != "complex" || t.AnyAttribute || t.Mixed || t.TextTypeRef != "" || len(t.Attributes) > 0 || !once(t.Particle, "sequence") {
		return nil, errors.New("unsupported XSD content model")
	}
	for _, p := range t.Particle.Items {
		if !once(&p, "element") {
			return nil, errors.New("unsupported XSD particle")
		}
		child, err := buildXML(bundle, p.Decl, depth+1)
		if err != nil {
			return nil, err
		}
		rule.children = append(rule.children, child)
	}
	return rule, nil
}
func once(p *xsdParticle, kind string) bool {
	return p != nil && p.Kind == kind && p.Min != nil && *p.Min == 1 && p.Max != nil && *p.Max == 1
}
func qname(n xml.Name) string {
	if n.Space == "" {
		return n.Local
	}
	return "{" + n.Space + "}" + n.Local
}

func soapValidator(bundle *xsdBundle, element string, depth, maxElements int64) (func([]byte) error, error) {
	if depth < 4 || maxElements < 4 {
		return nil, errors.New("invalid XML limits")
	}
	payload, err := buildXML(bundle, bundle.Elements[element], 0)
	if err != nil {
		return nil, err
	}
	root := &xmlRule{name: "{" + soap11 + "}Envelope", children: []*xmlRule{{name: "{" + soap11 + "}Body", children: []*xmlRule{payload}}}}
	return func(body []byte) error {
		d := xml.NewDecoder(soapXMLInput(body))
		elements := maxElements
		rootSeen := false
		for {
			initial := d.InputOffset() == 0
			t, err := d.Token()
			if err == io.EOF && rootSeen {
				return nil
			}
			if err != nil {
				return err
			}
			switch v := t.(type) {
			case xml.StartElement:
				if rootSeen {
					return errors.New("multiple XML roots")
				}
				if err := root.read(d, v, depth, &elements); err != nil {
					return err
				}
				rootSeen = true
			case xml.CharData:
				if !xmlSpace(v) {
					return errors.New("unexpected XML text")
				}
			case xml.Comment:
			case xml.ProcInst:
				if v.Target != "xml" || !initial || d.InputOffset() > 256 {
					return errors.New("unsupported XML processing instruction")
				}
			default:
				return errors.New("unsupported XML markup")
			}
		}
	}, nil
}

func (r *xmlRule) read(d *xml.Decoder, start xml.StartElement, depth int64, elements *int64) error {
	*elements--
	if depth < 1 || *elements < 0 {
		return errors.New("XML structure exceeds configured limits")
	}
	if qname(start.Name) != r.name {
		return fmt.Errorf("expected XML element %s", r.name)
	}
	for i, a := range start.Attr {
		if a.Name.Space != "xmlns" && (a.Name.Space != "" || a.Name.Local != "xmlns") {
			return errors.New("XSD disallows this attribute")
		}
		for _, previous := range start.Attr[:i] {
			if previous.Name == a.Name {
				return errors.New("duplicate XML namespace declaration")
			}
		}
	}
	index := 0
	for {
		t, err := d.Token()
		if err != nil {
			return err
		}
		switch v := t.(type) {
		case xml.StartElement:
			if index >= len(r.children) {
				return errors.New("unexpected XSD child")
			}
			if err := r.children[index].read(d, v, depth-1, elements); err != nil {
				return err
			}
			index++
		case xml.EndElement:
			if index != len(r.children) {
				return errors.New("missing required XSD element")
			}
			return nil
		case xml.CharData:
			if !r.text && !xmlSpace(v) {
				return errors.New("XSD disallows text here")
			}
		case xml.Comment:
		default:
			return errors.New("unsupported XML markup")
		}
	}
}

func xmlSpace(data []byte) bool {
	for _, c := range data {
		switch c {
		case ' ', '\t', '\r', '\n':
		default:
			return false
		}
	}
	return true
}

// The qualified XSD subset distinguishes whitespace from text and allows arbitrary
// xs:string values. Collapse long, verified plain text spans for the validation decoder
// only. The original bytes still go to the peer. Keep entities, declarations, CDATA,
// comments, and any uncertain lexical boundary on the normal XML decoder path.
func soapXMLInput(body []byte) io.Reader {
	const threshold = 16 << 10
	if len(body) < threshold {
		return bytes.NewReader(body)
	}
	var readers []io.Reader
	saved := 0
	for at := 0; at < len(body); {
		if body[at] == '<' {
			// A processing instruction or declaration can change how text is interpreted.
			if at+1 == len(body) || body[at+1] == '?' || body[at+1] == '!' {
				return bytes.NewReader(body)
			}
			var quote byte
			end := at + 1
			for ; end < len(body); end++ {
				c := body[end]
				if c == '<' {
					return bytes.NewReader(body)
				}
				if quote != 0 {
					if c == quote {
						quote = 0
					}
				} else if c == '\'' || c == '"' {
					quote = c
				} else if c == '>' {
					break
				}
			}
			at = min(end+1, len(body))
			continue
		}
		offset := bytes.IndexByte(body[at:], '<')
		end := len(body)
		if offset >= 0 {
			end = at + offset
		}
		if part := body[at:end]; len(part) >= threshold && printableXMLText(part) {
			readers = append(readers, bytes.NewReader(body[saved:at]))
			if len(bytes.Trim(part, " ")) != 0 {
				readers = append(readers, strings.NewReader("x"))
			}
			saved = end
		}
		at = end
	}
	if saved == 0 {
		return bytes.NewReader(body)
	}
	return io.MultiReader(append(readers, bytes.NewReader(body[saved:]))...)
}

func printableXMLText(data []byte) bool {
	if bytes.IndexByte(data, '&') >= 0 || bytes.Contains(data, []byte("]]>")) {
		return false
	}
	const high = 0x8080808080808080
	const space = 0x2020202020202020
	const one = 0x0101010101010101
	for len(data) >= 8 {
		word := binary.LittleEndian.Uint64(data)
		if word&high != 0 || (word-space)&high != 0 || (word+one)&high != 0 {
			return false
		}
		data = data[8:]
	}
	for _, c := range data {
		if c < ' ' || c > '~' {
			return false
		}
	}
	return true
}

func mediaType(value string) string {
	return strings.ToLower(strings.TrimSpace(strings.SplitN(value, ";", 2)[0]))
}
