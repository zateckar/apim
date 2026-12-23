/-!
Reversible serving overlay (usage-inactivity). SQL stores stages as timestamps.
A pass handles one subject at most once, committing its outbox and audit or stuttering.
A new gateway segment changes only the lower bound of the next increment. Server-time
intervals already credited survive a restart, retirement or ordinary release.
-/
namespace Inactivity

def accrue (credit through start finish : Nat) (covered : Bool) : Nat :=
  if covered then credit + (finish - max through start) else credit

theorem gap_preserves_credit (c t s f : Nat) : accrue c t s f false = c := by
  simp [accrue]

theorem replay_adds_nothing (c t s : Nat) : accrue c t s t true = c := by
  simp [accrue, Nat.sub_eq_zero_of_le (Nat.le_max_left t s)]

theorem rolling_restart_reaches_threshold :
    accrue (accrue 179 179 179 181 false) 179 181 182 true = 180 := by decide

inductive Stage where
  | tracking
  | warningQueued
  | warned (due : Nat)
  | checking
  | removing
  | suspended (since : Nat)
  | lateUse
  | finalQueued
  | finalNotice (due : Nat)
  | deleted
  deriving DecidableEq

open Stage

-- Only a successful handoff for the current notice assigns an actionable deadline.
def handoff (current : Bool) (now duration : Nat) (s : Stage) : Stage :=
  if !current then s else
  match s with
  | warningQueued => warned (now + duration)
  | finalQueued => finalNotice (now + duration)
  | _ => s

-- covered requires fresh matching generations, no loss holds and a completed
-- usage round from every required replica. In checking it also requires the new
-- generation to have been echoed by all of them. eligible includes full verified idle
-- and warning credit, or the suspension notice handoff during retention.
def sweep (enabled api covered eligible : Bool) (now retention : Nat) (s : Stage) : Stage :=
  if !(enabled && covered) then s else
  match s with
  | tracking => if eligible then warningQueued else tracking
  | warned due => if eligible && decide (due ≤ now) then checking else s
  | checking => if eligible then removing else s
  | removing => if api then suspended now else s
  | suspended since =>
    if api && eligible && decide (since + retention ≤ now) then finalQueued else s
  | _ => s

def lateReport (s : Stage) : Stage :=
  match s with
  | removing | suspended _ | finalQueued | finalNotice _ => lateUse
  | warningQueued | warned _ | checking => tracking
  | _ => s

-- Only an existing grant or successfully validated live release can return to service.
def admission (valid : Bool) (s : Stage) : Stage :=
  match lateReport s with
  | lateUse => if valid then tracking else lateUse
  | other => other

theorem deadline_alone_never_removes (a : Bool) (due r : Nat) :
    sweep true a true true due r (warned due) = checking := by simp [sweep]

theorem check_requires_fresh_rounds (a : Bool) (n r : Nat) :
    sweep true a false true n r checking = checking := by simp [sweep]

theorem call_during_check_cancels (valid : Bool) :
    admission valid checking = tracking := by rfl

theorem valid_call_reverses_removal :
    admission true removing = tracking := by rfl

theorem invalid_publication_stays_blocked (n : Nat) :
    admission false (suspended n) = lateUse := by rfl

-- current includes the revision write epoch, impact, typed name and episode.
def confirm (enabled admin api current covered : Bool) (now : Nat) (s : Stage) : Stage :=
  match s with
  | finalNotice due =>
    if enabled && admin && api && current && covered && decide (due ≤ now) then deleted else s
  | _ => s

def restore (ownerOrAdmin current : Bool) (s : Stage) : Stage :=
  if ownerOrAdmin && current && decide (s ≠ deleted) then tracking else s

def serves (permitted : Bool) (s : Stage) : Bool :=
  match s with
  | tracking | warningQueued | warned _ | checking => permitted
  | _ => false

theorem timer_never_deletes (e a c q : Bool) (n r : Nat) (s : Stage) (h : s ≠ deleted) :
    sweep e a c q n r s ≠ deleted := by
  cases s <;> simp [sweep] at *
  all_goals repeat first | split | simp_all

theorem pause_preserves_stage (e a q : Bool) (n r : Nat) (s : Stage) :
    sweep e a false q n r s = s := by simp [sweep]

theorem retention_starts_at_confirmation (q : Bool) (n r : Nat) :
    sweep true true true q n r removing = suspended n := by simp [sweep]

theorem subscription_stays_recoverable (q : Bool) (n r : Nat) :
    sweep true false true q n r removing = removing := by simp [sweep]

theorem renewed_use_cancels (due : Nat) : lateReport (warned due) = tracking := by rfl

theorem undelivered_warning_waits (a q : Bool) (n r : Nat) :
    sweep true a true q n r warningQueued = warningQueued := by simp [sweep]

theorem stale_delivery_cannot_advance (n d : Nat) (s : Stage) :
    handoff false n d s = s := by simp [handoff]

theorem deletion_requires_review (e a api c covered : Bool) (n d : Nat)
    (h : confirm e a api c covered n (finalNotice d) = deleted) :
    e = true ∧ a = true ∧ api = true ∧ c = true ∧ covered = true ∧ d ≤ n := by
  simp [confirm] at h
  exact h

theorem restore_never_grants (a c : Bool) (s : Stage) :
    serves false (restore a c s) = false := by cases restore a c s <;> rfl

theorem late_use_blocks_deletion (n d : Nat) :
    confirm true true true true true n (lateReport (finalNotice d)) = lateUse := by rfl

theorem stale_confirmation_after_restore (n d : Nat) :
    confirm true true true true true n (restore true true (finalNotice d)) = tracking := by
  simp [confirm, restore]

end Inactivity
