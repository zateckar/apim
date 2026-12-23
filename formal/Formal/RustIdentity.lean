/-
  The introspection cache in bearer.rs stores one answer under the digest of the token and under
  a single configured policy. This model omits the cryptographic assumption about token digests.
  A cached verdict still checks the token's own validity and the active and scope flags.

  Coalescing (review 2026-12-11 §G3). `Introspection::authorize` reads the verdict under the shard lock
  and, when there is none, takes the token's pending cell or starts it (`arrive`). The provider's reply,
  or its failure, ends that lookup (`finish`: `lookup`, then `record`, then `Pending::drop`). A cancelled
  caller ends it too (`cancel`). `asked` counts the provider requests a token has cost and `ended` the
  lookups that have finished, so `Balanced` says at most one lookup is in flight for a token.
-/
namespace RustIdentity

structure Answer where
  fetchedUntil : Nat
  expires : Nat
  starts : Nat
  active : Bool
  scopesAllowed : Bool

def accepts (answer : Answer) (now : Nat) : Bool :=
  now < answer.fetchedUntil && now ≤ answer.expires && answer.starts ≤ now
    && answer.active && answer.scopesAllowed

theorem stale_answer_denies (answer : Answer) (now : Nat) (h : answer.fetchedUntil ≤ now) :
    accepts answer now = false := by
  simp [accepts, Nat.not_lt_of_ge h]

theorem expired_token_denies (answer : Answer) (now : Nat) (h : answer.expires < now) :
    accepts answer now = false := by
  simp [accepts, Nat.not_le_of_lt h]

/-- One token's slot in its shard: the stored verdict, whether a lookup is pending, the provider requests
    the token has cost (`asked`) and the lookups that have ended (`ended`). -/
structure Slot where
  answer : Option Answer
  pending : Bool
  asked : Nat
  ended : Nat

def Slot.empty : Slot := ⟨none, false, 0, 0⟩

/-- Whether the stored verdict, if any, answers a caller at `now`: while it is fresh, whatever it says. A
    refusal is a verdict too, and is not asked for again. -/
def answers (slot : Slot) (now : Nat) : Bool :=
  match slot.answer with
  | some answer => now < answer.fetchedUntil
  | none => false

/-- `authorize`: a fresh verdict answers the caller as it is; otherwise the caller starts the lookup when none
    is pending, and otherwise waits on the one in flight. -/
def arrive (slot : Slot) (now : Nat) : Slot :=
  if answers slot now then slot
  else if slot.pending then slot
  else { slot with pending := true, asked := slot.asked + 1 }

/-- The lookup ends with `result`. A verdict is recorded; a failure records none and leaves the stored
    verdict as it was. -/
def finish (slot : Slot) (result : Option Answer) : Slot :=
  if slot.pending then
    { answer := (match result with | some answer => some answer | none => slot.answer),
      pending := false, asked := slot.asked, ended := slot.ended + 1 }
  else slot

/-- `Pending::drop` without a verdict: the lookup's caller was cancelled before the provider answered. -/
def cancel (slot : Slot) : Slot := finish slot none

/-- Each lookup is counted once while it is pending, and the idle slot has no lookup outstanding. -/
structure Balanced (slot : Slot) : Prop where
  pending : slot.pending = true → slot.asked = slot.ended + 1
  idle : slot.pending = false → slot.asked = slot.ended

theorem empty_balanced : Balanced Slot.empty :=
  ⟨(fun h => by cases h), (fun _ => rfl)⟩

/-- A verdict that answers the caller starts no lookup: the provider is not asked again while it is fresh. -/
theorem fresh_verdict_asks_nothing (slot : Slot) (now : Nat) (h : answers slot now = true) :
    arrive slot now = slot := by
  simp [arrive, h]

/-- What the caller is told from the stored verdict: `authorize` checks the token's own dates, the active flag
    and the scope after it has the verdict, not before. -/
def admits (slot : Slot) (now : Nat) : Bool :=
  match slot.answer with
  | some answer => accepts answer now
  | none => false

/-- A token is admitted only on a verdict that is still fresh. -/
theorem admitted_only_while_fresh (slot : Slot) (now : Nat) (h : admits slot now = true) :
    answers slot now = true := by
  unfold admits at h
  unfold answers
  cases hs : slot.answer with
  | none => simp [hs] at h
  | some answer =>
    simp [hs, accepts] at h
    simp [h.1]

/-- A fresh refusal refuses the caller and costs the provider nothing: a revoked or out-of-scope token
    presented again is not asked about. -/
theorem fresh_refusal_refuses_and_asks_nothing (slot : Slot) (answer : Answer) (now : Nat)
    (hs : slot.answer = some answer) (hf : now < answer.fetchedUntil) (hr : accepts answer now = false) :
    admits slot now = false ∧ arrive slot now = slot :=
  ⟨by simp [admits, hs, hr], fresh_verdict_asks_nothing slot now (by simp [answers, hs, hf])⟩

/-- A caller that finds a lookup pending waits for it and asks the provider nothing. -/
theorem pending_lookup_is_not_repeated (slot : Slot) (now : Nat) (h : slot.pending = true) :
    arrive slot now = slot := by
  simp [arrive, h]

/-- With no verdict and no lookup in flight, the caller starts exactly one lookup. -/
theorem idle_caller_starts_one_lookup (slot : Slot) (now : Nat) (hA : answers slot now = false)
    (hp : slot.pending = false) :
    (arrive slot now).pending = true ∧ (arrive slot now).asked = slot.asked + 1 := by
  simp [arrive, hA, hp]

/-- A failed lookup records no verdict, so the stored one, if any, is still the one that was there. -/
theorem failed_lookup_records_nothing (slot : Slot) (h : slot.pending = true) :
    (finish slot none).answer = slot.answer := by
  simp [finish, h]

theorem arrive_balanced (slot : Slot) (now : Nat) (h : Balanced slot) :
    Balanced (arrive slot now) := by
  unfold arrive
  by_cases hA : answers slot now = true
  · simp only [hA]
    exact h
  · simp only [hA]
    by_cases hp : slot.pending = true
    · simp only [hp]
      exact h
    · simp only [hp]
      have hp' : slot.pending = false := by simpa using hp
      exact ⟨(fun _ => by simp [h.idle hp']), (fun h' => by simp at h')⟩

theorem finish_balanced (slot : Slot) (result : Option Answer) (h : Balanced slot) :
    Balanced (finish slot result) := by
  unfold finish
  by_cases hp : slot.pending = true
  · simp only [hp]
    exact ⟨(fun h' => by simp at h'), (fun _ => by simp [h.pending hp])⟩
  · simp only [hp]
    exact h

theorem cancel_balanced (slot : Slot) (h : Balanced slot) : Balanced (cancel slot) :=
  finish_balanced slot none h

/-- At most one lookup is outstanding for a token, whatever the callers and cancellations did. -/
theorem at_most_one_lookup_outstanding (slot : Slot) (h : Balanced slot) :
    slot.asked ≤ slot.ended + 1 := by
  by_cases hp : slot.pending = true
  · have := h.pending hp
    omega
  · have := h.idle (by simpa using hp)
    omega

end RustIdentity
