#!/usr/bin/env bash
# A real Kafka for the lab: one KRaft broker with the mTLS and OAuth listeners and the ACL authorizer
# (docker/kafka/server.properties), the Confluent REST Proxy (v3) in front of it, and a small OAuth
# server for the OAUTHBEARER listener (tools/kafka-oauth). The control plane drives it through the
# REST Proxy — topics and ACLs from the broker integration, records from the playground — and the
# shared Kafka proxy API produces through the same REST Proxy (kafka-rest-proxy).
#
# Kafka is one of the external systems: in a real estate it is somebody else's cluster. This exists
# so the integration can be run against the real thing; the simulated broker stays the default.
# Plain `docker run` (or `podman`, with DOCKER=podman) rather than compose: the WSL lab has no
# compose plugin and the test VMs run podman.
#
#   bash scripts/kafka-lab.sh up       make what is missing under .data/kafka-lab, start, wait
#   bash scripts/kafka-lab.sh status   containers and the REST Proxy's cluster id
#   bash scripts/kafka-lab.sh down     stop and remove the containers (the broker's volume is kept)
#   bash scripts/kafka-lab.sh purge    down, and drop the broker's volume — every topic and ACL
#   bash scripts/kafka-lab.sh client "CN=ABC123X,O=SKODA AUTO a.s." [name]
#                                      a client certificate for a principal, signed by the lab CA
#   bash scripts/kafka-lab.sh oauth-client <client-id>
#                                      an OAuth client with a fresh secret, printed once
#
# Ports on the host: 9400 Kafka mTLS · 9800 Kafka OAuth (SASL_SSL OAUTHBEARER) · 8443 the REST
# Proxy behind its mTLS front (docker/kafka/rest-front.conf — the control plane's
# KAFKA_REST_URL_<ENV> and the shared Kafka proxy's backend; it admits only the portal's super-user
# certificate, .data/kafka-lab/portal-admin.*) · 9810 the OAuth token server. The REST Proxy itself
# (8082) has no host port.
#
# KAFKA_PUBLIC_HOST (default localhost) is the host the two client listeners advertise and the
# broker certificate names; set it to the VM's name when clients connect from elsewhere.
set -euo pipefail
cd "$(dirname "$0")/.."

LAB=.data/kafka-lab
PUBLIC_HOST=${KAFKA_PUBLIC_HOST:-localhost}
DOCKER=${DOCKER:-docker}
NET=apim-kafka
KAFKA_IMAGE=apache/kafka:3.9.1
REST_IMAGE=confluentinc/cp-kafka-rest:7.9.2
FRONT_IMAGE=nginx:1.30.9-alpine
# The portal's super user at the REST Proxy front: the certificate an administrator uploads for the
# Integration Portal application and picks for the shared Kafka proxy (kafka-rest-proxy).
PORTAL_DN="CN=integration-portal,O=Integration Portal Lab"
BUN_IMAGE=oven/bun:1.5.0-alpine

# One leaf, signed by the lab CA: `<name>.key`, `<name>.crt`, and `<name>.pem` (key then
# certificate) which is what a PEM keystore — the broker's, the REST Proxy's, a librdkafka client's
# `ssl.key.location`/`ssl.certificate.location` pair — reads.
leaf() {
  local name=$1 subject=$2 san=${3:-}
  [[ -f "$LAB/$name.pem" ]] && return 0
  openssl req -new -newkey rsa:2048 -nodes -keyout "$LAB/$name.key.tmp" -out "$LAB/$name.csr" \
    -subj "$subject" 2>/dev/null
  # PKCS#8, unencrypted: the form Kafka's PEM keystore reads without `ssl.key.password`.
  openssl pkcs8 -topk8 -nocrypt -in "$LAB/$name.key.tmp" -out "$LAB/$name.key"
  rm -f "$LAB/$name.key.tmp"
  local ext="$LAB/$name.ext"
  { echo "basicConstraints=CA:FALSE"; echo "keyUsage=digitalSignature,keyEncipherment"
    echo "extendedKeyUsage=serverAuth,clientAuth"; [[ -n "$san" ]] && echo "subjectAltName=$san"; } > "$ext"
  openssl x509 -req -in "$LAB/$name.csr" -CA "$LAB/ca.crt" -CAkey "$LAB/ca.key" -CAcreateserial \
    -days 825 -sha256 -extfile "$ext" -out "$LAB/$name.crt" 2>/dev/null
  cat "$LAB/$name.key" "$LAB/$name.crt" > "$LAB/$name.pem"
  rm -f "$LAB/$name.csr" "$ext"
  chmod 644 "$LAB/$name.pem" "$LAB/$name.key"
}

