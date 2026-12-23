/-!
# Authority checked before the body, acted on after it

A request is authorised once, at dispatch, and a handler then awaits its body — which a client may
trickle for as long as it likes, since `readJson` and `ctx.req.text()` have no overall deadline. A
revocation that commits in between did not reach the handler: it resumed on what was true when it
started. Three places where that mattered:

* The gateway poll. `router.ts` `instanceFrom` checks `revoked_at IS NULL`; `api/gateway.ts` awaits
  `readReport`; then it writes `last_seen_at` on the instance and `buildConfig` hands it the
  environment's document, backend secrets resolved in plaintext. An instance revoked while its
  report was in flight — typically followed by rotating the credentials it could see — was handed
  the rotated secrets.
* An administrator's own authority. `dispatch` resolves the session and `api/users.ts` PATCH checks
  `requireAdmin`, then awaits `readJson`, then writes `disabled_at = NULL`. An administrator
  disabled by another while their own PATCH was in flight re-enabled themselves.
* A Kafka topic and its access rows. `kafka.ts` subscribe read the topic, awaited `readJson`,
  checked `state = 'ready'` on that copy, and inserted `kafka_access`. `DELETE
  /api/kafka/topics/:id` refuses while live access exists — and found none, because it had not been
  inserted yet.
* An owner's authority over their own application. `PUT /api/resources/:id/policy/units/:unitKey`
  and a dozen other writes ran `assertCan` before `readJson` and never again, holding
  `const user = requireUser(ctx)` from before the body. `reauthorize` re-resolved the caller but
  *replaced* `ctx.user`, so a principal demoted or removed from the owning application while the body
  trickled in wrote on the authority — and the object — they had at dispatch.

One model covers all four: `admit i` is the check at dispatch, `act i` the write after the await,
`kill` the revocation (permanent: `revoked_at` is never cleared and a deleted topic stays deleted),
and `drop` the revocation of one row `act` created. `guardKill` is the topic's rule that it may
only be deleted with no live access.

`kill` includes a narrowing that leaves the principal signed in — demoted, or removed from the
application that owns what the route changes — because the check `admit` stands for rested on it.
`live` is therefore "the route's declared rule still holds for this caller": the route states its
rule where it is registered (`router.ts` `Access`), so which authority `admit` used is known.

`guarded = true` is the code. `router.ts` `reauthorize` re-reads the instance or the session from
the database and refuses if it has gone, then evaluates the route's declared rule again — an
administrator's route re-checks the role, an owner's route re-runs its resolver against the owning
row as it is now — writing the fresh caller into the object handlers already hold. `readJson` calls
it once the body is in, and the poll and the users PATCH call it again after their last `await`, so
the check and the write share a tick. Subscribe reads the topic after the body, with nothing awaited
from there to the INSERT. `guarded = false` is the code before the fix, kept in the `Unguarded`
section.

Until routes declared their rule, `reauthorize` refused on *any* narrowing, since which part of the
caller's authority a hand-written check had used was not knowable there. A narrowing the route's
rule does not rest on is not a `kill` in this model, and no longer refuses.

Proved, guarded: nothing acts after the revocation (`revocation_is_final`), and a deleted topic has
no live access (`deleted_topic_has_no_access`). Proved, unguarded: a revoked instance was served a
document (`poll_after_revocation`); an access row was live on a deleted topic
(`access_on_deleted_topic`).
-/

namespace Revocation

structure Sys where
  /-- The instance is not revoked; the principal still has the authority dispatch saw (an
  administrator, a member of the owning application); the topic is `ready`. -/
  live : Bool
  /-- Admitted at dispatch and awaiting the body or a projection worker result. -/
  handler : Nat → Bool
  /-- Live rows `act` created: `kafka_access` on the topic. -/
  children : Nat
  /-- Ghost: acts that happened after the revocation. -/
  late : Nat

def init : Sys := ⟨true, fun _ => false, 0, 0⟩

inductive Ev where
  | admit (i : Nat) | act (i : Nat) | kill | drop
  deriving DecidableEq, Repr

def upd (h : Nat → Bool) (i : Nat) (v : Bool) : Nat → Bool := fun j => if j = i then v else h j

