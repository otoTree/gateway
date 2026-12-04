UPDATE generation_tasks t
SET route_snapshot = jsonb_build_object(
  'adapter', jsonb_build_object(
    'id', a.id, 'gatewayModelId', a.gateway_model_id, 'providerId', a.provider_id,
    'assetLibraryId', a.asset_library_id, 'adapterKey', a.adapter_key, 'modelKey', a.model_key,
    'displayName', a.display_name, 'capability', a.capability, 'enabled', a.enabled, 'priority', a.priority,
    'endpoint', a.endpoint, 'method', a.method, 'parameterSchema', a.parameter_schema,
    'requestMapping', a.request_mapping, 'responseMapping', a.response_mapping,
    'poll', a.poll, 'streaming', a.streaming, 'rateLimit', a.rate_limit, 'fallback', a.fallback,
    'createdAt', a.created_at, 'updatedAt', a.updated_at
  ),
  'providerId', p.id, 'providerSlug', p.slug, 'providerBaseUrl', p.base_url,
  'providerAuthMode', p.auth_mode, 'upstreamAccountKey', p.config->'upstreamAccountKey',
  'projectName', p.config->'projectName', 'pricingRule', t.pricing_rule_snapshot,
  'capturedAt', now(), 'snapshotOrigin', 'migration_0019'
)
FROM model_adapters a JOIN providers p ON p.id = a.provider_id
WHERE t.model_adapter_key = a.adapter_key AND t.route_snapshot IS NULL;
--> statement-breakpoint
INSERT INTO portrait_objects(id, account_id, kind, data)
SELECT 'budget:' || coalesce(t.api_request_id, t.id), t.account_id, 'budget_reservation',
  jsonb_build_object('tokenId', t.api_token_id, 'amount', t.estimated_credits,
    'day', to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
    'month', to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM'))
FROM generation_tasks t
WHERE t.billing_status = 'reserved' AND t.api_token_id IS NOT NULL
ON CONFLICT (id) DO NOTHING;
