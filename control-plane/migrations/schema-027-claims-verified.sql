-- When an OIDC session's roles and groups were last confirmed by the identity provider (review 2026-12-11
-- §O4, auth-and-access "OIDC claims are re-read on a bounded interval"). `claims_refreshed_at` records the
-- last refresh ATTEMPT; a refresh that returned no id_token and no userinfo answer advances that and not
-- this. NULL is a session from before this column: it is read as its sign-in time, which was verified.
ALTER TABLE session ADD COLUMN claims_verified_at TEXT;
