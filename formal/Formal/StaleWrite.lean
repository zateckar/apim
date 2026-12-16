/-!
# Writing back a row read before the body arrived

One shape, four handlers. Each reads a row, awaits the request body (`readJson` has no overall
deadline, so a client that trickles its body holds the await open for as long as it likes), checks
the body against the row, and writes *every* column — the ones the body named from the body, the
rest from the row it read — `WHERE id = ?`:

* `api/resources.ts` `PATCH /api/resources/:id` (and `PUT …/routes`, whose path is checked against
  the row's domain);
* `kafka.ts` `PATCH /api/kafka/topics/:id`, where "partitions may only increase" and
  `schema_version + 1` are both computed from the row;
* `api/fleet.ts` `PATCH /api/gateways/:environment/:name`, which writes `paused` back when the body
  does not name it;
* `api/trust.ts` certificate renew, where "must extend `not_after`" is checked against the row.

For resource metadata the update, audit and search changes are one synchronous transaction.
A failed transaction leaves the row and its ETag unchanged.

The model is generic in the row. `read i` is everything up to the await; `write i f` is the rest,
with `f` the body's edit and `ok` the handler's own validation of the new row against the row it
read. `guarded = true` is the code: a write goes through only against the version it was computed
from (`v = s.ver`), and is otherwise refused. The handlers get there three ways, each of which makes
that precondition true:

* resources, routes and gateways read the row again *after* the body, with nothing awaited between
  that read and the UPDATE — a read immediately followed by its write, so nothing can commit between
  them, and the resource PATCH compares `If-Match` against that read;
* the certificate UPDATE is a compare-and-set, `WHERE id = ? AND thumbprint = ? AND not_after = ?`
  with the values read, and a write that changes nothing is a 409;
* a topic's configure has to keep an `await` between the read and the write (its API's configure),
  so configurations of one topic are serialised by an in-process lock (`oneAtATime`) and the row is
  read inside it — no other write of the row can land between them. A delete, the one writer the
  lock does not hold, is excluded by the UPDATE's `state <> 'deleted'`.

`guarded = false` is the code before the fix; the `Unguarded` section keeps it as the proof that
the fix was needed.

Proved, guarded: the row is every committed edit applied in commit order, so none is lost
(`no_lost_update`); a measure the handler only lets grow never shrinks (`monotone`); and one it
only lets grow strictly never repeats across the rows written (`versions_unique`).

Proved, unguarded: a label-only edit to a gateway un-paused it (`pause_undone`); a topic's
partitions went down (`partitions_decrease`, and `not_after` the same way); two different schemas
were published as the same version (`schema_version_reused`).
-/

namespace StaleWrite

variable {α : Type}

structure Sys (α : Type) where
  row : α
  /-- `updated_at`, the ETag: advanced by every write. -/
  ver : Nat
  /-- Handler `i` has read `(ver, row)` and is awaiting its body. -/
  handler : Nat → Option (Nat × α)
  /-- Ghost: edits committed, newest first. -/
  log : List (α → α)
  /-- Ghost: rows written, newest first. -/
  written : List α

def Sys.init (r : α) : Sys α := ⟨r, 0, fun _ => none, [], []⟩

inductive Ev (α : Type) where
  | read (i : Nat)
  | write (i : Nat) (f : α → α)

def upd (h : Nat → Option (Nat × α)) (i : Nat) (v : Option (Nat × α)) : Nat → Option (Nat × α) :=
  fun j => if j = i then v else h j

def applyLog : List (α → α) → α → α
  | [], r => r
  | f :: fs, r => f (applyLog fs r)

def step (ok : α → α → Bool) (guarded : Bool) (s : Sys α) : Ev α → Option (Sys α)
  | .read i =>
    if s.handler i = none then some { s with handler := upd s.handler i (some (s.ver, s.row)) }
    else none
  | .write i f =>
    match s.handler i with
    | none => none
    | some (v, r) =>
      if (guarded ∧ v ≠ s.ver) ∨ ok r (f r) = false then
        some { s with handler := upd s.handler i none }
      else
        some { s with row := f r, ver := s.ver + 1, handler := upd s.handler i none,
                      log := f :: s.log, written := f r :: s.written }

def run (ok : α → α → Bool) (guarded : Bool) (s : Sys α) : List (Ev α) → Option (Sys α)
  | [] => some s
  | e :: es =>
    match step ok guarded s e with
    | none => none
    | some t => run ok guarded t es

/-! ## Unguarded: the code before the fix -/

/-- A gateway: `(paused, label)`. -/
def pause : Bool × Nat → Bool × Nat := fun r => (true, r.2)
def relabel (l : Nat) : Bool × Nat → Bool × Nat := fun r => (r.1, l)

