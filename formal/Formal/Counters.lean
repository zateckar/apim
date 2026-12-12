/-!
# Counters reported on the poll

`data-plane-rust/src/config.rs` `poll_document` reads the instance's counters into the report,
awaits the control plane (the request, then the answer), and on an accepted answer takes back what it
reported. Increments made during those awaits land in the structure it is about to take back from.

* **Validation counters** (`data-plane-rust/src/telemetry.rs` `ValidationTotals`). The control plane keeps the last
  report on the instance row (`api/gateway.ts`), so a count that reaches no report is gone.
* **Telemetry windows** (`data-plane-rust/src/telemetry.rs`, the report of sealed minutes). The control plane accepts a window once
  *its* clock has left it (`control-plane/src/telemetry.ts` `accept`), while the instance files a
  request by *its* clock. And the control plane replaces rather than adds (`accept`'s
  `buffer.set`, and `ON CONFLICT … DO UPDATE SET count = excluded.count` on flush), so a window's
  report is its whole count. A failed flush leaves the held batch unchanged. During retry
  the control plane returns no accepted windows, so the instance keeps those series (a lost
  acknowledgement in this model).

`data-plane-rust/src/telemetry.rs` implements the same rule with a sealed-minute watermark.
It sends only closed minutes and intersects each reply with exactly the minutes that poll sent.
Rust counts response bytes before filing the finished exchange, and advances the watermark
monotonically if the local wall clock steps backward.
If the report byte limit splits a minute, each acknowledgement removes only the series in its
own poll. The clear rule below applies to each such series independently.

At most one poll is in flight (`ConfigClient.lean`, `in_order`), so the model has one.

`guarded = true` is the code: the gateway keeps the totals the last accepted poll reported (`data-plane-rust/src/telemetry.rs` `validation_acked`, set by `config.rs` `poll_document`, taken
back in `poll_document` only after the answer is read, so a report that is not accepted is not
taken back). `clearAccepted(windows, readAtMs)` clears an accepted window only if it had already
closed on the instance's own clock when the report was read. `guarded = false` is the gateway before
the fix — `clear()` replaced the counter object, and every accepted window was deleted — kept in
each section's regression theorems.

Proved, guarded: what was reported plus what is held is everything counted (`deltas_conserved`);
and once the instance has forgotten a window, the control plane holds all of it
(`window_complete`). Proved, unguarded: an increment during the poll was in no report
(`delta_lost_in_flight`); a window lost its tail (`window_tail_lost`); and on a lagging clock a
re-created window replaced three counted requests with one (`skew_replaces_window`).

Not modelled: the bytes of a response still streaming when its window is cleared, which
the gateway adds to a cell that is no longer in the map.
-/

namespace Counters

/-! ## Deltas: the validation counters -/

namespace Deltas

structure Sys where
  count : Nat
  /-- The snapshot a poll in flight carries. -/
  inflight : Option Nat
  /-- Everything the control plane has been sent and acknowledged. -/
  reported : Nat
  /-- Ghost: every increment. -/
  total : Nat
  deriving DecidableEq, Repr

def init : Sys := ⟨0, none, 0, 0⟩

inductive Ev where
  | incr | send | ack | lose
  deriving DecidableEq, Repr

def step (guarded : Bool) (s : Sys) : Ev → Option Sys
  | .incr => some { s with count := s.count + 1, total := s.total + 1 }
  | .send => if s.inflight = none then some { s with inflight := some s.count } else none
  | .ack =>
    match s.inflight with
    | none => none
    | some k => some { s with reported := s.reported + k, inflight := none,
                              count := if guarded then s.count - k else 0 }
  | .lose => if s.inflight = none then none else some { s with inflight := none }

def run (guarded : Bool) (s : Sys) : List Ev → Option Sys
  | [] => some s
  | e :: es =>
    match step guarded s e with
    | none => none
    | some t => run guarded t es

/-- Counted once before the poll and once during it: unguarded, one was reported and none held.
Guarded, the second is held for the next report. -/
theorem delta_lost_in_flight :
    run false init [.incr, .send, .incr, .ack] = some ⟨0, none, 1, 2⟩ ∧
    run true init [.incr, .send, .incr, .ack] = some ⟨1, none, 1, 2⟩ := by decide

structure Inv (s : Sys) : Prop where
  conserved : s.reported + s.count = s.total
  sent : ∀ k, s.inflight = some k → k ≤ s.count

