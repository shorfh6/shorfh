import { createHmac, timingSafeEqual } from "node:crypto";
import { ingestNews } from "@/lib/newsrss";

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

let lastReason = "";
const mac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("hex");
const signingKey = () => mac(process.env.NEWSRSS_TOKEN || "", "NewsRSS webhook v1");

function authorized(raw: string, headers: Headers): boolean {
  const token = process.env.NEWSRSS_TOKEN || "";
  if (!token) return false;
  const stamp = headers.get("x-newsrss-timestamp") || "";
  const sig = headers.get("x-newsrss-signature") || "";
  if (!/^\d{10}$/.test(stamp) || Math.abs(Date.now() / 1000 - Number(stamp)) > 300) {
    lastReason = `bad_timestamp stamp=${stamp} now=${Math.floor(Date.now() / 1000)}`;
    return false;
  }
  const signature = Buffer.from(sig);
  const digest = createHmac("sha256", signingKey()).update(stamp + ".").update(raw).digest("hex");
  const expected = Buffer.from("sha256=" + digest);
  const ok = signature.length === expected.length && timingSafeEqual(signature, expected);
  if (!ok) lastReason = `bad_signature siglen=${sig.length} toklen=${(process.env.NEWSRSS_TOKEN || "").length} tokhash=${mac("x", process.env.NEWSRSS_TOKEN || "").slice(0, 12)} exp=${("sha256=" + digest).slice(0, 20)} got=${sig.slice(0, 20)}`;
  return ok;
}

type Item = {
  id?: string; title?: string; body?: string; text?: string; content?: string;
  image?: string; source_url?: string; url?: string; published_at?: string;
  categories?: string[]; target_categories?: string[];
  source?: string; source_name?: string;
};

export async function POST(request: Request) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (rateLimited(ip)) return Response.json({ error: "rate_limited" }, { status: 429 });

  const raw = await request.text();
  if (raw.length > 16 * 1024 * 1024) return new Response(null, { status: 413 });
  if (!authorized(raw, request.headers)) {
    return Response.json({ error: "unauthorized", reason: lastReason }, { status: 401 });
  }

  let data: { type?: string; challenge?: string; items?: Item[] };
  try {
    data = JSON.parse(raw);
  } catch {
    return new Response(null, { status: 400 });
  }

  if (data.type === "newsrss.verify") {
    return Response.json({ proof: mac(signingKey(), "verify." + data.challenge) });
  }
  if (data.type !== "newsrss.articles" || !Array.isArray(data.items)) {
    return new Response(null, { status: 400 });
  }

  try {
    const saved_ids: string[] = [];
    for (const a of data.items) {
      const category = (a.target_categories?.[0] || a.categories?.[0] || "") as string;
      const r = await ingestNews({
        id: String(a.id ?? ""),
        title: String(a.title ?? ""),
        body: String(a.body ?? a.text ?? a.content ?? ""),
        image: a.image ? String(a.image) : undefined,
        source_url: a.source_url ? String(a.source_url) : a.url ? String(a.url) : undefined,
        published_at: a.published_at ? String(a.published_at) : undefined,
        source_category: category,
        source_name: String(a.source ?? a.source_name ?? ""),
      });
      if (!r.ok) return new Response(null, { status: 503 });
      saved_ids.push(String(a.id));
    }
    return Response.json({ saved_ids });
  } catch {
    return new Response(null, { status: 503 });
  }
}
