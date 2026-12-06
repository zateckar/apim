# Go gateway qualification

Build and test on Linux with Go 1.27 or newer. The module uses the Go standard library.

```sh
cd data-plane-go
go test ./...
go vet ./...
go build -trimpath -o apim-go .
```

Run with the same control-plane URL and instance token-file settings used by the Bun gateway.
Use a distinct instance token for each replica. `DP_PORT` defaults to 8081 and
`POLL_INTERVAL_SEC` defaults to five seconds.

```sh
GATEWAY_CP_URL=https://control.example GATEWAY_TOKEN_FILE=/run/secrets/instance-token ./apim-go
```

`/healthz` exposes the activated configuration digest, instance run ID, process CPU, route
count and supported route count. `/readyz` returns 503 until the first activation. Use an
isolated test deployment with explicitly qualified routes. See the [qualification
specification](../openspec/specs/go-gateway-qualification/spec.md) for the enforced subset
and known migration gaps.
