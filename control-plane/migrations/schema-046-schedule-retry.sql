-- When a due promotion that met a passing failure is tried again; NULL until its first attempt. Apart from
-- due_at, which the grace period is counted from (review 2027-01-01, promotion queue).
ALTER TABLE promotion_schedule ADD COLUMN next_attempt_at TEXT;
