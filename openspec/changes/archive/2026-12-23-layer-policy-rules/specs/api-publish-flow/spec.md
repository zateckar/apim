## ADDED Requirements

### Requirement: Require a subscription key through the environment's global rule

The platform SHALL require a subscription key by a global rule of each environment, which every API
follows without storing anything of its own (api-policy-controls).

#### Scenario: An API is published with no policy

- GIVEN a publish that carries no policy document
- WHEN it is accepted
- THEN the API SHALL store no policy of its own, and the environment's global rules SHALL apply
- AND a subscription and its key SHALL therefore be needed to call it wherever the key rule is on

#### Scenario: An owner changes how the key is required

- GIVEN a caller who may edit the API, and an environment whose key rule is fixed
- WHEN any write would change, switch off or replace the key on the API
- THEN it SHALL be refused, naming the global rule, on every one of those paths
- AND the reason SHALL be that an open route is the one policy change whose blast radius is the
  whole internet, and the owner is exactly the person with a reason to want it

#### Scenario: An administrator opens one API

- GIVEN an administrator
- WHEN one API must be callable without a key
- THEN they SHALL make an exception from the key rule for it, with a reason, after seeing that it opens
  the API

#### Scenario: An owner saves something unrelated

- GIVEN a member saving a description, a backend or a gateway selection
- WHEN the document does not name `auth.subscriptionKey`
- THEN the save SHALL succeed and the key SHALL stay required, because it is not the API's to remove

## REMOVED Requirements

### Requirement: Require a subscription key by default, and let only an administrator remove it

**Reason**: The key is a global rule of each environment and no longer written into each API.