/-- Admin 0 opens a label-only PATCH; admin 1 pauses the gateway; admin 0's body arrives. The
gateway was unpaused though both edits committed — the log says it should be paused and relabelled.
Guarded, admin 0's write is refused and the gateway stays paused. (The handler now reads the row
after the body instead, so admin 0 relabels a paused gateway; `test/races.test.ts` holds that.) -/
theorem pause_undone :
    (run (fun _ _ => true) false (Sys.init (false, 0))
        [.read 0, .read 1, .write 1 pause, .write 0 (relabel 7)]).map
      (fun s => (s.row, applyLog s.log (false, 0))) = some ((false, 7), (true, 7)) ∧
    (run (fun _ _ => true) true (Sys.init (false, 0))
        [.read 0, .read 1, .write 1 pause, .write 0 (relabel 7)]).map (·.row) =
      some (true, 0) := by decide

/-- Partitions only increase, checked against the copy: 3 → 6 → 4. (`not_after` on a certificate
renewal was the same with `<`.) Guarded, the second write is refused. -/
theorem partitions_decrease :
    (run (fun r n => decide (r ≤ n)) false (Sys.init 3)
        [.read 0, .read 1, .write 1 (fun _ => 6), .write 0 (fun _ => 4)]).map (·.written) =
      some [4, 6] ∧
    (run (fun r n => decide (r ≤ n)) true (Sys.init 3)
        [.read 0, .read 1, .write 1 (fun _ => 6), .write 0 (fun _ => 4)]).map (·.written) =
      some [6] := by decide

/-- A topic: `(schema_version, schema)`. A changed schema is the copy's version plus one. -/
def publish (schema : Nat) : Nat × Nat → Nat × Nat := fun r => (r.1 + 1, schema)

/-- Two schema edits in flight together both published version 1. -/
theorem schema_version_reused :
    (run (fun r n => decide (r.1 < n.1)) false (Sys.init (0, 0))
        [.read 0, .read 1, .write 1 (publish 2), .write 0 (publish 1)]).map (·.written) =
      some [(1, 1), (1, 2)] := by decide

/-! ## Guarded -/

structure Inv (r0 : α) (s : Sys α) : Prop where
  logged : s.row = applyLog s.log r0
  /-- A handler that read the current version read the current row. -/
  fresh : ∀ i v r, s.handler i = some (v, r) → v ≤ s.ver ∧ (v = s.ver → r = s.row)

theorem inv_init (r0 : α) : Inv r0 (Sys.init r0) :=
  ⟨rfl, fun _ _ _ h => by simp [Sys.init] at h⟩

/-- Guarded, a write either changes nothing but its own handler, or commits an edit computed from
the current row. -/
theorem write_cases {ok : α → α → Bool} {r0 : α} {s t : Sys α} {i : Nat} {f : α → α}
    (hs : Inv r0 s) (h : step ok true s (.write i f) = some t) :
    (t.row = s.row ∧ t.ver = s.ver ∧ t.handler = upd s.handler i none ∧ t.log = s.log ∧
      t.written = s.written) ∨
    (ok s.row (f s.row) = true ∧ t.row = f s.row ∧ t.ver = s.ver + 1 ∧
      t.handler = upd s.handler i none ∧ t.log = f :: s.log ∧ t.written = f s.row :: s.written) := by
  simp only [step] at h
  split at h
  · cases h
  · next v r hv =>
    split at h
    · cases h; exact Or.inl ⟨rfl, rfl, rfl, rfl, rfl⟩
    · next hn =>
      cases h
      simp only [true_and, not_or, Classical.not_not, Bool.not_eq_false] at hn
      have hr := (hs.fresh i v r hv).2 hn.1
      subst hr
      exact Or.inr ⟨hn.2, rfl, rfl, rfl, rfl, rfl⟩

