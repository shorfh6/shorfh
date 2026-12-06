"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createHash, randomBytes } from "node:crypto";
import {
  canDeleteArticle,
  canEditArticle,
  canReview,
  createSession,
  destroySession,
  hashPassword,
  requireUser,
  verifyPassword,
  type User,
} from "@/lib/auth";
import { exec, one, tx, type Q } from "@/lib/db";
import { getArticle, logActivity } from "@/lib/queries";
import { PLATFORMS } from "@/lib/social";
import { deleteImage, getImage, putImage } from "@/lib/storage";
import { assertPublicationApproved, lockPublicationScope, publicationFailure } from "@/lib/publication";
import { syncGsc } from "@/lib/gsc";
import { siteOrigin } from "@/lib/seo";
import { announceArticleOnX } from "@/lib/x";

const str = (fd: FormData, k: string, max: number) => String(fd.get(k) ?? "").trim().slice(0, max);
const num = (fd: FormData, k: string) => Number(fd.get(k)) || 0;
const now = () => new Date().toISOString();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/* ---------- auth ---------- */

const g = globalThis as unknown as { __loginAttempts?: Map<string, { startedAt: number; count: number }> };
const DUMMY_HASH = hashPassword("dummy-password-for-timing");
const MAX_LOGINS_PER_MINUTE = 10;

export async function login(_prev: { error?: string } | undefined, fd: FormData): Promise<{ error?: string }> {
  const email = str(fd, "email", 200).toLowerCase();
  const password = String(fd.get("password") ?? "");
  const ip = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
  const timestamp = Date.now();
  const attempts = (g.__loginAttempts ??= new Map());
  if (attempts.size > 1000) {
    for (const [key, entry] of attempts) {
      if (timestamp - entry.startedAt >= 60_000) attempts.delete(key);
    }
  }
  let window = attempts.get(ip);
  if (!window || timestamp - window.startedAt >= 60_000) {
    window = { startedAt: timestamp, count: 0 };
    attempts.set(ip, window);
  }
  if (window.count >= MAX_LOGINS_PER_MINUTE) return { error: "محاولات كثيرة، حاول مرة أخرى بعد دقيقة" };

  const user = await one<{ id: number; password_hash: string; status: string }>(
    "SELECT id, password_hash, status FROM users WHERE email = $1",
    [email],
  );
  const ok = verifyPassword(password, user?.password_hash ?? DUMMY_HASH) && user && user.status === "active";
  if (!ok || !user) {
    window.count++;
    return { error: "البريد الإلكتروني أو كلمة المرور غير صحيحة" };
  }
  await exec("UPDATE users SET last_login = $1 WHERE id = $2", [now(), user.id]);
  await createSession(user.id);
  redirect("/admin");
}

export async function logout() {
  await destroySession();
  redirect("/admin/login");
}

/* ---------- articles ---------- */

export type ArticleFormState = { error?: string; values?: Record<string, string>; tagIds?: number[] } | undefined;

const MIME_BY_EXT: Record<string, string> = { ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };

