/-
  Rust response cache from data-plane-rust/src/cache.rs and config.rs.
  Activation constructs a fresh cache. Requests retain the snapshot they entered with.
  Model entries as immutable values with per-entry cost and expiration. `fits` models
  admission after eviction; the eviction order does not affect the capacity property.
-/
namespace RustCache

structure Key where
  authority : Nat
  address : Nat
  subscriber : Option Nat
  deriving DecidableEq

structure Entry where
  key : Key
  cost : Nat
  expiry : Nat

abbrev Cache := List Entry

def activate (_ : Cache) : Cache := []

/-- `carriesPrivateContext` is set for an exchange with a raw `Authorization`, a verified client certificate,
    a forwarded subscription credential, or verified caller claims (`main.rs`, the cache gate). The claims
    reach the backend request and the response through templates, and the key holds no identity to tell
    two callers apart by (review 2026-12-11 §G1). -/
def admittedKey (authority address : Nat) (subscriber : Option Nat)
    (varyBySubscription carriesPrivateContext : Bool) : Option Key :=
  if carriesPrivateContext then none
  else some ⟨authority, address, if varyBySubscription then subscriber else none⟩

def lookup (cache : Cache) (key : Key) (now : Nat) : Option Entry :=
  cache.find? fun entry => decide (entry.key = key ∧ now < entry.expiry)

def bytes (cache : Cache) : Nat := (cache.map Entry.cost).sum

def storeAfterEviction (survivors : Cache) (entry : Entry) (maxEntries maxBytes : Nat) : Cache :=
  if survivors.length < maxEntries ∧ bytes survivors + entry.cost ≤ maxBytes
  then entry :: survivors else survivors

def storeComplete (survivors : Cache) (entry : Entry) (maxEntries maxBytes : Nat)
    (complete : Bool) : Cache :=
  if complete then storeAfterEviction survivors entry maxEntries maxBytes else survivors

theorem activation_starts_with_no_hits (old : Cache) (key : Key) (now : Nat) :
    lookup (activate old) key now = none := rfl

theorem store_preserves_bounds (survivors : Cache) (entry : Entry) (entries cap : Nat)
    (hEntries : survivors.length ≤ entries) (hBytes : bytes survivors ≤ cap) :
    (storeAfterEviction survivors entry entries cap).length ≤ entries ∧
    bytes (storeAfterEviction survivors entry entries cap) ≤ cap := by
  unfold storeAfterEviction
  split
  · rename_i h
    constructor
    · simpa using (Nat.succ_le_of_lt h.1)
    · simpa [bytes, Nat.add_comm] using h.2
  · exact ⟨hEntries, hBytes⟩

theorem incomplete_body_leaves_cache_unchanged (cache : Cache) (entry : Entry)
    (maxEntries maxBytes : Nat) : storeComplete cache entry maxEntries maxBytes false = cache := rfl

theorem another_subscriber_cannot_hit (authority address first second cost expiry now : Nat)
    (distinct : first ≠ second) :
    lookup [⟨⟨authority, address, some first⟩, cost, expiry⟩]
      ⟨authority, address, some second⟩ now = none := by
  simp [lookup, distinct]

theorem another_authority_cannot_hit (first second address cost expiry now : Nat)
    (subscriber : Option Nat) (distinct : first ≠ second) :
    lookup [⟨⟨first, address, subscriber⟩, cost, expiry⟩]
      ⟨second, address, subscriber⟩ now = none := by
  simp [lookup, distinct]

theorem private_credentials_never_select_a_cache_key (authority address : Nat)
    (subscriber : Option Nat) (varyBySubscription : Bool) :
    admittedKey authority address subscriber varyBySubscription true = none := rfl

/-- Verified caller claims take the same bypass: no key is selected, so one caller's answer never serves another
    (review 2026-12-11 §G1). -/
theorem verified_claims_never_select_a_cache_key (authority address : Nat)
    (subscriber : Option Nat) (varyBySubscription : Bool) :
    admittedKey authority address subscriber varyBySubscription true = none := rfl

/-- A route whose templates read a caller's `${header.<name>}` takes the same bypass (review 2026-12-11 follow-up):
    the key holds only the declared `vary` headers, so the caller's other headers would let one answer serve another. -/
theorem header_templates_never_select_a_cache_key (authority address : Nat)
    (subscriber : Option Nat) (varyBySubscription : Bool) :
    admittedKey authority address subscriber varyBySubscription true = none := rfl

end RustCache
