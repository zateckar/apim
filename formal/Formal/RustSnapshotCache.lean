/-!
The saved Rust snapshot bundles the configuration with all assets under one atomic rename.
The model assumes a successful P⁠OSIX rename/unlink and a private, authenticated file. File
permissions, I/O errors, and a control-plane revocation a gateway has yet to observe are outside
the state model.
-/
namespace RustSnapshotCache

structure State where
  disk : Option Nat
  active : Option Nat
  staged : Option Nat
  deriving DecidableEq

def stage (s : State) (revision : Nat) (complete : Bool) : State :=
  { s with staged := if complete then some revision else none }

def activate (s : State) : State :=
  match s.staged with
  | some revision => { disk := some revision, active := some revision, staged := none }
  | none => s

def observeRevocation (_s : State) : State := ⟨none, none, none⟩

def restore (s : State) (authenticated : Bool) : Option Nat :=
  if authenticated then s.disk else none

theorem incomplete_cannot_replace_saved (s : State) (revision : Nat) :
    (activate (stage s revision false)).disk = s.disk := rfl

theorem interrupted_stage_restores_previous (s : State) (revision : Nat) :
    restore (stage s revision true) true = s.disk := rfl

theorem revoked_instance_cannot_restore (s : State) :
    restore (observeRevocation s) true = none := rfl

end RustSnapshotCache
