import { decodeHTML } from "entities";
import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { platformFor } from "../src/model";
import { parseSharedText } from "../src/share";
import type { SourceMetadata } from "../src/source";
import { publicHost, validUrl, readPageMetadata } from "./metadata";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0";
const MOBILE =
  "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const urls = (values: unknown[]) =>
  [
    ...new Set(
      values.filter(
        (s): s is string => typeof s === "string" && /^https?:\/\//.test(s),
      ),
    ),
  ].slice(0, 50);
const plain = (s: string) =>
  decodeHTML(s.replace(/<br\s*\/?\s*>/gi, "\n").replace(/<[^>]*>/g, "")).trim();

// Requests are bounded and redirects are checked before forwarding. Visitor cookies
// belong to this one extraction and are never sent to an unrelated redirect host.
class RateLimited extends Error {
  constructor(message: string, readonly seconds: number) { super(message); }
}
export class PlatformHttp {
  signal: AbortSignal;
  checked = new Set<string>();
  constructor(signal: AbortSignal) {
    this.signal = signal;
  }
  async get(
    raw: string,
    init: RequestInit = {},
    allowed?: (url: URL) => boolean,
    stopAt?: (url: URL) => boolean,
  ) {
    let u = validUrl(raw);
    const origin = u.origin;
    for (let i = 0; i < 7; i++) {
      if (allowed && !allowed(u)) throw Error("无法读取此媒体地址");
      if (stopAt?.(u)) return { response: new Response(null), url: u.href };
      if (!this.checked.has(u.hostname)) {
        await publicHost(u.hostname);
        this.checked.add(u.hostname);
      }
      const headers = new Headers(init.headers);
      if (!headers.has("User-Agent")) headers.set("User-Agent", UA);
      if (u.origin !== origin) {
        headers.delete("Cookie");
        headers.delete("Authorization");
      }
      const r = await fetch(u, {
        ...init,
        headers,
        redirect: "manual",
        signal: this.signal,
      });
      if (r.status >= 300 && r.status < 400) {
        const location = r.headers.get("Location");
        await r.body?.cancel();
        if (!location) throw Error("链接跳转失败");
        u = validUrl(new URL(location, u).href);
        continue;
      }
      return { response: r, url: u.href };
    }
    throw Error("链接跳转过多");
  }
  async text(raw: string, init: RequestInit = {}) {
    const { response, url } = await this.get(raw, init);
    if (!response.ok) {
      const reader = response.body?.getReader();
      let detail = "";
      try {
        const chunk = await reader?.read();
        if (chunk?.value)
          detail = new TextDecoder()
            .decode(chunk.value.slice(0, 400))
            .slice(0, 300);
      } finally {
        await reader?.cancel();
      }
      const message = "平台暂时未返回内容（HTTP " + response.status + "）" + detail;
      if (response.status === 429) {
        const hint = response.headers.get("Retry-After") ||
          /"retryAfter"\s*:\s*([\d.]+)/.exec(detail)?.[1];
        const seconds = hint && isNaN(Number(hint))
          ? (Date.parse(hint) - Date.now()) / 1000 : Number(hint);
        throw new RateLimited(message, seconds >= 0 ? seconds : 3);
      }
      throw Error(message);
    }
    const reader = response.body?.getReader();
    if (!reader) throw Error("平台未返回内容");
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 4 * 1024 * 1024) throw Error("网页内容过大");
        parts.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const all = new Uint8Array(size);
    let offset = 0;
    for (const p of parts) {
      all.set(p, offset);
      offset += p.length;
    }
    return { text: new TextDecoder().decode(all), response, url };
  }
}

