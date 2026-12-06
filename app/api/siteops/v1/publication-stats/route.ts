import { getPublicationStats, isPublicStatsEnabled, parseStatsParams } from "@/lib/public-stats";

export const dynamic = "force-dynamic";

// Legacy SiteOps consumer path — same Publication Statistics service as
// /publication-stats.json, without the optional Google section.
export async function GET(request: Request) {
  const parsed = parseStatsParams(new URL(request.url).searchParams);
  if ("error" in parsed) {
    return new Response(JSON.stringify({ error: parsed.error }), {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  if (!(await isPublicStatsEnabled())) {
    return new Response(JSON.stringify({ error: "public_stats_disabled" }), {
      status: 404,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  try {
    const stats = await getPublicationStats(parsed.range);
    return Response.json({
      schema_version: "1.0",
      generated_at: new Date().toISOString(),
      timezone: parsed.range.timezone,
      total_published: stats.total_published,
      daily: stats.daily,
    });
  } catch {
    return new Response(JSON.stringify({ error: "publication_stats_unavailable" }), { status: 503 });
  }
}
