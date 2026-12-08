import { timingSafeEqual, createHmac } from "node:crypto";
import { one } from "@/lib/db";
import {
  listArticlesTool, getArticleTool, listCategoriesTool, listTagsTool,
  createArticleTool, updateArticleTool, publishArticleTool, unpublishArticleTool,
  deleteArticleTool, addArticleImageTool, updateArticleImageTool,
  replaceArticleImageTool, reorderArticleImagesTool, removeArticleImageTool,
} from "@/lib/editorial";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BODY_FORMAT_DOC = `صيغة المتن (body): نص عادي؛ افصل الفقرات بسطرين فارغين (\\n\\n). العناوين: "## عنوان" → H2 و "### عنوان" → H3. عنوان المقال نفسه هو H1 الوحيد — لا تستخدم "#". مثال:
"مقدمة الخبر في فقرة أولى.\\n\\n## التفاصيل\\n\\nفقرة تفصيلية.\\n\\n### نقطة فرعية\\n\\nفقرة أخيرة."`;

const TOOLS: { name: string; description: string; inputSchema: any; run: (a: any) => Promise<any> }[] = [
  {
    name: "list_articles",
    description: "عرض المقالات مع ترقيم الصفحات. يدعم البحث بالكلمات (query) والتصفية بحالة النشر (status: draft|pending|published|rejected) والتصنيف (category_id أو category_slug) والوسم (tag_id). يعيد الحقول الأساسية وpublic_url للمنشور.",
    inputSchema: { type: "object", properties: {
      status: { type: "string", enum: ["draft", "pending", "published", "rejected"] },
      category_id: { type: "integer" }, category_slug: { type: "string" }, tag_id: { type: "integer" },
      query: { type: "string" }, page: { type: "integer", default: 1 }, per_page: { type: "integer", default: 20, maximum: 100 },
    } },
    run: listArticlesTool,
  },
  {
    name: "get_article",
    description: "قراءة مقال كامل بمعرّفه: الحالة، العنوان، المتن (بصيغة الفقرات/العناوين)، الملخص، السلق، التصنيف، الوسوم، الصورة البارزة، بيانات SEO المخزنة، رابط المصدر الخارجي (source_url)، وpublic_url إن كان منشورًا.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    run: getArticleTool,
  },
  { name: "list_categories", description: "قائمة التصنيفات (id, slug, name) المقبولة عند إنشاء/تعديل المقالات.", inputSchema: { type: "object", properties: {} }, run: listCategoriesTool },
  { name: "list_tags", description: "قائمة الوسوم ومعرّفاتها المقبولة في tag_ids.", inputSchema: { type: "object", properties: { per_page: { type: "integer", default: 200 } } }, run: listTagsTool },
  {
    name: "create_article",
    description: `إنشاء مقال جديد — الحالة مسودة دائمًا (النشر عبر publish_article فقط). ${BODY_FORMAT_DOC}`,
    inputSchema: { type: "object", properties: {
      title: { type: "string" }, excerpt: { type: "string" }, body: { type: "string" },
      category_id: { type: "integer" }, image: { type: "string", description: "اسم ملف مرفوع أو رابط https" },
      slug: { type: "string", description: "سلق إنجليزي وصفي a-z0-9- مثل saudi-export-deal" },
      tag_ids: { type: "array", items: { type: "integer" } }, tags: { type: "array", items: { type: "string" }, description: "أسماء وسوم — تُنشأ إن لم توجد" },
      seo: { type: "object" }, featured: { type: "boolean" }, exclusive: { type: "boolean" },
      source_url: { type: "string", description: "رابط المصدر الخارجي إن وُجد" },
    }, required: ["title", "category_id"] },
    run: createArticleTool,
  },
  {
    name: "update_article",
    description: `تعديل حقول محددة فقط — الحقول غير المرسلة تبقى كما هي؛ لمسح حقل أرسله بقيمة فارغة "" أو [] أو {}. يعمل على المسودات والمنشورة (تعديل منشور يحفظ الحالة والسلق والرابط وتاريخ النشر ويُعيد الاعتماد داخليًا). تعديل العنوان لا يغيّر السلق — أرسل slug صراحة لتغييره. status المسموحة: draft|pending|rejected (النشر عبر publish_article). ${BODY_FORMAT_DOC}`,
    inputSchema: { type: "object", properties: {
      id: { type: "integer" }, title: { type: "string" }, excerpt: { type: "string" }, body: { type: "string" },
      category_id: { type: "integer" }, image: { type: "string" }, slug: { type: "string" },
      tag_ids: { type: "array", items: { type: "integer" } }, tags: { type: "array", items: { type: "string" } },
      seo: { type: "object", description: "{title, description, keywords[], canonical, robots, image_alt, image_caption, og:{title,description,image}, twitter:{title,description,image}}" },
      featured: { type: "boolean" }, exclusive: { type: "boolean" }, source_url: { type: "string" },
      status: { type: "string", enum: ["draft", "pending", "rejected"] },
    }, required: ["id"] },
    run: updateArticleTool,
  },
  {
    name: "add_article_image",
    description: "إضافة/تعيين الصورة البارزة للمقال عبر url (https) أو data_base64 (JPG/PNG/WEBP ≤5MB). الموقع يدعم صورة بارزة واحدة؛ إن وُجدت صورة يطلب featured:true أو استخدم replace_article_image.",
    inputSchema: { type: "object", properties: { id: { type: "integer" }, url: { type: "string" }, data_base64: { type: "string" }, featured: { type: "boolean" } }, required: ["id"] },
    run: addArticleImageTool,
  },
  {
    name: "update_article_image",
    description: "تعديل بيانات الصورة البارزة الوصفية: alt وcaption — تحفظ في seo.image_alt و seo.image_caption وتنعكس في وسم الصورة وبيانات المشاركة.",
    inputSchema: { type: "object", properties: { id: { type: "integer" }, alt: { type: "string" }, caption: { type: "string" } }, required: ["id"] },
    run: updateArticleImageTool,
  },
  {
    name: "replace_article_image",
    description: "استبدال الصورة البارزة بملف جديد (url أو data_base64) مع بقاء بيانات SEO الوصفية كما هي.",
    inputSchema: { type: "object", properties: { id: { type: "integer" }, url: { type: "string" }, data_base64: { type: "string" } }, required: ["id"] },
    run: replaceArticleImageTool,
  },
  { name: "reorder_article_images", description: "الموقع يدعم صورة بارزة واحدة لكل مقال — لا يوجد ترتيب؛ تعيد رسالة توضيحية.", inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] }, run: reorderArticleImagesTool },
  {
    name: "remove_article_image",
    description: "إزالة الصورة البارزة من المقال (غير المنشور). ملف الصورة لا يُحذف إذا كان مستخدمًا في مقال آخر.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    run: removeArticleImageTool,
  },
  {
    name: "publish_article",
    description: "نشر مقال: يتحقق من اكتمال الحقول والسلق الإنجليزي الصالح غير المكرر (خطأ واضح قبل النشر مع بقاء المسودة)، يسجل الاعتماد التحريري، ثم ينشر. آمن على مقال منشور (يعيد حالته وتاريخه دون تكرار). يعيد الحالة الفعلية وpublished_at وpublic_url.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    run: publishArticleTool,
  },
  {
    name: "unpublish_article",
    description: "إلغاء نشر مقال وإعادته مسودة — يحافظ على published_at الأصلي لتاريخ النشر الأول.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    run: unpublishArticleTool,
  },
  {
    name: "delete_article",
    description: "حذف نهائي — لا توجد سلة محذوفات ولا استعادة. يتطلب confirm:true صراحةً.",
    inputSchema: { type: "object", properties: { id: { type: "integer" }, confirm: { type: "boolean", description: "يجب أن تكون true لتأكيد الحذف النهائي" } }, required: ["id", "confirm"] },
    run: deleteArticleTool,
  },
];

