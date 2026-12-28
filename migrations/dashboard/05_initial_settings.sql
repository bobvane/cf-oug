INSERT INTO settings (
  id, protocol_version, api_version, updated_at
) VALUES (
  1, 'v1', '2026-12-28', 1766900000
) ON CONFLICT(id) DO NOTHING;
