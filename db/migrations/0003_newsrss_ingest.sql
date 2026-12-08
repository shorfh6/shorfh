-- NewsRSS ingest support: dedup by service news id, keep receipt log.
ALTER TABLE articles ADD COLUMN IF NOT EXISTS external_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS articles_external_id_key ON articles (external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS articles_source_url_key ON articles (source_url) WHERE source_url IS NOT NULL AND source_url <> '';

CREATE TABLE IF NOT EXISTS ingest_events (
  id BIGSERIAL PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
  result TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, external_id)
);

ALTER TABLE ingest_events ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'raad_gate_publisher') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ingest_events TO raad_gate_publisher;
    GRANT USAGE, SELECT ON SEQUENCE ingest_events_id_seq TO raad_gate_publisher;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='ingest_events' AND policyname='raad_server_publisher') THEN
      EXECUTE $pol$CREATE POLICY raad_server_publisher ON ingest_events FOR ALL TO raad_gate_publisher USING (true) WITH CHECK (true)$pol$;
    END IF;
  END IF;
END $$;