theorem inv_step {s t : Sys} (hs : Inv s) : ∀ e, step true s e = some t → Inv t
  | .incr, h => by
    simp only [step, Option.some.injEq] at h; subst h
    exact ⟨by have := hs.conserved; simp only; omega,
      fun k hk => Nat.le_succ_of_le (hs.sent k hk)⟩
  | .send, h => by
    simp only [step] at h; split at h
    · cases h
      exact ⟨hs.conserved, fun k hk => by
        simp only [Option.some.injEq] at hk; subst hk; exact Nat.le_refl _⟩
    · cases h
  | .ack, h => by
    simp only [step] at h; split at h
    · cases h
    · next k hk =>
      cases h
      have := hs.sent k hk; have := hs.conserved
      exact ⟨by simp only [ite_true]; omega, fun _ h => by simp at h⟩
  | .lose, h => by
    simp only [step] at h; split at h
    · cases h
    · cases h; exact ⟨hs.conserved, fun _ h => by simp at h⟩

theorem inv_run : ∀ {s t : Sys} (es : List Ev), Inv s → run true s es = some t → Inv t
  | _, _, [], hs, h => by simp only [run, Option.some.injEq] at h; subst h; exact hs
  | s, _, e :: es, hs, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht => exact inv_run es (inv_step hs e ht) h

/-- Guarded, every increment is reported exactly once or still held. -/
theorem deltas_conserved (es : List Ev) (t : Sys) (h : run true init es = some t) :
    t.reported + t.count = t.total :=
  (inv_run es ⟨rfl, fun _ h => by simp [init] at h⟩ h).conserved

end Deltas

/-! ## Windows: telemetry, one series in one window -/

namespace Windows

structure Sys where
  /-- The instance's cell; `none` before the first request and after it is cleared. -/
  cell : Option Nat
  /-- The instance's clock is still inside the window. -/
  gwOpen : Bool
  /-- The control plane's clock has left it. -/
  cpClosed : Bool
  /-- A poll in flight: the cell it read, and whether the window was open on the instance then. -/
  inflight : Option (Option Nat × Bool)
  /-- The control plane's row, replaced by every report. -/
  held : Nat
  /-- Ghost: every request filed in the window. -/
  total : Nat
  deriving DecidableEq, Repr

def init : Sys := ⟨none, true, false, none, 0, 0⟩

inductive Ev where
  | record | gwClose | cpClose | send | answer | lose
  deriving DecidableEq, Repr

def step (guarded : Bool) (s : Sys) : Ev → Option Sys
  | .record =>
    if s.gwOpen then some { s with cell := some (s.cell.getD 0 + 1), total := s.total + 1 }
    else none
  | .gwClose => some { s with gwOpen := false }
  | .cpClose => some { s with cpClosed := true }
  | .send => if s.inflight = none then some { s with inflight := some (s.cell, s.gwOpen) } else none
  | .answer =>
    match s.inflight with
    | none => none
    | some (v, wasOpen) =>
      let clear := s.cpClosed && v.isSome && (!guarded || !wasOpen)
      some { s with held := v.getD s.held, inflight := none,
                    cell := if clear then none else s.cell }
  | .lose => if s.inflight = none then none else some { s with inflight := none }

def run (guarded : Bool) (s : Sys) : List Ev → Option Sys
  | [] => some s
  | e :: es =>
    match step guarded s e with
    | none => none
    | some t => run guarded t es

/-- `(cell, held, total)`. -/
def seen (o : Option Sys) : Option (Option Nat × Nat × Nat) :=
  o.map fun s => (s.cell, s.held, s.total)

/-- The poll reads one request; the control plane's clock turns the minute; a second request is
filed before the answer cleared the window. Guarded, the window is kept and sent again. -/
theorem window_tail_lost :
    seen (run false init [.record, .send, .cpClose, .record, .answer]) = some (none, 1, 2) ∧
    seen (run true init [.record, .send, .cpClose, .record, .answer]) = some (some 2, 1, 2) := by
  decide

/-- The instance's clock is behind. Three requests were accepted and cleared; a fourth, still in
the window by the instance's clock, re-created it at one, and that report replaced the three. -/
theorem skew_replaces_window :
    seen (run false init [.record, .record, .record, .cpClose, .send, .answer,
      .record, .send, .answer]) = some (none, 1, 4) ∧
    seen (run true init [.record, .record, .record, .cpClose, .send, .answer,
      .record, .send, .answer]) = some (some 4, 4, 4) := by decide

structure Inv (s : Sys) : Prop where
  gone : s.cell = none → s.held = s.total ∧ (s.gwOpen = true → s.total = 0)
  kept : ∀ n, s.cell = some n → n = s.total ∧ s.held ≤ s.total
  closedRead : ∀ n, s.inflight = some (some n, false) → s.cell = some n ∧ s.gwOpen = false
  openRead : ∀ n, s.inflight = some (some n, true) → n ≤ s.total ∧ s.cell ≠ none

