// Syncs Google Search Console daily data into gsc_daily / gsc_state.
// Run manually or via a scheduler (e.g. Windows Task Scheduler, hourly/daily).
// Never called by the public /publication-stats.json route — it reads the stored snapshot.
import pg from "pg";
import { pgConnectionOptions } from "./pg-options.mjs";

try {
  process.loadEnvFile(".env.local");
} catch {}

const GSC_TZ = "America/Los_Angeles";
const days = Math.max(1, Math.min(90, Number(process.argv[2]) || 30));

const dateInTz = (d, tz) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const client = new pg.Client(pgConnectionOptions());
await client.connect();

const get = async (key) =>
  (await client.query("SELECT value FROM stat_settings WHERE key=$1", [key])).rows[0]?.value ?? {};

const settings = await get("gsc");
const oauthRow = await get("gsc_oauth");
const oauth = {
  client_id: oauthRow.client_id || process.env.GOOGLE_CLIENT_ID || "",
  client_secret: oauthRow.client_secret || process.env.GOOGLE_CLIENT_SECRET || "",
  refresh_token: oauthRow.refresh_token || process.env.GOOGLE_REFRESH_TOKEN || "",
};

async function fail(status, error) {
  await client.query("UPDATE gsc_state SET status=$1, last_sync_at=now(), error=$2 WHERE id=true", [status, error]);
  console.error(`sync failed: ${status} ${error}`);
  await client.end();
  process.exit(1);
}

if (!oauth.client_id || !oauth.client_secret || !oauth.refresh_token || !settings.property) {
  await fail("not_configured", "missing_oauth_or_property");
}

await client.query("UPDATE gsc_state SET last_sync_at=now(), property=$1 WHERE id=true", [settings.property]);

try {
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...oauth, grant_type: "refresh_token" }),
  });
  const tokenData = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.access_token) {
    await fail("error", `oauth_refresh_failed: ${tokenData.error_description || tokenRes.status}`);
  }

  const todayPT = dateInTz(new Date(), GSC_TZ);
  const startDate = new Date(Date.parse(todayPT + "T00:00:00Z") - (days - 1) * 86400000).toISOString().slice(0, 10);
  const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(settings.property)}/searchAnalytics/query`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokenData.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      startDate,
      endDate: todayPT,
      dimensions: ["date"],
      type: settings.search_type || "web",
      aggregationType: "byProperty",
      rowLimit: 25000,
    }),
  });
  const data = await res.json();
  if (!res.ok) await fail("error", `gsc_api_${res.status}: ${data.error?.message || "unknown"}`);

  const finalCutoff = new Date(Date.parse(todayPT + "T00:00:00Z") - 3 * 86400000).toISOString().slice(0, 10);
  let lastComplete = null;
  for (const r of data.rows ?? []) {
    const date = r.keys[0];
    const isFinal = date <= finalCutoff;
    if (isFinal && (!lastComplete || date > lastComplete)) lastComplete = date;
    await client.query(
      `INSERT INTO gsc_daily (date, search_type, clicks, impressions, ctr, position, is_final, fetched_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now())
       ON CONFLICT (date, search_type) DO UPDATE SET
         clicks=EXCLUDED.clicks, impressions=EXCLUDED.impressions, ctr=EXCLUDED.ctr,
         position=EXCLUDED.position, is_final=EXCLUDED.is_final, fetched_at=now()`,
      [date, settings.search_type || "web", r.clicks, r.impressions, r.ctr, r.position, isFinal],
    );
  }
  await client.query(
    "UPDATE gsc_state SET status='available', last_success_at=now(), last_complete_date=COALESCE($1,last_complete_date), error='' WHERE id=true",
    [lastComplete],
  );
  console.log(`gsc sync ok: ${data.rows?.length ?? 0} rows, last_complete=${lastComplete}`);
} catch (e) {
  await fail("error", String(e?.message || e).slice(0, 400));
}
await client.end();