theorem fresh_after {s : Sys α} {i : Nat} {h' : Nat → Option (Nat × α)} {ver' : Nat} {row' : α}
    (hs : ∀ i v r, s.handler i = some (v, r) → v ≤ s.ver ∧ (v = s.ver → r = s.row))
    (hh : h' = upd s.handler i none) (hv : s.ver ≤ ver') (hr : ver' = s.ver → row' = s.row) :
    ∀ j v r, h' j = some (v, r) → v ≤ ver' ∧ (v = ver' → r = row') := by
  intro j v r hj
  rw [hh] at hj; simp only [upd] at hj
  split at hj
  · cases hj
  · obtain ⟨h1, h2⟩ := hs j v r hj
    refine ⟨Nat.le_trans h1 hv, fun he => ?_⟩
    have : ver' = s.ver := by omega
    rw [hr this]; exact h2 (by omega)

theorem inv_step {ok : α → α → Bool} {r0 : α} {s t : Sys α} (hs : Inv r0 s) :
    ∀ e, step ok true s e = some t → Inv r0 t
  | .read i, h => by
    simp only [step] at h
    split at h
    · cases h
      refine ⟨hs.logged, fun j v r hj => ?_⟩
      simp only [upd] at hj
      split at hj
      · cases hj; exact ⟨Nat.le_refl _, fun _ => rfl⟩
      · exact hs.fresh j v r hj
    · cases h
  | .write i f, h => by
    rcases write_cases hs h with ⟨hr, hv, hh, hl, _⟩ | ⟨_, hr, hv, hh, hl, _⟩
    · exact ⟨by rw [hr, hl]; exact hs.logged,
        fresh_after hs.fresh hh (by rw [hv]; exact Nat.le_refl _) (fun _ => hr)⟩
    · exact ⟨by rw [hr, hl, hs.logged]; rfl,
        fresh_after hs.fresh hh (by rw [hv]; exact Nat.le_succ _) (fun he => by omega)⟩

theorem inv_run {ok : α → α → Bool} {r0 : α} :
    ∀ {s t : Sys α} (es : List (Ev α)), Inv r0 s → run ok true s es = some t → Inv r0 t
  | _, _, [], hs, h => by simp only [run, Option.some.injEq] at h; subst h; exact hs
  | s, _, e :: es, hs, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht => exact inv_run es (inv_step hs e ht) h

/-- Guarded, no committed edit is lost: the row is all of them, applied in the order they
committed. -/
theorem no_lost_update {ok : α → α → Bool} (r0 : α) (es : List (Ev α)) (t : Sys α)
    (h : run ok true (Sys.init r0) es = some t) : t.row = applyLog t.log r0 :=
  (inv_run es (inv_init r0) h).logged

/-- Guarded, a measure the handler only lets grow — partitions, `not_after` — never shrinks. -/
theorem monotone {ok : α → α → Bool} {m : α → Nat} (hok : ∀ r n, ok r n = true → m r ≤ m n)
    {r0 : α} {s t : Sys α} (hs : Inv r0 s) : ∀ e, step ok true s e = some t → m s.row ≤ m t.row
  | .read i, h => by
    simp only [step] at h
    split at h
    · cases h; exact Nat.le_refl _
    · cases h
  | .write i f, h => by
    rcases write_cases hs h with ⟨hr, _⟩ | ⟨hk, hr, _⟩
    · rw [hr]; exact Nat.le_refl _
    · rw [hr]; exact hok _ _ hk

/-- The rows written, oldest to newest, grow strictly in `m`. -/
structure Chain (m : α → Nat) (s : Sys α) : Prop where
  sorted : s.written.Pairwise (fun a b => m b < m a)
  below : ∀ w ∈ s.written, m w ≤ m s.row

theorem chain_step {ok : α → α → Bool} {m : α → Nat} (hok : ∀ r n, ok r n = true → m r < m n)
    {r0 : α} {s t : Sys α} (hs : Inv r0 s) (hc : Chain m s) :
    ∀ e, step ok true s e = some t → Chain m t
  | .read i, h => by
    simp only [step] at h
    split at h
    · cases h; exact ⟨hc.sorted, hc.below⟩
    · cases h
  | .write i f, h => by
    rcases write_cases hs h with ⟨hr, _, _, _, hw⟩ | ⟨hk, hr, _, _, _, hw⟩
    · exact ⟨by rw [hw]; exact hc.sorted, by rw [hw, hr]; exact hc.below⟩
    · have hlt := hok _ _ hk
      refine ⟨?_, ?_⟩
      · rw [hw, List.pairwise_cons]
        exact ⟨fun w hw' => Nat.lt_of_le_of_lt (hc.below w hw') hlt, hc.sorted⟩
      · intro w hw'
        rw [hw, List.mem_cons] at hw'
        rw [hr]
        rcases hw' with rfl | hw'
        · exact Nat.le_refl _
        · exact Nat.le_of_lt (Nat.lt_of_le_of_lt (hc.below w hw') hlt)

theorem chain_run {ok : α → α → Bool} {m : α → Nat} (hok : ∀ r n, ok r n = true → m r < m n)
    {r0 : α} : ∀ {s t : Sys α} (es : List (Ev α)), Inv r0 s → Chain m s →
      run ok true s es = some t → Chain m t
  | _, _, [], _, hc, h => by simp only [run, Option.some.injEq] at h; subst h; exact hc
  | s, _, e :: es, hs, hc, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht => exact chain_run hok es (inv_step hs e ht) (chain_step hok hs hc e ht) h

/-- Guarded, a version the handler bumps from the row it read is never published twice. -/
theorem versions_unique {ok : α → α → Bool} {m : α → Nat} (hok : ∀ r n, ok r n = true → m r < m n)
    (r0 : α) (es : List (Ev α)) (t : Sys α) (h : run ok true (Sys.init r0) es = some t) :
    t.written.Pairwise (fun a b => m b < m a) :=
  (chain_run hok es (inv_init r0) ⟨List.Pairwise.nil, fun _ h => by simp [Sys.init] at h⟩ h).sorted

end StaleWrite

