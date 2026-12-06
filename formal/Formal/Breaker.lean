/-!
# The circuit breaker

`shared/backend.ts` `CircuitBreaker`, one entry per instance per `(resource, backend)`
(spec `backend-integration-surface`, "A backend keeps failing"). Each function below is the method
of the same name, statement for statement; times are milliseconds and never go backwards.

* `observe` is `state()`: an `open` entry whose `openSec` has elapsed becomes `half-open` with its
  probe count reset. It is lazy — nothing happens until somebody asks.
* `tryAcquire` admits a request, reserving a probe slot when `half-open`.
* `onSuccess` / `onFailure` are called when an admitted request finishes. They release a probe slot
  whatever state the request was admitted in, and `onFailure` reads the stored state rather than
  calling `observe`.

Proved: the probe counter never exceeds `halfOpenProbes`; an open breaker admits nothing until
`openSec` has passed and then admits a probe; `failures` failures inside the window trip a closed
breaker.

Shown by example, both about requests that were admitted in one state and finish in another:

* the *counter* is bounded but the number of probes actually in flight is not — a probe that
  outlives `openSec` is forgotten when the breaker re-opens and half-opens again;
* a failure from a request admitted before the breaker opened re-opens it from *now*, so a burst of
  slow failures pushes the probe interval out past `openSec` after the trip.

And about the caller, in the last section: every attempt `pipeline/proxy.ts` admits ends in exactly one
of `onSuccess`, `onFailure` or `release`, the last from a per-attempt `finally`, and with that an
idle half-open entry always admits a probe (`idle_admits_probe`). Before `release`, three exits
settled nothing, and one abandoned half-open probe refused the backend on that instance for good
(`abandoned_probe_wedges`).
-/

namespace Breaker

inductive BState where
  | closed | «open» | halfOpen
  deriving DecidableEq, Repr

structure Settings where
  failures : Nat
  windowMs : Nat
  openMs : Nat
  probes : Nat

structure Entry where
  state : BState
  failures : List Nat
  openedAt : Nat
  probes : Nat
  deriving DecidableEq, Repr

/-- `entry()` for a key never seen: `{ failures: [], state: "closed", openedAtMs: 0, probesInFlight: 0 }`. -/
def Entry.fresh : Entry := ⟨.closed, [], 0, 0⟩

def observe (c : Settings) (now : Nat) (e : Entry) : Entry :=
  if e.state = .open ∧ now - e.openedAt ≥ c.openMs then { e with state := .halfOpen, probes := 0 }
  else e

def tryAcquire (c : Settings) (now : Nat) (e : Entry) : Bool × Entry :=
  let e := observe c now e
  match e.state with
  | .open => (false, e)
  | .halfOpen => if e.probes ≥ c.probes then (false, e) else (true, { e with probes := e.probes + 1 })
  | .closed => (true, e)

/-- `Math.max(0, probesInFlight - 1)` is `Nat` subtraction. -/
def onSuccess (e : Entry) : Entry :=
  { e with probes := e.probes - 1, failures := [], state := .closed }

/-- `failures.filter(at => at > now - windowMs)`, written without subtraction. -/
def onFailure (c : Settings) (now : Nat) (e : Entry) : Entry :=
  let e := { e with probes := e.probes - 1 }
  if e.state = .halfOpen then { e with state := .open, openedAt := now, failures := [] }
  else
    let fs := e.failures.filter (fun t => decide (t + c.windowMs > now)) ++ [now]
    if fs.length ≥ c.failures then { e with state := .open, openedAt := now, failures := [] }
    else { e with failures := fs }

/-! ## The probe counter is bounded -/

def ProbeBound (c : Settings) (e : Entry) : Prop := e.state = .halfOpen → e.probes ≤ c.probes

theorem observe_bound (c : Settings) (now : Nat) (e : Entry) (h : ProbeBound c e) :
    ProbeBound c (observe c now e) := by
  unfold observe; split
  · intro _; exact Nat.zero_le _
  · exact h

theorem tryAcquire_bound (c : Settings) (now : Nat) (e : Entry) (h : ProbeBound c e) :
    ProbeBound c (tryAcquire c now e).2 := by
  have ho := observe_bound c now e h
  unfold tryAcquire
  generalize observe c now e = o at ho ⊢
  cases hs : o.state with
  | «open» => simp only [hs]; exact ho
  | closed => simp only [hs]; exact ho
  | halfOpen =>
    simp only [hs]; split
    · exact ho
    · intro _; simp only; omega

