/-!
# The circuit breaker

`data-plane-rust/src/origin_pool.rs` `Breaker`, one per origin in a pool and one per gateway
instance: a breaker is never shared between instances, so one instance's connectivity fault cannot
trip the fleet (design section 8.5). Each definition below is the method of the same name in the
Rust code, statement for statement; times are milliseconds and never go backwards.

* `admit` is `Breaker::admit`. An open breaker admits nothing until its interval has passed *and*
  no probe admitted before the trip is still outstanding; then it half-opens. A half-open breaker
  admits a request as a probe while fewer than `probes` are in flight.
* `settle` is what happens when an `Attempt` ends: `Attempt::settle` records the outcome and the
  `Drop` of the `Attempt` applies it. The `Drop` runs for every attempt, including one that was
  abandoned without a `settle`, and it always gives a probe slot back first. An outcome then
  applies only if the attempt was admitted in the breaker's current generation. A generation
  changes when the breaker closes or opens, so an outcome from an earlier generation never changes
  the state a newer decision was made from.
* `refuses`, `open_state` and `reopens_in` are reads that take no probe and change nothing, so they
  are not modelled.

Proved: the probe count never exceeds `probes` in half-open (`admit_bound`, `settle_bound`); an open
breaker admits nothing before its interval (`open_refuses_before_interval`) and nothing while a
probe from before the trip is outstanding (`open_refuses_while_probes_outstanding`); a due open
breaker with nothing outstanding admits a probe (`open_admits_probe_when_due`); an outcome from an
attempt admitted in an earlier generation changes neither the mode, the failures nor the generation
(`stale_outcome_keeps_mode`), so a late failure cannot extend the open interval; an abandoned probe
gives its slot back (`abandon_releases_slot`); and enough failures inside the window trip a closed
breaker (`trips_at_threshold`).

The examples at the end replay three scenarios from the TypeScript breaker this model replaced,
which got each of them wrong: a second probe admitted past the budget, a late failure pushing the
probe interval out, and an abandoned probe refusing the origin for good. The Rust breaker refuses or
ignores each one, and the examples are checked by `decide`.
-/

namespace Breaker

inductive Mode where
  | closed
  | opened (since : Nat)
  | halfOpen
  deriving DecidableEq, Repr

/-- `BreakerSettings`: `failures` inside `windowMs` trip a closed breaker; `openMs` is the interval
before a probe; `probes` is the number of probes a half-open breaker admits at once. -/
structure Settings where
  failures : Nat
  windowMs : Nat
  openMs : Nat
  probes : Nat

/-- `State` in origin_pool.rs: the mode, the instants of recent failures (oldest first), the probes
admitted and not yet dropped, and the generation every attempt is stamped with. -/
structure State where
  mode : Mode
  failures : List Nat
  inFlight : Nat
  generation : Nat
  deriving DecidableEq, Repr

/-- `Attempt`: whether it reserved a probe slot, and the generation it was admitted in. -/
structure Attempt where
  probe : Bool
  generation : Nat
  deriving DecidableEq, Repr

/-- How an attempt ended. `abandoned` is an attempt dropped without `settle`: a deadline, a body over
its cap, a caller that went away. -/
inductive Outcome where
  | success
  | failure (now : Nat)
  | abandoned
  deriving DecidableEq, Repr

/-- `Mutex::default()`: closed, no failures, no probes in flight, generation zero. -/
def State.fresh : State := ⟨.closed, [], 0, 0⟩

/-- The probe step of `admit`, once the breaker is half-open: a slot is reserved while fewer than
`probes` are in flight. -/
def gate (c : Settings) (s : State) : Option (Attempt × State) :=
  if s.inFlight ≥ c.probes then none
  else some (⟨true, s.generation⟩, { s with inFlight := s.inFlight + 1 })

/-- `Breaker::admit`. -/
def admit (c : Settings) (now : Nat) (s : State) : Option (Attempt × State) :=
  match s.mode with
  | .opened since =>
    if now - since < c.openMs ∨ s.inFlight ≠ 0 then none
    else gate c { s with mode := .halfOpen }
  | .halfOpen => gate c s
  | .closed => some (⟨false, s.generation⟩, s)

/-- `Drop` for an attempt, first step: a probe gives its slot back, whatever happened to it. -/
def release (a : Attempt) (s : State) : State :=
  if a.probe then { s with inFlight := s.inFlight - 1 } else s

