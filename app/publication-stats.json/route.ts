import { getGscSection } from "@/lib/gsc";
import { getPublicationStats, isPublicStatsEnabled, parseStatsParams } from "@/lib/public-stats";

export const dynamic = "force-dynamic";

const LIMIT = 30; // requests per window per IP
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

const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
  "Access-Control-Allow-Origin": "*",
};

export async function GET(request: Request) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (rateLimited(ip)) {
    return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: HEADERS });
  }

  const parsed = parseStatsParams(new URL(request.url).searchParams);
  if ("error" in parsed) {
    return new Response(JSON.stringify({ error: parsed.error }), { status: 400, headers: HEADERS });
  }
  const { range } = parsed;

  let enabled = true;
  try {
    enabled = await isPublicStatsEnabled();
  } catch (e) {
    console.error("publication-stats settings check failed:", e);
  }
  if (!enabled) {
    return new Response(JSON.stringify({ error: "public_stats_disabled" }), { status: 404, headers: HEADERS });
  }

  let stats: { total_published: number; daily: unknown[] };
  try {
    stats = await getPublicationStats(range);
  } catch (e) {
    console.error("publication-stats query failed:", e);
    return new Response(JSON.stringify({ error: "publication_stats_unavailable" }), { status: 503, headers: HEADERS });
  }

  // Google section is fully independent: its failure never affects stats above.
  let gsc: unknown = { status: "not_configured", daily: [] };
  try {
    gsc = await getGscSection(range);
  } catch (e) {
    console.error("gsc section failed:", e);
    let dbg = e instanceof Error ? e.message : String(e);
    try {
      const { one } = await import("@/lib/db");
      const me = await one<{ current_user: string }>("SELECT current_user");
      dbg += ` [db_user=${me?.current_user}]`;
    } catch (e2) {
      dbg += ` [db_user_err=${e2 instanceof Error ? e2.message : String(e2)}]`;
    }
    gsc = { status: "error", daily: [], debug_error: dbg };
  }

  const body = {
    schema_version: "1.0",
    generated_at: new Date().toISOString(),
    timezone: range.timezone,
    range: { from: range.from, to: range.to },
    total_published: stats.total_published,
    daily: stats.daily,
    search_console: gsc,
  };
  return new Response(JSON.stringify(body), { status: 200, headers: HEADERS });
}
