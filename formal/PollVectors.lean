import Formal.ConfigClient

open ConfigClient

-- Enumerate the complete input space of the diagnostic envelope selection rule.
def main : IO Unit := do
  for (label, mode) in [("automatic", Rollout.automatic), ("paused", .paused), ("rollback", .rollback)] do
    for supports in [false, true] do
      for pinned in [false, true] do
        let version := if offerDiagnostics supports pinned mode then 9 else 8
        IO.println s!"{label} {supports} {pinned} {version}"
