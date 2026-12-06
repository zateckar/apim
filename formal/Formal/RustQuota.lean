/-!
Rust reports one local quota delta per window in a serial control-plane poll. The control response
replaces the aggregate and admits against the aggregate plus admissions made since extraction.
The model covers one live window. Eviction, clocks, and possible under-counts after packet loss
are outside the invariant.
-/
namespace RustQuota

structure Window where
  unreported : Nat
  aggregate : Nat
  deriving DecidableEq

def admit (limit : Nat) (w : Window) : Bool × Window :=
  if w.aggregate + w.unreported < limit then (true, { w with unreported := w.unreported + 1 })
  else (false, w)

def extract (w : Window) : Nat × Window :=
  (w.unreported, { w with unreported := 0 })

def applyAggregate (count : Nat) (w : Window) : Window :=
  { w with aggregate := count }

theorem extraction_not_retried (w : Window) :
    (extract (extract w).2).1 = 0 := rfl

theorem unchanged_reply_retains_admissions (w : Window) (count : Nat) :
    (applyAggregate count w).unreported = w.unreported := rfl

theorem exhausted_does_not_count (w : Window) (limit : Nat)
    (exhausted : limit ≤ w.aggregate + w.unreported) :
    admit limit w = (false, w) := by
  simp [admit, Nat.not_lt.mpr exhausted]

end RustQuota
