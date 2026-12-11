-- The key-encryption key's verifier (review 2026-12-11 §R1).
--
-- A database holds KEK-encrypted subscription keys, certificate keys, refresh tokens and app
-- credentials. A KEK file that is missing or replaced used to be replaced by a freshly generated one
-- at boot, the portal then started and answered /readyz, and every gateway poll that needed a
-- subscription key failed with a 500. This row is a known value encrypted under the KEK the database
-- was created with; the control plane decrypts it at every boot and refuses to start when it does not
-- open, so the mismatch is a startup failure instead of a slow outage. `control-plane/src/crypto.ts`
-- `loadKek` is the only reader and the only writer.
--
-- One row, by construction: `id` is 1 and nothing else can be inserted.
CREATE TABLE kek_verifier (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  check_enc   TEXT NOT NULL,      -- base64(iv | tag | ciphertext) of a fixed string under the KEK
  created_at  TEXT NOT NULL
);
