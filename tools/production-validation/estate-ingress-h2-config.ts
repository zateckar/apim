import assert from "node:assert/strict";

const [kind, fixture, ports, affinity] = process.argv.slice(2);
assert((kind === "nginx" || kind === "haproxy" || kind === "haproxy-stream") && fixture && ports && affinity);
const streamOnly = kind === "haproxy-stream";
const route = (await Bun.file(fixture).json()).json[0].path + "/write" as string;
assert(/^\/[a-z\d/-]+$/.test(route));
const peers = ports.split(",").map(Number);
assert.equal(peers.length, 8);
assert(peers.every(port => Number.isInteger(port) && port > 1024 && port <= 65535));
assert(/^\d+,\d+$/.test(affinity));
const full = peers.map(port => ({ port, backup: false }));
const forced = [{ port: peers[0]!, backup: false }, ...peers.filter((_, n) => n % 2).map(port => ({ port, backup: true }))];

if (kind === "nginx") {
  const pool = (name: string, upstream: typeof full) => `upstream ${name} {
      zone ${name} 64k; keepalive 128; keepalive_timeout 5s;
      ${upstream.map(({ port, backup }) => `server 127.0.0.1:${port} max_fails=1 fail_timeout=6s${backup ? " backup" : ""};`).join("\n")}
    }`;
  const server = (port: number, upstream: string, replay: boolean) => `server {
    listen 127.0.0.1:${port} ssl;
    http2 on;
    ssl_certificate /pki/ingress.pem;
    ssl_certificate_key /pki/ingress.key;
    ssl_protocols TLSv1.3;
    ssl_session_cache shared:TLS:10m;
    client_max_body_size 48m;
    client_body_buffer_size 128k;
    client_body_timeout 180s;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Connection "";
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Client-Cert-Subject-DN "";
    proxy_set_header X-Client-Cert-Issuer-DN "";
    proxy_set_header X-Client-Cert-Verify "";
    proxy_set_header X-Client-Cert-San "";
    proxy_set_header X-Client-Cert-Fingerprint "";
    proxy_connect_timeout 400ms;
    proxy_read_timeout 175s;
    proxy_send_timeout 175s;
    proxy_buffer_size 128k;
    proxy_buffers 8 64k;
    proxy_buffering off;
    location / {
      proxy_request_buffering off;
      proxy_next_upstream error timeout;
      proxy_next_upstream_timeout 2s;
      proxy_next_upstream_tries 5;
      proxy_pass http://${upstream};
    }
    ${replay ? `location = ${route} {
      if ($request_method != POST) { return 405; }
      if ($request_uri !~ "^${route}(\\?|$)") { return 400; }
      if ($http_idempotency_key !~ "^[0-9a-f]{32}$") { return 400; }
      client_max_body_size 1m;
      client_body_buffer_size 1m;
      proxy_request_buffering on;
      proxy_next_upstream error timeout non_idempotent;
      proxy_next_upstream_timeout 3s;
      proxy_next_upstream_tries 5;
      proxy_pass http://${upstream};
    }` : ""}
  }`;
  console.log(`worker_processes 2;
error_log /dev/stderr info;
events { worker_connections 4096; }
http {
  keepalive_requests 25000;
  log_format exchange '$connection $http_x_lab_audit $http_x_request_id $status $upstream_status $upstream_addr';
  access_log /tmp/apim-ingress-access.log exchange buffer=64k flush=1s;
  ${pool("all_gateways", full)}
  ${pool("forced_gateways", forced)}
  ${server(19084, "all_gateways", false)}
  ${server(19088, "all_gateways", true)}
  ${server(19089, "forced_gateways", false)}
  ${server(19090, "forced_gateways", true)}
  ${server(19091, "forced_gateways", false)}
}`);
} else {
  const front = (port: number, upstream: string, replay: boolean) => `frontend port_${port}
  bind 127.0.0.1:${port} ssl crt /pki/combined.pem alpn h2 ssl-min-ver TLSv1.3
  http-request set-header X-Forwarded-For %[src]
  http-request set-header X-Forwarded-Proto https
  http-request del-header X-Client-Cert-Subject-DN
  http-request del-header X-Client-Cert-Issuer-DN
  http-request del-header X-Client-Cert-Verify
  http-request del-header X-Client-Cert-San
  http-request del-header X-Client-Cert-Fingerprint
  ${replay ? `acl replay_path path ${route}
  acl post method POST
  acl replay_key req.hdr(Idempotency-Key) -m reg ^[0-9a-f]{32}$
  acl sized req.hdr(Content-Length) -m found
  acl oversized req.hdr_val(Content-Length) gt 1048576
  http-request deny deny_status 405 if replay_path !post
  http-request deny deny_status 400 if replay_path !replay_key
  http-request deny deny_status 400 if replay_path !sized
  http-request deny deny_status 413 if replay_path oversized
  use_backend ${upstream}_replay if replay_path` : ""}
  default_backend ${upstream}`;
  const backend = (name: string, upstream: typeof full, replay: boolean) => `backend ${name}
  balance roundrobin
  http-reuse safe
  option httpchk HEAD /readyz
  http-check expect status 200
  option allbackups
  option redispatch 1
  retries ${replay ? 4 : 2}
  retry-on conn-failure${replay ? " empty-response" : ""}
  ${replay ? "option http-buffer-request" : ""}
  ${upstream.map(({ port, backup }, n) => `server g${n} 127.0.0.1:${port} check inter 500ms fall 2 rise 2 pool-purge-delay 3s${backup ? " backup" : ""}`).join("\n  ")}`;
  const all = [front(19084, "all_gateways", false), backend("all_gateways", full, false)];
  if (!streamOnly) {
    all.push(front(19088, "all_gateways", true), front(19089, "forced_gateways", false),
      front(19090, "forced_gateways", true), front(19091, "forced_gateways", false),
      backend("forced_gateways", forced, false), backend("all_gateways_replay", full, true),
      backend("forced_gateways_replay", forced, true));
  }
  console.log(`global
  nbthread 2
  cpu-map auto:1/1-2 ${affinity}
  ${streamOnly ? "tune.bufsize 65536\n  tune.h2.fe.rxbuf 8m\n  tune.h2.fe.max-frames-at-once 32" : "tune.bufsize 1048576"}
defaults
  mode http
  timeout connect 400ms
  timeout client 180s
  timeout server 175s
  timeout check 1s
  timeout http-request 30s
${all.join("\n")}`);
}
