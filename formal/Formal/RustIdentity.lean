/-
  The introspection cache in bearer.rs stores one answer under the digest of the token and under
  a single configured policy. This model omits the cryptographic assumption about token digests.
  A cached verdict still checks the token's own validity and the active and scope flags.
-/
namespace RustIdentity

structure Answer where
  fetchedUntil : Nat
  expires : Nat
  starts : Nat
  active : Bool
  scopesAllowed : Bool

def accepts (answer : Answer) (now : Nat) : Bool :=
  now < answer.fetchedUntil && now ≤ answer.expires && answer.starts ≤ now
    && answer.active && answer.scopesAllowed

theorem stale_answer_denies (answer : Answer) (now : Nat) (h : answer.fetchedUntil ≤ now) :
    accepts answer now = false := by
  simp [accepts, Nat.not_lt_of_ge h]

theorem expired_token_denies (answer : Answer) (now : Nat) (h : answer.expires < now) :
    accepts answer now = false := by
  simp [accepts, Nat.not_le_of_lt h]

end RustIdentity
