-- Capital contributions and withdrawals post immediately and had no status, so one entered
-- by mistake could never be undone. Cancelling keeps the row (CANCELLED) and reverses its entry.
ALTER TABLE investments ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'POSTED';
--> statement-breakpoint
ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'POSTED';