def step (guardKill guarded : Bool) (s : Sys) : Ev → Option Sys
  | .admit i => if s.live ∧ s.handler i = false then some { s with handler := upd s.handler i true }
    else none
  | .act i =>
    if s.handler i = false then none
    else if guarded ∧ s.live = false then some { s with handler := upd s.handler i false }
    else some { s with handler := upd s.handler i false, children := s.children + 1,
                       late := if s.live then s.late else s.late + 1 }
  | .kill => if s.live ∧ (guardKill → s.children = 0) then some { s with live := false } else none
  | .drop => if s.children = 0 then none else some { s with children := s.children - 1 }

def run (guardKill guarded : Bool) (s : Sys) : List Ev → Option Sys
  | [] => some s
  | e :: es =>
    match step guardKill guarded s e with
    | none => none
    | some t => run guardKill guarded t es

def Reachable (guardKill guarded : Bool) (s : Sys) : Prop :=
  ∃ es, run guardKill guarded init es = some s

/-! ## Unguarded: the code before the fix -/

/-- The poll is admitted, the instance is revoked, the report arrives: one document, with its
secrets, went to a revoked instance. Guarded, none does. -/
theorem poll_after_revocation :
    (run false false init [.admit 0, .kill, .act 0]).map (·.late) = some 1 ∧
    (run false true init [.admit 0, .kill, .act 0]).map (·.late) = some 0 := by decide

/-- The owner's subscribe reads the topic `ready`; the topic is deleted, with no access to refuse
it; the body arrives and the access row was inserted. Guarded, it is refused. -/
theorem access_on_deleted_topic :
    (run true false init [.admit 0, .kill, .act 0]).map (fun s => (s.live, s.children)) =
      some (false, 1) ∧
    (run true true init [.admit 0, .kill, .act 0]).map (fun s => (s.live, s.children)) =
      some (false, 0) := by decide

/-! ## Guarded -/

structure Inv (guardKill : Bool) (s : Sys) : Prop where
  late : s.late = 0
  orphans : guardKill = true → s.live = false → s.children = 0

theorem inv_step {gk : Bool} {s t : Sys} (hs : Inv gk s) : ∀ e, step gk true s e = some t → Inv gk t
  | .admit i, h => by
    simp only [step] at h; split at h
    · cases h; exact ⟨hs.late, hs.orphans⟩
    · cases h
  | .act i, h => by
    simp only [step] at h; split at h
    · cases h
    · split at h
      · cases h; exact ⟨hs.late, hs.orphans⟩
      · next hl =>
        cases h
        simp only [true_and, Bool.not_eq_false] at hl
        exact ⟨by simp [hl, hs.late], fun _ hl' => by simp [hl] at hl'⟩
  | .kill, h => by
    simp only [step] at h; split at h
    · next hk => cases h; exact ⟨hs.late, fun hg _ => hk.2 hg⟩
    · cases h
  | .drop, h => by
    simp only [step] at h; split at h
    · cases h
    · next hc => cases h; exact ⟨hs.late, fun hg hl => absurd (hs.orphans hg hl) hc⟩

theorem inv_run {gk : Bool} : ∀ {s t : Sys} (es : List Ev), Inv gk s → run gk true s es = some t →
    Inv gk t
  | _, _, [], hs, h => by simp only [run, Option.some.injEq] at h; subst h; exact hs
  | s, _, e :: es, hs, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht => exact inv_run es (inv_step hs e ht) h

theorem reachable_inv {gk : Bool} {s : Sys} (h : Reachable gk true s) : Inv gk s :=
  let ⟨es, hes⟩ := h
  inv_run es ⟨rfl, fun _ h => by simp [init] at h⟩ hes

/-- Guarded, nothing admitted before a revocation acts after it: no document to a revoked instance,
no write on a revoked administrator's authority. -/
theorem revocation_is_final {gk : Bool} {s : Sys} (h : Reachable gk true s) : s.late = 0 :=
  (reachable_inv h).late

/-- Guarded, a deleted topic has no live access. -/
theorem deleted_topic_has_no_access {s : Sys} (h : Reachable true true s) (hl : s.live = false) :
    s.children = 0 :=
  (reachable_inv h).orphans rfl hl

/-- A poll suspended in projection has the same final authority check as a body read.
    No live handler can deliver a result once its authority has been revoked. -/
theorem projection_after_revoke (s : Sys) (i : Nat) (h : s.live = false)
    (waiting : s.handler i = true) :
    step false true s (.act i) = some {s with handler := upd s.handler i false} := by
  simp [step, h, waiting]

end Revocation