let cachedToken: { v: string; t: number } | undefined;
async function expectedToken(): Promise<string> {
  if (cachedToken && Date.now() - cachedToken.t < 60_000) return cachedToken.v;
  const dbTok = (await one<{ value: { token?: string } }>("SELECT value FROM stat_settings WHERE key='editorial_mcp'"))?.value?.token;
  const v = dbTok || process.env.EDITORIAL_MCP_TOKEN || "";
  cachedToken = { v, t: Date.now() };
  return v;
}

const json = (data: any, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const rpcErr = (id: any, code: number, message: string) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, code === -32001 ? 401 : 200);

export async function POST(request: Request) {
  const auth = request.headers.get("authorization") ?? "";
  const got = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const exp = await expectedToken();
  const ok = exp && got.length === exp.length && timingSafeEqual(Buffer.from(got), Buffer.from(exp));
  if (!ok) return rpcErr(null, -32001, "unauthorized: Bearer token required");

  let msg: any;
  try { msg = await request.json(); } catch { return rpcErr(null, -32700, "parse error"); }

  const respond = async (m: any) => {
    const { id, method, params } = m ?? {};
    if (method === "initialize")
      return json({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "shurfa-editorial", version: "1.0.0" } } });
    if (method === "ping") return json({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list")
      return json({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    if (method === "tools/call") {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return rpcErr(id, -32602, `unknown tool: ${params?.name}`);
      try {
        const result = await tool.run(params?.arguments ?? {});
        return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }], isError: !(result as any)?.ok } });
      } catch (e) {
        console.error("[mcp]", params?.name, (e as Error)?.message);
        return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "internal_error" }) }], isError: true } });
      }
    }
    if (typeof method === "string" && method.startsWith("notifications/")) return json({ jsonrpc: "2.0", id: id ?? null, result: {} }, id ? 200 : 202);
    return rpcErr(id, -32601, "method not found");
  };

  if (Array.isArray(msg)) { // JSON-RPC batch
    const out = await Promise.all(msg.filter((m) => m.id !== undefined).map(respond));
    const bodies = await Promise.all(out.map(async (r) => r.json()));
    return json(bodies);
  }
  return respond(msg);
}

export const GET = () => new Response("Shurfa Editorial MCP — POST JSON-RPC here.", { status: 405, headers: { allow: "POST" } });
