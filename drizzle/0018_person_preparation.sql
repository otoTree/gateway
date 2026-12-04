ALTER TABLE "generation_tasks" DROP CONSTRAINT IF EXISTS "generation_tasks_stage_valid";
--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_stage_valid" CHECK (stage IN ('direct','person_preparing','asset_preparing','submitting','provider_processing','materializing','submission_unknown','completed','failed','expired'));
