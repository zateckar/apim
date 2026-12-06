/-!
# Local sign-in: the lockout counter, and the session a sign-in issues

`auth-local.ts` `verifyLocalLogin` and `acceptLocalLogin`, and every statement that writes a column
they read. A sign-in is two steps with `await Bun.password.verify` between them — argon2 on a worker
pool, so a burst of attempts is in verify at once — and the model has one step for each:

* `start i` — `verifyLocalLogin` up to the verify: attempt `i` reads the principal row once, is
  refused if it is locked or disabled, and keeps the row it read.
* `wrong i` — `recordFailure`: one UPDATE, `failed_count = failed_count + 1` with the lock decided by
  a `CASE` on the stored count and `locked_until` kept when below the threshold.
* `right i` — `acceptLocalLogin`, then `api/auth.ts` `signedIn`, with no `await` between them: the row
  is read again and the sign-in refused unless it is the same password, not disabled and not
  locked; otherwise the counter is cleared and a session inserted. A session is modelled by the
  password it was accepted against.

and the writers that race it:

* `expire` — time passing `locked_until`.
* `reset` — `api/users.ts` admin reset: `setPassword` (a new hash, `must_change = 1`, the counter
  cleared) then `revokeSessionsOf`. They are a microtask apart, not one tick, and the model makes
  them one step anyway: the only step that could tell the difference is a guarded `right` landing
  between them, and it is refused, because the hash it verified is no longer the one set.
* `disable` / `enable` — `api/users.ts` PATCH: `disabled_at` with `revokeSessionsOf`; enabling
  clears the counter and revokes nothing.

`guarded = true` is the code. `guarded = false` is the code before the fix, when `recordFailure`
wrote `failed_count = row.failed_count + 1, locked_until = locked` from the row `start` read, and a
verified password went straight to `signedIn` on that row; the `Unguarded` section keeps it as the
proof that the fix was needed.

Proved, guarded: every failure is counted — the failures since the counter was last cleared are
exactly `T × lockouts + failed_count` (`failures_counted`), so `T` of them lock the account at least
once (`T_failures_lock`); a failure never unlocks (`failure_never_unlocks`); every live session was
accepted against the password set now, and none is live while disabled (`sessions_current`); and
after a reset no session accepted against an earlier password ever exists (`reset_is_final`).

Proved, unguarded: a burst of `T` wrong guesses recorded one failure (`burst_counts_once`); a
failure computed before a lock was set cleared the lock (`straggler_unlocks`); a sign-in in verify
when an administrator reset the password landed after the revocation, on an account with
`must_change = 1` — which let `POST /api/auth/password` set a new password without the current one
(`sign_in_survives_reset`); and a sign-in in verify when the account was disabled left a session
that came back when it was enabled (`sign_in_survives_disable`). Each theorem also runs the same
trace guarded, and shows it refused.

