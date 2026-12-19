-- Upgrade only a subject-restricted CLI with an unambiguous existing tier.
-- A custom or mixed audience set requires explicit operator registration.
WITH tiers(resources) AS (VALUES
  (ARRAY['https://preprod.sentropic.sent-tech.ca/api/v1',
         'https://preprod.sentropic.sent-tech.ca/api/v1/mcp',
         'https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages']),
  (ARRAY['https://pages.sent-tech.ca/api/v1/mcp/apps/pages',
         'https://sentropic.sent-tech.ca/api/v1',
         'https://sentropic.sent-tech.ca/api/v1/mcp'])
)
UPDATE public.oauth_clients
SET resource_indicators = tiers.resources,
    allowed_scopes = ARRAY['openid', 'offline_access', 'mcp:discover', 'mcp:resources:read',
      'mcp:tools:invoke', 'immo:artifacts:read', 'immo:artifacts:write', 'pages:artifacts:read',
      'pages:artifacts:write', 'product:read', 'git:live:read', 'git:live:write', 'memory:read',
      'remote:read', 'pages:read']
FROM tiers
WHERE client_id = 'h2a-cli'
  AND cardinality(allowed_user_ids) > 0
  AND cardinality(resource_indicators) > 0
  AND resource_indicators <@ tiers.resources;
