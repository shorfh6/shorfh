// Imports a Google Search Console CSV export (Performance report, by date)
// into gsc_daily/gsc_state — an authorized manual export path when OAuth
// isn't available. Usage: node scripts/gsc-import-csv.mjs <file.csv>
import { readFileSync } from "node:fs";
import pg from "pg";
import { pgConnectionOptions } from "./pg-options.mjs";

try {
  process.loadEnvFile(".env.local");
} catch {}

const file = process.argv[2];
if (!file || !process.env.DATABASE_URL) {
  console.error("usage: node scripts/gsc-import-csv.mjs <gsc-export.csv>");
  process.exit(1);
}

const GSC_TZ = "America/Los_Angeles";
const csv = readFileSync(file, "utf8").replace(/^﻿/, "");
const lines = csv.split(/\r?\n/).filter((l) => l.trim());
const header = lines[0].toLowerCase().split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
const ci = (names) => header.findIndex((h) => names.includes(h));

const cols = {
  date: ci(["date", "تاريخ"]),
  clicks: ci(["clicks", "النقرات"]),
  impressions: ci(["impressions", "مرات الظهور"]),
  ctr: ci(["ctr", "نسبة النقر إلى الظهور"]),
  position: ci(["position", "الموضع", "average position", "متوسط الموضع"]),
};
if (cols.date < 0 || cols.clicks < 0 || cols.impressions < 0) {
  console.error("unrecognized CSV header:", lines[0]);
  process.exit(1);
}

const parseNum = (v) => {
  v = String(v || "").trim().replace(/^"|"$/g, "");
  if (v.endsWith("%")) return parseFloat(v) / 100;
  return parseFloat(v.replace(/,/g, "")) || 0;
};

const rows = [];
for (const line of lines.slice(1)) {
  const cells = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
  let date = cells[cols.date];
  const m = date.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/);
  if (m) date = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
  rows.push({
    date,
    clicks: parseNum(cells[cols.clicks]),
    impressions: parseNum(cells[cols.impressions]),
    ctr: cols.ctr >= 0 ? parseNum(cells[cols.ctr]) : 0,
    position: cols.position >= 0 ? parseNum(cells[cols.position]) : 0,
  });
}
if (!rows.length) {
  console.error("no data rows parsed");
  process.exit(1);
}

const client = new pg.Client(pgConnectionOptions());
await client.connect();
const settings = (await client.query("SELECT value FROM stat_settings WHERE key='gsc'")).rows[0]?.value ?? {};
const searchType = settings.search_type || "web";
const todayPT = new Intl.DateTimeFormat("en-CA", { timeZone: GSC_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const finalCutoff = new Date(Date.parse(todayPT + "T00:00:00Z") - 3 * 86400000).toISOString().slice(0, 10);
let lastComplete = null;
for (const r of rows) {
  const isFinal = r.date <= finalCutoff;
  if (isFinal && (!lastComplete || r.date > lastComplete)) lastComplete = r.date;
  await client.query(
    `INSERT INTO gsc_daily (date, search_type, clicks, impressions, ctr, position, is_final, fetched_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())
     ON CONFLICT (date, search_type) DO UPDATE SET
       clicks=EXCLUDED.clicks, impressions=EXCLUDED.impressions, ctr=EXCLUDED.ctr,
       position=EXCLUDED.position, is_final=EXCLUDED.is_final, fetched_at=now()`,
    [r.date, searchType, r.clicks, r.impressions, r.ctr, r.position, isFinal],
  );
}
await client.query(
  `UPDATE gsc_state SET status='available', source_origin='manual_export', property=$1,
   last_success_at=now(), last_sync_at=now(), last_complete_date=COALESCE($2,last_complete_date), error='' WHERE id=true`,
  [settings.property || "sc-domain:shurfh.com", lastComplete],
);
console.log(`imported ${rows.length} days, last_complete=${lastComplete}, range ${rows[0].date}..${rows[rows.length - 1].date}`);
await client.end();
