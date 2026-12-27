/-!
# Gateway configuration polling

`data-plane/src/config.rs` `Control::poll` is the only writer of the route table an instance
serves: `poll_document` does the work, and the loop in `data-plane/src/main.rs` is its only
caller. A poll is two steps with the network between them, and the model has one step for each:

* `send` — the `fetch` of `/api/gateway/poll`. Sends are numbered in the order they leave.
* `process k` — everything after the last `await` of send `k`'s poll: the tail that
  either activates the document (`self.held` and the snapshot the loop activates), drops the table on
  a 401 or 403 (`active.store(None)`), or leaves it alone (`unchanged`, `blocked`, a transport error, a 413).
  An accepted answer also takes back the validation counters its poll carried (`Counters.lean`;
  Rust `telemetry.rs` `validation_acked`, set by `config.rs` `poll_document`); a refused
  answer takes back nothing, so those counts are sent again.

The Rust loop awaits each poll before it sleeps and polls again, so one poll is in flight at a time. The
guard is then the loop's own order, and `send`'s precondition `guard = true → s.inflight = []` holds
structurally. A poll can outlast its interval (the artifact compile awaits with no bound), so a loop
that let polls overlap would have any number of them between `send` and `process` at once,
processed in the order they *finish*. `guard = false` is that case; the `Unguarded` section shows
why the sequential loop matters.

What the control plane answers is a parameter, `ans : Nat → Answer`, read as "what it said to send
`k`". Revocation is permanent (`gateway_instance.revoked_at` is never cleared), so a theorem that
needs it assumes a revoked answer is followed only by revoked answers.

Proved, with the guard: answers are applied in the order they were asked for (`in_order`); the table
is the newest document answered, with nothing but "leave it alone" answered since
(`newest_document_serves`); and once a 401 has been processed, the instance serves nothing again
(`revoked_stays_down`). In the `Unguarded` section, the same steps with the guard off, which is what overlapping polls would be: a 200 sent
before the revocation and processed after it puts the routes back (`late_answer_undoes_revocation`),
and an older document is activated over a newer one (`older_document_wins`).

What a document inherits from the one before it, the identity caches `poll_document` hands over
(`self.identities`), is committed in the same tail as `self.held` and not at all by an answer that
leaves the table alone, so it moves with the table. What is handed over is modelled in
`RustBackendTokens.lean` (`carried`).

Not modelled: `activationBlocked`. It is a report, not a state anything reads to decide what to
serve; `test/artifacts.test.ts` holds that an `unchanged` answer clears it. Also not modelled:
restoring the snapshot saved on disk. The Rust loop does that only after a failed poll, and only
before anything has been activated in this process (`can_restore` in `main.rs`). The table then
holds a document that no send of this run delivered, so the theorems about the newest answered
document speak to polls alone. With a document saved, that first poll is given up after two seconds
rather than ten (`Control::hurry_first_poll`). A poll given up is a `keep` whatever its limit, and the loop
still ends it before it sends the next, so `send`'s guard holds unchanged; an answer that comes
later has no poll to be processed by. A loop that panics is started again with the same `Control` and
the same `can_restore` (`Gateway::follow` in `main.rs`): the poll it was in is lost before the next is sent, so
it is a `keep` too, and what a revocation dropped is not restored from disk.

## Deltas (incremental-config)

An answer may carry the document as a difference from one the instance already holds
(`shared/config-delta.ts`, applied by `data-plane/src/config_delta.rs`): `delta b` says "the document of send `k`, as a difference from the one
send `b` delivered". The instance rebuilds the whole document and activates it only if its digest
reproduces — which, digests being collision-free, is exactly "the table holds `b`'s document". So
`apply (.delta b) k t` is `some k` when `t = some b`, and `t` otherwise: a refused delta is an
answer that leaves the table alone, and the next poll asks for the whole document. That includes a
delta whose rebuilt document fails a check made after its digest reproduced, the length bound and the
envelope's own `digest` (review 2026-12-23 §M15): the table is the same `t`, and only what the next
poll asks for changed, which the model does not represent. A whole document whose members do not hash to its stated digest is refused the same way, and is a `keep` here.

