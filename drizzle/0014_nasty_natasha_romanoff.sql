DROP INDEX "model_adapters_gateway_model_unique";--> statement-breakpoint
CREATE INDEX "model_adapters_gateway_model_idx" ON "model_adapters" USING btree ("gateway_model_id");--> statement-breakpoint
CREATE UNIQUE INDEX "model_adapters_single_media_model_unique" ON "model_adapters" USING btree ("gateway_model_id") WHERE "model_adapters"."capability" <> 'text';
