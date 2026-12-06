-- Unified public stats: publication statistics + optional Google Search Console section.
-- Public read access stays off (RLS); the Next.js app reads/writes via its own role.

CREATE TABLE IF NOT EXISTS stat_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO stat_settings (key, value) VALUES
  ('public_stats', '{"enabled": true}'::jsonb),
  ('gsc', '{"public_enabled": false, "property": "", "search_type": "web", "include_queries": false, "include_pages": false, "include_countries": false, "include_devices": false}'::jsonb),
  ('gsc_oauth', '{"client_id": "", "client_secret": "", "refresh_token": ""}'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS gsc_daily (
  date DATE NOT NULL,
  search_type TEXT NOT NULL DEFAULT 'web',
  clicks INTEGER NOT NULL,
  impressions INTEGER NOT NULL,
  ctr DOUBLE PRECISION NOT NULL,
  position DOUBLE PRECISION NOT NULL,
  is_final BOOLEAN NOT NULL DEFAULT false,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (date, search_type)
);

CREATE TABLE IF NOT EXISTS gsc_state (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  property TEXT NOT NULL DEFAULT '',
  source_origin TEXT NOT NULL DEFAULT 'independent_google_oauth',
  status TEXT NOT NULL DEFAULT 'not_configured' CHECK (status IN ('not_configured', 'available', 'stale', 'error')),
  last_sync_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_complete_date DATE,
  error TEXT NOT NULL DEFAULT ''
);

INSERT INTO gsc_state (id, status) VALUES (true, 'not_configured')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE stat_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE gsc_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE gsc_state ENABLE ROW LEVEL SECURITY;

-- The production app connects as raad_web (member of raad_gate_publisher),
-- not the table owner — DML grants required like the other app tables.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'raad_gate_publisher') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON stat_settings, gsc_daily, gsc_state TO raad_gate_publisher;
    -- RLS is enabled above; raad_gate_publisher needs permissive policies like the other app tables.
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'stat_settings' AND policyname = 'raad_server_publisher') THEN
      EXECUTE $pol$CREATE POLICY raad_server_publisher ON stat_settings FOR ALL TO raad_gate_publisher USING (true) WITH CHECK (true)$pol$;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'gsc_daily' AND policyname = 'raad_server_publisher') THEN
      EXECUTE $pol$CREATE POLICY raad_server_publisher ON gsc_daily FOR ALL TO raad_gate_publisher USING (true) WITH CHECK (true)$pol$;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'gsc_state' AND policyname = 'raad_server_publisher') THEN
      EXECUTE $pol$CREATE POLICY raad_server_publisher ON gsc_state FOR ALL TO raad_gate_publisher USING (true) WITH CHECK (true)$pol$;
    END IF;
  END IF;
END $$;
