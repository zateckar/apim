/- The saved_check.next_at compare-and-set in checks.ts. A worker remembers the
   due value before dispatch. Even if it crashes without recording a result, a
   second worker holding the same due value cannot dispatch that interval. -/
namespace CheckClaim

def claim (stored observed now interval : Nat) : Nat × Bool :=
  if stored = observed ∧ stored ≤ now then (now + interval, true)
  else (stored, false)

theorem no_duplicate (stored observed now later interval : Nat) (positive : 0 < interval)
    (won : (claim stored observed now interval).2 = true) :
    (claim (claim stored observed now interval).1 observed later interval).2 = false := by
  unfold claim at *
  split at won
  · rename_i h
    rw [ite_eq_left h]
    simp [show now + interval ≠ observed by omega]
  · contradiction

end CheckClaim
