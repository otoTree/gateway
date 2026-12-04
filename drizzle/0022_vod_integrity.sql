ALTER TABLE request_logs ADD CONSTRAINT request_logs_asset_operation_id_asset_operations_id_fk FOREIGN KEY (asset_operation_id) REFERENCES asset_operations(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_asset_operation_id_asset_operations_id_fk FOREIGN KEY (asset_operation_id) REFERENCES asset_operations(id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE INDEX request_logs_asset_operation_idx ON request_logs(asset_operation_id);
--> statement-breakpoint
CREATE UNIQUE INDEX request_logs_session_idempotency_unique ON request_logs(account_id,(metadata->>'userId'),idempotency_key) WHERE api_token_id IS NULL AND idempotency_key IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX asset_operation_prices_active_idx ON asset_operation_prices(scope,kind) WHERE status='active';
--> statement-breakpoint
CREATE UNIQUE INDEX provider_cost_profiles_active_idx ON provider_cost_profiles(scope,kind) WHERE status='active';
