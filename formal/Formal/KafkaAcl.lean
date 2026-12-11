/-!
# A grant's ACLs on the broker follow its row

A Kafka grant is a row in `kafka_access` and, on a stage with a real broker, ACL bindings on that
broker (kafka-workspace, "The broker is real where a stage names one"). The row is the portal's
decision; the bindings are what the broker enforces. They are kept in step by the outbox
(`control-plane/src/kafka-broker.ts`), and between a check and the write it guards there is now a
broker call — an `await` — which is exactly where two writers can cross.

The statements this file covers:

* `kafka.ts` `POST /api/kafka/topics/:id/subscribe` — an owner's own request inserts the row
  `activating` and queues `access.grant` (`init`); another application's is approved to the same
  place by `integrations.ts`. The row's `companion` flag is written with it: a DESCRIBE or DELETE that
  came with its READ or WRITE in its request is a companion (`init` with `comp` set); one asked for
  on its own is not.
* `kafka.ts` `DELETE /api/kafka/access/:id` — `UPDATE kafka_access SET state='revoking'` from
  `activating` or `active`, and queues `access.revoke`. A grant that is not a companion takes it on
  its own (`revoke`). A companion is refused on its own (`409`) and takes it only with its parent,
  in the same transaction as the parent's (`revokeWithParent`, which stands for the parent's
  `companionsLeaving` writing this row). The parent's own revoke is not modelled here; this file is
  about the one row. (Review 2026-12-11 §K2: before, a standalone DELETE could not be revoked at all.)
* The CLUSTER `DESCRIBE` binding created beside every grant is the principal's, shared by all its
  grants and never revoked; it is not a grant's binding, and `acl` below does not include it.
  Likewise the sweep of a deleted topic's ACLs runs after every grant on it is `revoked`, so it
  deletes no binding a row here stands for.
* `kafka-broker.ts` `handle`, `access.grant` — re-reads the row and does nothing unless it is still
  `activating` (`grantCheck`); `createAcls` (`grantCall`); then
  `UPDATE kafka_access SET state='active' WHERE id=? AND state='activating'` (`grantWrite`).
* `kafka-broker.ts` `handle`, `access.revoke` — re-reads the row and does nothing unless it is
  `revoking`, then `deleteAcls` (`revokeCall`); then
  `UPDATE kafka_access SET state='revoked' WHERE id=? AND state='revoking'` (`revokeWrite`).
* A broker call that fails — before or after it took effect, the answer having been lost — leaves the
  event to be retried (`grantFail`, `revokeFail`).
* `kafka-broker.ts` `runKafkaBroker` — one pass at a time, one event at a time: while one handler
  is between its check and its write, the other does not start (`serial`).

The simulated broker has no bindings and no `await`; it flips the same rows in one transaction
(`integrations.ts` `runIntegrationEvents`) and is not modelled here.

Proved, with `serial` and the re-check: once nothing is queued and no handler is running, the broker
holds the binding exactly when the row is `active` (`settled_acl_is_row`) — a revoked grant leaves
nothing on the broker, and an active one is enforceable. Proved unguarded, as counterexamples: run
concurrently, a revoke that overtakes a grant's broker call leaves a binding on a revoked grant
(`concurrent_leaves_acl`); run serially but without the re-check, a grant retried after its revoke
puts it back (`unchecked_retry_leaves_acl`).
-/

namespace KafkaAcl

inductive Row where
  | activating | active | revoking | revoked
  deriving DecidableEq, Repr

/-- Where the grant handler is: not running, past its re-read, or past its broker call. -/
inductive Phase where
  | idle | checked | called
  deriving DecidableEq, Repr

structure Sys where
  row : Row
  /-- The broker holds the grant's binding. -/
  acl : Bool
  /-- `access.grant` is queued or retrying. -/
  grantQ : Bool
  /-- `access.revoke` is queued or retrying. -/
  revokeQ : Bool
  g : Phase
  /-- The revoke handler has deleted the binding and not yet written the row. -/
  r : Bool
  /-- A companion: it came with its parent and is revoked only with it. Fixed when the row is written. -/
  comp : Bool
  deriving DecidableEq, Repr

/-- A grant asked for on its own: not a companion, so `revoke` takes it. -/
def init : Sys := ⟨.activating, false, true, false, .idle, false, false⟩

inductive Ev where
  | grantCheck | grantCall | grantFail | grantWrite
  | revoke | revokeWithParent | revokeCall | revokeFail | revokeWrite
  deriving DecidableEq, Repr

/-- `serial`: one handler at a time (`runKafkaBroker`). `recheck`: the grant handler re-reads its row
before the broker call. Both are the code; each `false` is a version of it that is wrong. -/
def step (serial recheck : Bool) (s : Sys) : Ev → Option Sys
  | .grantCheck =>
    if s.grantQ ∧ s.g = .idle ∧ (serial → s.r = false) then
      if recheck ∧ s.row ≠ .activating then some { s with grantQ := false }
      else some { s with g := .checked }
    else none
  | .grantCall => if s.g = .checked then some { s with acl := true, g := .called } else none
  | .grantFail => if s.g ≠ .idle then some { s with g := .idle } else none
  | .grantWrite =>
    if s.g = .called then
      some { s with row := if s.row = .activating then .active else s.row, g := .idle, grantQ := false }
    else none
  | .revoke =>
    if (s.row = .activating ∨ s.row = .active) ∧ s.comp = false then
      some { s with row := .revoking, revokeQ := true }
    else none
  | .revokeWithParent =>
    if (s.row = .activating ∨ s.row = .active) ∧ s.comp = true then
      some { s with row := .revoking, revokeQ := true }
    else none
  | .revokeCall =>
    if s.revokeQ ∧ s.r = false ∧ (serial → s.g = .idle) then
      if s.row = .revoking then some { s with acl := false, r := true } else some { s with revokeQ := false }
    else none
  | .revokeFail => if s.r then some { s with r := false } else none
  | .revokeWrite =>
    if s.r then
      some { s with row := if s.row = .revoking then .revoked else s.row, r := false, revokeQ := false }
    else none