Not modelled: `LOCAL_LOGIN_RATE_PER_MIN`, which bounds a burst but not the per-account count; the
user's own password change (`api/auth.ts`), whose UPDATE is a compare-and-set on the hash it
verified (`setPassword`'s `replacing`) so that an administrator's reset landing while it hashes wins.
-/

namespace LocalLogin

structure Row where
  count : Nat
  locked : Bool
  /-- Which password is set: every `setPassword` writes a new one. -/
  hash : Nat
  disabled : Bool
  mustChange : Bool
  deriving DecidableEq, Repr

/-- What attempt `i` read at `:140`, before its verify. -/
structure Snap where
  count : Nat
  hash : Nat
  deriving DecidableEq, Repr

inductive Ev where
  | start (i : Nat) | wrong (i : Nat) | right (i : Nat)
  | expire | reset | disable | enable
  deriving DecidableEq, Repr

structure Sys where
  row : Row
  handler : Nat → Option Snap
  /-- Live sessions, each by the password it was accepted against. -/
  sessions : List Nat
  /-- The hash the next reset writes; hashes never repeat. -/
  fresh : Nat
  /-- Ghost: failures written since the counter was last cleared. -/
  since : Nat
  /-- Ghost: lockouts since then. -/
  locks : Nat

def init : Sys := ⟨⟨0, false, 0, false, false⟩, fun _ => none, [], 1, 0, 0⟩

def upd (h : Nat → Option Snap) (i : Nat) (v : Option Snap) : Nat → Option Snap :=
  fun j => if j = i then v else h j

/-- The count a failure adds one to: the row read before the verify, or — guarded — the row. -/
def base (guarded : Bool) (sn : Snap) (r : Row) : Nat := if guarded then r.count else sn.count

/-- `recordFailure`. Unguarded, `locked_until` is written NULL below the threshold. -/
def fail (T : Nat) (guarded : Bool) (sn : Snap) (r : Row) : Row :=
  if T ≤ base guarded sn r + 1 then { r with count := 0, locked := true }
  else { r with count := base guarded sn r + 1, locked := guarded && r.locked }

@[simp] theorem fail_hash (T : Nat) (g : Bool) (sn : Snap) (r : Row) :
    (fail T g sn r).hash = r.hash := by unfold fail; split <;> rfl

@[simp] theorem fail_disabled (T : Nat) (g : Bool) (sn : Snap) (r : Row) :
    (fail T g sn r).disabled = r.disabled := by unfold fail; split <;> rfl

def step (T : Nat) (guarded : Bool) (s : Sys) : Ev → Option Sys
  | .start i =>
    if s.handler i = none ∧ s.row.locked = false ∧ s.row.disabled = false then
      some { s with handler := upd s.handler i (some ⟨s.row.count, s.row.hash⟩) }
    else none
  | .wrong i =>
    match s.handler i with
    | none => none
    | some sn =>
      some { s with row := fail T guarded sn s.row, handler := upd s.handler i none,
                    since := s.since + 1,
                    locks := if T ≤ base guarded sn s.row + 1 then s.locks + 1 else s.locks }
  | .right i =>
    match s.handler i with
    | none => none
    | some sn =>
      if guarded ∧ ¬(s.row.hash = sn.hash ∧ s.row.disabled = false ∧ s.row.locked = false) then
        some { s with handler := upd s.handler i none }
      else
        some { s with row := { s.row with count := 0, locked := false },
                      handler := upd s.handler i none, sessions := sn.hash :: s.sessions,
                      since := 0, locks := 0 }
  | .expire => if s.row.locked then some { s with row := { s.row with locked := false } } else none
  | .reset =>
    some { s with row := { s.row with hash := s.fresh, mustChange := true, count := 0,
                                      locked := false },
                  fresh := s.fresh + 1, sessions := [], since := 0, locks := 0 }
  | .disable => some { s with row := { s.row with disabled := true }, sessions := [] }
  | .enable =>
    some { s with row := { s.row with disabled := false, count := 0, locked := false },
                  since := 0, locks := 0 }

def run (T : Nat) (guarded : Bool) (s : Sys) : List Ev → Option Sys
  | [] => some s
  | e :: es =>
    match step T guarded s e with
    | none => none
    | some t => run T guarded t es

def Reachable (T : Nat) (guarded : Bool) (s : Sys) : Prop := ∃ es, run T guarded init es = some s

/-! ## Unguarded: the code before the fix -/

/-- `(failed_count, locked, failures since the counter was cleared)`. -/
def counter (o : Option Sys) : Option (Nat × Bool × Nat) :=
  o.map fun s => (s.row.count, s.row.locked, s.since)

/-- `(live sessions, the password set now, must_change, disabled)`. -/
def signedIn (o : Option Sys) : Option (List Nat × Nat × Bool × Bool) :=
  o.map fun s => (s.sessions, s.row.hash, s.row.mustChange, s.row.disabled)

/-- Three wrong guesses in verify together, with a threshold of three: one failure was recorded,
and nothing locked. Guarded, the same burst locks the account. -/
theorem burst_counts_once :
    counter (run 3 false init [.start 0, .start 1, .start 2, .wrong 0, .wrong 1, .wrong 2]) =
      some (1, false, 3) ∧
    counter (run 3 true init [.start 0, .start 1, .start 2, .wrong 0, .wrong 1, .wrong 2]) =
      some (0, true, 3) := by decide

/-- Threshold two. Attempt 0 reads a count of 0 and is slow; two others fail meanwhile and lock the
account; attempt 0's failure then wrote `failed_count = 1, locked_until = NULL`. -/
theorem straggler_unlocks :
    counter (run 2 false init [.start 0, .start 1, .wrong 1, .start 2, .wrong 2]) =
      some (0, true, 2) ∧
    counter (run 2 false init [.start 0, .start 1, .wrong 1, .start 2, .wrong 2, .wrong 0]) =
      some (1, false, 3) ∧
    counter (run 2 true init [.start 0, .start 1, .wrong 1, .start 2, .wrong 2, .wrong 0]) =
      some (1, true, 3) := by decide

/-- Somebody holding the old password is in verify when an administrator resets it. The session
landed after the revocation, accepted against password 0 while password 1 was set, on an account
that had to change its password — so it could, without knowing the current one. Guarded, it is
refused. -/
theorem sign_in_survives_reset :
    signedIn (run 3 false init [.start 0, .reset, .right 0]) = some ([0], 1, true, false) ∧
    signedIn (run 3 true init [.start 0, .reset, .right 0]) = some ([], 1, true, false) := by
  decide

/-- A sign-in in verify when the account is disabled left a session row that was live again the
moment the account was enabled. -/
theorem sign_in_survives_disable :
    signedIn (run 3 false init [.start 0, .disable, .right 0, .enable]) =
      some ([0], 0, false, false) ∧
    signedIn (run 3 true init [.start 0, .disable, .right 0, .enable]) =
      some ([], 0, false, false) := by decide

/-! ## Guarded -/

structure Inv (T : Nat) (s : Sys) : Prop where
  counted : s.since = T * s.locks + s.row.count
  below : s.row.count < T
  current : ∀ h ∈ s.sessions, h = s.row.hash
  signedOut : s.row.disabled = true → s.sessions = []
  fresh : s.row.hash < s.fresh

theorem inv_init {T : Nat} (hT : 0 < T) : Inv T init :=
  ⟨by simp [init], by simpa [init] using hT, by simp [init], by simp [init], by simp [init]⟩

theorem inv_step {T : Nat} {s t : Sys} (hs : Inv T s) :
    ∀ e, step T true s e = some t → Inv T t
  | .start i, h => by
    simp only [step] at h
    split at h
    · cases h; exact ⟨hs.counted, hs.below, hs.current, hs.signedOut, hs.fresh⟩
    · cases h
  | .wrong i, h => by
    simp only [step] at h
    split at h
    · cases h
    · rename_i _ sn _
      cases h
      have hb := hs.below
      have hc := hs.counted
      have hcur : ∀ x ∈ s.sessions, x = (fail T true sn s.row).hash := by
        simpa using hs.current
      have hoff : (fail T true sn s.row).disabled = true → s.sessions = [] := by
        simpa using hs.signedOut
      have hfr : (fail T true sn s.row).hash < s.fresh := by simpa using hs.fresh
      by_cases hk : T ≤ s.row.count + 1
      · refine ⟨?_, ?_, hcur, hoff, hfr⟩ <;>
          simp only [fail, base, hk, ↓reduceIte, Nat.mul_add, Nat.mul_one] <;> omega
      · refine ⟨?_, ?_, hcur, hoff, hfr⟩ <;>
          simp only [fail, base, hk, ↓reduceIte] <;> omega
  | .right i, h => by
    simp only [step] at h
    split at h
    · cases h
    · next sn _ =>
      split at h
      · cases h; exact ⟨hs.counted, hs.below, hs.current, hs.signedOut, hs.fresh⟩
      · next hn =>
        cases h
        simp only [true_and, Classical.not_not] at hn
        obtain ⟨hh, hd, _⟩ := hn
        refine ⟨by simp, Nat.lt_of_le_of_lt (Nat.zero_le _) hs.below, ?_, ?_, hs.fresh⟩
        · intro x hx
          simp only [List.mem_cons] at hx
          rcases hx with rfl | hx
          · exact hh.symm
          · exact hs.current x hx
        · intro hd'; simp [hd] at hd'
  | .expire, h => by
    simp only [step] at h
    split at h
    · cases h; exact ⟨hs.counted, hs.below, hs.current, hs.signedOut, hs.fresh⟩
    · cases h
  | .reset, h => by
    simp only [step] at h
    cases h
    exact ⟨by simp, by simp; exact Nat.lt_of_le_of_lt (Nat.zero_le _) hs.below, by simp,
      by simp, by simp⟩
  | .disable, h => by
    simp only [step] at h
    cases h
    exact ⟨hs.counted, hs.below, by simp, by simp, hs.fresh⟩
  | .enable, h => by
    simp only [step] at h
    cases h
    exact ⟨by simp, by simp; exact Nat.lt_of_le_of_lt (Nat.zero_le _) hs.below, hs.current,
      by simp, hs.fresh⟩

theorem inv_run {T : Nat} : ∀ {s t : Sys} (es : List Ev), Inv T s → run T true s es = some t →
    Inv T t
  | _, _, [], hs, h => by simp only [run, Option.some.injEq] at h; subst h; exact hs
  | s, _, e :: es, hs, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht => exact inv_run es (inv_step hs e ht) h

theorem reachable_inv {T : Nat} {s : Sys} (hT : 0 < T) (h : Reachable T true s) : Inv T s :=
  let ⟨es, hes⟩ := h
  inv_run es (inv_init hT) hes

/-- Every failure is counted: since the counter was last cleared, `T` for every lockout and the
stored count for the rest. -/
theorem failures_counted {T : Nat} {s : Sys} (hT : 0 < T) (h : Reachable T true s) :
    s.since = T * s.locks + s.row.count ∧ s.row.count < T :=
  let inv := reachable_inv hT h
  ⟨inv.counted, inv.below⟩

/-- `T` failures without a sign-in, reset or enable between them lock the account at least once,
however many are in verify together. -/
theorem T_failures_lock {T : Nat} {s : Sys} (hT : 0 < T) (h : Reachable T true s)
    (hn : T ≤ s.since) : 0 < s.locks := by
  obtain ⟨hc, hb⟩ := failures_counted hT h
  cases hl : s.locks with
  | zero => rw [hl, Nat.mul_zero, Nat.zero_add] at hc; omega
  | succ _ => exact Nat.succ_pos _

/-- A failure never unlocks. -/
theorem failure_never_unlocks {T : Nat} {s t : Sys} (i : Nat) (h : step T true s (.wrong i) = some t)
    (hl : s.row.locked = true) : t.row.locked = true := by
  simp only [step] at h
  split at h
  · cases h
  · cases h
    simp only [fail, base, ↓reduceIte]
    split
    · rfl
    · simp [hl]

/-- Every live session was accepted against the password set now; a disabled account has none. -/
theorem sessions_current {T : Nat} {s : Sys} (hT : 0 < T) (h : Reachable T true s) :
    (∀ x ∈ s.sessions, x = s.row.hash) ∧ (s.row.disabled = true → s.sessions = []) :=
  let inv := reachable_inv hT h
  ⟨inv.current, inv.signedOut⟩

/-- Only a reset writes the password, and it writes a newer one. -/
theorem hash_mono {T : Nat} {s t : Sys} (hs : Inv T s) :
    ∀ e, step T true s e = some t → s.row.hash ≤ t.row.hash
  | .start _, h | .expire, h => by
    simp only [step] at h; split at h <;> cases h; exact Nat.le_refl _
  | .wrong _, h => by
    simp only [step] at h; split at h <;> cases h; simp
  | .right _, h => by
    simp only [step] at h; split at h
    · cases h
    · split at h <;> cases h <;> exact Nat.le_refl _
  | .reset, h => by simp only [step] at h; cases h; exact Nat.le_of_lt hs.fresh
  | .disable, h | .enable, h => by simp only [step] at h; cases h; exact Nat.le_refl _

theorem run_mono {T : Nat} : ∀ {s t : Sys} (es : List Ev), Inv T s → run T true s es = some t →
    s.row.hash ≤ t.row.hash
  | _, _, [], _, h => by simp only [run, Option.some.injEq] at h; subst h; exact Nat.le_refl _
  | s, _, e :: es, hs, h => by
    simp only [run] at h
    split at h
    · cases h
    · next t' ht =>
      exact Nat.le_trans (hash_mono hs e ht) (run_mono es (inv_step hs e ht) h)

/-- After a reset, no session accepted against a password set before it ever exists again —
whatever was in verify when the reset ran, and whatever happens after. -/
theorem reset_is_final {T : Nat} {s u : Sys} (hT : 0 < T) (h : Reachable T true s) (es : List Ev)
    (hu : run T true s (.reset :: es) = some u) : ∀ x ∈ u.sessions, s.row.hash < x := by
  have hs := reachable_inv hT h
  simp only [run, step] at hu
  have hr : Inv T _ := inv_step hs .reset rfl
  have hu' := inv_run es hr hu
  have hm := run_mono es hr hu
  intro x hx
  rw [hu'.current x hx]
  exact Nat.lt_of_lt_of_le hs.fresh hm

end LocalLogin
