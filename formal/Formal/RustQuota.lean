/-!
Rust reports one local quota delta per window in a serial control-plane poll. The control response
raises the aggregate floor and admits against the aggregate plus admissions made since extraction.
The model covers one live window. The capacity lemmas assume the supplied clock classifies window expiry correctly.

Two changes since the first version, both from review 2026-12-11:

* §Q2 — `applyAggregate` never lowers the aggregate. A fleet count only grows while its window is
  open, so a lower reply is a stale or mis-summed one, and taking it would hand back admissions the
  window has already spent (`aggregate_never_lowers`).
* §Q3 — a report is no longer put back into the counters when its poll fails. The control plane may
  already have counted it, so the report is kept and sent again under the same sequence, and the
  control plane counts each sequence once. `Report` below models that: no report is counted twice,
  and a report is cleared only once the control plane has applied it.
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
  (w.unreported, { aggregate := w.aggregate + w.unreported, unreported := 0 })

theorem extraction_preserves_spent (w : Window) :
    (extract w).2.aggregate + (extract w).2.unreported = w.aggregate + w.unreported := rfl

/-- A reply sets the aggregate, but never lowers it within the window (review 2026-12-11 §Q2). -/
def applyAggregate (count : Nat) (w : Window) : Window :=
  { w with aggregate := max w.aggregate count }

theorem extraction_not_retried (w : Window) :
    (extract (extract w).2).1 = 0 := rfl

theorem unchanged_reply_retains_admissions (w : Window) (count : Nat) :
    (applyAggregate count w).unreported = w.unreported := rfl

theorem aggregate_never_lowers (w : Window) (count : Nat) :
    w.aggregate ≤ (applyAggregate count w).aggregate :=
  Nat.le_max_left _ _

theorem exhausted_does_not_count (w : Window) (limit : Nat)
    (exhausted : limit ≤ w.aggregate + w.unreported) :
    admit limit w = (false, w) := by
  simp [admit, Nat.not_lt.mpr exhausted]

/-! ## Sequenced reports (review 2026-12-11 §Q3)

One instance/run pair's quota reports (each run has its own watermark), as the gateway (`QuotaReports`, `Control::poll_document`) and the
control plane (`QuotaService.accept`) run them. The gateway's side: `admitted` counts every
admission, `unreported` those not yet taken into a report, `seq` the last sequence issued,
`pending` the one report out for acknowledgement (its sequence and count), and `acked` the counts
whose report was acknowledged. The control plane's side: `applied` is the counts it has counted and
`lastApplied` the highest sequence it has counted.

A delivery counts the report only if its sequence is above `lastApplied`; a copy is answered without
being counted again. Either way the answer carries the sequence, and the gateway clears a report only
when the answer acknowledges it, which the model's `ack` guard states. An answer that is lost is no
step, and the report stays pending, so it is sent again — `deliver` may happen any number of times.
-/
namespace Report

structure Sys where
  admitted : Nat
  unreported : Nat
  seq : Nat
  pending : Option (Nat × Nat)
  acked : Nat
  applied : Nat
  lastApplied : Nat
  deriving DecidableEq, Repr

def init : Sys := ⟨0, 0, 0, none, 0, 0, 0⟩

/-- The counts of the outstanding report. -/
def outstanding : Option (Nat × Nat) → Nat
  | none => 0
  | some (_, n) => n

/-- The counts of the outstanding report that the control plane has counted. -/
def appliedOutstanding (s : Sys) : Nat :=
  match s.pending with
  | none => 0
  | some (q, n) => if q ≤ s.lastApplied then n else 0

inductive Step : Sys → Sys → Prop
  /-- An admission. -/
  | admit (s : Sys) :
      Step s { s with admitted := s.admitted + 1, unreported := s.unreported + 1 }
  /-- The gateway takes what is unreported into a new report, once none is outstanding. -/
  | take (s : Sys) (h : s.pending = none) :
      Step s { s with seq := s.seq + 1, pending := some (s.seq + 1, s.unreported), unreported := 0 }
  /-- The control plane receives the outstanding report, and counts it unless it has seen its sequence. -/
  | deliver (s : Sys) (q n : Nat) (h : s.pending = some (q, n)) :
      Step s { s with applied := if s.lastApplied < q then s.applied + n else s.applied,
                      lastApplied := max s.lastApplied q }
  /-- The answer reaches the gateway and acknowledges the report. A lost answer is no step. -/
  | ack (s : Sys) (q n : Nat) (h : s.pending = some (q, n)) (hq : q ≤ s.lastApplied) :
      Step s { s with pending := none, acked := s.acked + n }

