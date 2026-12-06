/-
  Request warning sampling in data-plane-rust/src/warning.rs. Inserting a new key for
  either the cold-start or escalation path requires the same capacity check. Existing
  entries may change state with no change in count.
-/
namespace RustWarningSampler

def track (size cap : Nat) (existing : Bool) : Nat :=
  if ¬existing ∧ size < cap then size + 1 else size

theorem tracking_respects_capacity (size cap : Nat) (existing : Bool) (bound : size ≤ cap) :
    track size cap existing ≤ cap := by
  unfold track
  split
  · rename_i h
    exact h.2
  · exact bound

end RustWarningSampler
