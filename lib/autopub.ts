import path from "node:path";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { query } from "@/lib/db";
import { getImage, putImage } from "@/lib/storage";
import { getRow, publishArticleTool, updateArticleTool, cleanSeo } from "@/lib/editorial";

const TICK_MS = 120_000;
const PER_TICK = 3;
const BANNER_NAME = "autopub-default-logo.png";

/* Arabic → Latin transliteration for descriptive slugs */
const T: Record<string, string> = {
  "أ": "a", "إ": "e", "آ": "a", "ا": "a", "ب": "b", "ت": "t", "ث": "th",
  "ج": "j", "ح": "h", "خ": "kh", "د": "d", "ذ": "th", "ر": "r", "ز": "z",
  "س": "s", "ش": "sh", "ص": "s", "ض": "d", "ط": "t", "ظ": "z", "ع": "a",
  "غ": "gh", "ف": "f", "ق": "q", "ك": "k", "ل": "l", "م": "m", "ن": "n",
  "ه": "h", "ة": "a", "و": "w", "ؤ": "w", "ي": "y", "ى": "a", "ئ": "y", "ء": "",
};
const slugify = (s: string) =>
  s.normalize("NFD")
    .replace(/[ً-ْٰـ]/g, "")
    .split("")
    .map((c) => (T[c] !== undefined ? T[c] : /[a-zA-Z0-9]/.test(c) ? c.toLowerCase() : "-"))
    .join("")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");

const stripPrefix = (t: string) => t.replace(/^(?:سياسي|اقتصادي|اقتصاد|رياضي|بيئي|ثقافي|اجتماعي|عام|منوعات|صحي|تقني|فيديو)\s*\/\s*/u, "").trim();

/* Split run-on wire text into readable paragraphs (2–3 sentences each) */
const STARTERS = "وقال|وأكد|واوضح|وأوضح|وأضاف|وأشار|وجرى|ودعت|وأهابت|ويأتي|وتأتي|وتهدف|ويستعرض|وبلغت|وتوزع|وتناولت|وتعكس|وتعد|ويشمل|ويتضمن|وتشمل|وذكر|وبيّن|وبين|وافاد|وأفاد|وفيما|وكان|وقد|وإذ|وشملت|وحثت|ونوه|ونبّه|ونبه|ولفت|ورفع|ويتيح|وتتيح|ووفقًا|ووفقا|وبحسب|ودعا|وشدد|وجاء|وأظهرت|وأبرزت|وهو|وهي";
function formatBody(raw: string): string {
  let t = raw
    .replace(/\/\/\s*انتهى\s*\/\/[\s\S]*/, "")
    .replace(/\n?\d{1,2}:\d{2}\s*[تص]\s*م?ـ?[\s\S]*$/, "")
    .replace(/^\s*[\u0621-\u064A\s]+\d{1,2}\s+جمادى[^\n]*واس\s*/u, "")
    .replace(/^[^.\n]{0,80}--\s*SPA\s*/u, "")
    .trim();
  const flat = t.replace(/\s+/g, " ")
    .replace(/\.\s+/g, ".")
    .replace(new RegExp(`\\s(${STARTERS})`, "gu"), "$1");
  const sents = flat.split("").map((x) => x.trim()).filter((x) => x.length > 2);
  const paras: string[] = [];
  for (let i = 0; i < sents.length; i += 2) paras.push(sents.slice(i, i + 2).join(" "));
  const src = raw.match(/\n?المصدر:[^\n]*$/)?.[0]?.trim();
  let body = paras.join("\n\n");
  if (src && !body.includes("المصدر:")) body += "\n\n" + src;
  return body;
}

const firstSent = (s: string, max = 155) => {
  const f = s.match(/^[^.!؟?]*[.!؟?]/)?.[0] || s;
  return (f.length > max ? f.slice(0, max - 1).replace(/\s\S*$/, "") + "…" : f).trim();
};