inductive Reachable : Sys → Prop
  | init : Reachable init
  | step {s t : Sys} : Reachable s → Step s t → Reachable t

/-- What every reachable state keeps. -/
structure Inv (s : Sys) : Prop where
  /-- Every admission is unreported, outstanding, or acknowledged — exactly one of them. -/
  conserved : s.admitted = s.unreported + outstanding s.pending + s.acked
  /-- The control plane never counts past the newest sequence issued, and the outstanding report
  is the newest one issued. -/
  ordered : s.lastApplied ≤ s.seq ∧ ∀ q n, s.pending = some (q, n) → q = s.seq
  /-- The control plane's count is the acknowledged counts, plus the outstanding report if it has
  counted that one. -/
  counted : s.applied = s.acked + appliedOutstanding s

theorem init_inv : Inv init where
  conserved := rfl
  ordered := ⟨Nat.le_refl 0, fun q n h => by simp [init] at h⟩
  counted := rfl

theorem step_inv {s t : Sys} (st : Step s t) (hs : Inv s) : Inv t := by
  obtain ⟨hc, ⟨hl, hq⟩, hx⟩ := hs
  cases st with
  | admit =>
    refine ⟨?_, ⟨hl, hq⟩, hx⟩
    dsimp only
    omega
  | take h =>
    have h0 : outstanding s.pending = 0 := by simp [outstanding, h]
    have hn : ¬ (s.seq + 1 ≤ s.lastApplied) := by omega
    refine ⟨?_, ⟨?_, ?_⟩, ?_⟩
    · show s.admitted = 0 + outstanding (some (s.seq + 1, s.unreported)) + s.acked
      simp only [outstanding]
      omega
    · show s.lastApplied ≤ s.seq + 1
      omega
    · show ∀ q' n', some (s.seq + 1, s.unreported) = some (q', n') → q' = s.seq + 1
      intro q' n' e
      cases e
      rfl
    · unfold appliedOutstanding at hx ⊢
      simp only [h, hn, ↓reduceIte] at hx ⊢ <;> omega
  | deliver q n h =>
    have hqs : q = s.seq := hq q n h
    refine ⟨hc, ⟨?_, hq⟩, ?_⟩
    · show max s.lastApplied q ≤ s.seq
      omega
    · unfold appliedOutstanding at hx ⊢
      simp only [h] at hx ⊢
      by_cases h1 : s.lastApplied < q
      · have h2 : ¬ q ≤ s.lastApplied := by omega
        have h3 : q ≤ max s.lastApplied q := by omega
        simp only [h1, h2, h3, ↓reduceIte] at hx ⊢ <;> omega
      · have h2 : q ≤ s.lastApplied := by omega
        have h3 : q ≤ max s.lastApplied q := by omega
        simp only [h1, h2, h3, ↓reduceIte] at hx ⊢ <;> omega
  | ack q n h hle =>
    have h1 : outstanding s.pending = n := by simp [outstanding, h]
    have h2 : appliedOutstanding s = n := by simp [appliedOutstanding, h, hle]
    refine ⟨?_, ⟨hl, ?_⟩, ?_⟩
    · show s.admitted = s.unreported + 0 + (s.acked + n)
      omega
    · intro q' n' e
      cases e
    · show s.applied = (s.acked + n) + 0
      omega

theorem reachable_inv {s : Sys} (h : Reachable s) : Inv s := by
  induction h with
  | init => exact init_inv
  | @step s t _ st ih => exact step_inv st ih

theorem appliedOutstanding_le (s : Sys) : appliedOutstanding s ≤ outstanding s.pending := by
  unfold appliedOutstanding
  rcases hp : s.pending with _ | ⟨q, n⟩
  · simp [outstanding]
  · simp only [outstanding]
    split <;> omega

/-- A report is counted once however often it is sent: the control plane never counts more than was
admitted. -/
theorem applied_le_admitted {s : Sys} (h : Reachable s) : s.applied ≤ s.admitted := by
  have hi := reachable_inv h
  have hle := appliedOutstanding_le s
  have hc := hi.conserved
  have hx := hi.counted
  omega

/-- What the gateway clears is counted: an acknowledged count is never one the control plane lacks. -/
theorem acked_le_applied {s : Sys} (h : Reachable s) : s.acked ≤ s.applied := by
  have hx := (reachable_inv h).counted
  omega

/-- A faster tick changes no counters. The next batch is eligible only after acknowledgement. -/
def drainSoon (s : Sys) (queued : Nat) : Bool := s.pending.isNone && decide (0 < queued)