material() {
  mkdir -p "$LAB"
  if [[ ! -f "$LAB/ca.crt" ]]; then
    openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -sha256 -keyout "$LAB/ca.key" -out "$LAB/ca.crt" \
      -subj "/O=Integration Portal Lab/CN=Kafka Lab CA" -addext "basicConstraints=critical,CA:TRUE" \
      -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  fi
  # The broker: its own principal is a super user, and its certificate names every host a client
  # dials it by — the network alias, localhost, and the public host.
  leaf broker "/O=Integration Portal Lab/CN=kafka" "DNS:kafka,DNS:localhost,IP:127.0.0.1,DNS:$PUBLIC_HOST"
  # The REST Proxy's identity on the broker, the other super user.
  leaf kafka-rest "/O=Integration Portal Lab/CN=kafka-rest"
  # A consumer for trying the ACLs by hand: the DN the portal's own reference screenshots use.
  leaf client-abc123x "/O=SKODA AUTO a.s./CN=ABC123X"
  # The mTLS front the REST Proxy sits behind, and the one identity it admits: the portal's.
  leaf kafka-rest-front "/O=Integration Portal Lab/CN=kafka-rest-front" "DNS:kafka-rest-front,DNS:localhost,IP:127.0.0.1,DNS:$PUBLIC_HOST"
  leaf portal-admin "/O=Integration Portal Lab/CN=integration-portal"
  [[ -f "$LAB/rest-front-allowed.map" ]] || echo "\"$PORTAL_DN\" 1;" > "$LAB/rest-front-allowed.map"
  chmod 644 "$LAB/rest-front-allowed.map"
  [[ -f "$LAB/cluster-id" ]] || "$DOCKER" run --rm --entrypoint /opt/kafka/bin/kafka-storage.sh "$KAFKA_IMAGE" random-uuid > "$LAB/cluster-id"
  [[ -f "$LAB/oauth-clients.json" ]] || echo "{\"lab-client\": \"$(openssl rand -hex 24)\"}" > "$LAB/oauth-clients.json"
  chmod 644 "$LAB/ca.crt" "$LAB/cluster-id" "$LAB/oauth-clients.json"
}

cluster_id() {
  curl -fsS --cacert "$LAB/ca.crt" --cert "$LAB/portal-admin.crt" --key "$LAB/portal-admin.key" \
    https://127.0.0.1:8443/v3/clusters | sed -n 's/.*"cluster_id":"\([^"]*\)".*/\1/p'
}

down() {
  for c in kafka-rest-front kafka-rest kafka kafka-oauth; do "$DOCKER" rm -f "apim-$c" >/dev/null 2>&1 || true; done
}

up() {
  material
  down
  "$DOCKER" network inspect "$NET" >/dev/null 2>&1 || "$DOCKER" network create "$NET" >/dev/null
  local lab=$PWD/$LAB
  # The token server first: the broker fetches its JWKS while it starts the OAuth listener.
  "$DOCKER" run -d --name apim-kafka-oauth --network "$NET" --network-alias kafka-oauth --restart unless-stopped \
    -p 9810:9810 -w /app -v "$PWD/tools/kafka-oauth:/app:ro" -v "$lab:/lab:ro" \
    -e OAUTH_ISSUER=http://kafka-oauth:9810 -e OAUTH_AUDIENCE=kafka -e OAUTH_CLIENTS_FILE=/lab/oauth-clients.json \
    "$BUN_IMAGE" bun run server.ts >/dev/null
  # The image's own entrypoint writes server.properties from KAFKA_* variables; listener-scoped
  # settings do not survive that translation readably, so the lab's is a file. Kafka 3.9.1 refuses a
  # JWKS URL it was not told to allow (CVE-2025-27817), hence KAFKA_OPTS.
  "$DOCKER" run -d --name apim-kafka --network "$NET" --network-alias kafka --hostname kafka --restart unless-stopped \
    -p 9400:9400 -p 9800:9800 \
    -v "$PWD/docker/kafka/server.properties:/lab-config/server.properties:ro" -v "$lab:/lab:ro" \
    -v apim-kafka-data:/var/lib/kafka/data \
    -e KAFKA_PUBLIC_HOST="$PUBLIC_HOST" \
    -e KAFKA_OPTS="-Dorg.apache.kafka.sasl.oauthbearer.allowed.urls=http://kafka-oauth:9810/jwks" \
    --entrypoint bash "$KAFKA_IMAGE" -c '
      set -e
      sed "s/__PUBLIC_HOST__/${KAFKA_PUBLIC_HOST}/g" /lab-config/server.properties > /tmp/server.properties
      /opt/kafka/bin/kafka-storage.sh format --ignore-formatted -t "$(cat /lab/cluster-id)" -c /tmp/server.properties
      exec /opt/kafka/bin/kafka-server-start.sh /tmp/server.properties' >/dev/null
  # The REST Proxy's identity on the broker is a super user (server.properties, super.users): it
  # creates the topics and ACLs the portal decides, and produces what the shared Kafka proxy API has
  # already authorised. Every `client.` setting reaches its admin client, producer and consumers.
  "$DOCKER" run -d --name apim-kafka-rest --network "$NET" --network-alias kafka-rest --restart unless-stopped \
    -v "$lab:/lab:ro" \
    -e KAFKA_REST_HOST_NAME=kafka-rest -e KAFKA_REST_LISTENERS=http://0.0.0.0:8082 \
    -e KAFKA_REST_BOOTSTRAP_SERVERS=SSL://kafka:9092 \
    -e KAFKA_REST_CLIENT_SECURITY_PROTOCOL=SSL \
    -e KAFKA_REST_CLIENT_SSL_KEYSTORE_TYPE=PEM -e KAFKA_REST_CLIENT_SSL_KEYSTORE_LOCATION=/lab/kafka-rest.pem \
    -e KAFKA_REST_CLIENT_SSL_TRUSTSTORE_TYPE=PEM -e KAFKA_REST_CLIENT_SSL_TRUSTSTORE_LOCATION=/lab/ca.crt \
    -e KAFKA_REST_CLIENT_SSL_ENDPOINT_IDENTIFICATION_ALGORITHM=https \
    "$REST_IMAGE" >/dev/null
  # Nothing reaches the REST Proxy but through this: it has no port on the host of its own.
  "$DOCKER" run -d --name apim-kafka-rest-front --network "$NET" --network-alias kafka-rest-front --restart unless-stopped \
    -p 8443:8443 -v "$lab:/lab:ro" -v "$PWD/docker/kafka/rest-front.conf:/etc/nginx/conf.d/default.conf:ro" \
    "$FRONT_IMAGE" >/dev/null
}

