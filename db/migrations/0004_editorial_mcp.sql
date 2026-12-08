-- Editorial MCP support: descriptive slug + SEO payload on articles.
-- slug: unique public URL segment (/article/<slug>); numeric ids keep working.
-- seo: {title, description, keywords[], canonical, robots, image_alt, image_caption, og:{}, twitter:{}}
ALTER TABLE articles ADD COLUMN IF NOT EXISTS slug TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS articles_slug_key ON articles (slug) WHERE slug IS NOT NULL;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS seo JSONB NOT NULL DEFAULT '{}'::jsonb;