The model identifies a document with the send that delivered it, which is stricter than the code:
the code also applies a delta on top of an identical document delivered by another send. That case
activates the same bytes, so nothing proved here is lost by it.

Proved: the serving document is always one an answer carried *whole* or rebuilt exactly — never a
mix (`newest_document_serves`, whose last clause now reads "every answer processed since left the
serving document alone"), and a delta cannot bring back a revoked instance (`revoked_stays_down`,
unchanged: a delta finds no base on an empty table).

## Quota reports (review 2026-12-11 §Q3)

The poll's quota report is part of the `process k` tail too, but it is not a document, so it is not
modelled here. The tail's rule for it is: an answer clears the outstanding report only up to the
`quotaAck` it carries (`data-plane/src/config.rs` `poll_document`, `QuotaReports::acknowledge`).
Extraction preserves the admission floor (RustQuota.extraction_preserves_spent).
A refused or lost answer clears nothing and the report is sent again under the same sequence. The
counting that makes this safe is `RustQuota.Report`, which proves no report is counted twice and that
a report is cleared only once it has been counted.

## Wire-version skew

A control plane that speaks another wire version refuses the poll with a `400` whose body names
the version it speaks (`expected`, plan §10, `[P1-07]`). That answer is a `keep`: it activates
nothing and clears nothing the table holds. Admission is gated separately below. It is
the same answer on every poll until one side is upgraded, and the reason is reported as
`activationBlocked` (not modelled, as above). The gateway (`data-plane/src/config.rs`,
`ControlError::Skew`) takes the same branch: the table is left alone, and its poll loop only
restores the snapshot from disk when nothing has been activated yet. A saved snapshot of another wire
version is reported and left unused, which is a `keep` with an empty table; the loop goes on polling
(review 2026-12-23 §H1). A `400` that does not name
both versions is an ordinary refusal and is not modelled as a skew.

A `200` whose body does not state this build's wire version is a `keep` too, and it is refused
before anything it carries is applied: its fleet aggregates are not taken in and the report's
validation counts are not taken back (`Counters.lean`, the refused answer). The gateway checks
`wireVersion` in `poll_document`, right after the envelope is read and before `acknowledge`, so the
`.keep` constructor covers it with no change to the transitions.
-/

namespace ConfigClient

inductive Rollout where
  | automatic | paused | rollback

def offerDiagnostics (supports pinned : Bool) : Rollout → Bool
  | .automatic => supports
  | .paused => supports && pinned
  | .rollback => false

theorem older_replica_never_upgraded (pinned : Bool) (mode : Rollout) :
    offerDiagnostics false pinned mode = false := by cases mode <;> rfl

theorem rollback_baseline (supports pinned : Bool) :
    offerDiagnostics supports pinned .rollback = false := rfl

/-- Only a compatible live confirmation may reopen admission after wire skew. -/
inductive AdmissionEvent where
  | confirmed | incompatible | transportFailure | restored
  deriving DecidableEq

def blockedAfter (blocked : Bool) : AdmissionEvent → Bool
  | .confirmed => false
  | .incompatible => true
  | _ => blocked

theorem skew_stays_blocked (events : List AdmissionEvent)
    (h : AdmissionEvent.confirmed ∉ events) :
    events.foldl blockedAfter (blockedAfter false .incompatible) = true := by
  induction events with
  | nil => rfl
  | cons e es ih =>
    simp only [List.mem_cons, not_or] at h
    cases e <;> first | exact ih h.2 | exact False.elim (h.1 rfl)

/-- What one poll's answer does to the served table. -/
inductive Answer where
  /-- A 200 with a document that activates. -/
  | doc
  /-- A 200 with the document as a delta against send `base`'s: it activates only on top of that
  document, and is refused — leaving the table alone — on top of anything else. -/
  | delta (base : Nat)
  /-- `unchanged`, `blocked`, a transport error, a 413, or a document that does not hash to its own
  digest: the table stays as it is. -/
  | keep
  /-- A 401 or 403: the table is dropped and every request is a 503. -/
  | revoked
  deriving DecidableEq, Repr

