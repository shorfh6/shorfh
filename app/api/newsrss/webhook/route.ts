import { createHmac, timingSafeEqual } from "node:crypto";
import { ingestNews } from "@/lib/newsrss";
import { exec } from "@/lib/db";
import { kickAutopub } from "@/lib/autopub";

export const dynamic = "force-dynamic";

const LIMIT = 60;
const WINDOW_MS = 60_000;
const hits = new Map<string, { n: number; reset: number }>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || h.reset < now) {
    hits.set(ip, { n: 1, reset: now + WINDOW_MS });
    return false;
  }
  h.n += 1;
  return h.n > LIMIT;
}

const mac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("hex");

let cachedToken = "";
let tokenFetchedAt = 0;
async function getToken(): Promise<string> {
  if (cachedToken && Date.now() - tokenFetchedAt < 60_000) return cachedToken;
  try {
    const { one } = await import("@/lib/db");
    const row = await one<{ value: { token?: string } }>("SELECT value FROM stat_settings WHERE key = 'newsrss'");
    if (row?.value?.token) {
      cachedToken = row.value.token;
      tokenFetchedAt = Date.now();
      return cachedToken;
    }
  } catch {
    // fall back to env below
  }
  return process.env.NEWSRSS_TOKEN || "";
}

async function authorized(raw: string, headers: Headers, token: string): Promise<boolean> {
  if (!token) return false;
  const stamp = headers.get("x-newsrss-timestamp") || "";
  const sig = headers.get("x-newsrss-signature") || "";
  if (!/^\d{10}$/.test(stamp) || Math.abs(Date.now() / 1000 - Number(stamp)) > 300) return false;
  const signature = Buffer.from(sig);
  const key = mac(token, "NewsRSS webhook v1");
  const digest = createHmac("sha256", key).update(stamp + ".").update(raw).digest("hex");
  const expected = Buffer.from("sha256=" + digest);
  return signature.length === expected.length && timingSafeEqual(signature, expected);
}

type Item = {
  id?: string; title?: string; body?: string; text?: string; content?: string;
  content_text?: string; content_html?: string;
  image?: string; images?: string[]; source_url?: string; url?: string; source_link?: string;
  published_at?: string;
  categories?: { name?: string; slug?: string }[] | string[];
  target_categories?: string[];
  publisher?: string; source?: string; source_name?: string;
};

export async function POST(request: Request) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (rateLimited(ip)) return Response.json({ error: "rate_limited" }, { status: 429 });

  const raw = await request.text();
  if (raw.length > 16 * 1024 * 1024) return new Response(null, { status: 413 });
  const token = await getToken();
  if (!(await authorized(raw, request.headers, token))) {
    return new Response(null, { status: 401 });
  }

  let data: { type?: string; challenge?: string; items?: Item[] };
  try {
    data = JSON.parse(raw);
  } catch {
    return new Response(null, { status: 400 });
  }

  if (data.type === "newsrss.verify") {
    return Response.json({ proof: mac(mac(token, "NewsRSS webhook v1"), "verify." + data.challenge) });
  }
  if (data.type !== "newsrss.articles" || !Array.isArray(data.items)) {
    return new Response(null, { status: 400 });
  }

  try {
    const saved_ids: string[] = [];
    const failed_ids: string[] = [];
    for (const a of data.items) {
      const cat0 = a.target_categories?.[0]
        || (typeof a.categories?.[0] === "string" ? a.categories[0] : a.categories?.[0]?.name || "");
      const r = await ingestNews({
        id: String(a.id ?? ""),
        title: String(a.title ?? ""),
        body: String(a.body ?? a.text ?? a.content ?? a.content_text ?? a.content_html ?? ""),
        image: a.image ? String(a.image) : a.images?.[0] ? String(a.images[0]) : undefined,
        source_url: a.source_url ? String(a.source_url) : a.source_link ? String(a.source_link) : a.url ? String(a.url) : undefined,
        published_at: a.published_at ? String(a.published_at) : undefined,
        source_category: cat0,
        source_name: String(a.source ?? a.source_name ?? a.publisher ?? ""),
      });
      if (!r.ok) {
        failed_ids.push(String(a.id ?? ""));
        console.error("[newsrss] ingest failed", a.id, r.error);
        await exec(
          `INSERT INTO ingest_events (source, external_id, article_id, result, detail) VALUES ('newsrss', $1, NULL, 'failed', $2) ON CONFLICT (source, external_id) DO UPDATE SET result='failed', detail=$2`,
          [String(a.id ?? ""), r.error],
        ).catch(() => {});
        continue;
      }
      saved_ids.push(String(a.id));
    }
    if (saved_ids.length) kickAutopub();
    return Response.json({ saved_ids, failed_ids });
  } catch (e) {
    console.error("[newsrss] batch error", (e as Error)?.message);
    return new Response(null, { status: 503 });
  }
}