case "${1:-}" in
  up)
    up
    for _ in $(seq 1 60); do
      if id=$(cluster_id 2>/dev/null) && [[ -n "$id" ]]; then
        echo "Kafka REST Proxy https://$PUBLIC_HOST:8443 (mTLS, admits $PORTAL_DN) — cluster $id"
        echo "Super-user certificate for the portal: $LAB/portal-admin.crt + $LAB/portal-admin.key; trust anchor: $LAB/ca.crt"
        echo "Kafka mTLS $PUBLIC_HOST:9400 · OAuth $PUBLIC_HOST:9800 · token http://$PUBLIC_HOST:9810/oauth2/token"
        exit 0
      fi
      sleep 2
    done
    echo "The REST Proxy did not answer in two minutes:" >&2
    for c in kafka-oauth kafka kafka-rest kafka-rest-front; do echo "--- $c" >&2; "$DOCKER" logs --tail 25 "apim-$c" >&2 || true; done
    exit 1
    ;;
  status)
    "$DOCKER" ps --filter name=apim-kafka --format '{{.Names}}\t{{.Status}}\t{{.Ports}}'
    echo "cluster: $(cluster_id || echo 'REST Proxy not answering')"
    ;;
  down)
    down
    ;;
  purge)
    down
    "$DOCKER" volume rm apim-kafka-data >/dev/null 2>&1 || true
    ;;
  client)
    subject=${2:?a DN, for example "CN=ABC123X,O=SKODA AUTO a.s."}
    name=${3:-client-$(echo "$subject" | tr -c 'A-Za-z0-9' '-' | tr 'A-Z' 'a-z' | cut -c1-40)}
    # RFC 2253 lists the most specific part first; openssl's -subj wants it the other way round.
    slashed="/$(echo "$subject" | awk -F',' '{for(i=NF;i>0;i--) printf "%s%s", $i, (i>1?"/":"")}')"
    leaf "$name" "$slashed"
    echo "$LAB/$name.pem — subject: $(openssl x509 -in "$LAB/$name.crt" -noout -subject -nameopt RFC2253)"
    ;;
  oauth-client)
    id=${2:?a client id}
    secret=$(openssl rand -hex 24)
    # No jq on a bare VM, and the image the token server runs in is already here: rewrite the JSON
    # with it. The server re-reads the file on every request, so the client works at once.
    "$DOCKER" run --rm -v "$PWD/$LAB:/lab" -e ID="$id" -e SECRET="$secret" "$BUN_IMAGE" bun -e '
      const f = "/lab/oauth-clients.json"; const c = await Bun.file(f).json().catch(() => ({}));
      c[process.env.ID] = process.env.SECRET; await Bun.write(f, JSON.stringify(c, null, 2) + "\n");'
    echo "client_id=$id client_secret=$secret"
    ;;
  *)
    sed -n '2,27p' "$0"
    exit 2
    ;;
esac
