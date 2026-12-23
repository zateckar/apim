/-!
# A broker topic is adopted only when this portal created it

A Kafka topic row (`kafka_topic`) is provisioned on a real broker by the outbox's `topic.create`
handler and deleted by `topic.delete` (`control-plane/src/kafka-broker.ts`). The row keeps a claim on
the broker's topic of its name, `broker_claim` (migration 28): `unsent`, then `sent` once a create is
in flight, then `ours` (this portal created it) or `refused` (the name was already the broker's, and
was not this portal's). The claim is what decides whether a retry may adopt an existing topic and
whether the portal may delete one (review 2026-12-11 §K1).

The statements this file covers, with their `kafka-broker.ts` `handle` cases:

* `discoverFail` leaves the claim alone. A first lookup finding a topic gives `existing`.
  Unverified legacy claims (1) are modelled by `unsent`.
* `start` records sent (4) just before dispatch, after discovery and the guard on provisioning.
* `postCreate` / `postAdopt` write ours (2) before registry work, even after deletion.
* `postLost` is a create with no answer. `postFail` is a definite first rejection.
* `postRefuse` marks a conflict on the first attempt refused (3).
* `finish` writes ready only while provisioning with confirmed ownership.
* `finishStale` leaves the durable delete event in charge. `deleteFail` preserves its claim.
* `del` — `UPDATE kafka_topic SET state='deleted'` (the owner's delete).
* `confirm` — `UPDATE kafka_topic SET broker_claim=2 WHERE … state='deleted' AND broker_claim=4`:
  `topic.delete` of a row whose create was sent and never answered finds the topic on the broker,
  with the settings the portal's create writes, and claims it before deleting it (owner decision
  2026-12-23). A topic without those settings is left alone, which the model has no event for: by the
  assumption at `foreign` it does not arise.
* `deleteOurs` / `deleteSkip` — `topic.delete` deletes the broker's topic and its ACLs only when the
  claim is `ours`; a name never sent or refused is left alone, and a sent one the broker does not
  hold needs nothing. The API queues one `topic.delete` for a row, on the change to `deleted`. `topicGone` and `subjectGone` are the
  checkpoints written to the event payload before the next external step. A retry preserves these
  checkpoints. The model starts each checkpoint at its successful SQLite write and assumes no
  external name reuse during a single call or between that call and its write.
* `foreign` — the broker comes to hold a topic of this name the portal did not create. It is
  modelled before a create and after a confirmed deletion. A create whose answer was lost and a
  third party creating the same name in that interval is the one case the claim cannot settle; the
  model assumes it does not happen, and the report says so.

The broker is assumed to answer an existing topic with a conflict (the REST Proxy's 40002 or a
`409`), so a create that finds a topic is never a failed create that made nothing.

Proved: a `ready` row is on a topic this portal created (`ready_is_ours`); a topic the portal did
not create is not deleted by it (`foreign_survives_delete`); a refused name is never adopted
(`refused_never_adopted`); a create that lands after its row was deleted leaves nothing behind
(`deleted_mid_create_leaves_nothing`); a topic the portal created is deleted with its row
(`created_topic_deleted_with_its_row`), also when its create was never answered
(`lost_answer_deleted_with_its_row`), and a delete is never skipped while the broker holds the
portal's own topic (`skip_leaves_nothing_of_ours`); a retry after a lost answer adopts its own topic
and finishes (`lost_answer_is_adopted_and_finished`).
-/

namespace KafkaClaim

inductive Row where
  | provisioning | ready | deleted
  deriving DecidableEq, Repr

/-- `broker_claim`: no create sent, a create in flight, the portal's own topic, or refused. -/
inductive Claim where
  | unsent | sent | ours | refused
  deriving DecidableEq, Repr

/-- Create progress, then the two durable checkpoints of the delete event. -/
inductive Phase where
  | idle | started | posted | topicGone | subjectGone
  deriving DecidableEq, Repr

structure Sys where
  row : Row
  claim : Claim
  /-- The broker holds a topic of the row's name. -/
  broker : Bool
  /-- That topic is the portal's own: a create of this row made it. -/
  ours : Bool
  /-- The attempt that began with `start` adopts an existing topic: its claim was `sent` before it. -/
  adopt : Bool
  ph : Phase
  deriving DecidableEq, Repr

/-- A row just written; `foreign` says whether the broker already holds a topic of its name. -/
def init (foreign : Bool) : Sys := ⟨.provisioning, .unsent, foreign, false, false, .idle⟩

inductive Ev where
  | discoverFail | existing | deleteFail | start | postCreate | postLost | postFail | postAdopt | postRefuse
  | finish | finishStale | del | confirm | deleteOurs | deleteSkip | foreign | deleteSubject | sweep
  deriving DecidableEq, Repr

def step (s : Sys) : Ev → Option Sys
  | .discoverFail =>
    if s.row = .provisioning ∧ s.ph = .idle then some s else none
  | .existing =>
    if s.row = .provisioning ∧ s.ph = .idle ∧ s.claim = .unsent ∧ s.broker then
      some { s with claim := .refused }
    else none
  | .deleteFail =>
    if s.row = .deleted ∧ s.claim = .ours ∧ s.ph ≠ .posted then some s else none
  | .start =>
    if s.row = .provisioning ∧ s.ph = .idle ∧ ((s.claim = .unsent ∧ s.broker = false) ∨ s.claim = .sent) then
      some { s with adopt := decide (s.claim = .sent), claim := .sent, ph := .started }
    else none
  | .postCreate =>
    if s.ph = .started ∧ s.broker = false then some { s with broker := true, ours := true, claim := .ours, ph := .posted }
    else none
  | .postLost =>
    if s.ph = .started ∧ s.broker = false then some { s with broker := true, ours := true, ph := .idle }
    else none
  | .postFail =>
    if s.ph = .started ∧ s.broker = false ∧ !s.adopt then some { s with claim := .unsent, ph := .idle } else none
  | .postAdopt =>
    if s.ph = .started ∧ s.broker = true ∧ s.adopt = true then some { s with claim := .ours, ph := .posted } else none
  | .postRefuse =>
    if s.ph = .started ∧ s.adopt = false ∧ s.row = .provisioning then
      -- A competing creator won after the lookup and the POST returned a conflict.
      some { s with broker := true, claim := .refused, ph := .idle }
    else none
  | .finish =>
    if s.ph = .posted ∧ s.row = .provisioning ∧ s.claim = .ours then some { s with row := .ready, ph := .idle }
    else none
  | .finishStale =>
    if s.ph = .posted ∧ s.row = .deleted then some { s with ph := .idle }
    else none
  | .del =>
    if s.row ≠ .deleted then some { s with row := .deleted } else none
  | .deleteOurs =>
    if s.row = .deleted ∧ s.claim = .ours ∧ s.ph = .idle then some { s with broker := false, ours := false, ph := .topicGone }
    else none
  | .confirm =>
    if s.row = .deleted ∧ s.claim = .sent ∧ s.broker = true ∧ s.ph = .idle then some { s with claim := .ours } else none
  | .deleteSkip =>
    if s.row = .deleted ∧ s.claim ≠ .ours ∧ (s.claim = .sent → s.broker = false) ∧ s.ph = .idle then some s else none
  | .foreign =>
    if (s.claim = .unsent ∨ s.ph = .topicGone ∨ s.ph = .subjectGone) ∧ s.broker = false then
      some { s with broker := true, ours := false }
    else none
  | .deleteSubject =>
    if s.ph = .topicGone ∧ !s.broker then some { s with ph := .subjectGone } else none
  | .sweep =>
    if (s.ph = .topicGone ∨ s.ph = .subjectGone) ∧ !s.broker then some s else none

def run (s : Sys) : List Ev → Option Sys
  | [] => some s
  | e :: es =>
    match step s e with
    | none => none
    | some t => run t es

def Reachable (foreign : Bool) (s : Sys) : Prop := ∃ es, run (init foreign) es = some s

/-- The inductive invariant, as one Boolean so every case below is a computation. -/
def inv (s : Sys) : Bool :=
  -- Before a create is sent, nothing is the portal's and no attempt runs.
  (s.claim != .unsent || (!s.ours && s.ph == .idle)) &&
  -- An attempt in progress has sent its create.
  (s.ph != .started || s.claim == .sent) &&
  (s.ph != .posted || (s.claim == .ours && s.ours)) &&
  -- The portal's topic is on the broker.
  (!s.ours || s.broker) &&
  -- Registration may still be outstanding after ownership is confirmed.
  (s.claim != .ours || s.row == .deleted || s.ours) &&
  -- A ready row is the portal's topic, claimed.
  (s.row != .ready || (s.ours && s.claim == .ours)) &&
  -- A refused name is not the portal's.
  (s.claim != .refused || !s.ours) &&
  -- An attempt that finished its POST has a topic on the broker, and one that did not adopt made it.
  (s.ph != .posted || s.broker) &&
  (!(s.ph == .posted && !s.adopt) || s.ours) &&
  -- An attempt that is not adopting, while its POST is in flight, has no topic of its own yet.
  (!(s.ph == .started && !s.adopt) || !s.ours) &&
  -- While a create is in doubt, a topic on the broker is the portal's; a non-adopting attempt in
  -- flight is the one that settles it with `postRefuse`.
  (!(s.claim == .sent && !(s.ph == .started && !s.adopt)) || !s.broker || s.ours) &&
  -- A completed broker delete consumes authority to delete by name.
  (!(s.ph == .topicGone || s.ph == .subjectGone) || (s.row == .deleted && s.claim == .ours && !s.ours)) &&
  -- A ready row has no attempt in flight.
  (s.ph == .idle || s.row != .ready)

theorem inv_init (f : Bool) : inv (init f) = true := by cases f <;> decide

theorem inv_step : ∀ (s : Sys) (e : Ev) (t : Sys), inv s = true → step s e = some t → inv t = true := by
  intro s e t hs ht
  rcases s with ⟨row, claim, broker, ours, adopt, ph⟩
  cases row <;> cases claim <;> cases broker <;> cases ours <;> cases adopt <;> cases ph <;>
    simp (config := { decide := true }) at hs <;> cases e <;>
    simp (config := { decide := true }) [step] at ht <;> subst ht <;> decide

theorem inv_run : ∀ {s t : Sys} (es : List Ev), inv s = true → run s es = some t → inv t = true
  | _, _, [], hs, h => by simp only [run, Option.some.injEq] at h; subst h; exact hs
  | s, _, e :: es, hs, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht => exact inv_run es (inv_step s e t' hs ht) h

theorem reachable_inv {f : Bool} {s : Sys} (h : Reachable f s) : inv s = true :=
  let ⟨es, hes⟩ := h
  inv_run es (inv_init f) hes

/-- A ready row's topic is the portal's, and claimed. -/
theorem ready_is_ours {f : Bool} {s : Sys} (h : Reachable f s) (hr : s.row = .ready) :
    s.ours = true ∧ s.claim = .ours := by
  have hi := reachable_inv h
  rcases s with ⟨row, claim, broker, ours, adopt, ph⟩
  cases row <;> cases claim <;> cases broker <;> cases ours <;> cases adopt <;> cases ph <;> revert hi hr <;> decide

/-! ## What the claim protects -/

/-- A name the broker already held is not deleted when its row is: the claim is `refused`. -/
theorem foreign_survives_delete :
    (run (init true) [.discoverFail, .existing, .del, .deleteSkip]).map (fun s => (s.row, s.claim, s.broker)) =
      some (.deleted, .refused, true) := by decide

/-- A refused name is not adopted by a retry. -/
theorem refused_never_adopted : run (init true) [.discoverFail, .existing, .start] = none := by decide

theorem conflict_never_adopted : run (init false) [.start, .postRefuse, .start] = none := by decide

/-- A create whose answer was lost is adopted by its retry, which then finishes with the topic. -/
theorem lost_answer_is_adopted_and_finished :
    (run (init false) [.start, .postLost, .start, .postAdopt, .finish]).map
      (fun s => (s.row, s.claim, s.broker, s.ours)) = some (.ready, .ours, true, true) := by decide

/-- The owner deletes the row while its create is in flight: the topic the create made is removed. -/
theorem deleted_mid_create_leaves_nothing :
    (run (init false) [.start, .del, .postCreate, .finishStale, .deleteFail, .deleteOurs]).map (fun s => (s.row, s.broker)) =
      some (.deleted, false) := by decide

/-- A topic the portal created is deleted on the broker with its row. -/
theorem created_topic_deleted_with_its_row :
    (run (init false) [.start, .postCreate, .finish, .del, .deleteOurs]).map
      (fun s => (s.row, s.claim, s.broker)) = some (.deleted, .ours, false) := by decide

/-- So is one whose create was never answered: the delete finds it, claims it and removes it. -/
theorem lost_answer_deleted_with_its_row :
    (run (init false) [.start, .postLost, .del, .confirm, .deleteOurs]).map
      (fun s => (s.row, s.claim, s.broker)) = some (.deleted, .ours, false) := by decide

/-- A skipped delete leaves nothing of the portal's on the broker. -/
theorem skip_leaves_nothing_of_ours {f : Bool} {s t : Sys} (h : Reachable f s) (hs : step s .deleteSkip = some t) :
    s.ours = false := by
  have hi := reachable_inv h
  rcases s with ⟨row, claim, broker, ours, adopt, ph⟩
  cases row <;> cases claim <;> cases broker <;> cases ours <;> cases adopt <;> cases ph <;>
    simp (config := { decide := true }) [step] at hs <;> revert hi <;> decide

/-- Name reuse during a registry outage leaves no destructive retry enabled. -/
theorem replacement_survives_cleanup :
    let trace := [.start, .postCreate, .finish, .del, .deleteOurs, .deleteFail, .foreign]
    (run (init false) trace).map (fun s => (s.broker, s.ours)) = some (true, false) ∧
    run (init false) (trace ++ [.deleteOurs]) = none ∧
    run (init false) (trace ++ [.deleteSubject]) = none ∧
    run (init false) (trace ++ [.sweep]) = none := by decide

theorem acl_retry_does_not_repeat_subject_delete :
    let trace := [.start, .postCreate, .finish, .del, .deleteOurs, .deleteSubject, .deleteFail]
    (run (init false) (trace ++ [.sweep])).isSome ∧
    run (init false) (trace ++ [.deleteSubject]) = none := by decide

end KafkaClaim
