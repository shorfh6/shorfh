import { exec, one, query } from "@/lib/db";
import { dateInTz } from "@/lib/public-stats";

export const GSC_TIMEZONE = "America/Los_Angeles"; // Search Console reports in Pacific Time.

export type GscSettings = {
  public_enabled: boolean;
  property: string;
  search_type: string;
  include_queries: boolean;
  include_pages: boolean;
  include_countries: boolean;
  include_devices: boolean;
};

export async function getGscSettings(): Promise<GscSettings> {
  const row = await one<{ value: Partial<GscSettings> }>("SELECT value FROM stat_settings WHERE key = 'gsc'");
  return {
    public_enabled: row?.value?.public_enabled === true,
    property: row?.value?.property || "",
    search_type: row?.value?.search_type || "web",
    include_queries: row?.value?.include_queries === true,
    include_pages: row?.value?.include_pages === true,
    include_countries: row?.value?.include_countries === true,
    include_devices: row?.value?.include_devices === true,
  };
}

type GscOAuth = { client_id: string; client_secret: string; refresh_token: string };

async function getGscOAuth(): Promise<GscOAuth> {
  const row = await one<{ value: Partial<GscOAuth> }>("SELECT value FROM stat_settings WHERE key = 'gsc_oauth'");
  return {
    client_id: row?.value?.client_id || process.env.GOOGLE_CLIENT_ID || "",
    client_secret: row?.value?.client_secret || process.env.GOOGLE_CLIENT_SECRET || "",
    refresh_token: row?.value?.refresh_token || process.env.GOOGLE_REFRESH_TOKEN || "",
  };
}

export async function getGscSection(range: { from: string; to: string }) {
  const settings = await getGscSettings();
  if (!settings.public_enabled) return { status: "disabled", daily: [] };

  const oauth = await getGscOAuth();
  const state = await one<{
    property: string; source_origin: string; status: string;
    last_success_at: string | null; last_complete_date: string | null; error: string;
  }>("SELECT property, source_origin, status, last_success_at, last_complete_date, error FROM gsc_state WHERE id = true");

  const configured = !!(
    (oauth.client_id && oauth.client_secret && oauth.refresh_token && settings.property) ||
    state?.source_origin === "manual_export" ||
    state?.source_origin === "siteops_mirror"
  );
  if (!configured || !state) {
    return { status: "not_configured", daily: [] };
  }

  const rows = await query<{
    date: string; clicks: number; impressions: number; ctr: number; position: number; is_final: boolean;
  }>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, clicks, impressions, ctr, position, is_final
       FROM gsc_daily
      WHERE search_type = $1 AND date BETWEEN $2 AND $3
      ORDER BY date`,
    [settings.search_type, range.from, range.to],
  );

  const stale = state.status === "stale" || (state.last_success_at &&
    Date.now() - Date.parse(state.last_success_at) > 48 * 3600 * 1000);

  return {
    status: state.status === "error" ? "error" : stale ? "stale" : "available",
    property: state.property || settings.property,
    search_type: settings.search_type,
    aggregation_type: "byProperty",
    timezone: GSC_TIMEZONE,
    source_origin: state.source_origin,
    generated_at: new Date().toISOString(),
    last_success_at: state.last_success_at,
    last_complete_date: state.last_complete_date,
    ...(state.status === "error" && state.error ? { error: state.error.slice(0, 200) } : {}),
    daily: rows.map((r) => ({
      date: r.date,
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.ctr, // decimal 0..1
      position: r.position,
      is_final: r.is_final,
    })),
  };
}

async function refreshAccessToken(oauth: GscOAuth): Promise<string> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: oauth.client_id,
      client_secret: oauth.client_secret,
      refresh_token: oauth.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const data = (await res.json()) as { access_token?: string; error_description?: string };
  if (!res.ok || !data.access_token) throw new Error(`oauth_refresh_failed: ${data.error_description || res.status}`);
  return data.access_token;
}

// Fetches Search Analytics (web, byProperty aggregation) for the last `days`
// and upserts them into gsc_daily. Called from the admin "sync now" action
// and from scripts/gsc-sync.mjs — never from the public JSON route.
export async function syncGsc(days = 30): Promise<{ ok: boolean; error?: string; rows?: number }> {
  const settings = await getGscSettings();
  const oauth = await getGscOAuth();
  if (!oauth.client_id || !oauth.client_secret || !oauth.refresh_token || !settings.property) {
    await exec("UPDATE gsc_state SET status='not_configured', last_sync_at=now(), error='missing_oauth_or_property' WHERE id=true");
    return { ok: false, error: "missing_oauth_or_property" };
  }

  await exec("UPDATE gsc_state SET last_sync_at=now(), property=$1 WHERE id=true", [settings.property]);
  try {
    const token = await refreshAccessToken(oauth);
    const todayPT = dateInTz(new Date(), GSC_TIMEZONE);
    const startDate = new Date(Date.parse(todayPT + "T00:00:00Z") - (days - 1) * 86400000).toISOString().slice(0, 10);
    const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(settings.property)}/searchAnalytics/query`;
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        startDate,
        endDate: todayPT,
        dimensions: ["date"],
        type: settings.search_type,
        aggregationType: "byProperty",
        rowLimit: 25000,
      }),
    });
    const data = (await res.json()) as {
      rows?: { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[];
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(`gsc_api_${res.status}: ${data.error?.message || "unknown"}`);

    // GSC data typically finalizes ~3 days behind; earlier days are marked final,
    // the freshest ones stay preliminary rather than pretending completeness.
    const finalCutoff = new Date(Date.parse(todayPT + "T00:00:00Z") - 3 * 86400000).toISOString().slice(0, 10);
    let lastComplete: string | null = null;
    for (const r of data.rows ?? []) {
      const date = r.keys[0];
      const isFinal = date <= finalCutoff;
      if (isFinal && (!lastComplete || date > lastComplete)) lastComplete = date;
      await exec(
        `INSERT INTO gsc_daily (date, search_type, clicks, impressions, ctr, position, is_final, fetched_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,now())
         ON CONFLICT (date, search_type) DO UPDATE SET
           clicks=EXCLUDED.clicks, impressions=EXCLUDED.impressions, ctr=EXCLUDED.ctr,
           position=EXCLUDED.position, is_final=EXCLUDED.is_final, fetched_at=now()`,
        [date, settings.search_type, r.clicks, r.impressions, r.ctr, r.position, isFinal],
      );
    }
    await exec(
      "UPDATE gsc_state SET status='available', last_success_at=now(), last_complete_date=COALESCE($1,last_complete_date), error='' WHERE id=true",
      [lastComplete],
    );
    return { ok: true, rows: data.rows?.length ?? 0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await exec("UPDATE gsc_state SET status='error', error=$1 WHERE id=true", [msg.slice(0, 400)]);
    return { ok: false, error: msg };
  }
}
