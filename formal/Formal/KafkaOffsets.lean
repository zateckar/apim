/- The simulated produce transaction in kafka-playground.ts. next models the
   per-partition UPSERT and automatic the sum of automatic_writes for the topic.
   A failed transaction leaves all three fields unchanged. -/
namespace KafkaOffsets

structure Topic where
  nextOffset : Nat → Nat
  automatic : Nat
  retained : Nat

def target (s : Topic) (partitions : Nat) (explicitOrHashed : Option Nat) : Nat :=
  explicitOrHashed.getD (s.automatic % partitions)

def append (s : Topic) (n : Nat) (choice : Option Nat) : Topic :=
  { nextOffset := fun p => if p = target s n choice then s.nextOffset p + 1 else s.nextOffset p
    automatic := s.automatic + (if choice.isNone then 1 else 0)
    retained := min 100 (s.retained + 1) }

theorem advances (s : Topic) (n : Nat) (choice : Option Nat) :
    (append s n choice).nextOffset (target s n choice) = s.nextOffset (target s n choice) + 1 := by
  simp [append]

theorem other (s : Topic) (n p : Nat) (choice : Option Nat) (h : p ≠ target s n choice) :
    (append s n choice).nextOffset p = s.nextOffset p := by
  simp [append, h]

theorem rotates (s : Topic) (n : Nat) :
    target (append s n none) n none = (target s n none + 1) % n := by
  change (s.automatic + 1) % n = (s.automatic % n + 1) % n
  exact (Nat.mod_add_mod _ _ _).symm

theorem explicit_preserves_rotation (s : Topic) (n p : Nat) :
    target (append s n (some p)) n none = target s n none := by
  simp [append, target]

theorem cap (s : Topic) (n : Nat) (choice : Option Nat) :
    (append s n choice).retained ≤ 100 := by
  exact Nat.min_le_left _ _

end KafkaOffsets
