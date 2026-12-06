// The WSDL reading behind the API page's SOAP Operations card. Browser-side only (uses
// `DOMParser` for XML). Kept apart from `specValidate.ts` because the OpenAPI lint pipeline and
// a WSDL have nothing meaningful in common.
//
// It reads operation names and nothing else: the server holds the real parser
// (`control-plane/src/normalize-wsdl.ts`) and decides what a WSDL means, so this only lists what
// the card shows. Services, ports, addresses and imports are not read because nothing displays
// them (see `SoapOperationsCard` for why the service topology is left out).

const WSDL_NS = 'http://schemas.xmlsoap.org/wsdl/';

export interface WsdlOperationInfo {
  /** Value of the <wsdl:operation name="X"> attribute under <wsdl:portType>. */
  name: string;
}

export interface WsdlParseResult {
  /** False when the text is not well-formed XML or has no <wsdl:definitions> root. */
  ok: boolean;
  /**
   * Flat list of operations across every <wsdl:portType> in the document. Empty when the
   * document declares no portTypes (rare but legal).
   */
  operations: WsdlOperationInfo[];
}

export function parseWsdl(text: string): WsdlParseResult {
  const failed: WsdlParseResult = { ok: false, operations: [] };
  if (!text.trim()) return failed;
  // Browser DOMParser reports XML errors as a `<parsererror>` element inside the returned
  // Document instead of throwing, so we have to look for it explicitly.
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(text, 'application/xml');
  } catch {
    return failed;
  }
  if (doc.getElementsByTagName('parsererror').length > 0) return failed;

  const definitions = doc.getElementsByTagNameNS(WSDL_NS, 'definitions')[0];
  if (!definitions) return failed;

  const operations: WsdlOperationInfo[] = [];
  const seenOpNames = new Set<string>();
  const portTypeNodes = definitions.getElementsByTagNameNS(WSDL_NS, 'portType');
  for (let i = 0; i < portTypeNodes.length; i++) {
    const opNodes = portTypeNodes[i]!.getElementsByTagNameNS(WSDL_NS, 'operation');
    for (let j = 0; j < opNodes.length; j++) {
      const name = opNodes[j]!.getAttribute('name');
      if (!name) continue;
      // Dedup across portTypes (multi-binding WSDLs): the card keys a row by operation name,
      // which is also the id the server's validation report names it by, so the same name in
      // two portTypes is one operation to a consumer and one row here.
      if (seenOpNames.has(name)) continue;
      seenOpNames.add(name);
      operations.push({ name });
    }
  }

  return { ok: true, operations };
}
