#!/usr/bin/env bash
# Keep NGINX refusing revoked client certificates: download the CRL of every certificate authority
# whose client certificates the ingress accepts, check each one, merge them into one file of lookup
# tables, and reload NGINX when that file changed (openspec/specs/ingress-client-certificates). Run
# it on the ingress host from a timer:
#
#   client-crl.sh            one pass: download, check, merge, test, reload when changed
#   client-crl.sh prepare    the same without touching NGINX, for before it starts the first time
#
#   CLIENT_CA_FILE     every accepted authority, roots and intermediates, as one PEM bundle: the
#                      file `ssl_client_certificate` names
#   CLIENT_CRL_URLS    a file with one http(s) CRL address a line; # starts a comment
#   CLIENT_CRL_FILE    the merged file NGINX includes at http level; written here and nowhere else
#   CLIENT_CRL_STATE   a directory for the last good copy of each CRL
#   NGINX_TEST, NGINX_RELOAD   the commands, for an NGINX in a container:
#                      NGINX_RELOAD='podman exec edge nginx -s reload'
#
# Why tables and not `ssl_crl`: NGINX refuses every client of an authority the moment that
# authority's CRL passes its nextUpdate, and has no setting against it, so a CRL server that is down
# would take the clients down with it. Here the latest good CRL stays in force however old it is
# (owner decision 2026-12-23), and is reported once it has expired. An authority no CRL was ever held
# for is another matter: there is nothing old to keep, so its clients are refused.
#
# The exit code is 1 when anything needs a person, after everything that could be installed has been:
# alert on it.
set -euo pipefail

mode=${1:-refresh}
[[ $mode == refresh || $mode == prepare ]] || { echo "usage: client-crl.sh [prepare]" >&2; exit 2; }
: "${CLIENT_CA_FILE:?}" "${CLIENT_CRL_URLS:?}" "${CLIENT_CRL_FILE:?}" "${CLIENT_CRL_STATE:?}"
NGINX_TEST=${NGINX_TEST:-nginx -t -q}
NGINX_RELOAD=${NGINX_RELOAD:-nginx -s reload}