structure Sys where
  /-- How many polls have been sent. -/
  next : Nat
  /-- Sent and not yet processed. -/
  inflight : List Nat
  /-- Processed, newest first. -/
  processed : List Nat
  /-- Which send's document is serving, if any. -/
  table : Option Nat
  deriving DecidableEq, Repr

def init : Sys := ⟨0, [], [], none⟩

def apply (a : Answer) (k : Nat) (t : Option Nat) : Option Nat :=
  match a with
  | .doc => some k
  | .delta b => if t = some b then some k else t
  | .keep => t
  | .revoked => none

/-- Segmented downloads have a single decision point after checking every part,
    the byte length, the document hash and the normal semantic digest. -/
def assembled (revoked verified : Bool) : Answer :=
  if revoked then .revoked else if verified then .doc else .keep

theorem partial_keeps_table (k : Nat) (t : Option Nat) :
    apply (assembled false false) k t = t := rfl

theorem chunk_revocation_wins (ok : Bool) (k : Nat) (t : Option Nat) :
    apply (assembled true ok) k t = none := rfl

/-- Reusing the held keys is legal only for an equal sequence, including order. -/
def keyOrder (offer : Bool) (held current : List Nat) :=
  if offer && held == current then held else current

theorem compact_order_exact (offer : Bool) (held current : List Nat) :
    keyOrder offer held current = current := by
  by_cases h : held = current <;> simp [keyOrder, h]

/-- The answer carried a whole document: in full, or as a delta that rebuilds one. -/
def Carries : Answer → Prop
  | .doc => True
  | .delta _ => True
  | .keep => False
  | .revoked => False

inductive Step (ans : Nat → Answer) (guard : Bool) : Sys → Sys → Prop
  | send (s : Sys) (h : guard = true → s.inflight = []) :
      Step ans guard s ⟨s.next + 1, s.next :: s.inflight, s.processed, s.table⟩
  | process (s : Sys) (k : Nat) (h : k ∈ s.inflight) :
      Step ans guard s ⟨s.next, s.inflight.erase k, k :: s.processed, apply (ans k) k s.table⟩

inductive Reachable (ans : Nat → Answer) (guard : Bool) : Sys → Prop
  | init : Reachable ans guard init
  | step {s t : Sys} : Reachable ans guard s → Step ans guard s t → Reachable ans guard t

/-- The table that processing these answers, newest first, leaves behind. -/
def serving (ans : Nat → Answer) : List Nat → Option Nat
  | [] => none
  | k :: rest => apply (ans k) k (serving ans rest)

/-- Guarded or not, the table is whatever the answers made it, in the order they were processed. -/
theorem table_follows_processing {ans : Nat → Answer} {g : Bool} {s : Sys}
    (h : Reachable ans g s) : s.table = serving ans s.processed := by
  induction h with
  | init => rfl
  | @step s _ _ hs ih =>
    cases hs with
    | send _ => exact ih
    | process k _ =>
      show apply (ans k) k s.table = apply (ans k) k (serving ans s.processed)
      rw [ih]

/-! ## With the guard -/

/-- `n - 1, …, 1, 0`: every send so far, newest first, each exactly once. -/
def down : Nat → List Nat
  | 0 => []
  | n + 1 => n :: down n

theorem mem_down {j : Nat} : ∀ {n : Nat}, j ∈ down n ↔ j < n
  | 0 => ⟨(fun h => nomatch h), fun h => absurd h (Nat.not_lt_zero _)⟩
  | n + 1 =>
    ⟨fun h => match h with
      | .head _ => Nat.lt_succ_self _
      | .tail _ h' => Nat.lt_succ_of_lt (mem_down.mp h'),
     fun h => if hj : j = n then by rw [hj]; exact .head _
       else .tail _ (mem_down.mpr (Nat.lt_of_le_of_ne (Nat.le_of_lt_succ h) hj))⟩

