DROP INDEX "asset_conversions_source_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "asset_conversions_source_unique" ON "asset_conversions" USING btree ("asset_library_id","asset_type","source_fingerprint") WHERE "asset_conversions"."status" <> 'failed';