theorem no_acceleration_on_retry (s : Sys) (seq count queued : Nat)
    (sent : s.pending = some (seq,count)) : drainSoon s queued = false := by
  simp [drainSoon, sent]

end Report

/- A control-plane window's applied count is split across SQLite and pending deltas.
   A failed transaction leaves both unchanged. New admissions can join the pending batch. -/
def flush (committed : Bool) (stored pending : Nat) : Nat × Nat :=
  if committed then (stored + pending, 0) else (stored, pending)

theorem flush_preserves_applied (committed : Bool) (stored pending : Nat) :
    (flush committed stored pending).1 + (flush committed stored pending).2 = stored + pending := by
  cases committed <;> rfl

theorem retry_includes_new_deltas (stored pending more : Nat) :
    let failed := flush false stored pending
    flush true failed.1 (failed.2 + more) = (stored + pending + more, 0) := by
  simp [flush, Nat.add_assoc]

/-- A single run's committed replay watermark and outstanding usage. Restart reloads
    the same durable state, including the inbox if the last flush failed. -/
structure Journal where
  seq : Nat
  inbox : Nat
  stored : Nat

def receive (s : Journal) (seq count : Nat) : Journal :=
  if seq ≤ s.seq then s else ⟨seq, s.inbox + count, s.stored⟩

def consolidate (s : Journal) : Journal := ⟨s.seq, 0, s.stored + s.inbox⟩

theorem retry_once (s : Journal) (seq count : Nat) :
    receive (receive s seq count) seq count = receive s seq count := by
  by_cases h : seq ≤ s.seq <;> simp [receive, h]

theorem retry_after_flush (s : Journal) (seq count : Nat) :
    receive (consolidate (receive s seq count)) seq count =
    consolidate (receive s seq count) := by
  by_cases h : seq ≤ s.seq <;> simp [receive, consolidate, h]

theorem flush_preserves_total (s : Journal) :
    (consolidate s).stored + (consolidate s).inbox = s.stored + s.inbox := by
  simp [consolidate]

/-- The selected prefix is frozen until acknowledged. Keeping the suffix in the
    backlog, rather than scanning the hottest keys again, loses no increments. -/
theorem queue_split (counts : List Nat) (size : Nat) :
    counts.take size ++ counts.drop size = counts := List.take_append_drop size counts

/-- A receipt may stand in for the fleet snapshot only after complete
    installation in this process. Restart begins with no receipt. -/
def receipt (id : Nat) (complete : Bool) : Option Nat :=
  if complete then some id else none

theorem reuse_requires_install (id requested : Nat) (ok : Bool)
    (h : receipt id ok = some requested) : ok = true ∧ id = requested := by
  cases ok <;> simp_all [receipt]

/-- A malformed identity rejects the batch before admission counters change.
    A valid batch can still fail when local capacity is exhausted. -/
def batchReceipt (id : Nat) (valid fits withinBounds : Bool) : Option Nat :=
  receipt id (valid && fits && withinBounds)

theorem malformed_never_certified (id : Nat) (fits withinBounds : Bool) :
    batchReceipt id false fits withinBounds = none := by
  simp [batchReceipt, receipt]

/-- At pressure, keep every outstanding increment and every live fleet floor. -/
def retainAtCapacity (w : Window) (live : Bool) : Bool :=
  decide (w.unreported > 0) || (live && decide (w.aggregate > 0))

theorem dropped_has_no_delta (w : Window) (live : Bool)
    (h : retainAtCapacity w live = false) : w.unreported = 0 := by
  simp [retainAtCapacity] at h
  omega

theorem dropped_live_has_no_floor (w : Window)
    (h : retainAtCapacity w true = false) : w.aggregate = 0 := by
  simp [retainAtCapacity] at h
  omega

/-- A patch certifies a new head only after checking the held base,
    transport checksum and complete installation. -/
def patchReceipt (held : Option Nat) (base target : Nat) (verified complete : Bool) : Option Nat :=
  if held = some base ∧ verified then receipt target complete else none

theorem patch_requires_verified_base (held : Option Nat) (base target : Nat)
    (verified complete : Bool)
    (h : patchReceipt held base target verified complete = some target) :
    held = some base ∧ verified = true ∧ complete = true := by
  unfold patchReceipt at h
  split at h
  · rename_i valid
    exact ⟨valid.1, valid.2, (reuse_requires_install target target complete h).1⟩
  · contradiction

theorem absolute_patch_replay (w : Window) (count : Nat) :
    applyAggregate count (applyAggregate count w) = applyAggregate count w := by
  simp [applyAggregate, Nat.max_assoc]

end RustQuota
