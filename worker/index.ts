import { SignJWT, jwtVerify } from "jose";
import {
  publication,
  platformFor,
  countCharacters,
  type Chapter,
} from "../src/model";
import { readSocialMetadata, PlatformHttp } from "./social";
import { extractSharedUrl } from "../src/share";
interface Env {
  DB: D1Database;
  IMAGES: R2Bucket;
  ASSETS: Fetcher;
  ARCHIVE_PASSWORD: string;
  SESSION_SECRET: string;
  DEV_MODE?: string;
}
const LIMIT = 8_000_000_000,
  MAX_IMAGE = 15 * 1024 * 1024,
  MAX_VIDEO = 50 * 1024 * 1024;
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
function fail(status: number, message: string): never {
  throw new HttpError(status, message);
}
async function authorize(req: Request, env: Env) {
  const u = new URL(req.url);
  if (
    env.DEV_MODE === "true" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
  )
    return;
  if (!env.ARCHIVE_PASSWORD || !env.SESSION_SECRET)
    fail(503, "网站正在准备中，请稍后再来。");
  const token = req.headers
    .get("Cookie")
    ?.split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith("archive_session="))
    ?.slice(16);
  if (!token) fail(401, "请输入密码打开收藏。");
  try {
    await jwtVerify(token!, new TextEncoder().encode(env.SESSION_SECRET), {
      issuer: "my-archive",
      audience: "archive",
      algorithms: ["HS256"],
    });
  } catch {
    fail(401, "请输入密码打开收藏。");
  }
}
function clean(value: unknown, max: number, required = false) {
  if (typeof value !== "string")
    return required ? fail(400, "缺少必填文字") : "";
  const v = value.trim();
  if (v.length > max) fail(400, "文字超出长度限制");
  if (required && !v) fail(400, "请输入标题");
  return v;
}
async function body(req: Request) {
  const text = await req.text();
  if (text.length > 2_000_000) fail(413, "正文过长，最多约 100 万字。");
  try {
    return JSON.parse(text);
  } catch {
    fail(400, "无效的 JSON 数据");
  }
}
function normalize(b: Record<string, unknown>) {
  if (!["material", "fiction", "art"].includes(String(b.type)))
    fail(400, "请选择收藏类型");
  function linkUrl(value: unknown) {
    const raw = clean(value, 10000);
    const url = clean(extractSharedUrl(raw) || raw, 3000);
    if (url) {
      try {
        if (!["http:", "https:"].includes(new URL(url).protocol))
          fail(400, "链接仅支持 http 或 https");
      } catch {
        fail(400, "链接无效");
      }
    }
    return url;
  }
  const links = Array.isArray(b.links)
    ? b.links
        .map((l: any) => ({
          platform: clean(l?.platform, 60, true),
          url: linkUrl(l?.url),
        }))
        .filter((l) => l.url)
    : b.url
      ? [
          {
            platform: platformFor(String(b.url)) || "原帖",
            url: linkUrl(b.url),
          },
        ]
      : [];
  if (links.length > 50) fail(400, "每条收藏最多保存 50 个原帖链接");
  const url = links[0]?.url || "";
  const backup_url = linkUrl(b.backup_url);
  let published;
  try {
    published = publication(clean(b.published_date, 10));
  } catch (e) {
    fail(400, (e as Error).message);
  }
  const tags = Array.isArray(b.tags)
    ? [...new Set(b.tags.map((t) => clean(t, 40)).filter(Boolean))]
    : [];
  if (tags.length > 30) fail(400, "最多添加 30 个标签");
  const chapters = (
    b.type === "fiction" && Array.isArray(b.chapters)
      ? b.chapters.map((c: any) => ({
          id: crypto.randomUUID(),
          title: clean(c?.title, 200),
          content: clean(c?.content, 500000),
        }))
      : b.type === "fiction" && b.content
        ? [
            {
              id: crypto.randomUUID(),
              title: "正文",
              content: clean(b.content, 1_000_000),
            },
          ]
        : []
  ).filter((c) => c.title || c.content);
  if (
    chapters.length > 200 ||
    chapters.reduce((n, c) => n + c.content.length, 0) > 1_000_000
  )
    fail(400, "最多 200 章，总正文不超过 100 万字符");
  return {
    type: String(b.type),
    source_data: JSON.stringify(
      (Array.isArray(b.source_data) ? b.source_data : [])
        .filter((s: any) => links.some((l) => l.url === s?.originalUrl))
        .slice(0, 50)
        .map((s: any) => ({
          originalUrl: linkUrl(s.originalUrl),
          resolvedUrl: linkUrl(s.resolvedUrl),
          platform: clean(s.platform, 60),
          postId: clean(s.postId, 200),
          title: clean(s.title, 200),
          author: clean(s.author, 200),
          authorUrl: linkUrl(s.authorUrl),
          publishedAt: clean(s.publishedAt, 50),
          published_date: clean(s.published_date, 10),
          method: clean(s.method, 80),
          content: "",
          cover: linkUrl(s.cover),
          extractionMethod: clean(s.extractionMethod, 80),
          fieldSources: Object.fromEntries(
            ["title", "author", "publishedAt", "content", "images", "videos"]
              .filter((k) => s.fieldSources?.[k])
              .map((k) => [k, clean(s.fieldSources[k], 80)]),
          ),
          warnings: (Array.isArray(s.warnings) ? s.warnings : [])
            .slice(0, 5)
            .map((w: unknown) => clean(w, 200)),
          missingFields: (Array.isArray(s.missingFields)
            ? s.missingFields
            : []
          ).filter(
            (k: unknown) =>
              typeof k === "string" &&
              ["title", "author", "publishedAt", "content"].includes(k),
          ),
          images: (Array.isArray(s.images) ? s.images : [])
            .slice(0, 50)
            .map(linkUrl)
            .filter(Boolean),
          videos: (Array.isArray(s.videos) ? s.videos : [])
            .slice(0, 5)
            .map(linkUrl)
            .filter(Boolean),
        })),
    ),
    title: clean(b.title, 200, true),
    author: clean(b.author, 200),
    url,
    links: JSON.stringify(links),
    backup_url,
    published_date: published.value,
    published_start: published.start,
    published_end: published.end,
    notes: clean(b.notes, 10000),
    content:
      b.type === "fiction"
        ? chapters.find((c) => c.content)?.content.slice(0, 1000) || ""
        : clean(b.content, 1_000_000),
    chapters,
    tags: JSON.stringify(tags),
    starred: b.starred ? 1 : 0,
  };
}
async function entry(env: Env, id: string) {
  const r = await env.DB.prepare("SELECT * FROM entries WHERE id=?")
    .bind(id)
    .first();
  if (!r) fail(404, "收藏不存在或已被删除");
  return r!;
}
async function inflate(
  env: Env,
  rows: Record<string, unknown>[],
  full = false,
) {
  if (!rows.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT * FROM images WHERE entry_id IN (${rows.map(() => "?").join(",")}) ORDER BY created_at,id`,
  )
    .bind(...rows.map((r) => r.id))
    .all();
  const counts = (
    await env.DB.prepare(
      `SELECT entry_id,COUNT(*) AS chapter_count,SUM(word_count) AS word_count FROM chapters WHERE entry_id IN (${rows.map(() => "?").join(",")}) GROUP BY entry_id`,
    )
      .bind(...rows.map((r) => r.id))
      .all()
  ).results;
  const chapters = full
    ? (
        await env.DB.prepare(
          `SELECT * FROM chapters WHERE entry_id IN (${rows.map(() => "?").join(",")}) ORDER BY position`,
        )
          .bind(...rows.map((r) => r.id))
          .all()
      ).results
    : [];
  return rows.map((r) => ({
    ...r,
    chapter_count: counts.find((c) => c.entry_id === r.id)?.chapter_count || 0,
    word_count: counts.find((c) => c.entry_id === r.id)?.word_count || 0,
    ...(full
      ? {
          chapters: chapters.filter((c) => c.entry_id === r.id),
          content: chapters.some((c) => c.entry_id === r.id)
            ? chapters
                .filter((c) => c.entry_id === r.id)
                .map((c) => c.content)
                .join("\n\n")
            : r.content,
        }
      : {}),
    tags: JSON.parse(String(r.tags)),
    source_data: JSON.parse(String(r.source_data || "[]")),
    links: JSON.parse(String(r.links || "[]")),
    starred: !!r.starred,
    images: results.filter((i) => i.entry_id === r.id),
  }));
}
function chapterStatements(env: Env, id: string, chapters: Chapter[]) {
  const groups: Chapter[][] = [];
  let current: Chapter[] = [];
  let bytes = 0;
  for (const c of chapters) {
    const size = new TextEncoder().encode(JSON.stringify(c)).length;
    if (current.length && bytes + size > 1_000_000) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(c);
    bytes += size;
  }
  if (current.length) groups.push(current);
  let position = 0;
  return [
    env.DB.prepare("DELETE FROM chapters WHERE entry_id=?").bind(id),
    ...groups.map((group) => {
      const data = group.map((c) => ({
        ...c,
        position: position++,
        word_count: countCharacters(c.content),
      }));
      return env.DB.prepare(
        "INSERT INTO chapters(id,entry_id,position,title,content,word_count) SELECT json_extract(value,'$.id'),?,json_extract(value,'$.position'),json_extract(value,'$.title'),json_extract(value,'$.content'),json_extract(value,'$.word_count') FROM json_each(?)",
      ).bind(id, JSON.stringify(data));
    }),
  ];
}
function imageMime(b: Uint8Array) {
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return "image/jpeg";
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => b[i] === v))
    return "image/png";
  const s = new TextDecoder().decode(b.slice(0, 12));
  if (s.startsWith("GIF87a") || s.startsWith("GIF89a")) return "image/gif";
  if (s.startsWith("RIFF") && s.slice(8) === "WEBP") return "image/webp";
  if (
    b.length >= 12 &&
    s.slice(4, 8) === "ftyp" &&
    ["isom", "iso2", "mp41", "mp42", "avc1", "M4V "].includes(s.slice(8, 12))
  )
    return "video/mp4";
  if (
    b[0] === 0x1a &&
    b[1] === 0x45 &&
    b[2] === 0xdf &&
    b[3] === 0xa3 &&
    new TextDecoder().decode(b).includes("webm")
  )
    return "video/webm";
  return null;
}
async function api(req: Request, env: Env) {
  const u = new URL(req.url),
    p = u.pathname,
    method = req.method;
  if (method !== "GET" && method !== "HEAD") {
    if (req.headers.get("Origin") !== u.origin)
      fail(403, "请求来源无效，请从本站操作。");
    if (req.headers.get("Sec-Fetch-Site") === "cross-site")
      fail(403, "不允许跨站操作。");
  }
  if (p === "/api/metadata" && method === "POST") {
    const input = await body(req);
    try {
      const raw = clean(input.url, 10000, true);
      const hash = Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(extractSharedUrl(raw) || raw),
          ),
        ),
        (n) => n.toString(16).padStart(2, "0"),
      ).join("");
      const key = new Request(
        new URL("/__metadata-cache__/v1/" + hash, req.url),
      );
      const metadataCache = await caches
        .open("archive-metadata-v1")
        .catch(() => null);
      let cached: {
        fetchedAt: number;
        metadata: Awaited<ReturnType<typeof readSocialMetadata>>;
      } | null = null;
      try {
        const hit = await metadataCache?.match(key);
        if (hit) cached = await hit.json();
      } catch {
        /* Cache availability must not block collection. */
      }
      const freshFor = cached?.metadata.platform === "小红书" ? 6 * 3600000 : 600000;
      if (!input.refresh && cached && Date.now() - cached.fetchedAt < freshFor)
        return json(cached.metadata);
      let diagnostic = "";
      const metadata = await readSocialMetadata(raw, (error) => {
        diagnostic =
          error instanceof Error ? error.message : "Unknown parser error";
      });
      if (!metadata.message && metadata.published_date) {
        try {
          await metadataCache?.put(
            key,
            Response.json(
              { fetchedAt: Date.now(), metadata },
              { headers: { "Cache-Control": "max-age=86400" } },
            ),
          );
        } catch {
          /* Retain the successfully parsed fields even without cache. */
        }
      } else if (cached)
        return json({
          ...cached.metadata,
          warnings: [
            ...(cached.metadata.warnings || []),
            "本次读取失败，使用此前成功读取的原帖信息",
          ],
        });
      return json({
        ...metadata,
        ...(input.diagnostics === true ? { diagnostic } : {}),
      });
    } catch {
      return json({
        title: "",
        author: "",
        message: "无法读取信息，请手动填写",
      });
    }
  }
  const sourceImage = p.match(
    /^\/api\/source-images\/([a-f0-9-]+)\/(\d+)\/(\d+)$/,
  );
  if (sourceImage && method === "GET") {
    const record = await entry(env, sourceImage[1]);
    const source = JSON.parse(String(record.source_data || "[]"))[
      Number(sourceImage[2])
    ];
    const image = source?.images?.[Number(sourceImage[3])];
    if (!image) fail(404, "图片不存在");
    const allowed = (url: URL) =>
      [
        "sinaimg.cn",
        "xhscdn.com",
        "rednotecdn.com",
        "douyinpic.com",
        "byteimg.com",
        "pstatp.com",
      ].some((d) => url.hostname === d || url.hostname.endsWith("." + d));
    try {
      const original = new URL(image);
      if (original.hostname.endsWith(".rednotecdn.com") || original.hostname.endsWith(".xhscdn.com"))
        original.protocol = "https:";
      const weibo = original.hostname.endsWith(".sinaimg.cn") &&
        original.pathname.startsWith("/large/");
      const preview = weibo && u.searchParams.get("preview") === "1";
      const limit = weibo && !preview ? 64 * 1024 * 1024 : MAX_IMAGE;
      const http = new PlatformHttp(AbortSignal.timeout(30000));
      const fetchImage = (url: URL) => http.get(
        url.href,
        {
          headers: {
            Referer:
              source.platform === "微博"
                ? "https://weibo.com/"
                : source.platform === "小红书"
                  ? "https://www.xiaohongshu.com/"
                  : "https://www.douyin.com/",
          },
        },
        allowed,
      );
      const target = new URL(original);
      if (preview) target.pathname = target.pathname.replace("/large/", "/mw1024/");
      let { response } = await fetchImage(target);
      if (preview && (!response.ok || !response.headers.get("Content-Type")?.startsWith("image/"))) {
        await response.body?.cancel();
        response = (await fetchImage(original)).response;
      }
      const type = response.headers.get("Content-Type")?.split(";")[0] || "";
      if (
        !response.ok ||
        ![
          "image/jpeg",
          "image/png",
          "image/gif",
          "image/webp",
          "image/avif",
        ].includes(type) ||
        Number(response.headers.get("Content-Length")) > limit
      ) {
        await response.body?.cancel();
        fail(502, "原平台图片暂时无法显示，请查看原帖");
      }
      let bytes = 0;
      const limited = response.body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytes += chunk.byteLength;
            if (bytes > limit) throw Error("原平台图片过大");
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(limited, {
        headers: {
          "Content-Type": type,
          "Cache-Control": "private,max-age=3600",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      fail(502, "原平台图片暂时无法显示，请查看原帖");
    }
  }
  if (p === "/api/stats" && method === "GET") {
    const counts = await env.DB.prepare(
      "SELECT type,COUNT(*) AS count FROM entries GROUP BY type",
    ).all();
    const tags = await env.DB.prepare(
      "SELECT CASE WHEN e.type='material' THEN 'material' ELSE 'fanwork' END AS tag_group, j.value AS name, COUNT(*) AS count FROM entries e, json_each(e.tags) j GROUP BY tag_group,j.value ORDER BY tag_group,count DESC,name",
    ).all();
    const usage = await env.DB.prepare(
      "SELECT bytes FROM storage_usage WHERE id=1",
    ).first();
    const total = await env.DB.prepare(
      "SELECT COUNT(*) AS total,SUM(starred) AS starred FROM entries",
    ).first();
    return json({
      counts: counts.results,
      tags: tags.results,
      platforms: (
        await env.DB.prepare(
          "SELECT DISTINCT json_extract(j.value,'$.platform') AS name FROM entries e,json_each(e.links) j ORDER BY name",
        ).all()
      ).results.map((r) => r.name),
      bytes: usage?.bytes || 0,
      limit: LIMIT,
      ...total,
    });
  }
  if (p === "/api/entries" && method === "GET") {
    const clauses: string[] = [],
      args: (string | number)[] = [];
    for (const field of ["type", "starred"]) {
      const val = u.searchParams.get(field);
      if (val) {
        clauses.push(`${field}=?`);
        args.push(val);
      }
    }
    const tagGroup = u.searchParams.get("tag_group");
    if (tagGroup === "material") clauses.push("type='material'");
    else if (tagGroup === "fanwork") clauses.push("type IN ('fiction','art')");
    const tag = u.searchParams.get("tag");
    if (tag) {
      clauses.push(
        "EXISTS(SELECT 1 FROM json_each(entries.tags) WHERE value=?)",
      );
      args.push(tag);
    }
    const q = u.searchParams.get("q")?.slice(0, 200);
    if (q) {
      clauses.push(
        "(title LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM chapters c WHERE c.entry_id=entries.id AND (c.content LIKE ? ESCAPE '\\' OR c.title LIKE ? ESCAPE '\\')))",
      );
      const pattern = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
      args.push(...Array(7).fill(pattern));
    }
    const published = u.searchParams.get("basis") === "published";
    const from = u.searchParams.get("from"),
      to = u.searchParams.get("to");
    if (from && /^\d{4}-\d\d-\d\d$/.test(from)) {
      clauses.push(published ? "published_end>=?" : "created_at>=?");
      args.push(from);
    }
    if (to && /^\d{4}-\d\d-\d\d$/.test(to)) {
      clauses.push(
        published
          ? "published_start<=? AND published_date<>''"
          : "substr(created_at,1,10)<=?",
      );
      args.push(to);
    }
    const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
    const offset = Math.max(0, Number(u.searchParams.get("offset")) || 0),
      limit = 30;
    const order = u.searchParams.get("order") === "oldest" ? "ASC" : "DESC";
    const rows = await env.DB.prepare(
      `SELECT * FROM entries${where} ORDER BY ${published ? "(published_date='') ASC,published_start " + order + ",length(published_date) ASC," : ""} created_at ${order},id ${order} LIMIT ? OFFSET ?`,
    )
      .bind(...args, limit + 1, offset)
      .all();
    return json({
      items: await inflate(env, rows.results.slice(0, limit)),
      more: rows.results.length > limit,
    });
  }
  if (p === "/api/export" && method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT * FROM entries ORDER BY created_at DESC",
    ).all();
    // Batched hydration avoids SQLite's bound-variable limit on large libraries.
    const entries = [];
    for (let i = 0; i < rows.results.length; i += 80)
      entries.push(
        ...(await inflate(env, rows.results.slice(i, i + 80), true)),
      );
    return json({ version: 1, exported_at: new Date().toISOString(), entries });
  }
  if (p === "/api/entries" && method === "POST") {
    const b = normalize(await body(req)),
      id = crypto.randomUUID(),
      now = new Date().toISOString();
    const insert = env.DB.prepare(
      "INSERT INTO entries(id,type,title,author,url,notes,content,tags,starred,created_at,updated_at,links,backup_url,published_date,published_start,published_end,source_data) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).bind(
      id,
      b.type,
      b.title,
      b.author,
      b.url,
      b.notes,
      b.content,
      b.tags,
      b.starred,
      now,
      now,
      b.links,
      b.backup_url,
      b.published_date,
      b.published_start,
      b.published_end,
      b.source_data,
    );
    await env.DB.batch([insert, ...chapterStatements(env, id, b.chapters)]);
    return json({ id }, 201);
  }
  const match = p.match(/^\/api\/entries\/([a-f0-9-]+)$/);
  if (match) {
    const id = match[1];
    const existing = await entry(env, id);
    if (method === "GET")
      return json((await inflate(env, [existing], true))[0]);
    if (method === "PATCH") {
      const input = await body(req);
      await env.DB.prepare("UPDATE entries SET starred=? WHERE id=?")
        .bind(input.starred ? 1 : 0, id)
        .run();
      return json({ ok: true });
    }
    if (method === "PUT") {
      const b = normalize(await body(req));
      const update = env.DB.prepare(
        "UPDATE entries SET type=?,title=?,author=?,url=?,notes=?,content=?,tags=?,starred=?,updated_at=?,links=?,backup_url=?,published_date=?,published_start=?,published_end=?,source_data=? WHERE id=?",
      ).bind(
        b.type,
        b.title,
        b.author,
        b.url,
        b.notes,
        b.content,
        b.tags,
        b.starred,
        new Date().toISOString(),
        b.links,
        b.backup_url,
        b.published_date,
        b.published_start,
        b.published_end,
        b.source_data,
        id,
      );
      await env.DB.batch([update, ...chapterStatements(env, id, b.chapters)]);
      return json({ ok: true });
    }
    if (method === "DELETE") {
      const images = await env.DB.prepare(
        "SELECT id FROM images WHERE entry_id=?",
      )
        .bind(id)
        .all<{ id: string }>();
      // Remove objects first; a retry can safely finish interrupted deletes.
      for (const image of images.results) await env.IMAGES.delete(image.id);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM images WHERE entry_id=?").bind(id),
        env.DB.prepare("DELETE FROM entries WHERE id=?").bind(id),
      ]);
      return json({ ok: true });
    }
  }
  const upload = p.match(/^\/api\/entries\/([a-f0-9-]+)\/images$/);
  if (upload && method === "POST") {
    await entry(env, upload[1]);
    if (Number(req.headers.get("Content-Length")) > MAX_VIDEO + 65536)
      fail(413, "文件过大：图片最多 15 MB，视频最多 50 MB");
    const data = await req.formData(),
      file = data.get("file");
    if (!(file instanceof File) || !file.size || file.size > MAX_VIDEO)
      fail(413, "请选择图片（15 MB 以内）或视频（50 MB 以内）");
    const bytes = new Uint8Array(await file.slice(0, 4096).arrayBuffer()),
      mime = imageMime(bytes);
    if (!mime) fail(400, "支持 JPG、PNG、GIF、WebP 图片和 MP4、WebM 视频");
    if (mime.startsWith("image/") && file.size > MAX_IMAGE)
      fail(413, "图片最多 15 MB");
    const id = crypto.randomUUID(),
      now = new Date().toISOString();
    try {
      await env.DB.prepare(
        "INSERT INTO images(id,entry_id,name,mime,size,created_at) VALUES(?,?,?,?,?,?)",
      )
        .bind(id, upload[1], file.name.slice(0, 200), mime, file.size, now)
        .run();
    } catch (e) {
      if (String(e).includes("CHECK constraint"))
        fail(413, "附件空间已达到 8 GB 上限");
      throw e;
    }
    try {
      await env.IMAGES.put(id, file.stream(), {
        httpMetadata: { contentType: mime },
      });
    } catch (e) {
      await env.DB.prepare("DELETE FROM images WHERE id=?").bind(id).run();
      throw e;
    }
    return json({ id, name: file.name, mime, size: file.size }, 201);
  }
  const image = p.match(/^\/api\/images\/([a-f0-9-]+)$/);
  if (image) {
    const row = await env.DB.prepare("SELECT * FROM images WHERE id=?")
      .bind(image[1])
      .first();
    if (!row) fail(404, "图片不存在");
    if (method === "GET") {
      const headers: Record<string, string> = {
        "Content-Type": String(row.mime),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
      };
      const range = req.headers.get("Range");
      const total = Number(row.size);
      let options: R2GetOptions | undefined,
        status = 200;
      if (range) {
        const m = range.match(/^bytes=(\d*)-(\d*)$/);
        if (!m || (!m[1] && !m[2]))
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${total}` },
          });
        let start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
        const end = m[1]
          ? m[2]
            ? Math.min(total - 1, Number(m[2]))
            : total - 1
          : total - 1;
        if (start >= total || end < start)
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${total}` },
          });
        options = { range: { offset: start, length: end - start + 1 } };
        status = 206;
        headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
        headers["Content-Length"] = String(end - start + 1);
      } else headers["Content-Length"] = String(total);
      const object = await env.IMAGES.get(image[1], options);
      if (!object || !("body" in object)) fail(404, "附件文件未找到");
      return new Response(object.body, { status, headers });
    }
    if (method === "DELETE") {
      await env.IMAGES.delete(image[1]);
      await env.DB.prepare("DELETE FROM images WHERE id=?")
        .bind(image[1])
        .run();
      return json({ ok: true });
    }
  }
  return json({ error: "接口不存在" }, 404);
}
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(req.url);
      if (url.pathname === "/api/login" && req.method === "POST") {
        if (req.headers.get("Origin") !== url.origin) fail(403, "请从本站登录");
        if (!env.ARCHIVE_PASSWORD || !env.SESSION_SECRET)
          fail(503, "网站正在准备中，请稍后再来。");
        const data = await body(req);
        const digest = async (s: string) =>
          new Uint8Array(
            await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)),
          );
        const [a, b] = await Promise.all([
          digest(String(data.password)),
          digest(env.ARCHIVE_PASSWORD),
        ]);
        let diff = 0;
        for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
        if (diff) fail(401, "密码不对，再试一下吧。");
        const token = await new SignJWT({})
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer("my-archive")
          .setAudience("archive")
          .setIssuedAt()
          .setExpirationTime("180d")
          .sign(new TextEncoder().encode(env.SESSION_SECRET));
        return new Response(JSON.stringify({ ok: true }), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Set-Cookie": `archive_session=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=15552000`,
          },
        });
      }
      if (url.pathname === "/api/logout" && req.method === "POST") {
        if (req.headers.get("Origin") !== url.origin) fail(403, "请从本站操作");
        return new Response(JSON.stringify({ ok: true }), {
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie":
              "archive_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0",
          },
        });
      }
      if (url.pathname.startsWith("/api/")) await authorize(req, env);
      const result = url.pathname.startsWith("/api/")
        ? await api(req, env)
        : await env.ASSETS.fetch(req);
      const response = new Response(result.body, result);
      response.headers.set("X-Content-Type-Options", "nosniff");
      response.headers.set("Referrer-Policy", "no-referrer");
      response.headers.set("X-Frame-Options", "DENY");
      response.headers.set("Cache-Control", "private, no-store");
      response.headers.set(
        "Content-Security-Policy",
        "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
      );
      return response;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error("Archive request failed", e);
      return json(
        {
          error:
            "操作未完成，请稍后重试。若是首次部署，请检查 D1、R2 绑定和数据库迁移。",
        },
        500,
      );
    }
  },
};
