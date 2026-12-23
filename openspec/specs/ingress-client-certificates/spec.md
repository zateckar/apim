# ingress-client-certificates Specification

## Purpose

Define how the NGINX ingress accepts client certificates from several private certificate authorities
and refuses the ones their authorities have revoked. The ingress makes both decisions, during the TLS
handshake and before the gateway sees a request; the gateway's `auth.mtls` policy then decides which
verified certificate may use which route (`rust-gateway-qualification`). The gateway's own TLS listener
(`DP_TLS_CLIENT_CA_FILE`) checks no revocation, so callers whose certificates can be revoked come
through the ingress.

`scripts/client-crl.sh` is the refresher, run on the ingress host from a timer. `scripts/test-client-crl.sh`
runs it against a real NGINX. The NGINX configuration is in
`data-plane-rust/README.md`.

## Requirements

### Requirement: Accept client certificates from every listed private authority

The ingress SHALL verify client certificates against one bundle holding every accepted authority,
roots and intermediates, and SHALL keep serving callers that present none.

#### Scenario: Clients of different authorities call one listener

- GIVEN a bundle with several private authorities
- WHEN a client presents a certificate issued by any one of them
- THEN the handshake SHALL verify it, and the gateway SHALL receive its subject, issuer and
  verification result in headers the ingress overwrites
- AND a certificate from an authority outside the bundle SHALL be refused

#### Scenario: An authority was renewed with a new key

- GIVEN two authorities in the bundle with one name and different keys, whose certificates and CRLs
  carry an authority key identifier
- WHEN a client of either one connects
- THEN it SHALL be checked against its own authority's certificate and CRL

### Requirement: Refuse a revoked client certificate

The ingress SHALL refuse a client certificate that its authority's current CRL lists.

#### Scenario: A certificate is revoked

- GIVEN a client certificate accepted until now
- WHEN its authority publishes a CRL listing it and the next refresh pass runs
- THEN the refresher SHALL merge that CRL and reload NGINX without restarting it
- AND new connections with that certificate SHALL be refused, and other clients of that authority served
- AND a client that resumes an earlier TLS session SHALL be refused too, because the lookup is made
  on every request

#### Scenario: A CRL has expired

- GIVEN an authority whose latest CRL has passed its `nextUpdate`, because its server is down or
  serves nothing newer
- WHEN its clients connect
- THEN that CRL SHALL stay in force: whoever it revokes is refused and everybody else is served
  (owner decision 2026-12-23)
- AND every pass SHALL report it and exit with a failure until a newer one is held
- AND the ingress SHALL NOT use NGINX's `ssl_crl`, which refuses every client of an authority whose
  CRL has expired and has no setting against it

#### Scenario: An authority never had a CRL

- GIVEN an authority in the bundle for which no CRL was ever held
- WHEN one of its clients connects
- THEN it SHALL be refused, because there is no earlier CRL to keep and nobody can say whether its
  certificate was revoked
- AND clients of the other authorities, and callers without a certificate, SHALL be served

#### Scenario: An intermediate authority is revoked

- GIVEN an intermediate in the bundle that the CRL of the authority above it lists
- WHEN one of its clients connects
- THEN it SHALL be refused, and the pass SHALL report the revoked authority

### Requirement: Refresh the CRLs without depending on one download

The refresher SHALL download every listed CRL, keep the latest good copy of each, and install one
merged file of NGINX lookup tables that it changes only when what is revoked changed.

#### Scenario: Nothing changed

- WHEN a pass downloads the CRLs already installed
- THEN the merged file SHALL stay as it is and NGINX SHALL NOT be reloaded

#### Scenario: A CRL server is down

- WHEN one address does not answer
- THEN the latest good copy of its CRL SHALL stay in force, and NGINX SHALL keep running on it
- AND the other addresses' CRLs SHALL still be installed
- AND the pass SHALL exit with a failure naming the address

#### Scenario: A download cannot be trusted

- WHEN an address answers with something that is not a CRL, a CRL no authority in the bundle signed,
  a delta or indirect CRL, one dated in the future, or one older than the copy held
- THEN it SHALL be refused with the reason and the last good copy SHALL stay
- AND an older CRL SHALL be refused because it would accept a revoked certificate again

#### Scenario: NGINX refuses its configuration

- WHEN the configuration test fails with the new merged file in place
- THEN the previous file SHALL be put back, NGINX SHALL NOT be reloaded, and the pass SHALL fail with
  NGINX's message

#### Scenario: A reload fails

- WHEN the merged file is installed and the reload command fails
- THEN the next pass SHALL reload again even though no CRL changed

#### Scenario: The ingress starts for the first time

- GIVEN no CRL has been downloaded
- WHEN `client-crl.sh prepare` runs before NGINX starts
- THEN it SHALL write a merged file NGINX can start with, holding every CRL it could download, and
  SHALL NOT call NGINX
- AND an authority without a CRL SHALL have its clients refused rather than stop the ingress