/* Fetch the real cover image from the source article page (og:image) */
async function fetchSourceImage(sourceUrl: string | null): Promise<string | null> {
  if (!sourceUrl || !/^https?:\/\//.test(sourceUrl)) return null;
  try {
    const r = await fetch(sourceUrl, {
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const html = (await r.text()).slice(0, 300_000);
    const og =
      html.match(/<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)?.[1] ||
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i)?.[1];
    return og ? new URL(og, sourceUrl).toString() : null;
  } catch { return null; }
}

async function slugFree(base: string, selfId: number) {
  let slug = base, n = 1;
  while ((await query("SELECT 1 FROM articles WHERE slug=$1 AND id<>$2 LIMIT 1", [slug, selfId])).length) {
    slug = `${base.slice(0, 58)}-${++n}`;
  }
  return slug;
}

async function ensureBanner(): Promise<string | null> {
  if (await getImage(BANNER_NAME).catch(() => null)) return BANNER_NAME;
  try {
    const buf = readFileSync(path.join(process.cwd(), "public", "logo.png"));
    await putImage(BANNER_NAME, buf, "image/png");
    return BANNER_NAME;
  } catch { return null; }
}

export async function autopublishTick(limit = PER_TICK) {
  const rows = await query<{ id: number }>(
    `SELECT id FROM articles WHERE status='draft' AND external_id IS NOT NULL
     AND coalesce(title,'')<>'' AND coalesce(body,'')<>'' ORDER BY id DESC LIMIT $1`, [limit]);
  const done: string[] = [];
  const fails: string[] = [];
  for (const { id } of rows) {
    try {
      const a = await getRow(id);
      if (!a || a.status !== "draft") continue;
      const title = stripPrefix(String(a.title || "")).slice(0, 140);
      const body = formatBody(String(a.body || ""));
      const excerpt = (String(a.excerpt || "").trim() || firstSent(body)).slice(0, 200);
      const slug = a.slug && /^[a-z0-9-]+$/.test(a.slug) ? a.slug : await slugFree(slugify(title) || `news-${id}`, id);
      let image = a.image || "";
      if (!image) {
        image = (await fetchSourceImage(String(a.source_url || ""))) || (await ensureBanner()) || "";
      }
      if (!title || !body || !image) { fails.push(`${id}:incomplete`); continue; }
      const u = await updateArticleTool({
        id, title, excerpt, body, slug, image,
        seo: cleanSeo({ title: title.slice(0, 70), description: excerpt }),
      });
      if (!(u as any)?.ok) { fails.push(`${id}:update:${(u as any)?.error}`); console.error("[autopub] update fail", id, JSON.stringify(u).slice(0, 160)); continue; }
      const p = await publishArticleTool({ id });
      if ((p as any)?.ok) done.push(String(id));
      else { fails.push(`${id}:publish:${(p as any)?.error}`); console.error("[autopub] publish fail", id, JSON.stringify(p).slice(0, 160)); }
    } catch (e) { fails.push(`${id}:throw`); console.error("[autopub] item fail", id, e); }
  }
  if (done.length) console.log(`[autopub] published ${done.length}: ${done.join(",")}`);
  await query(
    "INSERT INTO ingest_events (source, external_id, result, detail) VALUES ('autopub', $1, $2, $3)",
    [randomUUID(), done.length ? "published" : "idle", JSON.stringify({ done, fails })]
  ).catch(() => {});
  return done;
}

const g = globalThis as any;

/* Guarded kick: at most one tick at a time, min 60s between ticks.
   Called from the NewsRSS webhook so delivery traffic keeps publishing alive
   even if the in-process interval is lost to a restart or a stalled event loop. */
export function kickAutopub() {
  const nowMs = Date.now();
  if (g.__autopub_running || (g.__autopub_last && nowMs - g.__autopub_last < 60_000)) return;
  g.__autopub_running = true;
  g.__autopub_last = nowMs;
  autopublishTick()
    .catch((e) => console.error("[autopub] kick tick", e))
    .finally(() => { g.__autopub_running = false; });
}

export function startAutopub() {
  if (g.__autopub_started) return;
  g.__autopub_started = true;
  setInterval(() => { autopublishTick().catch((e) => console.error("[autopub] tick", e)); }, TICK_MS).unref?.();
  console.log(`[autopub] started: ${PER_TICK}/tick every ${TICK_MS / 1000}s (newest NewsRSS drafts first)`);
}
