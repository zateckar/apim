// `server_tokens off` hides NGINX's version, not its name, and add_header would only add a second Server
// header. Setting it here replaces NGINX's own; an empty value or a delete would bring that one back.
function name(r) {
  r.headersOut["Server"] = "APIM";
}

export default { name };
