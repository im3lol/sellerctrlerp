-- 0158 made the return-workflow tables cascade from organizations, but their immutability triggers still
-- raised on the cascaded DELETE, so deleting any company with return cases failed («Return source evidence
-- is immutable») — the admin's delete and the 14-day purge alike. Inside an org delete the parent row is
-- already gone when the cascade reaches these rows: that, and only that, lets the rows go. A direct delete
-- of evidence, decisions or a cut-over setting is still refused.
CREATE OR REPLACE FUNCTION return_workflow_evidence_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND NOT EXISTS (SELECT 1 FROM organizations WHERE id=OLD.organization_id) THEN RETURN OLD; END IF;
 RAISE EXCEPTION 'Return source evidence is immutable';
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION return_workflow_operation_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF NOT EXISTS (SELECT 1 FROM organizations WHERE id=OLD.organization_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Return decisions cannot be deleted';
 END IF;
 IF (to_jsonb(NEW)-'reversed_by') IS DISTINCT FROM (to_jsonb(OLD)-'reversed_by') OR OLD.reversed_by IS NOT NULL OR NEW.reversed_by IS NULL THEN
  RAISE EXCEPTION 'Return decisions are immutable; append a reversal';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION return_workflow_cutover_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF OLD.cutover_at IS NOT NULL AND EXISTS (SELECT 1 FROM organizations WHERE id=OLD.organization_id) THEN
   RAISE EXCEPTION 'Return workflow cutover cannot be deleted';
  END IF;
  RETURN OLD;
 END IF;
 IF OLD.cutover_at IS NOT NULL AND NEW.cutover_at IS DISTINCT FROM OLD.cutover_at THEN
  RAISE EXCEPTION 'Return workflow cutover is immutable';
 END IF;
 IF NEW.cutover_at IS NOT NULL AND NEW.mode='DISABLED' THEN
  RAISE EXCEPTION 'Return to observation mode; the legacy writer must not resume';
 END IF;
 RETURN NEW;
END $$;
