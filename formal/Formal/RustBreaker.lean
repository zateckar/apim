/-
  Rust origin-pool breaker from data-plane-rust/src/origin_pool.rs.
  This model covers the lifetime of probes and generation guards. Failure-window counting
  is independent of probe admission. Opening and closing a generation preserve probe slots
  until the attempts that own them complete or are canceled.
-/
namespace RustBreaker

inductive Mode where
  | closed | opened | halfOpen
  deriving DecidableEq

structure State where
  mode : Mode
  probes : Nat
  generation : Nat

structure Attempt where
  probe : Bool
  generation : Nat

def acquireProbe (state : State) (limit : Nat) : Option (State × Attempt) :=
  if state.mode = .halfOpen ∧ state.probes < limit then
    some ({ state with probes := state.probes + 1 }, ⟨true, state.generation⟩)
  else none

def complete (state : State) (attempt : Attempt) (nextMode : Option Mode) : State :=
  let released := if attempt.probe then { state with probes := state.probes - 1 } else state
  if attempt.generation = state.generation then
    match nextMode with
    | none => released
    | some mode => { released with mode, generation := state.generation + 1 }
  else released

theorem admitted_probe_respects_limit (state next : State) (attempt : Attempt) (limit : Nat)
    (h : acquireProbe state limit = some (next, attempt)) : next.probes ≤ limit := by
  unfold acquireProbe at h
  split at h
  · rename_i eligible
    cases h
    exact Nat.succ_le_of_lt eligible.2
  · contradiction

theorem abandoned_probe_releases_slot (state : State) (generation : Nat) :
    (complete state ⟨true, generation⟩ none).probes = state.probes - 1 := by
  simp [complete]

theorem stale_attempt_cannot_change_mode (state : State) (attempt : Attempt) (mode : Mode)
    (h : attempt.generation ≠ state.generation) : (complete state attempt (some mode)).mode = state.mode := by
  simp [complete, h]
  split <;> rfl

end RustBreaker