def run (serial recheck : Bool) (s : Sys) : List Ev → Option Sys
  | [] => some s
  | e :: es =>
    match step serial recheck s e with
    | none => none
    | some t => run serial recheck t es

def Reachable (s : Sys) : Prop := ∃ es, run true true init es = some s

def settled (s : Sys) : Bool := !s.grantQ && !s.revokeQ && s.g == .idle && !s.r

/-! ## Unguarded -/

/-- Concurrent handlers: the grant re-reads `activating`; the owner revokes; the revoke deletes the
(absent) binding and writes `revoked`; the grant's create lands. Nothing is queued, the row is
`revoked`, and the broker holds the binding. Serial, the revoke cannot start until the grant is
done, and the same steps are refused. -/
theorem concurrent_leaves_acl :
    (run false true init [.grantCheck, .revoke, .revokeCall, .revokeWrite, .grantCall, .grantWrite]).map
      (fun s => (settled s, s.row, s.acl)) = some (true, .revoked, true) ∧
    run true true init [.grantCheck, .revoke, .revokeCall] = none := by decide

/-- Serial but no re-check: the grant's create lands and its answer is lost; the owner revokes and
the revoke completes; the grant is retried and creates the binding again. With the re-check the
retry finds the row `revoked` and stops. -/
theorem unchecked_retry_leaves_acl :
    (run true false init
        [.grantCheck, .grantCall, .grantFail, .revoke, .revokeCall, .revokeWrite, .grantCheck, .grantCall,
          .grantWrite]).map (fun s => (settled s, s.row, s.acl)) = some (true, .revoked, true) ∧
    (run true true init
        [.grantCheck, .grantCall, .grantFail, .revoke, .revokeCall, .revokeWrite, .grantCheck]).map
      (fun s => (settled s, s.row, s.acl)) = some (true, .revoked, false) := by decide

/-! ## Guarded -/

/-- The inductive invariant, as one Boolean so every case below is a computation. -/
def inv (s : Sys) : Bool :=
  -- Past its broker call, the grant's binding exists.
  (s.g != .called || s.acl) &&
  -- While the revoke is between its call and its write, the grant is not running and nothing is bound.
  (!s.r || (s.g == .idle && !s.acl)) &&
  (s.row != .active || s.acl) &&
  (s.row != .revoked || (!s.acl && s.g == .idle)) &&
  -- A row still to be granted or revoked has its event queued.
  (s.row != .activating || s.grantQ) &&
  (s.row != .revoking || s.revokeQ)

theorem inv_init : inv init = true := by decide

theorem inv_step : ∀ (s : Sys) (e : Ev) (t : Sys), inv s = true → step true true s e = some t → inv t = true := by
  intro s e t hs ht
  rcases s with ⟨row, acl, gq, rq, g, r, comp⟩
  cases row <;> cases acl <;> cases gq <;> cases rq <;> cases g <;> cases r <;> cases comp <;> cases e <;>
    simp (config := { decide := true }) [step, inv] at hs ht ⊢ <;> subst ht <;> decide

theorem inv_run : ∀ {s t : Sys} (es : List Ev), inv s = true → run true true s es = some t → inv t = true
  | _, _, [], hs, h => by simp only [run, Option.some.injEq] at h; subst h; exact hs
  | s, _, e :: es, hs, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht => exact inv_run es (inv_step s e t' hs ht) h

theorem reachable_inv {s : Sys} (h : Reachable s) : inv s = true :=
  let ⟨es, hes⟩ := h
  inv_run es inv_init hes

/-- Once nothing is queued and no handler is running, the broker holds the grant's binding exactly
when its row is `active`. -/
theorem settled_acl_is_row {s : Sys} (h : Reachable s) (hs : settled s = true) :
    s.acl = (s.row == .active) := by
  have hi := reachable_inv h
  rcases s with ⟨row, acl, gq, rq, g, r, comp⟩
  cases row <;> cases acl <;> cases gq <;> cases rq <;> cases g <;> cases r <;> cases comp <;> revert hi hs <;> decide

/-! ## Companions -/

/-- A companion cannot be revoked on its own: `revoke` refuses it, so `409` is the only way out of
`activating` or `active` for it except with its parent. A grant asked for alone is revoked on its own,
and its binding is gone once the revoke is written. A companion revoked with its parent runs the same
handler. -/
theorem companion_needs_parent :
    step true true { init with comp := true } .revoke = none ∧
    (run true true { init with comp := true } [.revokeWithParent, .revokeCall, .revokeWrite]).map
      (fun s => (s.row, s.acl)) = some (.revoked, false) ∧
    (run true true init [.revoke, .revokeCall, .revokeWrite]).map
      (fun s => (s.row, s.acl)) = some (.revoked, false) := by decide

end KafkaAcl