theorem onSuccess_bound (c : Settings) (e : Entry) : ProbeBound c (onSuccess e) := by
  intro h; simp [onSuccess] at h

theorem onFailure_bound (c : Settings) (now : Nat) (e : Entry) (h : ProbeBound c e) :
    ProbeBound c (onFailure c now e) := by
  unfold onFailure; simp only
  split
  · intro h'; simp at h'
  · split
    · intro h'; simp at h'
    · intro h'; simp only at h' ⊢; have := h h'; omega

/-! ## Open means closed to traffic, until the probe interval -/

theorem open_rejects (c : Settings) (now : Nat) (e : Entry) (hs : e.state = .open)
    (hmono : e.openedAt ≤ now) (ht : now < e.openedAt + c.openMs) : (tryAcquire c now e).1 = false := by
  have : observe c now e = e := by
    unfold observe; split
    · next h => have := h.2; omega
    · rfl
  simp [tryAcquire, this, hs]

theorem open_admits_probe_after (c : Settings) (now : Nat) (e : Entry) (hs : e.state = .open)
    (ht : e.openedAt + c.openMs ≤ now) (hp : 0 < c.probes) : (tryAcquire c now e).1 = true := by
  have : observe c now e = { e with state := .halfOpen, probes := 0 } := by
    unfold observe; split
    · rfl
    · next h => exact absurd ⟨hs, by omega⟩ h
  unfold tryAcquire; rw [this]; dsimp only; split
  · omega
  · rfl

/-! ## Enough failures inside the window trip it -/

theorem trips (c : Settings) (now : Nat) (e : Entry) (hs : e.state = .closed)
    (hin : ∀ t ∈ e.failures, t + c.windowMs > now) (hn : c.failures ≤ e.failures.length + 1) :
    (onFailure c now e).state = .open := by
  have hf : e.failures.filter (fun t => decide (t + c.windowMs > now)) = e.failures :=
    List.filter_eq_self.mpr (fun t ht => by simpa using hin t ht)
  simp [onFailure, hs, hf, hn]

/-! ## Requests that finish in a different state from the one they were admitted in

Both scenarios use one failure to trip, a 10 ms probe interval and one probe.
-/

def demo : Settings := ⟨1, 100, 10, 1⟩

/-- A, B admitted while closed at t=0; A fails and trips it. -/
def tripped : Entry :=
  let e := (tryAcquire demo 0 Entry.fresh).2
  let e := (tryAcquire demo 0 e).2
  onFailure demo 0 e

/-- At t=10 probe P1 is admitted; B — admitted back when closed — fails, and the breaker re-opens
with P1 still outstanding. At t=20 probe P2 is admitted. P1 has not finished. -/
def twoProbes : Bool × Bool × BState × BState :=
  let (p1, e) := tryAcquire demo 10 tripped
  let s1 := e.state
  let e := onFailure demo 10 e
  let (p2, e) := tryAcquire demo 20 e
  (p1, p2, s1, e.state)

/-- Two requests admitted as half-open probes and in flight together, with `halfOpenProbes = 1`. -/
theorem probe_budget_exceeded : twoProbes = (true, true, .halfOpen, .halfOpen) := by decide

/-- One request admitted before the trip fails at t=5. At t=10 — `openSec` after the trip — the
breaker still refuses, because the failure moved `openedAt` to 5. Without it, t=10 admits a probe. -/
theorem stale_failure_extends_open :
    (tryAcquire demo 10 tripped).1 = true ∧
    (tryAcquire demo 10 (onFailure demo 5 tripped)).1 = false := by decide

/-! ## Callers that leave without settling

Everything above assumes an admitted request ends in `onSuccess` or `onFailure`. The caller is
`data-plane/src/pipeline/proxy.ts` `proxy`, and it had exits after `tryAcquire` that called neither: the
whole-request deadline `break` (reached when backend auth or an earlier attempt used the budget
up), the `bodyOverCap` return, and anything `applyBackendAuth` threw. `probesInFlight` is only ever
reset by `observe` on `open → half-open`, and a half-open entry does not go back to `open` by
itself. So an abandoned probe left the entry half-open with every probe slot taken and nobody left
to release one, and that `(resource, backend)` answered 503 `pool-open` on this instance until the
process restarted.

