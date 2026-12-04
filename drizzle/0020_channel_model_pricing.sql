-- Copy active platform defaults only to channels lacking their own active price.
-- Historical pricing IDs and task snapshots remain intact.
INSERT INTO pricing_rules (id, model_adapter_key, model, capability, pricing_mode,
  input_credits_per_million_tokens, output_credits_per_million_tokens, cached_input_credits_per_million_tokens,
  minimum_credits, billing_unit, base_credits, unit_credits, setting_multipliers, currency_cost,
  margin_percent, status, metadata, created_at, updated_at)
SELECT p.id || ':channel:' || a.id, a.adapter_key, p.model, p.capability, p.pricing_mode,
  p.input_credits_per_million_tokens, p.output_credits_per_million_tokens, p.cached_input_credits_per_million_tokens,
  p.minimum_credits, p.billing_unit, p.base_credits, p.unit_credits, p.setting_multipliers, p.currency_cost,
  p.margin_percent, p.status, p.metadata, p.created_at, p.updated_at
FROM pricing_rules p
JOIN gateway_models m ON m.model_key = p.model
JOIN model_adapters a ON a.gateway_model_id = m.id AND a.capability = p.capability
WHERE p.model_adapter_key IS NULL AND p.status = 'active'
  AND NOT EXISTS (SELECT 1 FROM pricing_rules own WHERE own.model_adapter_key = a.adapter_key AND own.status = 'active');
--> statement-breakpoint
UPDATE pricing_rules SET status = 'disabled' WHERE model_adapter_key IS NULL AND status = 'active';
--> statement-breakpoint
UPDATE pricing_rules p
SET metadata = p.metadata || jsonb_build_object('videoReserveCreditsPerSecond', a.parameter_schema->'reserveCreditsPerSecond')
FROM model_adapters a
WHERE p.model_adapter_key = a.adapter_key AND p.capability = 'video'
  AND NOT (p.metadata ? 'videoReserveCreditsPerSecond')
  AND jsonb_typeof(a.parameter_schema->'reserveCreditsPerSecond') = 'number';
--> statement-breakpoint
UPDATE model_adapters SET parameter_schema = parameter_schema - 'reserveCreditsPerSecond'
WHERE parameter_schema ? 'reserveCreditsPerSecond';
