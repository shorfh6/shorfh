import { requireUser } from "@/lib/auth";
import { one } from "@/lib/db";
import { getGscSettings } from "@/lib/gsc";
import { getSocialLinks } from "@/lib/queries";
import { saveGscOAuth, saveGscSettings, savePublicStatsSettings, saveSocialLinks, syncGscNow } from "../../actions";
import Notice from "@/components/admin/Notice";

type Props = { searchParams: Promise<{ m?: string; e?: string }> };

export const metadata = { title: "إعدادات الموقع" };

export default async function SettingsPage({ searchParams }: Props) {
  await requireUser(["admin"]);
  const sp = await searchParams;
  const links = await getSocialLinks();
  const gsc = await getGscSettings();
  const pubStats = (await one<{ value: { enabled?: boolean } }>("SELECT value FROM stat_settings WHERE key = 'public_stats'"))?.value;
  const oauthSet = !!(await one<{ value: { refresh_token?: string } }>("SELECT value FROM stat_settings WHERE key = 'gsc_oauth'"))?.value?.refresh_token;
  const gscState = await one<{ status: string; last_success_at: string | null; last_complete_date: string | null; property: string; error: string }>(
    "SELECT status, last_success_at, last_complete_date, property, error FROM gsc_state WHERE id = true",
  );

  return (
    <>
      <h1 className="page-h">إعدادات الموقع</h1>
      <Notice m={sp.m} e={sp.e} />

      <section className="card-a">
        <div className="card-h">
          <h2>حسابات التواصل الاجتماعي</h2>
        </div>
        <p className="muted">تظهر الأيقونات في أسفل الموقع. اترك الرابط فارغاً أو ألغِ التفعيل لإخفاء المنصة.</p>
        <form action={saveSocialLinks} className="rows">
          {links.map((l) => (
            <div className="social-row" key={l.key}>
              <svg viewBox="0 0 24 24" width={20} height={20} fill="currentColor" aria-hidden="true">
                <path d={l.path} />
              </svg>
              <strong>{l.label}</strong>
              <input name={`url_${l.key}`} defaultValue={l.url} placeholder="https://..." dir="ltr" maxLength={300} />
              <label className="switch">
                <input type="checkbox" name={`visible_${l.key}`} defaultChecked={l.visible} /> إظهار
              </label>
            </div>
          ))}
          <button className="btn-primary">حفظ</button>
        </form>
      </section>

      <section className="card-a">
        <div className="card-h">
          <h2>إحصائيات النشر العامة</h2>
        </div>
        <p className="muted">
          ملف <code dir="ltr">/publication-stats.json</code> العام. عند التعطيل يعود 404 ولا يعرض أي بيانات.
        </p>
        <form action={savePublicStatsSettings} className="rows">
          <label className="switch">
            <input type="checkbox" name="pub_enabled" defaultChecked={pubStats?.enabled !== false} /> تفعيل ملف الإحصائيات للعامة
          </label>
          <button className="btn-primary">حفظ</button>
        </form>
      </section>

      <section className="card-a">
        <div className="card-h">
          <h2>Google Search Console — إحصائيات البحث</h2>
        </div>
        <p className="muted">
          قسم اختياري داخل <code dir="ltr">/publication-stats.json</code>. البيانات تُزامَن في الخلفية وتُخزَّن محلياً —
          لا يستدعي الملف العام Google عند كل زيارة. معطّل للعامة افتراضياً.
        </p>
        <p className="muted" dir="ltr" style={{ textAlign: "right" }}>
          status: {gscState?.status || "not_configured"}
          {gscState?.last_success_at ? ` · last sync: ${gscState.last_success_at}` : ""}
          {gscState?.last_complete_date ? ` · last complete: ${String(gscState.last_complete_date).slice(0, 10)}` : ""}
          {gscState?.error ? ` · error: ${gscState.error}` : ""}
        </p>
        <form action={saveGscSettings} className="rows">
          <label className="switch">
            <input type="checkbox" name="gsc_enabled" defaultChecked={gsc.public_enabled} /> نشر إحصائيات البحث للعامة
          </label>
          <label>
            Property
            <input name="property" defaultValue={gsc.property} placeholder="sc-domain:shurfh.com" dir="ltr" maxLength={200} />
          </label>
          <label>
            نوع البحث
            <select name="search_type" defaultValue={gsc.search_type} dir="ltr">
              <option value="web">web</option>
              <option value="image">image</option>
              <option value="video">video</option>
              <option value="news">news</option>
              <option value="discover">discover</option>
            </select>
          </label>
          <div className="social-row">
            <label className="switch"><input type="checkbox" name="include_queries" defaultChecked={gsc.include_queries} /> استعلامات البحث</label>
            <label className="switch"><input type="checkbox" name="include_pages" defaultChecked={gsc.include_pages} /> أعلى الصفحات</label>
            <label className="switch"><input type="checkbox" name="include_countries" defaultChecked={gsc.include_countries} /> الدول</label>
            <label className="switch"><input type="checkbox" name="include_devices" defaultChecked={gsc.include_devices} /> الأجهزة</label>
          </div>
          <button className="btn-primary">حفظ</button>
        </form>

        <form action={saveGscOAuth} className="rows" style={{ marginTop: 16 }}>
          <p className="muted">
            بيانات اعتماد OAuth للقراءة فقط — تُحفظ في الخادم ولا تظهر في الملف العام أبداً.
            الحقول الفارغة تحتفظ بالقيمة الحالية{oauthSet ? " (مُهيأة حالياً)" : ""}.
          </p>
          <input name="client_id" placeholder="Google OAuth Client ID" dir="ltr" maxLength={300} autoComplete="off" />
          <input name="client_secret" type="password" placeholder="Client Secret" dir="ltr" maxLength={300} autoComplete="off" />
          <input name="refresh_token" type="password" placeholder="Refresh Token (webmasters.readonly)" dir="ltr" maxLength={500} autoComplete="off" />
          <button className="btn-primary">حفظ بيانات الاعتماد</button>
        </form>

        <form action={syncGscNow} style={{ marginTop: 12 }}>
          <button className="btn-primary" type="submit">مزامنة الآن</button>
        </form>
      </section>
    </>
  );
}
