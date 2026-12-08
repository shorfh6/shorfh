import { exec, one } from "@/lib/db";

// Source-category → site category slug. The service sends its own category
// labels; we map them onto our sections without touching the user's bundle.
const CATEGORY_MAP: Record<string, string> = {
  local: "local", "محلي": "local", "محليات": "local", "المحليات": "local", "أخبار محلية": "local",
  "آخر الأخبار": "local", "الأخيره": "local", "الاخيرة": "local", "آخر الأخبار · العربية": "local",
  "مناطق": "local", "المجتمع": "local", "مجتمع": "local", "متابعات": "local", "متابعة": "local",
  "اقتصاد": "local", "الإقتصاد": "local", "أعمال": "local", "حياتنا": "culture", "مناسبات": "local",
  politics: "politics", "سياسة": "politics", "السياسة": "politics", "عالم": "politics", "العالم": "politics",
  "دولي": "politics", "الشرق الأوسط": "politics", "الرأي": "politics", "رأي": "politics", "زوايا": "politics",
  sports: "sports", "رياضة": "sports", "الرياضة": "sports", "الأولى": "sports",
  culture: "culture", "ثقافة": "culture", "فن": "culture", "منوعات": "culture", "إطلالة": "culture",
  "الاسبوعية": "culture", "بانوراوما": "culture", "الانفوجراف": "culture", "نقاشات": "culture",
  tech: "tech", "تقنية": "tech", "تكنولوجيا": "tech", "سيارات": "tech", "سياحة": "culture",
};

const DEFAULT_CATEGORY = "local";

// Breaking-news source labels get featured=true so they surface first once approved.
const BREAKING = new Set([
  "latest", "آخر الأخبار", "الأخيره", "الاخيرة", "آخر الأخبار · العربية", "عاجل",
]);

export type NewsItem = {
  id: string;           // NewsRSS news id — primary dedup key
  title: string;
  body: string;
  image?: string;
  source_url?: string;
  published_at?: string;
  source_category?: string;
  source_name?: string;
};

export type IngestResult =
  | { ok: true; article_id: number; duplicate: false }
  | { ok: true; article_id: number | null; duplicate: true }
  | { ok: false; error: string };

export async function ingestNews(item: NewsItem): Promise<IngestResult> {
  if (!item.id || !item.title?.trim() || !item.body?.trim()) {
    return { ok: false, error: "missing_required_fields" };
  }

  const slug = CATEGORY_MAP[(item.source_category || "").trim().toLowerCase()] || DEFAULT_CATEGORY;
  const cat = await one<{ id: number }>("SELECT id FROM categories WHERE slug = $1", [slug]);
  if (!cat) return { ok: false, error: "category_not_found" };

  // Dedup: NewsRSS id first, then source_url — never the title (it may be
  // re-edited later).
  const dup = await one<{ id: number }>(
    `SELECT id FROM articles WHERE external_id = $1 OR (source_url <> '' AND source_url = $2) LIMIT 1`,
    [item.id, item.source_url || ""],
  );
  if (dup) {
    await exec(
      `INSERT INTO ingest_events (source, external_id, article_id, result, detail)
       VALUES ('newsrss', $1, $2, 'duplicate', '')
       ON CONFLICT (source, external_id) DO NOTHING`,
      [item.id, dup.id],
    );
    return { ok: true, article_id: dup.id, duplicate: true };
  }

  const published = item.published_at && !Number.isNaN(Date.parse(item.published_at))
    ? new Date(item.published_at).toISOString() : new Date().toISOString();
  const datePart = ` — ${published.slice(0, 16).replace("T", " ")} UTC`;
  const srcLine = item.source_url
    ? `\n\nالمصدر: ${item.source_name || "NewsRSS"} — ${item.source_url}${datePart}`
    : "";
  const featured = BREAKING.has((item.source_category || "").trim());

  // published_at is nulled by the raad_gate trigger for non-published rows;
  // the source date lives in the attribution line and ingest_events.detail.
  const row = await one<{ id: number }>(
    `INSERT INTO articles (title, excerpt, body, image, category_id, status, featured, source_url, external_id)
     VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7, $8)
     RETURNING id`,
    [
      item.title.trim().slice(0, 300),
      (item.body.trim().slice(0, 160) || item.title.trim()).slice(0, 300),
      item.body.trim() + srcLine,
      item.image || "",
      cat.id,
      featured,
      item.source_url || null,
      item.id,
    ],
  );

  await exec(
    `INSERT INTO ingest_events (source, external_id, article_id, result, detail)
     VALUES ('newsrss', $1, $2, 'saved', $3)
     ON CONFLICT (source, external_id) DO NOTHING`,
    [item.id, row!.id, published],
  );
  return { ok: true, article_id: row!.id, duplicate: false };
}
