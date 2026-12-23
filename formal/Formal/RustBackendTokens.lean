/-
  Backend grants in data-plane/src/backend_auth.rs. Each successful fetch creates a
  distinct Arc. Model its identity as a generation and cache invalidation as an equality
  checked under the same lock as replacement.
-/
namespace RustBackendTokens

def invalidate (used : Nat) (cached : Option Nat) : Option Nat :=
  if cached = some used then none else cached

theorem rejection_removes_its_grant (generation : Nat) :
    invalidate generation (some generation) = none := by simp [invalidate]

theorem stale_rejection_keeps_the_replacement (used current : Nat) (different : current ≠ used) :
    invalidate used (some current) = some current := by simp [invalidate, different]

/-
  Fetching (review 2026-12-23, slice 7). The token client of `backend_auth.rs` (`token`, `fetch`) and the
  key set of `bearer.rs` (`key`) share one shape: a lock held for as long as a fetch runs, on a task of its
  own, and a hold-back that keeps callers from asking again at once. `arrive` is a caller that found nothing
  usable; one that finds a fetch running waits for it, or answers from the key set's grace, and asks nothing.
  Its going away is no step at all, because the fetch is not the caller's. `asked` counts the fetches
  started and `ended` those that finished. A document keeps an entry (`carried`) while a route uses it and it
  holds something or is fetching it.

  Token clients start the hold-back when a fetch fails and key sets when one starts; `finish` and `arrive`
  take the later of the two, so what is proved holds for both. Usable is a parameter: expiry and grace
  are the caller's clock comparisons.
-/

structure Client where
  held : Option Nat
  fetching : Bool
  asked : Nat
  ended : Nat
  retryAt : Nat

def Client.empty : Client := ⟨none, false, 0, 0, 0⟩

def arrive (c : Client) (usable : Bool) (now wait : Nat) : Client :=
  if usable || c.fetching || now < c.retryAt then c
  else { c with fetching := true, asked := c.asked + 1, retryAt := now + wait }

/-- The fetch ends. A failed one leaves `kept`: nothing for a token, the last good set for keys. -/
def finish (c : Client) (result kept : Option Nat) (retryAt : Nat) : Client :=
  if c.fetching then
    { held := (match result with | some g => some g | none => kept),
      fetching := false, asked := c.asked, ended := c.ended + 1, retryAt := max c.retryAt retryAt }
  else c

def carried (c : Client) (used : Bool) : Bool := used && (c.held.isSome || c.fetching)

/-- What the next document starts from under this key. -/
def next (c : Client) (used : Bool) : Client := if carried c used then c else Client.empty

def Counted (c : Client) : Prop := c.asked = c.ended + (if c.fetching then 1 else 0)

theorem empty_counted : Counted Client.empty := rfl

theorem arrive_counted (c : Client) (usable : Bool) (now wait : Nat) (h : Counted c) :
    Counted (arrive c usable now wait) := by
  unfold arrive
  split
  · exact h
  · rename_i hn
    have hf : c.fetching = false := by
      cases hc : c.fetching <;> simp_all
    simp [Counted, hf] at h ⊢
    exact h

theorem finish_counted (c : Client) (result kept : Option Nat) (retryAt : Nat) (h : Counted c) :
    Counted (finish c result kept retryAt) := by
  unfold finish
  split
  · rename_i hf
    simp [Counted, hf] at h ⊢
    exact h
  · exact h

/-- At most one fetch is outstanding for an entry, whatever its callers do. -/
theorem at_most_one_fetch (c : Client) (h : Counted c) : c.asked ≤ c.ended + 1 := by
  unfold Counted at h
  split at h <;> omega

/-- While the hold-back runs, no caller starts a fetch. -/
theorem held_back_asks_nothing (c : Client) (usable : Bool) (now wait : Nat) (h : now < c.retryAt) :
    arrive c usable now wait = c := by simp [arrive, h]

/-- A publish during a fetch keeps the entry, so the answer serves the new document and is not asked for
    a second time. -/
theorem publish_keeps_a_running_fetch (c : Client) (usable : Bool) (now wait : Nat) (h : c.fetching = true) :
    next c true = c ∧ arrive (next c true) usable now wait = c := by
  simp [next, carried, arrive, h]

/-- A publish keeps what a route in use holds. -/
theorem publish_keeps_what_is_held (c : Client) (g : Nat) (h : c.held = some g) :
    (next c true).held = some g := by simp [next, carried, h]

/-- An entry no route uses is not carried. -/
theorem unused_is_dropped (c : Client) : next c false = Client.empty := by simp [next, carried]

end RustBackendTokens