/-- `Drop` for an attempt, second step: an outcome applies only in the generation the attempt was
admitted in. -/
def settle (c : Settings) (a : Attempt) (o : Outcome) (s : State) : State :=
  let r := release a s
  if a.generation ≠ r.generation then r
  else match o with
    | .abandoned => r
    | .success =>
      if a.probe then { r with failures := [], mode := .closed, generation := r.generation + 1 }
      else { r with failures := [] }
    | .failure now =>
      let fs := r.failures.dropWhile (fun t => decide (now - t ≥ c.windowMs)) ++ [now]
      if a.probe ∨ fs.length ≥ c.failures then
        { r with mode := .opened now, failures := [], generation := r.generation + 1 }
      else { r with failures := fs }

/-! ## The probe count is bounded -/

def ProbeBound (c : Settings) (s : State) : Prop := s.mode = .halfOpen → s.inFlight ≤ c.probes

theorem gate_bound (c : Settings) (s : State) (a : Attempt) (s' : State)
    (h : gate c s = some (a, s')) : ProbeBound c s' := by
  unfold gate at h
  split at h
  · cases h
  · next hlt =>
    cases h
    unfold ProbeBound
    intro _
    show s.inFlight + 1 ≤ c.probes
    omega

theorem admit_opened (c : Settings) (now since : Nat) (s : State) (hm : s.mode = .opened since) :
    admit c now s = if now - since < c.openMs ∨ s.inFlight ≠ 0 then none
      else gate c { s with mode := .halfOpen } := by
  unfold admit; rw [hm]

theorem admit_halfOpen (c : Settings) (now : Nat) (s : State) (hm : s.mode = .halfOpen) :
    admit c now s = gate c s := by
  unfold admit; rw [hm]

theorem admit_closed (c : Settings) (now : Nat) (s : State) (hm : s.mode = .closed) :
    admit c now s = some (⟨false, s.generation⟩, s) := by
  unfold admit; rw [hm]

/-- Admitting a request never lets a half-open breaker exceed its probe budget. -/
theorem admit_bound (c : Settings) (now : Nat) (s : State) (a : Attempt) (s' : State)
    (h : admit c now s = some (a, s')) : ProbeBound c s' := by
  cases hm : s.mode with
  | closed =>
    rw [admit_closed c now s hm] at h
    cases h
    unfold ProbeBound
    intro hh
    rw [hm] at hh
    cases hh
  | halfOpen =>
    rw [admit_halfOpen c now s hm] at h
    exact gate_bound c s a s' h
  | opened since =>
    rw [admit_opened c now since s hm] at h
    split at h
    · cases h
    · exact gate_bound c _ a s' h

theorem release_mode (a : Attempt) (s : State) : (release a s).mode = s.mode := by
  unfold release; split <;> rfl

theorem release_generation (a : Attempt) (s : State) : (release a s).generation = s.generation := by
  unfold release; split <;> rfl

theorem release_inFlight (a : Attempt) (s : State) : (release a s).inFlight ≤ s.inFlight := by
  unfold release; split <;> simp

/-- Settling never moves a breaker into half-open, and a half-open breaker stays where it was. -/
theorem settle_mode_halfOpen (c : Settings) (a : Attempt) (o : Outcome) (s : State)
    (h : (settle c a o s).mode = .halfOpen) : s.mode = .halfOpen := by
  cases o <;> simp only [settle, release] at h <;> (repeat' split at h) <;> simp_all

theorem settle_inFlight (c : Settings) (a : Attempt) (o : Outcome) (s : State) :
    (settle c a o s).inFlight ≤ s.inFlight := by
  cases o <;> simp only [settle, release] <;> (repeat' split) <;> (try simp) <;> (try omega)

/-- Settling an attempt never lets a half-open breaker exceed its probe budget. -/
theorem settle_bound (c : Settings) (a : Attempt) (o : Outcome) (s : State)
    (h : ProbeBound c s) : ProbeBound c (settle c a o s) := by
  unfold ProbeBound at h ⊢
  intro hm
  exact Nat.le_trans (settle_inFlight c a o s) (h (settle_mode_halfOpen c a o s hm))

/-! ## Open means closed to traffic until the interval has passed and nothing is outstanding -/

theorem open_refuses_before_interval (c : Settings) (now since : Nat) (s : State)
    (hm : s.mode = .opened since) (ht : now - since < c.openMs) : admit c now s = none := by
  unfold admit; rw [hm]; simp [ht]

/-- Rust-specific: the origin is not probed while a probe from before the trip is still in flight.
The TypeScript breaker went half-open on the clock alone. -/
theorem open_refuses_while_probes_outstanding (c : Settings) (now since : Nat) (s : State)
    (hm : s.mode = .opened since) (hf : s.inFlight ≠ 0) : admit c now s = none := by
  unfold admit; rw [hm]; simp [hf]

theorem open_admits_probe_when_due (c : Settings) (now since : Nat) (s : State)
    (hm : s.mode = .opened since) (hdue : c.openMs ≤ now - since) (hidle : s.inFlight = 0)
    (hp : 0 < c.probes) : ∃ s', admit c now s = some (⟨true, s.generation⟩, s') := by
  have hcond : ¬ (now - since < c.openMs ∨ s.inFlight ≠ 0) := by omega
  have hlt : ¬ (s.inFlight ≥ c.probes) := by omega
  rw [admit_opened c now since s hm]
  simp only [hcond, ↓reduceIte, gate, hlt]
  exact ⟨_, rfl⟩

/-! ## What an outcome from an earlier generation can and cannot do -/

theorem stale_outcome_keeps_mode (c : Settings) (a : Attempt) (o : Outcome) (s : State)
    (hg : a.generation ≠ s.generation) :
    (settle c a o s).mode = s.mode ∧ (settle c a o s).failures = s.failures ∧
      (settle c a o s).generation = s.generation := by
  have hr : (release a s).generation = s.generation := release_generation a s
  have hm : (release a s).mode = s.mode := release_mode a s
  have hf : (release a s).failures = s.failures := by
    unfold release; split <;> rfl
  unfold settle
  dsimp only
  split
  · exact ⟨hm, hf, hr⟩
  · rename_i h
    rw [hr] at h
    exact absurd hg h

/-- An abandoned probe gives its slot back and changes nothing else. -/
theorem abandon_releases_slot (c : Settings) (a : Attempt) (s : State) (hp : a.probe = true) :
    (settle c a .abandoned s).inFlight = s.inFlight - 1 ∧ (settle c a .abandoned s).mode = s.mode := by
  unfold settle release
  simp [hp]

/-- Enough failures inside the window trip a closed breaker, from a request admitted in its generation. -/
theorem trips_at_threshold (c : Settings) (now : Nat) (s : State)
    (hn : c.failures ≤ (s.failures.dropWhile (fun t => decide (now - t ≥ c.windowMs))).length + 1) :
    (settle c ⟨false, s.generation⟩ (.failure now) s).mode = .opened now := by
  unfold settle release
  simp only [ne_eq, not_true_eq_false, ↓reduceIte, Bool.false_eq_true, false_or,
    List.length_append, List.length_singleton]
  split
  · rfl
  · omega

/-! ## The three scenarios an earlier breaker got wrong

`demo` is one failure to trip, a 10 ms open interval and one probe. -/

def demo : Settings := ⟨1, 100, 10, 1⟩

/-- A failure at t=0 trips a closed breaker: open since 0, generation 1. -/
def tripped : State := settle demo ⟨false, 0⟩ (.failure 0) State.fresh

/-- Probe P1, admitted at t=10 once the interval has passed: half-open, one probe in flight. -/
def probing : State := ⟨.halfOpen, [], 1, 1⟩

/-- B was admitted at t=0 while the breaker was closed, and fails at t=10 with P1 still outstanding.
That failure is from generation 0, so it changes nothing, and a second probe at t=20 is refused. -/
theorem probe_budget_holds :
    admit demo 10 tripped = some (⟨true, 1⟩, probing) ∧
    settle demo ⟨false, 0⟩ (.failure 10) probing = probing ∧
    admit demo 20 probing = none := by decide

/-- A request admitted before the trip fails at t=5. The breaker is still open since t=0, so it
half-opens at t=10 as it would have without that failure. -/
theorem late_failure_does_not_extend_open :
    admit demo 10 (settle demo ⟨false, 0⟩ (.failure 5) tripped) = some (⟨true, 1⟩, probing) := by
  decide

/-- The probe P1 is abandoned at t=10, which gives its slot back. At t=11 the next request is a probe. -/
theorem abandoned_probe_does_not_wedge :
    settle demo ⟨true, 1⟩ .abandoned probing = ⟨.halfOpen, [], 0, 1⟩ ∧
    admit demo 11 ⟨.halfOpen, [], 0, 1⟩ = some (⟨true, 1⟩, ⟨.halfOpen, [], 1, 1⟩) := by
  decide

end Breaker
