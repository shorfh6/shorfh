import { one, query } from "@/lib/db";

export type DailyRow = { date: string; published: number; content_type: string };

export type StatsRange = {
  from: string; // YYYY-MM-DD inclusive
  to: string; // YYYY-MM-DD inclusive
  timezone: string; // IANA, e.g. Asia/Riyadh
  contentTypes?: string[]; // category slugs; undefined = all
};

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_RANGE_DAYS = 31;
export const DEFAULT_TZ = "Asia/Riyadh";

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function dateInTz(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}

export function enumerateDays(from: string, to: string): string[] {
  const days: string[] = [];
  for (let t = Date.parse(from + "T00:00:00Z"); t <= Date.parse(to + "T00:00:00Z"); t += 86400000) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
}

export type ParsedRange = { range: StatsRange } | { error: string };

export function parseStatsParams(searchParams: URLSearchParams): ParsedRange {
  const from = searchParams.get("from");
  const to = searchParams.get("to");
  const timezone = searchParams.get("timezone") || DEFAULT_TZ;
  if (!isValidTimezone(timezone)) return { error: "invalid_timezone" };
  if (!from !== !to) return { error: "from_and_to_required_together" };

  let f: string, t: string;
  if (!from && !to) {
    const today = dateInTz(new Date(), timezone);
    const start = new Date(Date.parse(today + "T00:00:00Z") - 6 * 86400000);
    f = start.toISOString().slice(0, 10);
    t = today;
  } else {
    if (!DAY_RE.test(from!) || !DAY_RE.test(to!)) return { error: "invalid_date_format" };
    if (Number.isNaN(Date.parse(from! + "T00:00:00Z")) || Number.isNaN(Date.parse(to! + "T00:00:00Z"))) {
      return { error: "invalid_date_format" };
    }
    if (from! > to!) return { error: "from_after_to" };
    if (dayDiff(from!, to!) >= MAX_RANGE_DAYS) return { error: "range_exceeds_31_days" };
    f = from!;
    t = to!;
  }

  const contentTypes = (searchParams.get("content_types") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 50);
  for (const c of contentTypes) {
    if (!/^[a-z0-9_-]{1,64}$/i.test(c)) return { error: "invalid_content_type" };
  }

  return { range: { from: f, to: t, timezone, contentTypes: contentTypes.length ? contentTypes : undefined } };
}

// Article counts aggregated in the database. Only articles that are actually
// public (status='published' AND published_at <= now()), bucketed by the real
// published_at date expressed in the requested timezone — never updated_at.
export async function getPublicationStats(range: StatsRange) {
  const params: (string | string[])[] = [range.timezone, range.from, range.to];
  let typeFilter = "";
  if (range.contentTypes?.length) {
    params.push(range.contentTypes);
    typeFilter = "AND c.slug = ANY($4)";
  }
  // Local-day boundaries converted to instants: "(day 00:00 in tz)" and "(to+1 00:00 in tz)".
  const rows = await query<{ date: string; content_type: string; published: number }>(
    `SELECT to_char(a.published_at AT TIME ZONE $1, 'YYYY-MM-DD') AS date,
            c.slug AS content_type,
            count(*)::int AS published
       FROM articles a
       JOIN categories c ON c.id = a.category_id
      WHERE a.status = 'published' AND a.published_at <= now()
        AND a.published_at >= (($2 || ' 00:00:00')::timestamp AT TIME ZONE $1)
        AND a.published_at <  (($3::date + 1)::text || ' 00:00:00')::timestamp AT TIME ZONE $1
        ${typeFilter}
      GROUP BY 1, 2`,
    params,
  );

  const byDayType = new Map<string, number>();
  const typesPresent = new Set<string>();
  for (const r of rows) {
    byDayType.set(`${r.date}|${r.content_type}`, r.published);
    typesPresent.add(r.content_type);
  }
  const types = range.contentTypes?.length ? range.contentTypes : [...typesPresent].sort();

  const daily: DailyRow[] = [];
  for (const day of enumerateDays(range.from, range.to)) {
    if (types.length === 0) {
      daily.push({ date: day, published: 0, content_type: "article" });
    } else {
      for (const ct of types) {
        daily.push({ date: day, published: byDayType.get(`${day}|${ct}`) ?? 0, content_type: ct });
      }
    }
  }

  const total = rows.reduce((s, r) => s + r.published, 0);
  return { total_published: total, daily };
}

export async function isPublicStatsEnabled(): Promise<boolean> {
  const row = await one<{ value: { enabled?: boolean } }>(
    "SELECT value FROM stat_settings WHERE key = 'public_stats'",
  );
  return row?.value?.enabled !== false;
}
