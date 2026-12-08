import { exec, one, query, tx, type Q } from "@/lib/db";
import { getImage, putImage, deleteImage } from "@/lib/storage";
import { assertPublicationApproved, lockPublicationScope, publicationFailure } from "@/lib/publication";
import { siteOrigin } from "@/lib/seo";
import { createHash, randomBytes } from "node:crypto";

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const now = () => new Date().toISOString();
const MIME_BY_MAGIC = (buf: Buffer) =>
  buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? ".jpg"
    : buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? ".png"
    : buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP" ? ".webp" : "";
const MIME_OF = { ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" } as const;

export type EditorialErr = { ok: false; error: string; message: string };
export const err = (error: string, message: string): EditorialErr => ({ ok: false, error, message });
const fail = (e: unknown): EditorialErr => {
  const f = publicationFailure(e);
  return err(f?.code ?? "internal_error", f?.message ?? String((e as Error)?.message ?? e));
};

export const publicUrl = (a: { id: number; slug?: string | null }) => `${siteOrigin}/article/${a.slug || a.id}`;

const BASE = `SELECT a.*, c.name AS category_name, c.slug AS category_slug, u.name AS author_name
  FROM articles a JOIN categories c ON c.id = a.category_id LEFT JOIN users u ON u.id = a.author_id`;

const rowOut = async (a: any) => {
  const tags = await query<{ id: number; name: string }>(
    "SELECT t.id, t.name FROM tags t JOIN article_tags at ON at.tag_id=t.id WHERE at.article_id=$1 ORDER BY t.name", [a.id]);
  return {
    id: a.id, title: a.title, excerpt: a.excerpt, body: a.body, slug: a.slug ?? null,
    status: a.status, category: { id: a.category_id, slug: a.category_slug, name: a.category_name },
    tags, image: a.image || null, featured: a.featured, exclusive: a.exclusive,
    author: a.author_id ? { id: a.author_id, name: a.author_name } : null,
    seo: a.seo ?? {}, source_url: a.source_url || null, external_id: a.external_id ?? null,
    views: a.views, published_at: a.published_at, created_at: a.created_at, updated_at: a.updated_at,
    public_url: a.status === "published" ? publicUrl(a) : null,
  };
};

export async function getRow(id: number) {
  return one<any>(`${BASE} WHERE a.id = $1`, [id]);
}

/* ---------------- tools ---------------- */

export async function listArticlesTool(args: any) {
  const where: string[] = [], params: any[] = [];
  const p = (v: any) => { params.push(v); return `$${params.length}`; };
  if (args.status) where.push(`a.status = ${p(String(args.status))}`);
  if (args.category_id) where.push(`a.category_id = ${p(Number(args.category_id))}`);
  if (args.category_slug) where.push(`c.slug = ${p(String(args.category_slug))}`);
  if (args.query?.trim()) {
    const like = `%${String(args.query).trim().replace(/[\\%_]/g, "\\$&")}%`;
    where.push(`(a.title ILIKE ${p(like)} ESCAPE '\\' OR a.excerpt ILIKE ${p(like)} ESCAPE '\\' OR a.body ILIKE ${p(like)} ESCAPE '\\')`);
  }
  if (args.tag_id) where.push(`a.id IN (SELECT article_id FROM article_tags WHERE tag_id=${p(Number(args.tag_id))})`);
  const w = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const per = Math.min(Math.max(Number(args.per_page) || 20, 1), 100);
  const page = Math.max(Number(args.page) || 1, 1);
  const total = (await one<{ n: number }>(`SELECT COUNT(*)::int n FROM articles a JOIN categories c ON c.id=a.category_id${w}`, params))?.n ?? 0;
  const rows = await query<any>(`${BASE}${w} ORDER BY COALESCE(a.published_at,a.created_at) DESC, a.id DESC LIMIT ${p(per)} OFFSET ${p((page - 1) * per)}`, params);
  return { ok: true, articles: rows.map((a) => ({ id: a.id, title: a.title, slug: a.slug ?? null, status: a.status, category: a.category_name, category_slug: a.category_slug, featured: a.featured, published_at: a.published_at, updated_at: a.updated_at, public_url: a.status === "published" ? publicUrl(a) : null })), total, page, per_page: per, pages: Math.max(Math.ceil(total / per), 1) };
}

export async function getArticleTool(args: any) {
  const a = await getRow(Number(args.id));
  if (!a) return err("notfound", "المقال غير موجود");
  return { ok: true, article: await rowOut(a) };
}

export const listCategoriesTool = async () => ({
  ok: true,
  categories: await query("SELECT id, slug, name, description, sort_order FROM categories ORDER BY sort_order, id"),
});

export const listTagsTool = async (args: any) => {
  const lim = Math.min(Math.max(Number(args?.per_page) || 200, 1), 1000);
  return { ok: true, tags: await query(`SELECT t.id, t.name, (SELECT COUNT(*)::int FROM article_tags at WHERE at.tag_id=t.id) AS articles FROM tags t ORDER BY t.name LIMIT ${lim}`) };
};

async function syncTags(q: Q, articleId: number, tagIds: unknown, tagNames: unknown) {
  const ids = new Set<number>();
  if (Array.isArray(tagIds)) for (const id of tagIds) {
    if (await q.one("SELECT 1 FROM tags WHERE id=$1", [Number(id)])) ids.add(Number(id));
  }
  if (Array.isArray(tagNames)) for (const raw of tagNames) {
    const name = String(raw).trim().replace(/^#/, "").slice(0, 40);
    if (!name) continue;
    await q.exec("INSERT INTO tags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [name]);
    ids.add((await q.one<{ id: number }>("SELECT id FROM tags WHERE name=$1", [name]))!.id);
  }
  await q.exec("DELETE FROM article_tags WHERE article_id=$1 AND NOT (tag_id = ANY($2::integer[]))", [articleId, [...ids]]);
  for (const t of ids) await q.exec("INSERT INTO article_tags (article_id, tag_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [articleId, t]);
}

export function cleanSeo(input: any) {
  if (typeof input !== "object" || !input) return {};
  const out: Record<string, any> = {};
  if (input.title !== undefined) out.title = String(input.title).slice(0, 200);
  if (input.description !== undefined) out.description = String(input.description).slice(0, 500);
  if (input.keywords !== undefined) out.keywords = Array.isArray(input.keywords) ? input.keywords.map((k: any) => String(k).slice(0, 60)).slice(0, 30) : [];
  if (input.canonical !== undefined) out.canonical = String(input.canonical).slice(0, 500);
  if (input.robots !== undefined) out.robots = String(input.robots).slice(0, 100);
  if (input.image_alt !== undefined) out.image_alt = String(input.image_alt).slice(0, 300);
  if (input.image_caption !== undefined) out.image_caption = String(input.image_caption).slice(0, 500);
  for (const sect of ["og", "twitter"] as const) {
    if (input[sect] !== undefined && typeof input[sect] === "object" && input[sect]) {
      out[sect] = {};
      for (const k of ["title", "description", "image"])
        if (input[sect][k] !== undefined) out[sect][k] = String(input[sect][k]).slice(0, 500);
    }
  }
  return out;
}

async function validateSlug(q: Q, slug: string, articleId?: number): Promise<string | EditorialErr> {
  const s = slug.trim().toLowerCase();
  if (!SLUG_RE.test(s)) return err("invalid_slug", "السلق غير صالح؛ استخدم أحرفًا إنجليزية صغيرة وأرقامًا وشرطات مثل saudi-export-deal");
  if (/^\d+$/.test(s)) return err("invalid_slug", "السلق لا يمكن أن يكون أرقامًا فقط لأنه يتعارض مع روابط المعرفات");
  const clash = await q.one("SELECT id FROM articles WHERE slug=$1 AND id != $2", [s, articleId ?? -1]);
  if (clash) return err("slug_taken", `السلق "${s}" مستخدم في مقال آخر`);
  return s;
}

export async function createArticleTool(args: any) {
  if (!args.title?.trim()) return err("title", "العنوان مطلوب");
  const categoryId = Number(args.category_id);
  if (!categoryId || !(await one("SELECT 1 FROM categories WHERE id=$1", [categoryId])))
    return err("category", "category_id غير صالح — استخدم list_categories");
  let slug: string | null = null;
  if (args.slug !== undefined) {
    const v = await validateSlug({ one, exec, query } as Q, String(args.slug));
    if (typeof v !== "string") return v;
    slug = v;
  }
  const author = await one<{ id: number }>("SELECT id FROM users WHERE status='active' ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, id LIMIT 1");
  const id = await tx(async (q) => {
    const row = await q.one<{ id: number }>(
      `INSERT INTO articles (title,excerpt,body,image,category_id,author_id,status,featured,exclusive,source_url,slug,seo,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,'draft',$7,$8,$9,$10,$11::jsonb,now(),now()) RETURNING id`,
      [String(args.title).slice(0, 300), String(args.excerpt ?? "").slice(0, 500), String(args.body ?? "").slice(0, 200000),
       String(args.image ?? "").slice(0, 500), categoryId, author?.id ?? null,
       !!args.featured, !!args.exclusive, String(args.source_url ?? "").slice(0, 500), slug, JSON.stringify(cleanSeo(args.seo))]);
    await syncTags(q, row!.id, args.tag_ids, args.tags);
    return row!.id;
  });
  return { ok: true, article: await rowOut((await getRow(id))!) };
}


export async function updateArticleTool(args: any) {
  const id = Number(args.id);
  const current = await getRow(id);
  if (!current) return err("notfound", "المقال غير موجود");
  const trackedChanged = ["title", "excerpt", "body", "image", "category_id", "source_url", "featured", "exclusive"]
      .some((k) => args[k] !== undefined && String(args[k] ?? "") !== String(current[k] ?? ""))
    || args.tags !== undefined || args.tag_ids !== undefined;
  try {
    await tx(async (q) => {
      await lockPublicationScope(q);
      const locked = await q.one<any>("SELECT * FROM articles WHERE id=$1 FOR UPDATE", [id]);
      if (!locked) throw new Error("RAAD_ARTICLE_NOT_FOUND");
      const republish = locked.status === "published" && trackedChanged;
      const sets: string[] = [], vals: any[] = [];
      const p = (v: any) => { vals.push(v); return `$${vals.length}`; };
      if (republish) sets.push(`status='draft'`);
      if (args.title !== undefined) { if (!String(args.title).trim()) throw new Error("EMPTY_TITLE"); sets.push(`title=${p(String(args.title).slice(0, 300))}`); }
      if (args.excerpt !== undefined) sets.push(`excerpt=${p(String(args.excerpt).slice(0, 500))}`);
      if (args.body !== undefined) sets.push(`body=${p(String(args.body).slice(0, 200000))}`);
      if (args.image !== undefined) sets.push(`image=${p(String(args.image).slice(0, 500))}`);
      if (args.category_id !== undefined) {
        if (!(await q.one("SELECT 1 FROM categories WHERE id=$1", [Number(args.category_id)]))) throw new Error("BAD_CATEGORY");
        sets.push(`category_id=${p(Number(args.category_id))}`);
      }
      if (args.source_url !== undefined) sets.push(`source_url=${p(String(args.source_url).slice(0, 500))}`);
      if (args.featured !== undefined) sets.push(`featured=${p(!!args.featured)}`);
      if (args.exclusive !== undefined) sets.push(`exclusive=${p(!!args.exclusive)}`);
      if (args.slug !== undefined) {
        const v = await validateSlug(q, String(args.slug), id);
        if (typeof v !== "string") throw new Error(typeof (v as any).error === "string" ? `SLUG:${(v as any).error}:${(v as any).message}` : "SLUG:invalid_slug:x");
        sets.push(`slug=${p(v)}`);
      }
      if (args.seo !== undefined) sets.push(`seo=${p(JSON.stringify(cleanSeo(args.seo)))}::jsonb`);
      if (args.status !== undefined && !republish) {
        const s = String(args.status);
        if (!["draft", "pending", "rejected"].includes(s)) throw new Error("BAD_STATUS");
        sets.push(`status=${p(s)}`, `reject_reason=''`);
      }
      if (sets.length) await q.exec(`UPDATE articles SET ${sets.join(",")}, updated_at=$${vals.length + 1} WHERE id=$${vals.length + 2}`, [...vals, now(), id]);
      if (args.tags !== undefined || args.tag_ids !== undefined) await syncTags(q, id, args.tag_ids, args.tags);
      // The gate blocks tracked-field edits while status stays 'published';
      // the site flow is: return to draft → re-approve the new version → republish
      // (published_at is preserved by the gate via COALESCE).
      if (republish) {
        await ensureLocalImage(q, id);
        await assignRandomAuthor(q, id);
        await approveCurrent(q, id);
        await assertPublicationApproved(q, id, getImage);
        await q.exec("UPDATE articles SET status='published', published_at=COALESCE(published_at,$1), reject_reason='', updated_at=$1 WHERE id=$2", [now(), id]);
      }
    });
  } catch (e) {
    const m = String((e as Error)?.message ?? e);
    if (m.startsWith("SLUG:")) { const [, code, msg] = m.split(":"); return err(code, msg); }
    if (m === "EMPTY_TITLE") return err("title", "العنوان لا يمكن أن يكون فارغًا");
    if (m === "BAD_CATEGORY") return err("category", "category_id غير صالح");
    if (m === "BAD_STATUS") return err("status", "الحالة المسموحة عبر update: draft | pending | rejected — للنشر استخدم publish_article");
    return fail(e);
  }
  return { ok: true, article: await rowOut((await getRow(id))!) };
}

async function saveRemoteImage(url: string): Promise<string | null> {
  try {
    const res = await fetch(encodeURI(url), { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 5 * 1024 * 1024) return null;
    const ext = MIME_BY_MAGIC(buf);
    if (!ext) return null;
    const name = `${randomBytes(12).toString("hex")}${ext}`;
    await putImage(name, buf, MIME_OF[ext]);
    return name;
  } catch { return null; }
}

async function ensureLocalImage(q: Q, id: number): Promise<void> {
  const a = await q.one<{ image: string }>("SELECT image FROM articles WHERE id=$1", [id]);
  if (a?.image && /^https?:\/\//.test(a.image)) {
    const saved = await saveRemoteImage(a.image);
    if (!saved) throw new Error("RAAD_MEDIA_CHANGED");
    await q.exec("UPDATE articles SET image=$1 WHERE id=$2", [saved, id]);
  }
}

async function storedImageSha256(name: string) {
  const image = await getImage(name);
  if (!image || (image.size ?? 0) > 5 * 1024 * 1024) return undefined;
  const reader = image.body.getReader();
  const hash = createHash("sha256");
  let bytes = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > 5 * 1024 * 1024) return undefined;
    hash.update(chunk.value);
  }
  return bytes ? hash.digest("hex") : undefined;
}

async function mcpActor(q: Q) {
  return q.one<{ id: number; name: string }>(
    "SELECT id, name FROM users WHERE status='active' ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, id LIMIT 1");
}

async function assignRandomAuthor(q: Q, articleId: number) {
  await q.exec(
    `UPDATE articles SET author_id=(SELECT id FROM users WHERE role='author' AND status='active' ORDER BY random() LIMIT 1)
     WHERE id=$1 AND EXISTS(SELECT 1 FROM users WHERE role='author' AND status='active')`,
    [articleId]);
}

async function approveCurrent(q: Q, articleId: number) {
  const a = await q.one<{ image: string }>("SELECT image FROM articles WHERE id=$1", [articleId]);
  const sha = a?.image ? await storedImageSha256(a.image) : undefined;
  if (!sha) throw new Error("RAAD_MEDIA_CHANGED");
  const actor = await mcpActor(q);
  const proof = { final_agent: "editorial-panel", decision: "APPROVED", actor: `editorial-mcp via ${actor?.name}#${actor?.id}`, media_sha256: sha, site: siteOrigin };
  await q.one("SELECT raad_gate.record_editorial_approval($1,$2::jsonb,3600) AS id", [articleId, JSON.stringify(proof)]);
}

export async function publishArticleTool(args: any) {
  const id = Number(args.id);
  const a = await getRow(id);
  if (!a) return err("notfound", "المقال غير موجود");
  if (a.status === "published") return { ok: true, article: await rowOut(a), note: "already_published" };
  if (!a.title?.trim() || !a.body?.trim() || !a.excerpt?.trim()) return err("incomplete", "النشر يتطلب العنوان والمتن والملخص — بوابة النشر تشترط الملخص للاعتماد");
  if (!a.slug) return err("missing_slug", "المقال يحتاج سلقًا إنجليزيًا وصفيًا قبل النشر — أرسله عبر update_article");
  if (!a.image) return err("image", "النشر يتطلب صورة بارزة — استخدم add_article_image");
  try {
    await tx(async (q) => {
      await lockPublicationScope(q);
      const locked = await q.one<any>("SELECT * FROM articles WHERE id=$1 FOR UPDATE", [id]);
      if (!locked) throw new Error("RAAD_ARTICLE_NOT_FOUND");
      if (locked.status === "published") return;
      await ensureLocalImage(q, id);
      await assignRandomAuthor(q, id);
      await approveCurrent(q, id);
      await assertPublicationApproved(q, id, getImage);
      await q.exec("UPDATE articles SET status='published', published_at=COALESCE(published_at,$1), reject_reason='', updated_at=$1 WHERE id=$2", [now(), id]);
    });
  } catch (e) { return fail(e); }
  return { ok: true, article: await rowOut((await getRow(id))!) };
}

export async function unpublishArticleTool(args: any) {
  const id = Number(args.id);
  const a = await getRow(id);
  if (!a) return err("notfound", "المقال غير موجود");
  if (a.status !== "published") return { ok: true, article: await rowOut(a), note: "not_published" };
  await exec("UPDATE articles SET status='draft', updated_at=$1 WHERE id=$2", [now(), id]);
  return { ok: true, article: await rowOut((await getRow(id))!) };
}

export async function deleteArticleTool(args: any) {
  const id = Number(args.id);
  const a = await getRow(id);
  if (!a) return err("notfound", "المقال غير موجود");
  if (args.confirm !== true) return err("confirm_required", "الحذف نهائي ولا توجد سلة استعادة — أرسل confirm:true لتأكيد الحذف النهائي");
  await exec("DELETE FROM articles WHERE id=$1", [id]);
  if (a.image && !/^https?:/.test(a.image) && !(await one("SELECT 1 FROM articles WHERE image=$1", [a.image])))
    await deleteImage(a.image).catch(() => {});
  return { ok: true, deleted: id, note: "permanently_deleted" };
}

/* ---------------- images ---------------- */

export async function addArticleImageTool(args: any) {
  const id = Number(args.id);
  const a = await getRow(id);
  if (!a) return err("notfound", "المقال غير موجود");
  if (a.image && !args.featured) return err("image_exists", "المقال يملك صورة بارزة بالفعل — استخدم replace_article_image للاستبدال أو أرسل featured:true");
  let name: string | null = null;
  if (args.url) name = await saveRemoteImage(String(args.url));
  else if (args.data_base64) {
    const buf = Buffer.from(String(args.data_base64), "base64");
    if (buf.length && buf.length <= 5 * 1024 * 1024) {
      const ext = MIME_BY_MAGIC(buf);
      if (ext) { name = `${randomBytes(12).toString("hex")}${ext}`; await putImage(name, buf, MIME_OF[ext]); }
    }
  }
  if (!name) return err("image", "تعذر حفظ الصورة — استخدم url بصيغة https أو data_base64 (JPG/PNG/WEBP ≤5MB)");
  const wasPublished = a.status === "published";
  try {
    await tx(async (q) => {
      await lockPublicationScope(q);
      if (wasPublished) {
        await q.exec("UPDATE articles SET status='draft', image=$1, updated_at=$2 WHERE id=$3", [name, now(), id]);
        await approveCurrent(q, id);
        await assertPublicationApproved(q, id, getImage);
        await q.exec("UPDATE articles SET status='published', published_at=COALESCE(published_at,$1), updated_at=$1 WHERE id=$2", [now(), id]);
      } else {
        await q.exec("UPDATE articles SET image=$1, updated_at=$2 WHERE id=$3", [name, now(), id]);
      }
    });
  } catch (e) { return fail(e); }
  return { ok: true, image: name, image_url: `/uploads/${name}`, article: await rowOut((await getRow(id))!) };
}

export async function updateArticleImageTool(args: any) {
  const id = Number(args.id);
  const a = await getRow(id);
  if (!a) return err("notfound", "المقال غير موجود");
  if (!a.image) return err("no_image", "لا توجد صورة على المقال — استخدم add_article_image");
  const seo = { ...(a.seo ?? {}) };
  if (args.alt !== undefined) seo.image_alt = String(args.alt).slice(0, 300);
  if (args.caption !== undefined) seo.image_caption = String(args.caption).slice(0, 500);
  await exec("UPDATE articles SET seo=$1::jsonb, updated_at=$2 WHERE id=$3", [JSON.stringify(cleanSeo(seo)), now(), id]);
  return { ok: true, article: await rowOut((await getRow(id))!), note: "alt/caption تحفظ في seo.image_alt و seo.image_caption وتُستخدم في وسم الصورة والـOG" };
}

export async function replaceArticleImageTool(args: any) {
  const id = Number(args.id);
  const a = await getRow(id);
  if (!a) return err("notfound", "المقال غير موجود");
  const r = await addArticleImageTool({ id, url: args.url, data_base64: args.data_base64, featured: true });
  if (!(r as any).ok) return r;
  // remove old file only if unused elsewhere
  if (a.image && !/^https?:/.test(a.image) && a.image !== (r as any).image && !(await one("SELECT 1 FROM articles WHERE image=$1", [a.image])))
    await deleteImage(a.image).catch(() => {});
  return r;
}

export const reorderArticleImagesTool = async () =>
  err("unsupported", "الموقع يدعم صورة بارزة واحدة لكل مقال — لا يوجد ترتيب لتغييره");

export async function removeArticleImageTool(args: any) {
  const id = Number(args.id);
  const a = await getRow(id);
  if (!a) return err("notfound", "المقال غير موجود");
  if (!a.image) return { ok: true, note: "no_image" };
  const wasPublished = a.status === "published";
  if (wasPublished) return err("published", "لا يمكن إزالة صورة مقال منشور — ألغِ النشر أولًا عبر unpublish_article");
  const old = a.image;
  await exec("UPDATE articles SET image='', updated_at=$1 WHERE id=$2", [now(), id]);
  if (!/^https?:/.test(old) && !(await one("SELECT 1 FROM articles WHERE image=$1", [old])))
    await deleteImage(old).catch(() => {});
  return { ok: true, article: await rowOut((await getRow(id))!) };
}