theorem inv_step {s t : Sys} (hs : Inv s) : ∀ e, step true s e = some t → Inv t
  | .record, h => by
    simp only [step] at h; split at h
    · next hg =>
      cases h
      have hcell : ∀ n, s.cell = some n → n = s.total := fun n hn => (hs.kept n hn).1
      refine ⟨fun h' => by simp at h', fun n hn => ?_, fun n hn => ?_, fun n hn => ?_⟩
      · simp only [Option.some.injEq] at hn; subst hn
        cases hc : s.cell with
        | none =>
          have h1 := hs.gone hc; have h2 := h1.2 hg; simp only [Option.getD]; omega
        | some m =>
          have := hs.kept m hc; simp only [Option.getD]; omega
      · have := (hs.closedRead n hn).2; simp [hg] at this
      · have := hs.openRead n hn
        exact ⟨Nat.le_succ_of_le this.1, by simp⟩
    · cases h
  | .gwClose, h => by
    simp only [step, Option.some.injEq] at h; subst h
    refine ⟨fun hc => ⟨(hs.gone hc).1, fun h' => by simp at h'⟩, hs.kept, fun n hn => ?_,
      hs.openRead⟩
    · -- A poll that read the window closed read it closed; one that read it open stays `openRead`.
      exact ⟨(hs.closedRead n hn).1, rfl⟩
  | .cpClose, h => by
    simp only [step, Option.some.injEq] at h; subst h
    exact ⟨hs.gone, hs.kept, hs.closedRead, hs.openRead⟩
  | .send, h => by
    simp only [step] at h; split at h
    · next hi =>
      cases h
      refine ⟨hs.gone, hs.kept, fun n hn => ?_, fun n hn => ?_⟩
      · simp only [Option.some.injEq, Prod.mk.injEq] at hn
        exact ⟨hn.1, hn.2⟩
      · simp only [Option.some.injEq, Prod.mk.injEq] at hn
        obtain ⟨h1, _⟩ := hn
        exact ⟨(hs.kept n h1).1 ▸ Nat.le_refl _, by rw [h1]; simp⟩
    · cases h
  | .answer, h => by
    simp only [step] at h; split at h
    · cases h
    · next v wo hv =>
      cases h
      refine ⟨fun hc => ?_, fun n hn => ?_, fun _ h => by simp at h, fun _ h => by simp at h⟩
      · -- Cleared here, or already gone.
        split at hc
        · next hcl =>
          simp only [Bool.and_eq_true, Bool.not_eq_true', Bool.or_eq_true, Bool.not_true,
            Bool.false_eq_true, false_or, Option.isSome_iff_exists] at hcl
          obtain ⟨⟨_, m, rfl⟩, hwo⟩ := hcl
          subst hwo
          obtain ⟨h1, h2⟩ := hs.closedRead m hv
          have := (hs.kept m h1).1
          exact ⟨by simp only [Option.getD_some]; omega, fun h' => by simp [h2] at h'⟩
        · next =>
          have := hs.gone hc
          cases v with
          | none => exact this
          | some m =>
            cases wo with
            | false => exact absurd ((hs.closedRead m hv).1.symm.trans hc) (by simp)
            | true => have := (hs.openRead m hv).2; exact absurd hc this
      · split at hn
        · cases hn
        · have hk := hs.kept n hn
          refine ⟨hk.1, ?_⟩
          cases v with
          | none => exact hk.2
          | some m =>
            cases wo with
            | false =>
              have := hs.closedRead m hv
              rw [hn] at this
              simp only [Option.some.injEq] at this
              (try simp only [Option.getD_some]); omega
            | true => (try simp only [Option.getD_some]); exact (hs.openRead m hv).1
  | .lose, h => by
    simp only [step] at h; split at h
    · cases h
    · cases h
      exact ⟨hs.gone, hs.kept, fun _ h => by simp at h, fun _ h => by simp at h⟩

theorem inv_run : ∀ {s t : Sys} (es : List Ev), Inv s → run true s es = some t → Inv t
  | _, _, [], hs, h => by simp only [run, Option.some.injEq] at h; subst h; exact hs
  | s, _, e :: es, hs, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht => exact inv_run es (inv_step hs e ht) h

theorem inv_init : Inv init :=
  ⟨fun _ => ⟨rfl, fun _ => rfl⟩, fun _ h => by simp [init] at h, fun _ h => by simp [init] at h,
   fun _ h => by simp [init] at h⟩

/-- Guarded, once the instance has forgotten a window the control plane holds every request in
it; while the instance still holds it, the control plane never holds more than happened. -/
theorem window_complete (es : List Ev) (t : Sys) (h : run true init es = some t) :
    (t.cell = none → t.held = t.total) ∧ t.held ≤ t.total := by
  have inv := inv_run es inv_init h
  refine ⟨fun hc => (inv.gone hc).1, ?_⟩
  cases hc : t.cell with
  | none => exact Nat.le_of_eq (inv.gone hc).1
  | some n => exact (inv.kept n hc).2

end Windows

end Counters