The model is one key's entry plus `held`, the attempts admitted and not yet finished. `release` is
the code — `CircuitBreaker.release`, which only gives the slot back, called from the per-attempt
`finally` in `proxy` for every exit that did not settle (the auth failure and the departed caller
included, which used to call `onSuccess`). `abandon` is the code before it, kept as the regression
proof.

Proved: with `release`, a half-open entry with nothing in flight has every slot free
(`idle_slots_free`), so it admits a probe (`idle_admits_probe`). Before it, one abandoned probe
wedged the entry for every later sequence of calls at every time (`abandoned_probe_wedges`, from
the reachable `wedged_demo`).
-/

structure Caller where
  e : Entry
  /-- Attempts `tryAcquire` admitted that have neither settled nor released. -/
  held : Nat
  deriving DecidableEq, Repr

inductive Call where
  | acquire (now : Nat) | success | failure (now : Nat) | abandon | release
  deriving DecidableEq, Repr

/-- `release(key)`: `probesInFlight = Math.max(0, probesInFlight - 1)` and nothing else. -/
def release (e : Entry) : Entry := { e with probes := e.probes - 1 }

def call (c : Settings) (fixed : Bool) (s : Caller) : Call → Option Caller
  | .acquire now =>
    let r := tryAcquire c now s.e
    some ⟨r.2, if r.1 then s.held + 1 else s.held⟩
  | .success => if s.held = 0 then none else some ⟨onSuccess s.e, s.held - 1⟩
  | .failure now => if s.held = 0 then none else some ⟨onFailure c now s.e, s.held - 1⟩
  | .abandon => if fixed ∨ s.held = 0 then none else some ⟨s.e, s.held - 1⟩
  | .release => if !fixed ∨ s.held = 0 then none else some ⟨release s.e, s.held - 1⟩

def calls (c : Settings) (fixed : Bool) (s : Caller) : List Call → Option Caller
  | [] => some s
  | k :: ks =>
    match call c fixed s k with
    | none => none
    | some t => calls c fixed t ks

def Caller.fresh : Caller := ⟨Entry.fresh, 0⟩

/-- Half-open, every slot taken, nothing in flight to give one back. -/
def Wedged (c : Settings) (s : Caller) : Prop :=
  s.e.state = .halfOpen ∧ c.probes ≤ s.e.probes ∧ s.held = 0

theorem observe_halfOpen (c : Settings) (now : Nat) (e : Entry) (h : e.state = .halfOpen) :
    observe c now e = e := by
  unfold observe; split
  · next h' => rw [h] at h'; exact absurd h'.1 (by decide)
  · rfl

theorem wedged_refuses (c : Settings) (s : Caller) (h : Wedged c s) (now : Nat) :
    tryAcquire c now s.e = (false, s.e) := by
  obtain ⟨hs, hp, _⟩ := h
  unfold tryAcquire
  rw [observe_halfOpen c now s.e hs]
  simp only [hs]
  split
  · rfl
  · omega

theorem wedged_step (c : Settings) (s t : Caller) (h : Wedged c s) :
    ∀ k, call c false s k = some t → Wedged c t
  | .acquire now, ht => by
    simp only [call, wedged_refuses c s h now] at ht
    cases ht; simpa using h
  | .success, ht | .failure _, ht | .abandon, ht => by
    simp only [call, h.2.2] at ht; cases ht
  | .release, ht => by simp [call] at ht

/-- Before `release`: once wedged, no sequence of calls at any times ever admitted a request again. -/
theorem abandoned_probe_wedges (c : Settings) :
    ∀ (s t : Caller) (ks : List Call), Wedged c s → calls c false s ks = some t →
      Wedged c t ∧ ∀ now, (tryAcquire c now t.e).1 = false
  | s, t, [], h, ht => by
    simp only [calls, Option.some.injEq] at ht; subst ht
    exact ⟨h, fun now => by rw [wedged_refuses c s h now]⟩
  | s, t, k :: ks, h, ht => by
    simp only [calls] at ht
    split at ht
    · cases ht
    · next u hu => exact abandoned_probe_wedges c u t ks (wedged_step c s u h k hu) ht