/-- Either nothing is in flight and every send has been processed, or the newest one is in flight
and every earlier one has been. -/
def InOrder (s : Sys) : Prop :=
  (s.inflight = [] ∧ s.processed = down s.next) ∨
  (∃ k, s.next = k + 1 ∧ s.inflight = [k] ∧ s.processed = down k)

theorem in_order {ans : Nat → Answer} {s : Sys} (h : Reachable ans true s) : InOrder s := by
  induction h with
  | init => exact Or.inl ⟨rfl, rfl⟩
  | @step s _ _ hs ih =>
    cases hs with
    | send hg =>
      have hnil := hg rfl
      rcases ih with ⟨_, hp⟩ | ⟨k, _, hk, _⟩
      · exact Or.inr ⟨s.next, rfl, by rw [hnil], hp⟩
      · rw [hk] at hnil; simp at hnil
    | process k hk =>
      rcases ih with ⟨hi, _⟩ | ⟨j, hn, hj, hp⟩
      · rw [hi] at hk; simp at hk
      · rw [hj] at hk
        have hkj : k = j := by simpa using hk
        refine Or.inl ⟨?_, ?_⟩
        · show s.inflight.erase k = []
          rw [hj, hkj]; simp
        · show k :: s.processed = down s.next
          rw [hn, hp, hkj]; rfl

/-- Answers are applied in the order they were asked for: the processed sends are `down n`. -/
theorem applied_in_send_order {ans : Nat → Answer} {s : Sys} (h : Reachable ans true s) :
    ∃ n, s.processed = down n := by
  rcases in_order h with ⟨_, hp⟩ | ⟨_, _, _, hp⟩
  · exact ⟨_, hp⟩
  · exact ⟨_, hp⟩

theorem serving_down {ans : Nat → Answer} : ∀ {n v : Nat}, serving ans (down n) = some v →
    v < n ∧ Carries (ans v) ∧ ∀ j, v < j → j < n → apply (ans j) j (some v) = some v
  | 0, v, h => by simp [down, serving] at h
  | n + 1, v, h => by
    simp only [down, serving] at h
    cases hn : ans n with
    | doc =>
      rw [hn] at h
      simp only [apply, Option.some.injEq] at h
      exact ⟨by omega, by rw [← h, hn]; trivial, fun j h1 h2 => by omega⟩
    | delta b =>
      rw [hn] at h
      simp only [apply] at h
      by_cases hb : serving ans (down n) = some b
      · simp only [hb, ↓reduceIte, Option.some.injEq] at h
        exact ⟨by omega, by rw [← h, hn]; trivial, fun j h1 h2 => by omega⟩
      · simp only [hb, ↓reduceIte] at h
        obtain ⟨h1, h2, h3⟩ := serving_down h
        refine ⟨by omega, h2, fun j hj1 hj2 => ?_⟩
        by_cases hjn : j = n
        · have hvb : ¬ some v = some b := by rw [← h]; exact hb
          rw [hjn, hn]
          simp only [apply, hvb, ↓reduceIte]
        · exact h3 j hj1 (by omega)
    | keep =>
      rw [hn] at h
      simp only [apply] at h
      obtain ⟨h1, h2, h3⟩ := serving_down h
      refine ⟨by omega, h2, fun j hj1 hj2 => ?_⟩
      by_cases hjn : j = n
      · rw [hjn, hn]; rfl
      · exact h3 j hj1 (by omega)
    | revoked =>
      rw [hn] at h
      simp [apply] at h

/-- The serving document is the newest one that took effect: it was carried whole, in full or as a
delta that rebuilt it, and every send processed after it left it alone — a `keep`, or a delta whose
base was not what was serving. An older document can never be activated over a newer one, and no
document is ever a mix of two. -/
theorem newest_document_serves {ans : Nat → Answer} {s : Sys} {v : Nat}
    (h : Reachable ans true s) (hv : s.table = some v) :
    Carries (ans v) ∧ v ∈ s.processed ∧
      ∀ j ∈ s.processed, v < j → apply (ans j) j (some v) = some v := by
  obtain ⟨n, hp⟩ := applied_in_send_order h
  rw [table_follows_processing h, hp] at hv
  obtain ⟨h1, h2, h3⟩ := serving_down hv
  rw [hp]
  exact ⟨h2, mem_down.mpr h1, fun j hj hvj => h3 j hvj (mem_down.mp hj)⟩