async function saveUpload(file: File): Promise<string | null> {
  if (file.size === 0) return "";
  if (file.size > 5 * 1024 * 1024) return null;
  const buf = Buffer.from(await file.arrayBuffer());
  let ext = "";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = ".jpg";
  else if (buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) ext = ".png";
  else if (buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP") ext = ".webp";
  if (!ext) return null;
  const name = `${randomBytes(12).toString("hex")}${ext}`;
  await putImage(name, buf, MIME_BY_EXT[ext]);
  return name;
}

async function saveRemoteImage(url: string): Promise<string | null> {
  try {
    const res = await fetch(encodeURI(url), { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 5 * 1024 * 1024) return null;
    let ext = "";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = ".jpg";
    else if (buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) ext = ".png";
    else if (buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP") ext = ".webp";
    if (!ext) return null;
    const name = `${randomBytes(12).toString("hex")}${ext}`;
    await putImage(name, buf, MIME_BY_EXT[ext]);
    return name;
  } catch {
    return null;
  }
}

async function removeUploadIfUnused(name: string) {
  if (!name || /^https?:\/\//.test(name) || !/^[\w.-]+$/.test(name)) return;
  if (await one("SELECT 1 FROM articles WHERE image = $1", [name])) return;
  try {
    await deleteImage(name);
  } catch {}
}

async function syncTags(q: Q, articleId: number, tagIds: number[], newTags: string) {
  const ids = new Set<number>();
  for (const id of tagIds) {
    if (await q.one("SELECT 1 FROM tags WHERE id = $1", [id])) ids.add(id);
  }
  for (const raw of newTags.split(/[,،]/)) {
    const name = raw.trim().replace(/^#/, "").slice(0, 40);
    if (!name) continue;
    await q.exec("INSERT INTO tags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [name]);
    const row = await q.one<{ id: number }>("SELECT id FROM tags WHERE name = $1", [name]);
    if (row) ids.add(row.id);
  }
  await q.exec("DELETE FROM article_tags WHERE article_id = $1 AND NOT (tag_id = ANY($2::integer[]))", [articleId, [...ids]]);
  for (const t of ids) await q.exec("INSERT INTO article_tags (article_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [articleId, t]);
}

export async function saveArticle(_prev: ArticleFormState, fd: FormData): Promise<ArticleFormState> {
  const user = await requireUser();
  const id = num(fd, "id");
  const intent = str(fd, "intent", 20);
  const existing = id ? await getArticle(id) : undefined;
  if (id && !existing) redirect("/admin/articles?e=notfound");
  if (existing && !canEditArticle(user, existing)) redirect("/admin/articles?e=forbidden");

  const values = {
    title: str(fd, "title", 200),
    excerpt: str(fd, "excerpt", 500),
    body: String(fd.get("body") ?? "").trim().slice(0, 200_000),
    image: str(fd, "image", 500),
    category: str(fd, "category", 10),
    author: str(fd, "author", 10),
    newTags: str(fd, "newTags", 200),
    featured: fd.get("featured") ? "1" : "",
    exclusive: fd.get("exclusive") ? "1" : "",
  };
  const tagIds = fd.getAll("tags").map(Number).filter(Boolean);
  const fail = (error: string): ArticleFormState => ({ error, values, tagIds });

  if (!id && intent === "publish") return fail("احفظ المادة كمسودة أولًا؛ النشر يتطلب اعتمادًا مسجلًا للنسخة المحفوظة.");

  if (!values.title) return fail("العنوان مطلوب");
  if (!values.body) return fail("نص الخبر مطلوب");
  const categoryId = Number(values.category);
  if (!(await one("SELECT 1 FROM categories WHERE id = $1", [categoryId]))) return fail("اختر تصنيفاً صحيحاً");

  let image = values.image;
  let uploadedImage: string | undefined;
  if (image && !/^https:\/\//.test(image) && !/^[\w.-]+\.(jpg|png|webp)$/i.test(image)) return fail("رابط الصورة يجب أن يبدأ بـ https");
  const file = fd.get("imageFile");
  if (file instanceof File && file.size > 0) {
    const saved = await saveUpload(file);
    if (!saved) return fail("الصورة غير صالحة: استخدم JPG أو PNG أو WEBP بحجم لا يتجاوز 5 ميجابايت");
    image = saved;
    uploadedImage = saved;
  }
  if (intent === "direct" && /^https:\/\//.test(image)) {
    const saved = await saveRemoteImage(image);
    if (!saved) return fail("تعذر تنزيل الصورة من الرابط الخارجي — ارفع الصورة من الجهاز أو تحقق من الرابط.");
    image = saved;
    uploadedImage = saved;
  }
  if (intent === "direct" && !/^[\w-]+\.(png|jpg|jpeg|webp)$/i.test(image)) return fail("النشر المباشر يتطلب صورة مرفوعة أو رابط صورة يبدأ بـ https.");

  let articleId = id;
  let status = "draft";
  let reviewer = false;
  let obsoleteDraftImage: string | undefined;
  try {
   await tx(async (q) => {
    await lockPublicationScope(q);
    const actor = await q.one<Pick<User, "id" | "name" | "role" | "status">>("SELECT id,name,role,status FROM users WHERE id=$1", [user.id]);
    if (!actor || actor.status !== "active") throw new Error("RAAD_ACTION_FORBIDDEN");
    const current = id ? await q.one<NonNullable<typeof existing>>("SELECT * FROM articles WHERE id=$1 FOR UPDATE", [id]) : undefined;
    if (id && !current) throw new Error("RAAD_ARTICLE_NOT_FOUND");
    if (current && !canEditArticle(actor, current)) throw new Error("RAAD_ACTION_FORBIDDEN");
    if (current && !current.published_at && current.image && current.image !== image) obsoleteDraftImage = current.image;
    reviewer = canReview(actor.role);
    let authorId = current?.author_id ?? actor.id;
    if (reviewer && (await q.one("SELECT 1 FROM users WHERE id=$1", [Number(values.author)]))) authorId = Number(values.author);
    status = current?.status ?? "draft";
    if (reviewer) {
      if (intent === "publish") status = "published";
      else if (intent === "draft") status = "draft";
      else if (intent === "pending") status = "pending";
    } else status = intent === "submit" ? "pending" : "draft";
    const publishedAt = current?.published_at ?? (status === "published" ? now() : null);
    const previousPublishedHash = current?.status === "published" && status === "published"
      ? (await q.one<{ hash: string }>("SELECT raad_gate.article_snapshot_hash($1) AS hash", [articleId]))?.hash
      : undefined;
    const featured = reviewer ? !!values.featured : (current?.featured ?? false);
    const exclusive = reviewer ? !!values.exclusive : (current?.exclusive ?? false);
    const rejectReason = status === "draft" || status === "rejected" ? (current?.reject_reason ?? "") : "";
    if (current) {
      await q.exec(
        `UPDATE articles SET title=$1, excerpt=$2, body=$3, image=$4, category_id=$5, author_id=$6, status=$7, featured=$8, exclusive=$9,
          reject_reason=$10, published_at=COALESCE(published_at,$11), updated_at=$12 WHERE id=$13`,
        [values.title, values.excerpt, values.body, image, categoryId, authorId, status, featured, exclusive, rejectReason, publishedAt, now(), id],
      );
    } else {
      const row = await q.one<{ id: number }>(
        `INSERT INTO articles (title, excerpt, body, image, category_id, author_id, status, featured, exclusive, published_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [values.title, values.excerpt, values.body, image, categoryId, authorId, status, featured, exclusive, publishedAt, now(), now()],
      );
      articleId = row?.id ?? 0;
    }
    await syncTags(q, articleId, tagIds, values.newTags);
    if (intent === "direct" && reviewer && status !== "published" && articleId) {
      const mediaSha256 = await storedImageSha256(image);
      if (!mediaSha256) throw new Error("RAAD_MEDIA_CHANGED");
      const proof = { final_agent: "editorial-panel", decision: "APPROVED", actor: `${actor.name}#${actor.id}`, media_sha256: mediaSha256, site: siteOrigin };
      await q.one("SELECT raad_gate.record_editorial_approval($1,$2::jsonb,3600) AS id", [articleId, JSON.stringify(proof)]);
      await q.exec("UPDATE articles SET status='published',published_at=COALESCE(published_at,$1),reject_reason='',updated_at=$1 WHERE id=$2", [now(), articleId]);
      status = "published";
    }
    if (status === "published") {
      const currentHash = (await q.one<{ hash: string }>("SELECT raad_gate.article_snapshot_hash($1) AS hash", [articleId]))?.hash;
      if (!previousPublishedHash || previousPublishedHash !== currentHash) await assertPublicationApproved(q, articleId, getImage);
    }
    await q.exec("INSERT INTO activity(user_id,user_name,action,target) VALUES($1,$2,$3,$4)", [actor.id, actor.name, current ? "عدّل الخبر" : "أنشأ الخبر", values.title]);
   });
  } catch (error) {
    const failure = publicationFailure(error);
    if (!failure) throw error;
    if (uploadedImage) { try { await removeUploadIfUnused(uploadedImage); } catch { /* Keep owned orphan for later cleanup. */ } }
    return fail(failure.message);
  }
  if (obsoleteDraftImage) await removeUploadIfUnused(obsoleteDraftImage);
  if (status === "published") await announceArticleOnX(articleId);

  redirect(`/admin/articles/${articleId}?m=${status === "pending" && !reviewer ? "submitted" : existing ? "saved" : "created"}`);
}

export async function approveArticle(fd: FormData) {
  const user = await requireUser(["admin", "editor"]);
  const a = await getArticle(num(fd, "id"));
  if (!a) redirect("/admin/articles?e=notfound");
  let alreadyPublished = false;
  try {
    await tx(async q => {
      await lockPublicationScope(q);
      const actor = await q.one<Pick<User, "id" | "name" | "role" | "status">>("SELECT id,name,role,status FROM users WHERE id=$1", [user.id]);
      if (!actor || actor.status !== "active" || !canReview(actor.role)) throw new Error("RAAD_ACTION_FORBIDDEN");
      const current = await q.one<{ id: number; status: string; title: string }>("SELECT id,status,title FROM articles WHERE id=$1 FOR UPDATE", [a.id]);
      if (!current) throw new Error("RAAD_ARTICLE_NOT_FOUND");
      if (current.status === "published") { alreadyPublished = true; return; }
      await assertPublicationApproved(q, current.id, getImage);
      await q.exec("UPDATE articles SET status='published',published_at=COALESCE(published_at,$1),reject_reason='',updated_at=$1 WHERE id=$2", [now(), current.id]);
      await q.exec("INSERT INTO activity(user_id,user_name,action,target) VALUES($1,$2,$3,$4)", [actor.id, actor.name, "نشر النسخة المعتمدة", current.title]);
    });
  } catch (error) {
    const failure = publicationFailure(error);
    if (!failure) throw error;
    redirect(`/admin/articles/${a.id}?e=${failure.code}`);
  }
  const back = String(fd.get("back") ?? "");
  if (!alreadyPublished) await announceArticleOnX(a.id);
  redirect(`${back.startsWith("/admin/") && !back.includes("?") ? back : "/admin/articles"}?m=${alreadyPublished ? "already_published" : "approved"}`);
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

export async function directPublishArticle(fd: FormData) {
  const user = await requireUser(["admin", "editor"]);
  const a = await getArticle(num(fd, "id"));
  if (!a) redirect("/admin/articles?e=notfound");
  const back = String(fd.get("back") ?? "");
  const dest = back.startsWith("/admin/") && !back.includes("?") ? back : "/admin/articles";
  let published = false;
  try {
    await tx(async (q) => {
      await lockPublicationScope(q);
      const actor = await q.one<Pick<User, "id" | "name" | "role" | "status">>("SELECT id,name,role,status FROM users WHERE id=$1", [user.id]);
      if (!actor || actor.status !== "active" || !canReview(actor.role)) throw new Error("RAAD_ACTION_FORBIDDEN");
      const current = await q.one<{ id: number; status: string; title: string; image: string }>("SELECT id,status,title,image FROM articles WHERE id=$1 FOR UPDATE", [a.id]);
      if (!current) throw new Error("RAAD_ARTICLE_NOT_FOUND");
      if (current.status === "published") return;
      let image = current.image;
      if (/^https:\/\//.test(image)) {
        const saved = await saveRemoteImage(image);
        if (!saved) throw new Error("RAAD_MEDIA_CHANGED");
        await q.exec("UPDATE articles SET image=$1, updated_at=$2 WHERE id=$3", [saved, now(), current.id]);
        image = saved;
      }
      const mediaSha256 = await storedImageSha256(image);
      if (!mediaSha256) throw new Error("RAAD_MEDIA_CHANGED");
      const proof = { final_agent: "editorial-panel", decision: "APPROVED", actor: `${actor.name}#${actor.id}`, media_sha256: mediaSha256, site: siteOrigin };
      await q.one("SELECT raad_gate.record_editorial_approval($1,$2::jsonb,3600) AS id", [current.id, JSON.stringify(proof)]);
      await assertPublicationApproved(q, current.id, getImage);
      await q.exec("UPDATE articles SET status='published',published_at=COALESCE(published_at,$1),reject_reason='',updated_at=$1 WHERE id=$2", [now(), current.id]);
      await q.exec("INSERT INTO activity(user_id,user_name,action,target) VALUES($1,$2,$3,$4)", [actor.id, actor.name, "نشر مباشر باعتماد تحريري", current.title]);
      published = true;
    });
  } catch (error) {
    const failure = publicationFailure(error);
    if (!failure) throw error;
    redirect(`${dest}?e=${failure.code}`);
  }
  if (published) await announceArticleOnX(a.id);
  redirect(`${dest}?m=${published ? "approved" : "already_published"}`);
}

export async function assignArticleAuthor(fd: FormData) {
  const user = await requireUser(["admin", "editor"]);
  const a = await getArticle(num(fd, "id"));
  if (!a) redirect("/admin/articles?e=notfound");
  const authorId = num(fd, "author");
  if (!authorId) redirect("/admin/articles?e=invalid");
  try {
    await tx(async (q) => {
      await lockPublicationScope(q);
      const actor = await q.one<Pick<User, "id" | "name" | "role" | "status">>("SELECT id,name,role,status FROM users WHERE id=$1", [user.id]);
      if (!actor || actor.status !== "active" || !canReview(actor.role)) throw new Error("RAAD_ACTION_FORBIDDEN");
      const author = await q.one<{ id: number; name: string }>("SELECT id,name FROM users WHERE id=$1 AND status='active'", [authorId]);
      if (!author) throw new Error("RAAD_ARTICLE_NOT_FOUND");
      const current = await q.one<{ id: number; status: string; title: string }>("SELECT id,status,title FROM articles WHERE id=$1 FOR UPDATE", [a.id]);
      if (!current) throw new Error("RAAD_ARTICLE_NOT_FOUND");
      if (current.status === "published") throw new Error("RAAD_PUBLISHED_EDIT_BLOCKED");
      await q.exec("UPDATE articles SET author_id=$1, updated_at=$2 WHERE id=$3", [author.id, now(), current.id]);
      await q.exec("INSERT INTO activity(user_id,user_name,action,target) VALUES($1,$2,$3,$4)", [actor.id, actor.name, `إسناد الخبر إلى ${author.name}`, current.title]);
    });
  } catch (error) {
    const failure = publicationFailure(error);
    if (!failure) throw error;
    redirect(`/admin/articles?e=${failure.code}`);
  }
  redirect("/admin/articles?m=assigned");
}

export async function rejectArticle(fd: FormData) {
  const user = await requireUser(["admin", "editor"]);
  const a = await getArticle(num(fd, "id"));
  if (!a) redirect("/admin/articles?e=notfound");
  const reason = str(fd, "reason", 500);
  if (!reason) redirect(`/admin/articles/${a.id}?e=reason`);
  await exec("UPDATE articles SET status='rejected', reject_reason=$1, updated_at=$2 WHERE id=$3", [reason, now(), a.id]);
  await logActivity(user, "رفض الخبر", a.title);
  redirect("/admin/articles?m=rejected");
}

export async function deleteArticle(fd: FormData) {
  const user = await requireUser();
  const a = await getArticle(num(fd, "id"));
  if (!a) redirect("/admin/articles?e=notfound");
  if (!canDeleteArticle(user, a)) redirect("/admin/articles?e=forbidden");
  await exec("DELETE FROM articles WHERE id = $1", [a.id]);
  await removeUploadIfUnused(a.image);
  await logActivity(user, "حذف الخبر", a.title);
  redirect("/admin/articles?m=deleted");
}

/* ---------- users ---------- */

const ROLES = ["admin", "editor", "author"];

const activeAdmins = async (excludeId: number) =>
  (await one<{ n: number }>("SELECT COUNT(*)::int AS n FROM users WHERE role='admin' AND status='active' AND id != $1", [excludeId]))
    ?.n ?? 0;

export async function createUser(fd: FormData) {
  const me = await requireUser(["admin"]);
  const name = str(fd, "name", 80);
  const email = str(fd, "email", 200).toLowerCase();
  const role = str(fd, "role", 10);
  const password = String(fd.get("password") ?? "");
  if (!name || !EMAIL_RE.test(email) || !ROLES.includes(role)) redirect("/admin/users?e=invalid");
  if (password.length < 12) redirect("/admin/users?e=weak");
  if (Buffer.byteLength(password, "utf8") > 1024) redirect("/admin/users?e=long");
  try {
    await exec("INSERT INTO users (name, email, password_hash, role, bio) VALUES ($1, $2, $3, $4, $5)", [
      name,
      email,
      hashPassword(password),
      role,
      str(fd, "bio", 500),
    ]);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") redirect("/admin/users?e=email");
    throw e;
  }
  await logActivity(me, "أضاف مستخدماً", name);
  redirect("/admin/users?m=created");
}

export async function updateUser(fd: FormData) {
  const me = await requireUser(["admin"]);
  const id = num(fd, "id");
  const target = await one<{ id: number; role: string; status: string; name: string }>(
    "SELECT id, role, status, name FROM users WHERE id = $1",
    [id],
  );
  if (!target) redirect("/admin/users?e=notfound");
  const back = `/admin/users/${id}`;
  const name = str(fd, "name", 80);
  const email = str(fd, "email", 200).toLowerCase();
  const role = str(fd, "role", 10);
  const status = str(fd, "status", 10) === "disabled" ? "disabled" : "active";
  if (!name || !EMAIL_RE.test(email) || !ROLES.includes(role)) redirect(`${back}?e=invalid`);
  if (id === me.id && (role !== target.role || status !== target.status)) redirect(`${back}?e=self`);
  if (target.role === "admin" && (role !== "admin" || status !== "active") && (await activeAdmins(id)) === 0)
    redirect(`${back}?e=lastadmin`);
  const password = String(fd.get("password") ?? "");
  if (password && password.length < 12) redirect(`${back}?e=weak`);
  if (Buffer.byteLength(password, "utf8") > 1024) redirect(`${back}?e=long`);
  try {
    await exec("UPDATE users SET name=$1, email=$2, role=$3, status=$4, bio=$5 WHERE id=$6", [
      name,
      email,
      role,
      status,
      str(fd, "bio", 500),
      id,
    ]);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") redirect(`${back}?e=email`);
    const failure = publicationFailure(e);
    if (failure) redirect(`${back}?e=${failure.code}`);
    throw e;
  }
  if (password) await exec("UPDATE users SET password_hash = $1 WHERE id = $2", [hashPassword(password), id]);
  if (status === "disabled" || password) await exec("DELETE FROM sessions WHERE user_id = $1", [id]);
  await logActivity(me, "عدّل المستخدم", name);
  redirect(`${back}?m=saved`);
}

export async function deleteUser(fd: FormData) {
  const me = await requireUser(["admin"]);
  const id = num(fd, "id");
  const target = await one<{ id: number; role: string; name: string }>("SELECT id, role, name FROM users WHERE id = $1", [id]);
  if (!target) redirect("/admin/users?e=notfound");
  if (id === me.id) redirect(`/admin/users/${id}?e=self`);
  if (target.role === "admin" && (await activeAdmins(id)) === 0) redirect(`/admin/users/${id}?e=lastadmin`);
  try { await exec("DELETE FROM users WHERE id = $1", [id]); }
  catch (error) { const failure = publicationFailure(error); if (failure) redirect(`/admin/users/${id}?e=${failure.code}`); throw error; }
  await logActivity(me, "حذف المستخدم", target.name);
  redirect("/admin/users?m=deleted");
}

/* ---------- categories & tags ---------- */

export async function saveCategory(fd: FormData) {
  const me = await requireUser(["admin", "editor"]);
  const id = num(fd, "id");
  const name = str(fd, "name", 60);
  const slug = str(fd, "slug", 60).toLowerCase();
  if (!name || !SLUG_RE.test(slug)) redirect("/admin/taxonomy?e=invalid");
  const desc = str(fd, "description", 300);
  const order = num(fd, "sort_order");
  try {
    if (id)
      await exec("UPDATE categories SET name=$1, slug=$2, description=$3, sort_order=$4 WHERE id=$5", [name, slug, desc, order, id]);
    else await exec("INSERT INTO categories (name, slug, description, sort_order) VALUES ($1, $2, $3, $4)", [name, slug, desc, order]);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") redirect("/admin/taxonomy?e=dup");
    const failure = publicationFailure(e);
    if (failure) redirect(`/admin/taxonomy?e=${failure.code}`);
    throw e;
  }
  await logActivity(me, id ? "عدّل التصنيف" : "أضاف تصنيفاً", name);
  redirect(`/admin/taxonomy?m=${id ? "saved" : "created"}`);
}

export async function deleteCategory(fd: FormData) {
  const me = await requireUser(["admin", "editor"]);
  const id = num(fd, "id");
  const cat = await one<{ name: string }>("SELECT name FROM categories WHERE id = $1", [id]);
  if (!cat) redirect("/admin/taxonomy?e=notfound");
  try {
    await exec("DELETE FROM categories WHERE id = $1", [id]);
  } catch (e) {
    if ((e as { code?: string }).code === "23503") redirect("/admin/taxonomy?e=inuse");
    const failure = publicationFailure(e);
    if (failure) redirect(`/admin/taxonomy?e=${failure.code}`);
    throw e;
  }
  await logActivity(me, "حذف التصنيف", cat.name);
  redirect("/admin/taxonomy?m=deleted");
}

export async function createTags(fd: FormData) {
  const me = await requireUser(["admin", "editor"]);
  const names = str(fd, "names", 300)
    .split(/[,،]/)
    .map((n) => n.trim().replace(/^#/, "").slice(0, 40))
    .filter(Boolean);
  if (!names.length) redirect("/admin/taxonomy?e=invalid");
  for (const n of names) await exec("INSERT INTO tags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [n]);
  await logActivity(me, "أضاف وسوماً", names.join("، "));
  redirect("/admin/taxonomy?m=created");
}

export async function renameTag(fd: FormData) {
  const me = await requireUser(["admin", "editor"]);
  const name = str(fd, "name", 40).replace(/^#/, "");
  if (!name) redirect("/admin/taxonomy?e=invalid");
  try {
    await exec("UPDATE tags SET name = $1 WHERE id = $2", [name, num(fd, "id")]);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") redirect("/admin/taxonomy?e=dup");
    const failure = publicationFailure(e);
    if (failure) redirect(`/admin/taxonomy?e=${failure.code}`);
    throw e;
  }
  await logActivity(me, "عدّل وسماً", name);
  redirect("/admin/taxonomy?m=saved");
}

export async function deleteTag(fd: FormData) {
  const me = await requireUser(["admin", "editor"]);
  const tag = await one<{ name: string }>("SELECT name FROM tags WHERE id = $1", [num(fd, "id")]);
  if (!tag) redirect("/admin/taxonomy?e=notfound");
  try { await exec("DELETE FROM tags WHERE id = $1", [num(fd, "id")]); }
  catch (error) { const failure = publicationFailure(error); if (failure) redirect(`/admin/taxonomy?e=${failure.code}`); throw error; }
  await logActivity(me, "حذف وسماً", tag.name);
  redirect("/admin/taxonomy?m=deleted");
}

/* ---------- site settings ---------- */

export async function saveSocialLinks(fd: FormData) {
  const me = await requireUser(["admin"]);
  const rows = PLATFORMS.map((p) => ({ key: p.key, url: str(fd, `url_${p.key}`, 300), visible: !!fd.get(`visible_${p.key}`) }));
  if (rows.some((r) => r.url && !/^https:\/\/[^\s]+$/i.test(r.url))) redirect("/admin/settings?e=url");
  await tx(async (q) => {
    for (const r of rows) {
      await q.exec(
        "INSERT INTO social_links (platform, url, visible) VALUES ($1, $2, $3) ON CONFLICT(platform) DO UPDATE SET url = excluded.url, visible = excluded.visible",
        [r.key, r.url, r.visible],
      );
    }
  });
  await logActivity(me, "عدّل روابط التواصل");
  redirect("/admin/settings?m=saved");
}

/* ---------- public stats / Search Console ---------- */

export async function savePublicStatsSettings(fd: FormData) {
  const me = await requireUser(["admin"]);
  await exec(
    "INSERT INTO stat_settings (key, value) VALUES ('public_stats', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()",
    [JSON.stringify({ enabled: !!fd.get("pub_enabled") })],
  );
  await logActivity(me, "عدّل إعدادات إحصائيات النشر العامة");
  redirect("/admin/settings?m=saved");
}

export async function saveGscSettings(fd: FormData) {
  const me = await requireUser(["admin"]);
  const property = str(fd, "property", 200);
  if (property && !/^(sc-domain:[a-z0-9.-]+|https?:\/\/[^\s/]+\/?)$/i.test(property)) {
    redirect("/admin/settings?e=property");
  }
  const searchType = ["web", "image", "video", "news", "discover", "googleNews"].includes(str(fd, "search_type", 30))
    ? str(fd, "search_type", 30)
    : "web";
  const value = {
    public_enabled: !!fd.get("gsc_enabled"),
    property,
    search_type: searchType,
    include_queries: !!fd.get("include_queries"),
    include_pages: !!fd.get("include_pages"),
    include_countries: !!fd.get("include_countries"),
    include_devices: !!fd.get("include_devices"),
  };
  await exec(
    "INSERT INTO stat_settings (key, value) VALUES ('gsc', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()",
    [JSON.stringify(value)],
  );
  await logActivity(me, "عدّل إعدادات Google Search Console");
  redirect("/admin/settings?m=saved");
}

export async function saveGscOAuth(fd: FormData) {
  const me = await requireUser(["admin"]);
  const cur = (await one<{ value: { client_id?: string; client_secret?: string; refresh_token?: string } }>(
    "SELECT value FROM stat_settings WHERE key = 'gsc_oauth'",
  ))?.value ?? {};
  const value = {
    client_id: str(fd, "client_id", 300) || cur.client_id || "",
    client_secret: str(fd, "client_secret", 300) || cur.client_secret || "",
    refresh_token: str(fd, "refresh_token", 500) || cur.refresh_token || "",
  };
  await exec(
    "INSERT INTO stat_settings (key, value) VALUES ('gsc_oauth', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()",
    [JSON.stringify(value)],
  );
  await logActivity(me, "حدّث بيانات اعتماد Google Search Console");
  redirect("/admin/settings?m=saved");
}

export async function syncGscNow() {
  await requireUser(["admin"]);
  const res = await syncGsc(30);
  redirect(res.ok ? "/admin/settings?m=gsc_synced" : `/admin/settings?e=${encodeURIComponent(res.error || "gsc_failed")}`);
}

/* ---------- account ---------- */

export async function updateProfile(fd: FormData) {
  const me = await requireUser();
  const name = str(fd, "name", 80);
  if (!name) redirect("/admin/account?e=invalid");
  try { await exec("UPDATE users SET name = $1, bio = $2 WHERE id = $3", [name, str(fd, "bio", 500), me.id]); }
  catch (error) { const failure = publicationFailure(error); if (failure) redirect(`/admin/account?e=${failure.code}`); throw error; }
  redirect("/admin/account?m=saved");
}

export async function changePassword(fd: FormData) {
  const me = await requireUser();
  const row = await one<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [me.id]);
  if (!row || !verifyPassword(String(fd.get("current") ?? ""), row.password_hash)) redirect("/admin/account?e=wrong");
  const next = String(fd.get("next") ?? "");
  if (next.length < 12) redirect("/admin/account?e=weak");
  if (Buffer.byteLength(next, "utf8") > 1024) redirect("/admin/account?e=long");
  if (next !== String(fd.get("confirm") ?? "")) redirect("/admin/account?e=invalid");
  await tx(async (q) => {
    await q.exec("UPDATE users SET password_hash = $1 WHERE id = $2", [hashPassword(next), me.id]);
    await q.exec("DELETE FROM sessions WHERE user_id = $1", [me.id]);
  });
  await createSession(me.id);
  redirect("/admin/account?m=password");
}
