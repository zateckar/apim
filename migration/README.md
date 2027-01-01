# Migration from Azure API Management

Moves an API Management instance into this platform's `dev` environment: applications, APIs,
policies, backends, products, subscriptions and the consumers' existing keys. It is made to be rehearsed
many times, run once, and deleted.

Everything about it is in this directory. The product does not refer to it, and it changes nothing in
the product. Its working files are in `.data/apim-migration/`, which git ignores.

## The backup

A backup that API Management made cannot be read here. Its database is encrypted with a key that is itself
wrapped (`Metadata.xml`, `ContentEncryptionPrimaryKey`), and its content measures as random. Only API
Management can restore it, only into an instance of the **Developer** tier, and Microsoft guarantees that
for 30 days only. It does not hold custom domain certificates.
([Microsoft: backup and restore](https://learn.microsoft.com/en-us/azure/api-management/api-management-howto-disaster-recovery-backup-restore))

So the tools read an instance through Azure's management API instead. Either will do:

- **the live DEV instance** - simplest, and only ever read;
- **a temporary Developer instance** the backup was restored into - when the live one must not be touched
  or no longer exists. A restore replaces everything in the instance it goes into.

Keep the backup as the way back, not as the source.

## Steps

Run from the repository's root. `apply` and `import-keys` change nothing without `--write`.

### 1. Export

Needs an Azure account that may read the service. `--secrets` also reads subscription keys and secret
named values, which needs `listSecrets` and `listValue`; leave it out until keys matter.

```powershell
$env:AZURE_ACCESS_TOKEN = az account get-access-token --query accessToken -o tsv
```

```powershell
bun migration/migrate.ts export --service /subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.ApiManagement/service/<name> --secrets
```

Writes `snapshot.json` and `secrets.json`. Exit code 2 means something could not be read; it is listed.
**Both files are sensitive.** Policies have passwords written into them, so the snapshot is no safer than
the keys.

### 2. Plan

```powershell
bun migration/migrate.ts plan
```

Talks to nothing. Read `.data/apim-migration/dev/report.md`: *To decide* holds something back, *To read* does
not. Record decisions in `.data/apim-migration/dev/decisions.json` and plan again, until nothing waits.

### 3. Apply

Needs a control plane with a running gateway in `dev`, because an API counts as published only once a gateway
has taken it. For a rehearsal use a throwaway one: **`apply` makes the target match the plan, so it undoes
what an owner has changed in a migrated API since.**

```powershell
bun migration/migrate.ts apply --portal http://localhost:8080 --fake-backend http://127.0.0.1:9001 --write
```

`--fake-backend` sends every API to one address, for a rehearsal that must not reach real backends or cannot
resolve their names. Without it, backends must resolve from the control plane. Running it again finishes what
was interrupted and leaves the rest alone.

Set `PORTAL_USER` and `PORTAL_PASSWORD` for a deployed control plane, and `PORTAL_PUBLIC_URL` when `--portal`
is not its `PUBLIC_URL`.

### 4. Carry the keys over

The API mints keys and imports none, so this writes to the database directly. **Stop the control plane first**;
it refuses to start while one runs. It also refuses everything if any key would be held twice, because a
gateway rejects its whole configuration over that.

```powershell
bun migration/migrate.ts import-keys --db <apim.sqlite> --kek <kek.key> --write
```

The control plane's image does not contain this directory: run it from a checkout with the data volume mounted.
A key's age starts again at the import.

### 5. Verify

```powershell
bun migration/migrate.ts verify --portal http://localhost:8080 --gateway http://127.0.0.1:8081
```

Compares everything with the plan, then tries every key against an address no API has: 404 means the key was
accepted, 401 that it was not. No backend is called. APIs that cannot be tried this way are listed.

## Decisions

Copy [decisions.example.json](decisions.example.json) to `.data/apim-migration/dev/decisions.json`. Git ignores it there,
because it names real gateways, applications and APIs, and this repository is public. A misspelt field is refused.

| Field | Meaning |
|---|---|
| `gateways` | API Management gateway → gateway here. Both names in the example are made up, except `managed`, which every instance has. |
| `issuers` | `openid-config` address → entry in `INTEGRATIONS_FILE`, which has to be added there as well. |
| `applications` | By slug: `id` when it exists here under another one, `name`, or `{}` for one that owns no API. |
| `accept` | Finding key → why it is all right. **The statement is then left out**, so read what it did. It stops counting when the source changes. |
| `apis.<id>` | `skip`, `owner`, `name`, `version`, `domain`, `subdomain`, `path`, `backendUrl`, `definition` (a file beside the decisions file), `policy` (units to use instead; `null` removes one). |
| `products.<id>` | `skip`, `name`, `owner`. |
| `subscriptions.<id>` | `skip`, `application`. |

## What becomes what

| API Management | Here |
|---|---|
| tag `api-portal-tag-X` or `app-X` | application `x`. Members are not carried over. |
| API and version | an API with the same address, and a product of its own |
| address outside the domain list | needs a `path`; `rewrites.conf` forwards the old one at the ingress |
| subscription to an API or product | subscription to that product, approved as it was, with both keys |
| second subscription of one application to one API | an extra product `…-key-2`, because one is allowed per product |
| key header | an exception from the environment's rule, unless the rule already names that header |
| secret in a header, backend or named value | a credential of the application |
| client certificate | supplied by you in `--certificates <dir>` as `<name>.crt` and `<name>.key`; private keys cannot be exported |

If most APIs use `Ocp-Apim-Subscription-Key`, change the `dev` global rule to that header first. That affects
every API already there, and saves an exception for each migrated one.

Not carried over, and reported: MCP, A2A, GraphQL and WebSocket APIs (publish them in the portal), all-API
subscriptions, products spanning several owners or having a policy, operations with `*` in their address,
versions chosen by header or query, and any policy statement the translator does not know. Kafka proxies come
from their topic.

Different for every API, and not reported:

- A key in the query (`?subscription-key=`) no longer works. The export cannot show who sends one; check the logs.
- The key is no longer passed on to the backend.
- Addresses are compared case-sensitively.
- Requests are checked against the contract, as warnings only.
- Rate limits count per gateway instance.

## The real run

1. Rehearse until `apply --strict` passes, `verify` is clean and nobody has an open question.
2. Stop changes in the old portal.
3. Take a backup of the control plane's database and its `kek.key`.
4. `export --secrets`, `plan`, then `apply --strict --write` without `--fake-backend`. `--strict` refuses to
   start while anything waits for a decision.
5. Stop the control plane, `import-keys --write`, start it, `verify --gateway`.
6. Put `rewrites.conf` into the ingress, then point the DNS names at it.

**Way back:** point the names at API Management again. Nothing here ever writes to it, so it is as it was.

## Tests

```powershell
bun test ./migration
```

```powershell
bunx tsc --noEmit -p migration/tsconfig.json
```

`migration/test/gateway.ts` runs every command against a real gateway process; its first lines say how.

## Discarding it

Delete `migration/` and `.data/apim-migration/`, and the backup once it is no longer wanted. The second holds
every consumer's keys, so delete it from each machine that ran an export. Nothing else refers to either.
