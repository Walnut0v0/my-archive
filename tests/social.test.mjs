import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

test("social extraction resolves share links and returns real post dates, text and media", async () => {
  const code = await build({
    stdin: {
      contents: `import { readSocialMetadata,stateJson } from './worker/social'; export default {async fetch(req) { const u=new URL(req.url); return Response.json(u.pathname==='/state'?stateJson(await req.text()):await readSocialMetadata(u.searchParams.get('url'))); }}`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
  });
  const noteId = "a".repeat(24);
  const itemId = "1234567890123456789";
  const time = Date.UTC(2023, 11, 31, 18);
  const calls = [];
  let attempts = 0;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: code.outputFiles[0].text,
      compatibilityDate: "2026-08-01",
      outboundService: async (req) => {
        const u = new URL(req.url);
        calls.push(u);
        if (u.hostname === "cloudflare-dns.com")
          return Response.json({
            Answer: [{ type: 1, data: "93.184.216.34" }],
          });
        if (u.hostname === "mapp.api.weibo.cn")
          return new Response(null, {
            status: 302,
            headers: { Location: "https://m.weibo.cn/status/123456789" },
          });
        if (u.hostname === "passport.weibo.com")
          return new Response("visitor", {
            headers: {
              "Set-Cookie": "SUB=anonymous-test-visitor; Path=/; Secure",
            },
          });
        if (u.hostname === "weibo.com") {
          assert.match(req.headers.get("Cookie"), /SUB=anonymous-test-visitor/);
          if (u.pathname.endsWith("/longtext"))
            return Response.json({
              data: { longTextContent: "完整正文<br>下一行 &amp; 符号" },
            });
          return Response.json({
            idstr: "123456789",
            user: { screen_name: "微博作者", id: 123 },
            created_at: "Sun Dec 31 18:00:00 +0000 2023",
            text_raw: "短正文",
            isLongText: true,
            pic_ids: ["a"],
            pic_infos: {
              a: { largest: { url: "https://test.sinaimg.cn/full.jpg" } },
            },
          });
        }
        if (u.hostname === "xhslink.cn") {
          if (u.pathname === "/bad")
            return new Response(null, {
              status: 302,
              headers: { Location: "http://127.0.0.1/private" },
            });
          return new Response(null, {
            status: 302,
            headers: {
              Location: `https://www.xiaohongshu.com/discovery/item/${noteId}?xsec_token=A%2BB%3D&xsec_source=pc_share`,
            },
          });
        }
        if (u.hostname === "www.xiaohongshu.com") {
          const mobile = u.pathname === "/discovery/item/" + noteId;
          if (!mobile) assert.equal(u.pathname, "/explore/" + noteId);
          if (!mobile && u.searchParams.has("mobile")) return new Response("login");
          assert.equal(u.searchParams.get("xsec_token"), "A+B=");
          if (u.searchParams.get("missing") || u.searchParams.get("reader"))
            return new Response("<html>登录</html>");
          return new Response(
            `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"${noteId}":{"note":{"noteId":"${noteId}","title":"小红书标题","desc":"正文 undefined 保留","time":${time},"user":{"nickname":"小红书作者"},"imageList":[{"urlDefault":"https://test.xhscdn.com/a.jpg"}],"video":{"media":{"stream":{"h264":[{"masterUrl":"https://test.xhscdn.com/a.mp4"}]}}}}}},"unused":undefined}}</script>`,
          );
        }
        if (u.hostname === "r.jina.ai") {
          assert.equal(req.headers.get("Cookie"), null);
          assert.equal(req.headers.get("Authorization"), null);
          assert.equal(req.headers.get("X-Return-Format"), "html");
          assert.equal(req.headers.get("DNT"), "1");
          const target = new URL(u.pathname.slice(1) + u.search);
          assert.equal(target.hostname, "www.xiaohongshu.com");
          assert.equal(target.pathname, "/discovery/item/" + noteId);
          if (target.searchParams.get("missing"))
            return new Response("unavailable", { status: 429, headers: { "Retry-After": "60" } });
          if (target.searchParams.has("retry") && ++attempts === 1)
            return Response.json({retryAfter: 1}, { status: 429 });
          assert.equal(target.searchParams.get("xsec_token"), "A+B=");
          return new Response(
            `<script>window.__INITIAL_STATE__={"comments":{"originalCommentIds":new Set([])},"literal":"new Set([]) undefined","note":{"noteDetailMap":{"${noteId}":{"note":{"noteId":"${noteId}","title":"备用页面标题","desc":"备用页面正文","time":${time},"user":{"nickname":"原作者"},"imageList":[]}}}}}</script>`,
          );
        }
        if (u.hostname === "v.douyin.com")
          return new Response(null, {
            status: 302,
            headers: {
              Location: `https://www.iesdouyin.com/share/video/${itemId}/`,
            },
          });
        if (u.hostname === "www.iesdouyin.com")
          return new Response("<html>分享页</html>");
        if (u.hostname === "live.douyin.com")
          return new Response("anonymous guest", {
            headers: [
              ["Set-Cookie", "ttwid=test-guest; Secure"],
              ["Set-Cookie", "UIFID_TEMP=test-uifid; Secure"],
            ],
          });
        if (u.hostname === "www.douyin.com") {
          assert.equal(u.searchParams.get("aweme_id"), itemId);
          assert.equal(u.searchParams.get("uifid"), "test-uifid");
          assert.equal(u.searchParams.get("a_bogus"), null);
          assert.match(
            u.searchParams.get("x-secsdk-web-signature"),
            /^[a-f0-9]{32}$/,
          );
          assert.equal(
            req.headers.get("x-secsdk-web-signature"),
            u.searchParams.get("x-secsdk-web-signature"),
          );
          return Response.json({
            aweme_detail: {
              aweme_id: itemId,
              desc: "抖音正文 #标签",
              create_time: time / 1000,
              author: { nickname: "抖音作者", sec_uid: "author" },
              video: {
                cover: { url_list: ["https://test.douyinpic.com/a.jpg"] },
                play_addr: { url_list: ["https://test.douyinvod.com/a.mp4"] },
              },
            },
          });
        }
        throw Error("Unexpected request: " + u.hostname + u.pathname);
      },
    }),
  );
  const get = async (url) =>
    (
      await mf.dispatchFetch(
        "https://archive.example/?" + new URLSearchParams({ url }),
      )
    ).json();
  try {
    const weibo = await get("https://mapp.api.weibo.cn/fx/test.html");
    assert.equal(weibo.author, "微博作者");
    assert.equal(weibo.content, "完整正文\n下一行 & 符号");
    assert.equal(weibo.published_date, "2024-01-01");
    assert.equal(weibo.images.length, 1);
    assert.ok(!calls.some((u) => u.hostname === "m.weibo.cn"));
    const xhs = await get("https://xhslink.cn/o/test");
    assert.equal(xhs.author, "小红书作者");
    assert.equal(xhs.content, "正文 undefined 保留");
    assert.equal(xhs.published_date, "2024-01-01");
    assert.equal(xhs.videos.length, 1);
    const viaReader = await get(
      `https://www.xiaohongshu.com/explore/${noteId}?reader=1&xsec_token=A%2BB%3D&xsec_source=pc_share`,
    );
    assert.equal(viaReader.published_date, "2024-01-01");
    assert.equal(viaReader.title, "备用页面标题");
    assert.equal(viaReader.author, "原作者");
    assert.match(viaReader.method, /备用读取/);
    const douyin = await get("https://v.douyin.com/test/");
    assert.equal(douyin.author, "抖音作者");
    assert.equal(douyin.published_date, "2024-01-01");
    assert.equal(douyin.videos.length, 1);
    const fallback = await get(
      `77 【分享标题 - 分享作者 | 小红书】 https://www.xiaohongshu.com/explore/${noteId}?missing=1`,
    );
    assert.equal(fallback.title, "分享标题");
    assert.equal(fallback.author, "分享作者");
    assert.equal(fallback.published_date, "");
    assert.ok(fallback.message);
    assert.match(fallback.message, /限流/);
    const direct = "https://www.xiaohongshu.com/explore/" + noteId + "?xsec_token=A%2BB%3D";
    const mobile = await get(direct + "&mobile=1");
    assert.equal(mobile.method, "小红书移动分享页");
    const retry = await get(direct + "&reader=1&retry=1");
    assert.equal(attempts, 2);
    assert.equal(retry.published_date, "2024-01-01");
    const bad = await get("https://xhslink.cn/bad");
    assert.ok(bad.message);
    assert.ok(!calls.some((u) => u.hostname === "127.0.0.1"));
    const state = await (
      await mf.dispatchFetch("https://archive.example/state", {
        method: "POST",
        body: '{"text":"undefined \\\"仍在字符串里 new Set([])","absent":undefined,"set":new Set(["a", "b"])}',
      })
    ).json();
    assert.equal(state.absent, null);
    assert.equal(state.text, 'undefined "仍在字符串里 new Set([])');
    assert.deepEqual(state.set, ["a", "b"]);
  } finally {
    await mf.dispose();
  }
});
