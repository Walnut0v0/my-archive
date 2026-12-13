import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFile } from "node:fs/promises";

test("password sessions, CRUD, search, private image storage and export", async () => {
  let readerCalls = 0;
  let readerUnavailable = false;
  const cachedNoteId = "b".repeat(24);
  const bundle = await build({
    entryPoints: ["worker/index.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-08-01",
      d1Databases: ["DB"],
      r2Buckets: ["IMAGES"],
      bindings: {
        ARCHIVE_PASSWORD: "test-only-password",
        SESSION_SECRET: "test-only-session-secret-32-characters",
      },
      serviceBindings: { ASSETS: () => new Response("static shell") },
      outboundService: async (req) => {
        const u = new URL(req.url);
        if (u.hostname === "cloudflare-dns.com")
          return Response.json({
            Answer:
              u.searchParams.get("type") === "AAAA"
                ? []
                : [{ type: 1, data: "93.184.216.34" }],
          });
        if (u.hostname === "example.org") {
          if (u.pathname === "/redirect")
            return new Response(null, {
              status: 302,
              headers: { Location: "http://127.0.0.1/private" },
            });
          return new Response(
            '<html><head><title>普通标题</title><meta property="og:title" content="测试 &amp; 自动标题"><meta name="author" content="测试作者"></head></html>',
            { headers: { "Content-Type": "text/html" } },
          );
        }
        if (u.hostname === "www.xiaohongshu.com")
          return new Response("<html>登录</html>");
        if (u.hostname === "r.jina.ai") {
          readerCalls++;
          if (readerUnavailable)
            return new Response("Rate limited", { status: 429 });
          return new Response(
            `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"${cachedNoteId}":{"note":{"noteId":"${cachedNoteId}","title":"缓存测试","desc":"正文","time":1704124800000,"user":{"nickname":"作者"}}}}}}</script>`,
          );
        }
        if (u.hostname === "test.sinaimg.cn" && u.pathname === "/mw1024/a.png")
          return new Response(Uint8Array.of(1), { headers: { "Content-Type": "image/png" } });
        if (u.hostname === "test.sinaimg.cn")
          return new Response(Uint8Array.from([137, 80, 78, 71]), {
            headers: { "Content-Type": "image/png" },
          });
        throw new Error("Unexpected external request: " + u.hostname);
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    await db.exec(
      (await readFile("migrations/0001_archive.sql", "utf8")).replace(
        /\n/g,
        " ",
      ),
    );
    await db
      .prepare(
        "INSERT INTO entries(id,type,title,url,created_at,updated_at) VALUES('legacy','material','旧收藏','https://weibo.com/legacy','2020-01-01','2020-01-01')",
      )
      .run();
    await db.exec(
      (await readFile("migrations/0002_sources_dates.sql", "utf8")).replace(
        /\n/g,
        " ",
      ),
    );
    assert.equal(
      JSON.parse(
        (
          await db
            .prepare("SELECT links FROM entries WHERE id='legacy'")
            .first()
        ).links,
      )[0].platform,
      "微博",
    );
    await db.prepare("DELETE FROM entries WHERE id='legacy'").run();
    await db
      .prepare(
        "INSERT INTO entries(id,type,title,content,created_at,updated_at) VALUES('migration-fiction','fiction','旧文稿','旧正文','2020-01-01','2020-01-01')",
      )
      .run();
    await db.exec(
      (await readFile("migrations/0003_chapters.sql", "utf8")).replace(
        /\n/g,
        " ",
      ),
    );
    assert.equal(
      (
        await db
          .prepare(
            "SELECT content FROM chapters WHERE entry_id='migration-fiction'",
          )
          .first()
      ).content,
      "旧正文",
    );
    await db.prepare("DELETE FROM entries WHERE id='migration-fiction'").run();
    await db.exec(await readFile("migrations/0004_source_data.sql", "utf8"));
    const request = async (path, opts = {}) => {
      if (opts.body instanceof FormData) {
        const serialized = new Request("https://archive.test", {
          method: "POST",
          body: opts.body,
        });
        opts = {
          ...opts,
          body: new Uint8Array(await serialized.arrayBuffer()),
          headers: {
            ...opts.headers,
            "Content-Type": serialized.headers.get("content-type"),
          },
        };
      }
      return mf.dispatchFetch("https://archive.test" + path, opts);
    };
    assert.equal((await request("/api/stats")).status, 401);
    assert.equal((await request("/")).status, 200);
    assert.equal(
      (
        await request("/api/login", {
          method: "POST",
          headers: { Origin: "https://evil.test" },
          body: JSON.stringify({ password: "test-only-password" }),
        })
      ).status,
      403,
    );
    const login = async (password) =>
      request("/api/login", {
        method: "POST",
        headers: { Origin: "https://archive.test" },
        body: JSON.stringify({ password }),
      });
    assert.equal((await login("wrong")).status, 401);
    const logged = await login("test-only-password");
    assert.equal(logged.status, 200);
    const setCookie = logged.headers.get("set-cookie");
    assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/);
    const cookie = setCookie.split(";")[0];
    const api = async (path, opts = {}) => {
      const res = await request("/api" + path, {
        ...opts,
        headers: {
          Cookie: cookie,
          Origin: "https://archive.test",
          ...opts.headers,
        },
      });
      return { status: res.status, data: await res.json() };
    };
    const record = {
      type: "fiction",
      title: "测试文稿",
      author: "作者",
      url: "https://example.com/story",
      notes: "私人笔记",
      content: "一段完整的正文。\n第二段正文。",
      tags: ["角色A", "测试"],
      starred: true,
    };
    const created = await api("/entries", {
      method: "POST",
      body: JSON.stringify(record),
    });
    assert.equal(created.status, 201);
    const id = created.data.id;
    assert.equal((await api("/entries?q=第二段")).data.items[0].id, id);
    assert.equal(
      (await api("/entries?tag=角色A&type=fiction&starred=1")).data.items
        .length,
      1,
    );
    assert.equal((await api("/entries?q=%")).data.items.length, 0);
    assert.equal(
      (
        await api("/entries", {
          method: "POST",
          body: JSON.stringify({ ...record, url: "javascript:alert(1)" }),
        })
      ).status,
      400,
    );
    await api("/entries/" + id, {
      method: "PUT",
      body: JSON.stringify({ ...record, title: "已修改标题" }),
    });
    assert.equal((await api("/entries")).data.items[0].title, "已修改标题");
    const form = new FormData();
    form.set(
      "file",
      new Blob(
        [Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])],
        { type: "image/png" },
      ),
      "测试.png",
    );
    const uploaded = await api("/entries/" + id + "/images", {
      method: "POST",
      body: form,
    });
    assert.equal(uploaded.status, 201);
    const imageId = uploaded.data.id;
    assert.equal((await request("/api/images/" + imageId)).status, 401);
    const image = await request("/api/images/" + imageId, {
      headers: { Cookie: cookie },
    });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.equal((await image.arrayBuffer()).byteLength, 12);
    assert.equal((await api("/stats")).data.bytes, 12);
    const invalid = new FormData();
    invalid.set(
      "file",
      new Blob(['<svg onload="alert(1)"></svg>'], { type: "image/png" }),
      "fake.png",
    );
    assert.equal(
      (
        await api("/entries/" + id + "/images", {
          method: "POST",
          body: invalid,
        })
      ).status,
      400,
    );
    const sources = [
      { platform: "微博", url: "https://weibo.com/1" },
      { platform: "微博", url: "https://weibo.com/2" },
      { platform: "自定义平台", url: "https://example.org/3" },
    ];
    await api("/entries/" + id, {
      method: "PUT",
      body: JSON.stringify({
        ...record,
        links: sources,
        backup_url: "https://weibo.com/backup",
        published_date: "2020-02",
        source_data: [
          {
            originalUrl: sources[0].url,
            resolvedUrl: sources[0].url,
            platform: "微博",
            postId: "post123",
            publishedAt: "2020-02-03T10:00:00Z",
            published_date: "2020-02-03",
            method: "微博原帖数据",
            images: ["https://test.sinaimg.cn/large/a.png"],
            videos: [],
            fieldSources: { publishedAt: "微博原帖数据" },
          },
        ],
      }),
    });
    let saved = (await api("/entries")).data.items[0];
    assert.deepEqual(saved.links, sources);
    assert.equal(saved.backup_url, "https://weibo.com/backup");
    assert.equal(saved.published_date, "2020-02");
    assert.equal(saved.source_data[0].postId, "post123");
    assert.equal(
      (await api("/entries/" + id)).data.source_data[0].publishedAt,
      "2020-02-03T10:00:00Z",
    );
    assert.equal((await request(`/api/source-images/${id}/0/0`)).status, 401);
    const sourceImage = await request(`/api/source-images/${id}/0/0`, {
      headers: { Cookie: cookie },
    });
    const preview = await request(`/api/source-images/${id}/0/0?preview=1`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await preview.arrayBuffer()).byteLength, 1);
    assert.equal(sourceImage.status, 200);
    assert.equal((await sourceImage.arrayBuffer()).byteLength, 4);
    assert.equal(
      (await api("/export")).data.entries.find((e) => e.id === id)
        .source_data[0].postId,
      "post123",
    );
    assert.equal((await api("/stats")).data.bytes, 12);
    assert.equal(
      (await api("/entries?basis=published&from=2020-02-29&to=2020-02-29")).data
        .items.length,
      1,
    );
    assert.equal(
      (await api("/entries?basis=published&from=2020-03-01")).data.items.length,
      0,
    );
    assert.equal(
      (
        await api("/entries/" + id, {
          method: "PUT",
          body: JSON.stringify({ ...record, published_date: "2021-02-29" }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await api("/entries/" + id, {
          method: "PUT",
          body: JSON.stringify({ ...record, published_date: "2020-13" }),
        })
      ).status,
      400,
    );
    const yearId = (
      await api("/entries", {
        method: "POST",
        body: JSON.stringify({ ...record, published_date: "2019" }),
      })
    ).data.id;
    assert.deepEqual(
      (await api("/entries?basis=published&order=oldest")).data.items.map(
        (e) => e.published_date,
      ),
      ["2019", "2020-02"],
    );
    assert.equal(
      (await api("/entries?basis=published&from=2019-06-01&to=2019-06-01")).data
        .items[0].id,
      yearId,
    );
    await api("/entries/" + yearId, { method: "DELETE" });
    const materialId = (
      await api("/entries", {
        method: "POST",
        body: JSON.stringify({
          ...record,
          type: "material",
          tags: ["测试", "物料独有"],
        }),
      })
    ).data.id;
    const artId = (
      await api("/entries", {
        method: "POST",
        body: JSON.stringify({
          ...record,
          type: "art",
          tags: ["测试", "同人图独有"],
        }),
      })
    ).data.id;
    const grouped = (await api("/stats")).data.tags;
    assert.equal(
      grouped.find((t) => t.name === "测试" && t.tag_group === "material")
        .count,
      1,
    );
    assert.equal(
      grouped.find((t) => t.name === "测试" && t.tag_group === "fanwork").count,
      2,
    );
    assert.equal(
      grouped.find((t) => t.name === "物料独有" && t.tag_group === "fanwork"),
      undefined,
    );
    assert.deepEqual(
      (await api("/entries?tag=测试&tag_group=material")).data.items.map(
        (e) => e.id,
      ),
      [materialId],
    );
    assert.deepEqual(
      new Set(
        (await api("/entries?tag=测试&tag_group=fanwork")).data.items.map(
          (e) => e.type,
        ),
      ),
      new Set(["fiction", "art"]),
    );
    await api("/entries/" + materialId, { method: "DELETE" });
    await api("/entries/" + artId, { method: "DELETE" });
    const videoData = Uint8Array.from([
      0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0,
    ]);
    const videoForm = new FormData();
    videoForm.set(
      "file",
      new Blob([videoData], { type: "video/mp4" }),
      "movie.mp4",
    );
    const uploadedVideo = await api("/entries/" + id + "/images", {
      method: "POST",
      body: videoForm,
    });
    assert.equal(uploadedVideo.status, 201);
    assert.equal(uploadedVideo.data.mime, "video/mp4");
    const range = await request("/api/images/" + uploadedVideo.data.id, {
      headers: { Cookie: cookie, Range: "bytes=4-11" },
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get("content-range"), "bytes 4-11/16");
    assert.equal(
      new TextDecoder().decode(await range.arrayBuffer()),
      "ftypisom",
    );
    const invalidRange = await request("/api/images/" + uploadedVideo.data.id, {
      headers: { Cookie: cookie, Range: "bytes=50-60" },
    });
    assert.equal(invalidRange.status, 416);
    assert.equal((await api("/stats")).data.bytes, 28);
    const titleResult = await api("/metadata", {
      method: "POST",
      body: JSON.stringify({ url: "https://example.org/item" }),
    });
    assert.equal(titleResult.data.title, "测试 & 自动标题");
    assert.equal(titleResult.data.author, "测试作者");
    const cachedUrl = "https://www.xiaohongshu.com/explore/" + cachedNoteId;
    const metadataFor = (refresh) =>
      api("/metadata", {
        method: "POST",
        body: JSON.stringify({ url: cachedUrl, refresh }),
      });
    assert.equal((await metadataFor(false)).data.published_date, "2024-01-02");
    assert.equal(readerCalls, 1);
    readerUnavailable = true;
    assert.equal((await metadataFor(false)).data.published_date, "2024-01-02");
    assert.equal(readerCalls, 1);
    const retained = await metadataFor(true);
    assert.equal(retained.data.published_date, "2024-01-02");
    assert.ok(retained.data.warnings.some((w) => w.includes("此前")));
    assert.equal(readerCalls, 4); // Initial success, refresh and two bounded retries.
    const redirected = await api("/metadata", {
      method: "POST",
      body: JSON.stringify({ url: "https://example.org/redirect" }),
    });
    assert.equal(redirected.data.title, "");
    const metadata = await api("/metadata", {
      method: "POST",
      body: JSON.stringify({ url: "http://127.0.0.1/admin" }),
    });
    assert.equal(metadata.data.title, "");
    const backup = (await api("/export")).data;
    assert.equal(backup.entries[0].content, record.content);
    assert.equal(backup.entries[0].images[0].id, imageId);
    assert.equal(
      (await api("/entries/" + id, { method: "DELETE" })).status,
      200,
    );
    assert.equal((await api("/stats")).data.total, 0);
    assert.equal((await api("/stats")).data.bytes, 0);
    assert.equal(
      (await request("/api/images/" + imageId, { headers: { Cookie: cookie } }))
        .status,
      404,
    );
    const fullChapters = [
      { title: "首章", content: "甲 ".repeat(1200) },
      { title: "次章", content: "乙\n丙" },
    ];
    const novelId = (
      await api("/entries", {
        method: "POST",
        body: JSON.stringify({
          ...record,
          content: "",
          chapters: fullChapters,
        }),
      })
    ).data.id;
    let novel = (await api("/entries")).data.items[0];
    assert.equal(novel.chapter_count, 2);
    assert.equal(novel.word_count, 1202);
    assert.equal(novel.chapters, undefined);
    assert.ok(novel.content.length <= 1000);
    let detail = (await api("/entries/" + novelId)).data;
    assert.equal(detail.chapters.length, 2);
    assert.equal(detail.chapters[0].content, fullChapters[0].content.trim());
    assert.equal((await api("/entries?q=乙")).data.items[0].id, novelId);
    await api("/entries/" + novelId, {
      method: "PATCH",
      body: JSON.stringify({ starred: false }),
    });
    assert.equal(
      (await api("/entries/" + novelId)).data.chapters[0].content,
      fullChapters[0].content.trim(),
    );
    await api("/entries/" + novelId, {
      method: "PUT",
      body: JSON.stringify({
        ...detail,
        chapters: [detail.chapters[1], detail.chapters[0]],
      }),
    });
    detail = (await api("/entries/" + novelId)).data;
    assert.equal(detail.chapters[0].title, "次章");
    assert.equal(detail.word_count, 1202);
    assert.equal((await api("/export")).data.entries[0].chapters.length, 2);
    await api("/entries/" + novelId, {
      method: "PUT",
      body: JSON.stringify({ ...detail, chapters: [detail.chapters[0]] }),
    });
    assert.equal((await api("/entries")).data.items[0].chapter_count, 1);
    await api("/entries/" + novelId, { method: "DELETE" });
    assert.equal(
      (await db.prepare("SELECT COUNT(*) AS n FROM chapters").first()).n,
      0,
    );
  } finally {
    await mf.dispose();
  }
});
