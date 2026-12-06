/-
  Backend grants in data-plane-rust/src/backend_auth.rs. Each successful fetch creates a
  distinct Arc. Model its identity as a generation and cache invalidation as an equality
  checked under the same lock as replacement.
-/
namespace RustBackendTokens

def invalidate (used : Nat) (cached : Option Nat) : Option Nat :=
  if cached = some used then none else cached

theorem rejection_removes_its_grant (generation : Nat) :
    invalidate generation (some generation) = none := by simp [invalidate]

theorem stale_rejection_keeps_the_replacement (used current : Nat) (different : current ≠ used) :
    invalidate used (some current) = some current := by simp [invalidate, different]

end RustBackendTokens
