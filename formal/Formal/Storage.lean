namespace Storage

/-- One legacy absolute telemetry row. The transfer commits the copy before deletion.
    A repeated copy cannot add to the count or overwrite an updated row. -/
structure Row where
  source : Option Nat
  destination : Option Nat

def copy (r : Row) : Row := ⟨r.source, r.destination.or r.source⟩
def clean (r : Row) : Row := if r.destination.isSome then ⟨none, r.destination⟩ else r

theorem retry_copy (r : Row) : copy (copy r) = copy r := by
  cases r with
  | mk s d => cases d <;> cases s <;> rfl

theorem no_loss (n : Nat) :
    (clean (copy ⟨some n, none⟩)).destination = some n := rfl

/-- Retention counts only verified generations still present at this destination. -/
def rotate (success : Bool) (keep : Nat) (present : List Nat) :=
  if success then present.take keep else present

theorem retains_minimum (keep : Nat) (present : List Nat) (success : Bool)
    (h : keep ≤ present.length) : keep ≤ (rotate success keep present).length := by
  cases success <;> simp [rotate, h, Nat.min_eq_left h]

end Storage
