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

end RustCache