/-- Once a 401 has been processed, the instance serves nothing, for ever: revocation fails closed
and nothing sent before it can undo it. -/
theorem revoked_stays_down {ans : Nat → Answer}
    (hrev : ∀ j k, j ≤ k → ans j = .revoked → ans k = .revoked)
    {s : Sys} (h : Reachable ans true s) {l : Nat} (hl : l ∈ s.processed)
    (hr : ans l = .revoked) : s.table = none := by
  obtain ⟨n, hp⟩ := applied_in_send_order h
  rw [hp, mem_down] at hl
  rw [table_follows_processing h, hp]
  cases n with
  | zero => omega
  | succ m =>
    simp only [down, serving]
    rw [hrev l m (by omega) hr]
    rfl

/-! ## Without the guard: what overlapping polls would do -/

namespace Unguarded

/-- Send 0 answered with a document, every later send refused: the instance was revoked between
them. -/
def revokedAfterFirst (k : Nat) : Answer := if k = 0 then .doc else .revoked

theorem revokedAfterFirst_permanent :
    ∀ j k, j ≤ k → revokedAfterFirst j = .revoked → revokedAfterFirst k = .revoked := by
  intro j k hjk h
  by_cases hk : k = 0
  · have hj : j = 0 := by omega
    rw [hj] at h
    simp [revokedAfterFirst] at h
  · simp [revokedAfterFirst, hk]

/-- Two polls in flight; the later one's 401 is processed first, then the earlier one's 200 puts
the routes back. The instance serves after its revocation was applied. -/
theorem late_answer_undoes_revocation :
    ∃ s, Reachable revokedAfterFirst false s ∧ 1 ∈ s.processed ∧
      revokedAfterFirst 1 = .revoked ∧ s.table = some 0 :=
  ⟨_, .step (.step (.step (.step .init (.send _ (by simp))) (.send _ (by simp)))
      (.process _ 1 (by decide))) (.process _ 0 (by decide)),
    by decide, by decide, by decide⟩

/-- Every answer a document; the newer one is processed first and the older one then replaces it. -/
theorem older_document_wins :
    ∃ s, Reachable (fun _ => .doc) false s ∧ 1 ∈ s.processed ∧ s.table = some 0 :=
  ⟨_, .step (.step (.step (.step .init (.send _ (by simp))) (.send _ (by simp)))
      (.process _ 1 (by decide))) (.process _ 0 (by decide)),
    by decide, by decide⟩

end Unguarded

/- Quota receipts are independent of the held configuration. Control::poll_document
   checks the quota baseline or the patch base, result and checksum after wire
   acceptance and before acknowledging reports. Patch counts use the same max
   merge as complete snapshots. A gap requires the full baseline.
   A failed decode follows the existing retry branch and clears the quota receipt.
   RustQuota.reuse_requires_install covers the separate completeness guard. -/
-- A page has a stable sequence. Calls arriving during the poll accumulate
-- separately and cannot be dropped by an acknowledgement for the frozen page.
-- An exchange still open when a round is frozen is one of that round's calls, in memory and in the
-- journal alike (`usage.rs`, `freeze`), so `page` already holds it here.
def usageAfter (accepted : Bool) (ack : Option Nat) (seq : Nat)
    (page pending : List Nat) : List Nat :=
  if accepted && decide (ack = some seq) then pending else page ++ pending

theorem usage_retry (seq : Nat) (p q : List Nat) :
    usageAfter true none seq p q = p ++ q := by simp [usageAfter]

theorem usage_interleaved (seq : Nat) (p q : List Nat) :
    usageAfter true (some seq) seq p q = q := by simp [usageAfter]

theorem usage_wrong_ack (ack seq : Nat) (p q : List Nat) (h : ack ≠ seq) :
    usageAfter true (some ack) seq p q = p ++ q := by simp [usageAfter, h]

end ConfigClient
