-- A session is keyed by the SHA-256 of its cookie (review 2026-12-23 §H5). The rows before this were
-- keyed by the cookie's own value, which the session lists returned, so none of them can be trusted
-- and none can match a cookie again. Everybody signs in once after this upgrade.
DELETE FROM session;