mkdir -p "$CLIENT_CRL_STATE"
exec 9>"$CLIENT_CRL_STATE/lock"
flock -n 9 || { echo "client-crl: another pass is running" >&2; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

failed=0
note() { echo "client-crl: $*" >&2; }
problem() { note "$*"; failed=1; }

# One file an authority: a CRL is checked against each on its own, because two may share a name
# after a key change and `openssl crl` looks at the first match only.
mkdir "$work/ca"
awk -v dir="$work/ca" '/-----BEGIN CERTIFICATE-----/ { n++; on = 1 } on { print > (dir "/" n ".pem") } /-----END CERTIFICATE-----/ { on = 0 }' "$CLIENT_CA_FILE"
authorities=("$work"/ca/*.pem)
[[ -e ${authorities[0]} ]] || { echo "client-crl: no certificate in $CLIENT_CA_FILE" >&2; exit 1; }

field() { openssl crl -in "$1" -noout "-$2" | cut -d= -f2-; }
seconds() { date -u -d "$1" +%s; }
expired() { # crl
  local next
  next=$(field "$1" nextupdate)
  [[ $next != NONE ]] && (( $(seconds "$next") <= $(date +%s) ))
}
# As NGINX writes $ssl_client_i_dn: RFC 2253, the most specific name first.
name() { openssl x509 -in "$1" -noout "-$2" -nameopt RFC2253 | cut -d= -f2-; }

# The authority that signed a CRL, as its file in $work/ca, or nothing.
signer() {
  local ca
  for ca in "${authorities[@]}"; do
    if openssl crl -in "$1" -CAfile "$ca" -noout 2>&1 | grep -q 'verify OK'; then echo "$ca"; return 0; fi
  done
  return 1
}

# Take a download as the new last good copy, or say why not and keep the old one.
accept() { # url download copy
  local pem=$work/crl
  openssl crl -inform DER -in "$2" -out "$pem" 2>/dev/null || openssl crl -inform PEM -in "$2" -out "$pem" 2>/dev/null ||
    { problem "$1 is not a CRL"; return; }
  openssl crl -in "$pem" -noout -text >"$work/text"
  if grep -q 'Delta CRL Indicator' "$work/text"; then
    problem "$1 is a delta CRL; give the address of the full one"; return
  fi
  # Its entries can belong to other authorities than the one that signed it.
  if grep -q 'Indirect CRL' "$work/text"; then problem "$1 is an indirect CRL, which is not supported"; return; fi
  signer "$pem" >/dev/null || { problem "$1 is not signed by an authority in $CLIENT_CA_FILE"; return; }
  if (( $(seconds "$(field "$pem" lastupdate)") > $(date +%s) )); then problem "$1 is dated in the future"; return; fi
  # An older list would bring a revoked certificate back. A newer one is taken even when it has
  # expired: it is still the latest there is.
  if [[ -f $3 ]] && (( $(seconds "$(field "$pem" lastupdate)") < $(seconds "$(field "$3" lastupdate)") )); then
    problem "$1 is older than the copy already held"; return
  fi
  mv "$pem" "$3.new"
  mv "$3.new" "$3"
}

mapfile -t urls < <(sed -e 's/#.*//' -e 's/[[:space:]]//g' "$CLIENT_CRL_URLS" | grep . | sort -u)
(( ${#urls[@]} )) || problem "no address in $CLIENT_CRL_URLS"

# All at once, so one dead server costs its own timeout and no other's.
mkdir "$work/get"
for i in "${!urls[@]}"; do
  curl --fail --silent --show-error --location --proto '=http,https' --connect-timeout 10 --max-time 60 \
    --max-filesize 67108864 --output "$work/get/$i" "${urls[$i]}" 2>"$work/get/$i.error" || rm -f "$work/get/$i" &
done
wait

# What a CRL revokes is looked up as "<number of the issuer's name>:<serial>": the name is what NGINX
# knows of an issuer, so authorities sharing one share a list.
declare -A number=()
for ca in "${authorities[@]}"; do
  dn=$(name "$ca" subject)
  [[ -n ${number[$dn]:-} ]] || number[$dn]=$((${#number[@]} + 1))
done
: >"$work/revoked"
held=0
for i in "${!urls[@]}"; do
  copy=$CLIENT_CRL_STATE/$(printf %s "${urls[$i]}" | sha256sum | cut -c1-32).pem
  if [[ -f $work/get/$i ]]; then accept "${urls[$i]}" "$work/get/$i" "$copy"
  else problem "${urls[$i]} was not downloaded: $(tr '\n' ' ' <"$work/get/$i.error")"; fi
  [[ -f $copy ]] || continue
  # An authority taken out of the bundle takes its CRL with it.
  ca=$(signer "$copy") || continue
  held=$((held + 1))
  if expired "$copy"; then problem "the latest CRL from ${urls[$i]} expired at $(field "$copy" nextupdate) and stays in use"; fi
  openssl crl -in "$copy" -noout -text >"$work/text"
  # A list of CA certificates only says nothing about a client.
  grep -q 'Only CA Certificates' "$work/text" || touch "$ca.held"
  dn=$(name "$ca" subject)
  sed -n "s/^ *Serial Number: */${number[$dn]}:/p" "$work/text" >>"$work/revoked"
done
sort -u -o "$work/revoked" "$work/revoked"

# The names whose clients are refused altogether: an authority of that name has no CRL here, or was
# itself revoked by the authority above it.
declare -A refused=()
for ca in "${authorities[@]}"; do
  dn=$(name "$ca" subject)
  issuer=$(name "$ca" issuer)
  serial=$(openssl x509 -in "$ca" -noout -serial | cut -d= -f2)
  if [[ $issuer != "$dn" ]] && grep -qix "${number[$issuer]:-none}:$serial" "$work/revoked"; then
    problem "$dn was revoked by $issuer: its clients are refused"
    refused[$dn]=1
  elif [[ ! -e $ca.held ]]; then
    if [[ $issuer == "$dn" ]]; then note "no CRL held from the root $dn: clients it issued itself are refused"
    else problem "no CRL held from $dn: its clients are refused until there is one"; fi
    refused[$dn]=1
  fi
done

quoted() { local v=${1//\\/\\\\}; printf '"%s"' "${v//\"/\\\"}"; }
merged=$work/merged
entries=$(wc -l <"$work/revoked")
{
  echo '# Written by client-crl.sh. Include it at http level, and refuse on $client_certificate_refused.'
  # A bucket has to hold the longest issuer name. With room for twice the entries NGINX takes the size
  # as given; it searches for one otherwise, which is slow on a long list.
  echo "map_hash_bucket_size 1024;"
  echo "map_hash_max_size $((entries * 2 > 12000 ? entries * 2 : 12000));"
  echo 'map $ssl_client_i_dn $client_certificate_issuer {'
  echo '    default "";'
  for dn in "${!number[@]}"; do
    if [[ -z ${refused[$dn]:-} ]]; then echo "    $(quoted "$dn") ${number[$dn]};"; fi
  done | sort
  echo '}'
  echo 'map "$client_certificate_issuer:$ssl_client_serial" $client_certificate_refused {'
  echo '    default "";'
  echo '    ":" "";               # no certificate: the route decides whether it needs one'
  echo '    "~^:" "unchecked";    # an issuer with no CRL here'
  sed 's/.*/    "&" "revoked";/' "$work/revoked"
  echo '}'
} >"$merged"

pending=$CLIENT_CRL_STATE/reload-pending
if ! cmp -s "$merged" "$CLIENT_CRL_FILE"; then
  if [[ -f $CLIENT_CRL_FILE ]]; then cp "$CLIENT_CRL_FILE" "$work/previous"; fi
  cp "$merged" "$CLIENT_CRL_FILE.new"
  chmod 0644 "$CLIENT_CRL_FILE.new"
  mv "$CLIENT_CRL_FILE.new" "$CLIENT_CRL_FILE"
  if [[ $mode == refresh ]]; then
    if ! said=$(bash -c "$NGINX_TEST" 2>&1); then
      if [[ -f $work/previous ]]; then
        cp "$work/previous" "$CLIENT_CRL_FILE.new" && mv "$CLIENT_CRL_FILE.new" "$CLIENT_CRL_FILE"
      fi
      problem "NGINX refused its configuration, so the previous file is back: $said"
      exit 1
    fi
    touch "$pending"
  fi
  echo "client-crl: merged $held CRL(s) revoking $entries certificate(s) into $CLIENT_CRL_FILE"
fi
# A marker rather than "it changed": a reload that failed is tried again on the next pass.
if [[ $mode == refresh && -e $pending ]]; then
  if said=$(bash -c "$NGINX_RELOAD" 2>&1); then rm -f "$pending"; echo "client-crl: NGINX reloaded"
  else problem "NGINX was not reloaded; the next pass tries again: $said"; fi
fi
exit "$failed"