/-- One failure trips it at t=0; at t=10 a probe is admitted and leaves by the deadline `break`,
settling nothing. -/
theorem wedged_demo :
    calls demo false Caller.fresh [.acquire 0, .failure 0, .acquire 10, .abandon] =
      some ⟨⟨.halfOpen, [], 0, 1⟩, 0⟩ ∧
    Wedged demo ⟨⟨.halfOpen, [], 0, 1⟩, 0⟩ := by
  refine ⟨by decide, rfl, by decide, rfl⟩

/-- The same probe, released as it now is: at t=11 the next one is admitted. -/
theorem released_demo :
    (calls demo true Caller.fresh [.acquire 0, .failure 0, .acquire 10, .release, .acquire 11]).map
      (·.held) = some 1 := by decide

/-- With `release`: a half-open entry holds no more probe slots than there are attempts in flight. -/
def SlotsHeld (s : Caller) : Prop := s.e.state = .halfOpen → s.e.probes ≤ s.held

theorem onSuccess_state (e : Entry) : (onSuccess e).state = .closed := rfl

theorem onFailure_not_halfOpen (c : Settings) (now : Nat) (e : Entry) :
    (onFailure c now e).state ≠ .halfOpen := by
  unfold onFailure; simp only
  split
  · simp
  · split
    · simp
    · next h _ => exact h

theorem slots_acquire (c : Settings) (now : Nat) (s : Caller) (h : SlotsHeld s) :
    SlotsHeld ⟨(tryAcquire c now s.e).2, if (tryAcquire c now s.e).1 then s.held + 1 else s.held⟩ := by
  have ho : (observe c now s.e).state = .halfOpen → (observe c now s.e).probes ≤ s.held := by
    unfold observe; split
    · intro _; exact Nat.zero_le _
    · exact h
  unfold tryAcquire
  generalize observe c now s.e = o at ho ⊢
  cases hs : o.state with
  | «open» => intro h'; simp [hs] at h'
  | closed => intro h'; simp [hs] at h'
  | halfOpen =>
    simp only [hs]
    split
    · intro _; exact ho hs
    · intro _; simp only [ite_true]; have := ho hs; omega

theorem slots_step (c : Settings) (s t : Caller) (h : SlotsHeld s) :
    ∀ k, call c true s k = some t → SlotsHeld t
  | .acquire now, ht => by
    simp only [call] at ht; cases ht; exact slots_acquire c now s h
  | .success, ht => by
    simp only [call] at ht; split at ht
    · cases ht
    · cases ht; intro h'; simp [onSuccess] at h'
  | .failure now, ht => by
    simp only [call] at ht; split at ht
    · cases ht
    · cases ht; intro h'; exact absurd h' (onFailure_not_halfOpen c now s.e)
  | .abandon, ht => by simp [call] at ht
  | .release, ht => by
    simp only [call] at ht; split at ht
    · cases ht
    · cases ht; intro h'; have := h h'; simp only [release] at h' ⊢; omega

theorem slots_calls (c : Settings) :
    ∀ (s t : Caller) (ks : List Call), SlotsHeld s → calls c true s ks = some t → SlotsHeld t
  | s, t, [], h, ht => by simp only [calls, Option.some.injEq] at ht; subst ht; exact h
  | s, t, k :: ks, h, ht => by
    simp only [calls] at ht
    split at ht
    · cases ht
    · next u hu => exact slots_calls c u t ks (slots_step c s u h k hu) ht

/-- With `release`: nothing in flight means no probe slot is held. -/
theorem idle_slots_free (c : Settings) (ks : List Call) (t : Caller)
    (ht : calls c true Caller.fresh ks = some t) (hh : t.held = 0) (hs : t.e.state = .halfOpen) :
    t.e.probes = 0 := by
  have := slots_calls c _ t ks (fun h' => by simp [Caller.fresh, Entry.fresh] at h') ht hs
  omega

/-- …so an idle half-open entry admits the next request as a probe. -/
theorem idle_admits_probe (c : Settings) (ks : List Call) (t : Caller) (now : Nat)
    (ht : calls c true Caller.fresh ks = some t) (hh : t.held = 0) (hs : t.e.state = .halfOpen)
    (hp : 0 < c.probes) : (tryAcquire c now t.e).1 = true := by
  have h0 := idle_slots_free c ks t ht hh hs
  unfold tryAcquire
  rw [observe_halfOpen c now t.e hs]
  simp only [hs]
  split
  · omega
  · rfl

end Breaker