// INITIAL_STATE is data, never executable code. Replace undefined tokens only
// outside JSON strings, preserving descriptions that contain that literal word.
export function stateJson(raw: string) {
  const json = raw.trim().replace(/;$/, "");
  try {
    return JSON.parse(json);
  } catch {
    // Serialized page state may also include undefined and Set literals.
  }
  let result = "",
    quoted = false,
    escaped = false,
    depth = 0;
  const sets: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted) {
      result += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') {
      quoted = true;
      result += c;
    } else if (c === "u" && raw.startsWith("undefined", i)) {
      result += "null";
      i += 8;
    } else {
      const set =
        c === "n" ? /^new Set\(\s*(?=\[)/.exec(raw.slice(i, i + 100)) : null;
      if (set) {
        sets.push(depth);
        i += set[0].length - 1;
      } else if (c === ")" && sets.length) {
        if (sets.pop() !== depth) throw Error("无效的页面数据");
      } else {
        if (c === "[" || c === "{") depth++;
        if (c === "]" || c === "}") depth--;
        result += c;
      }
    }
  }
  if (sets.length) throw Error("无效的页面数据");
  return JSON.parse(result.trim().replace(/;$/, ""));
}
function dateFields(value: string | number) {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    value === "" ||
    (typeof value === "number" && value <= 0)
  )
    return { publishedAt: "", published_date: "" };
  const d = new Date(value);
  if (!Number.isFinite(d.getTime()))
    return { publishedAt: "", published_date: "" };
  return {
    publishedAt: d.toISOString(),
    published_date: new Date(d.getTime() + 8 * 3600000)
      .toISOString()
      .slice(0, 10),
  };
}
export function weiboFields(s: any) {
  const content = s.longTextContent
    ? plain(s.longTextContent)
    : typeof s.text_raw === "string"
      ? s.text_raw.trim()
      : plain(s.text || "");
  const pictures =
    s.pic_ids?.map(
      (id: string) =>
        s.pic_infos?.[id]?.largest?.url ||
        s.pic_infos?.[id]?.original?.url ||
        s.pic_infos?.[id]?.large?.url,
    ) ||
    s.pics?.map((p: any) => p.large?.url || p.url) ||
    [];
  const media = s.page_info?.media_info;
  return {
    title: content.split("\n").find(Boolean)?.slice(0, 200) || "",
    content,
    author: String(s.user?.screen_name || ""),
    authorUrl: s.user?.id ? `https://weibo.com/u/${s.user.id}` : "",
    postId: String(s.idstr || s.id || s.mblogid || ""),
    ...dateFields(s.created_at),
    images: urls(pictures),
    videos: urls([
      media?.stream_url_hd,
      media?.stream_url,
      media?.mp4_720p_mp4,
    ]),
    method: "微博原帖数据",
  };
}
export function xhsFields(note: any) {
  const streams = note.video?.media?.stream;
  return {
    title: String(note.title || "").slice(0, 200),
    content: String(note.desc || ""),
    author: String(note.user?.nickname || note.user?.nickName || ""),
    authorUrl: note.user?.userId
      ? `https://www.xiaohongshu.com/user/profile/${note.user.userId}`
      : "",
    postId: String(note.noteId || note.id || ""),
    ...dateFields(note.time),
    images: urls(
      (note.imageList || []).map(
        (p: any) =>
          p.urlDefault ||
          p.url ||
          p.infoList?.find((x: any) => x.imageScene === "WB_DFT")?.url ||
          p.infoList?.[0]?.url,
      ),
    ),
    videos: urls(
      [...(streams?.h264 || []), ...(streams?.h265 || [])].map(
        (s: any) => s.masterUrl,
      ),
    ),
    method: "小红书原帖数据",
  };
}
export function douyinFields(s: any) {
  return {
    title: String(s.desc || "").slice(0, 200),
    content: String(s.desc || ""),
    author: String(s.author?.nickname || ""),
    authorUrl: s.author?.sec_uid
      ? `https://www.douyin.com/user/${s.author.sec_uid}`
      : "",
    postId: String(s.aweme_id || ""),
    ...dateFields(
      typeof s.create_time === "number" ? s.create_time * 1000 : "",
    ),
    images: urls(
      s.images?.length
        ? s.images.map((x: any) => x.url_list?.[0])
        : s.video?.cover?.url_list?.slice(0, 1) || [],
    ),
    videos: urls([s.video?.play_addr?.url_list?.[0]]),
    method: "抖音原帖数据",
  };
}
function cookies(r: Response) {
  return r.headers
    .getSetCookie()
    .map((s) => s.split(";", 1)[0])
    .join("; ");
}
async function weibo(raw: string, http: PlatformHttp) {
  let id = "",
    resolvedUrl = raw;
  const u = new URL(raw);
  if (u.hostname === "mapp.api.weibo.cn" || u.hostname === "t.cn") {
    const first = await http.get(
      raw,
      { headers: { "User-Agent": MOBILE } },
      undefined,
      (next) =>
        next.hostname === "m.weibo.cn" &&
        /\/(status|detail)\//.test(next.pathname),
    );
    resolvedUrl = first.url;
    await first.response.body?.cancel();
    if (!/\/(status|detail)\//.test(new URL(resolvedUrl).pathname)) {
      const embedded = new URL(resolvedUrl).searchParams.get("url");
      if (embedded) resolvedUrl = embedded;
      else {
        const page = await http.text(resolvedUrl, {
          headers: { "User-Agent": MOBILE },
        });
        resolvedUrl =
          page.text.match(
            /https?:\/\/m\.weibo\.cn\/(?:status|detail)\/[A-Za-z0-9]+/,
          )?.[0] || page.url;
      }
    }
  }
  const target = new URL(resolvedUrl);
  id =
    target.pathname.match(/\/(?:status|detail)\/([A-Za-z0-9]+)/)?.[1] ||
    target.searchParams.get("id") ||
    target.pathname.match(/^\/\d+\/([A-Za-z0-9]+)\/?$/)?.[1] ||
    "";
  if (!id) throw Error("未识别到微博原帖");
  const visitor = await http.text(
    "https://passport.weibo.com/visitor/genvisitor2",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: "https://weibo.com/",
      },
      body: "cb=visitor_gray_callback&tid=&from=weibo",
    },
  );
  const headers = {
    Cookie: cookies(visitor.response),
    Referer: "https://weibo.com/",
    "X-Requested-With": "XMLHttpRequest",
  };
  const page = await http.text(
    "https://weibo.com/ajax/statuses/show?id=" + encodeURIComponent(id),
    { headers },
  );
  const s = JSON.parse(page.text);
  if (s.isLongText && !s.longTextContent) {
    try {
      const long = JSON.parse(
        (
          await http.text(
            "https://weibo.com/ajax/statuses/longtext?id=" +
              encodeURIComponent(id),
            { headers },
          )
        ).text,
      );
      s.longTextContent = long.data?.longTextContent || "";
    } catch {
      /* The available short text remains usable. */
    }
  }
  if (!s.user) throw Error("微博暂时无法读取此原帖");
  return {
    ...weiboFields(s),
    resolvedUrl: `https://m.weibo.cn/status/${s.idstr || s.id || id}`,
  };
}
export function readXhsNote(html: string, id: string) {
  const match = html.match(
    /window\.__INITIAL_STATE__\s*=\s*([\s\S]*?)<\/script>/,
  );
  if (!match) throw Error("小红书暂时无法读取此原帖");
  const state = stateJson(match[1]);
  const note =
    state.note?.noteDetailMap?.[id]?.note || state.noteData?.data?.noteData;
  if (
    !note ||
    (!note.title && !note.desc) ||
    (note.noteId && String(note.noteId) !== id)
  )
    throw Error("小红书暂时无法读取此原帖");
  return note;
}
async function readSharedPage(shared: URL, http: PlatformHttp) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await http.text("https://r.jina.ai/" + shared.href, {
        headers: { "X-Return-Format": "html", "X-Timeout": "12", DNT: "1" },
      });
    } catch (error) {
      if (!(error instanceof RateLimited) || attempt >= 2 || error.seconds > 6)
        throw error;
      const delay = Math.max(1, error.seconds) * 1000 + 250;
      http.signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(http.signal.reason);
        };
        const timer = setTimeout(() => {
          http.signal.removeEventListener("abort", abort);
          resolve();
        }, delay);
        http.signal.addEventListener("abort", abort, { once: true });
      });
    }
  }
}
async function xhs(raw: string, http: PlatformHttp) {
  const notePath =
    /\/(?:explore|discovery\/item|user\/profile\/[a-f0-9]+)\/([a-f0-9]+)/i;
  const initial = await http.get(
    raw,
    {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1 Edg/132.0.0.0",
        origin: "https://www.xiaohongshu.com",
        "x-requested-with": "XMLHttpRequest",
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      },
    },
    undefined,
    (u) =>
      (u.hostname === "xiaohongshu.com" ||
        u.hostname.endsWith(".xiaohongshu.com")) &&
      notePath.test(u.pathname),
  );
  const u = new URL(initial.url);
  const id = u.pathname.match(notePath)?.[1];
  if (!id) throw Error("未识别到小红书原帖");
  const target = new URL("https://www.xiaohongshu.com/explore/" + id);
  target.search = u.search;
  try {
    const page = await http.text(target.href, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/55.0.2883.87 UBrowser/6.2.4098.3 Safari/537.36",
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
      },
    });
    return {
      ...xhsFields(readXhsNote(page.text, id)),
      postId: id,
      resolvedUrl: target.href,
    };
  } catch {
    // Only publicly shared Xiaohongshu posts can use this anonymous HTML reader.
    // Never forward archive sessions, platform cookies or API credentials.
    const shared = new URL(`https://www.xiaohongshu.com/discovery/item/${id}`);
    shared.search = u.search;
    try {
      const mobile = await http.text(shared.href, {
        headers: { "User-Agent": MOBILE, Accept: "text/html" },
      });
      return {
        ...xhsFields(readXhsNote(mobile.text, id)),
        postId: id,
        resolvedUrl: target.href,
        method: "小红书移动分享页",
      };
    } catch {
      http.signal.throwIfAborted();
    }
    const page = await readSharedPage(shared, http);
    return {
      ...xhsFields(readXhsNote(page.text, id)),
      postId: id,
      resolvedUrl: target.href,
      method: "小红书公开页面（备用读取）",
    };
  }
}
async function douyin(raw: string, http: PlatformHttp) {
  const page = await http.text(raw, { headers: { "User-Agent": MOBILE } });
  const id =
    new URL(page.url).pathname.match(
      /\/(?:video|note|share\/video|share\/slides)\/(\d+)/,
    )?.[1] || new URL(page.url).searchParams.get("modal_id");
  if (!id) throw Error("未识别到抖音原帖");
  const route = page.text.match(
    /window\._ROUTER_DATA\s*=\s*([\s\S]*?)<\/script>/,
  );
  if (route) {
    try {
      const state = stateJson(route[1]);
      const info = Object.values(state.loaderData || {})
        .map((x: any) => x.videoInfoRes?.item_list?.[0])
        .find(Boolean);
      if (info?.aweme_id === id)
        return {
          ...douyinFields(info),
          resolvedUrl: `https://www.douyin.com/video/${id}`,
        };
    } catch {
      /* Fall through to the public detail API. */
    }
  }
  const guest = await http.text("https://live.douyin.com/");
  const cookie = cookies(guest.response);
  const uifid = cookie.match(/(?:^|; )UIFID(?:_TEMP)?=([^;]+)/)?.[1] || "";
  const token = Array.from(
    crypto.getRandomValues(new Uint8Array(184)),
    (n) =>
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[
        n % 64
      ],
  ).join("");
  const params = new URLSearchParams({
    device_platform: "webapp",
    aid: "6383",
    channel: "channel_pc_web",
    pc_client_type: "1",
    publish_video_strategy_type: "2",
    pc_libra_divert: "Windows",
    version_code: "290100",
    version_name: "29.1.0",
    cookie_enabled: "true",
    screen_width: "1920",
    screen_height: "1080",
    browser_language: "zh-CN",
    browser_platform: "Win32",
    browser_name: "Edge",
    browser_version: "130.0.0.0",
    browser_online: "true",
    engine_name: "Blink",
    engine_version: "130.0.0.0",
    os_name: "Windows",
    os_version: "10",
    cpu_core_num: "12",
    device_memory: "8",
    platform: "PC",
    downlink: "10",
    effective_type: "4g",
    round_trip_time: "100",
    msToken: token,
    aweme_id: id,
    uifid,
  });
  params.set("timestamp", String(Math.floor(Date.now() / 1000)));
  // The public visitor endpoint accepts webSign. An unrelated a_bogus SDK
  // signature makes the endpoint return an empty response instead.
  const signature = bytesToHex(
    md5(
      new TextEncoder().encode(
        `${uifid}_${params.get("timestamp")}_A96D855A08C0A9707F8BEF0D9A527E4E_${params}`,
      ),
    ),
  );
  params.set("x-secsdk-web-signature", signature);
  const signed = "https://www.douyin.com/aweme/v1/web/aweme/detail/?" + params;
  const signedParams = new URL(signed).searchParams;
  const detail = JSON.parse(
    (
      await http.text(signed, {
        headers: {
          Cookie: cookie + "; msToken=" + token,
          Referer: `https://www.douyin.com/video/${id}`,
          uifid,
          "x-secsdk-web-signature":
            signedParams.get("x-secsdk-web-signature") || "",
          "x-secsdk-web-expire": signedParams.get("timestamp") || "",
        },
      })
    ).text,
  );
  if (!detail.aweme_detail || String(detail.aweme_detail.aweme_id) !== id)
    throw Error("抖音暂时无法读取此原帖");
  return {
    ...douyinFields(detail.aweme_detail),
    resolvedUrl: `https://www.douyin.com/video/${id}`,
  };
}
export async function readSocialMetadata(
  raw: string,
  onError?: (error: unknown) => void,
): Promise<SourceMetadata> {
  const shared = parseSharedText(raw);
  const originalUrl = shared.url || raw;
  const platform = platformFor(originalUrl);
  const result: SourceMetadata = {
    originalUrl,
    resolvedUrl: originalUrl,
    platform,
    postId: "",
    title: shared.title,
    author: shared.author,
    authorUrl: "",
    publishedAt: "",
    published_date: "",
    content: "",
    images: [],
    videos: [],
    method: "分享文案",
  };
  const http = new PlatformHttp(AbortSignal.timeout(25000));
  try {
    if (platform === "微博")
      Object.assign(result, await weibo(originalUrl, http));
    else if (platform === "小红书")
      Object.assign(result, await xhs(originalUrl, http));
    else if (platform === "抖音")
      Object.assign(result, await douyin(originalUrl, http));
    else
      Object.assign(result, await readPageMetadata(originalUrl), {
        method: "网页信息",
      });
    if (!result.title && !result.author && !result.content)
      throw Error("未能读取更多信息");
  } catch (error) {
    onError?.(error);
    result.message = error instanceof RateLimited && platform === "小红书"
      ? "小红书链接已识别，读取服务暂时限流。可先保存，稍后点「重新解析」。"
      : "未能读取完整原帖，链接仍可保存，也可以稍后重新解析。";
  }
  const titleFromShare = !result.title && !!shared.title;
  const authorFromShare = !result.author && !!shared.author;
  result.title ||= shared.title;
  result.author ||= shared.author;
  result.cover = result.videos.length ? result.images[0] || "" : "";
  result.extractionMethod = result.method;
  result.warnings = result.message ? [result.message] : [];
  result.missingFields = ["title", "author", "publishedAt", "content"].filter(
    (k) => !result[k as keyof SourceMetadata],
  );
  result.fieldSources = Object.fromEntries(
    ["title", "author", "publishedAt", "content", "images", "videos"]
      .filter((k) => {
        const value = result[k as keyof SourceMetadata];
        return Array.isArray(value) ? value.length > 0 : !!value;
      })
      .map((k) => [
        k,
        (k === "title" && titleFromShare) || (k === "author" && authorFromShare)
          ? "分享文案"
          : result.method,
      ]),
  );
  return result;
}
