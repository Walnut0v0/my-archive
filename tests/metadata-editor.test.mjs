import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { JSDOM } from "jsdom";

test("metadata fills independent fields, preserves edits and ignores a replaced link", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "https://archive.example",
  });
  for (const k of [
    "window",
    "document",
    "HTMLElement",
    "HTMLInputElement",
    "Node",
    "Event",
    "MutationObserver",
  ])
    globalThis[k] =
      k === "document"
        ? dom.window.document
        : k === "window"
          ? dom.window
          : dom.window[k];
  Object.defineProperty(globalThis, "navigator", {
    value: dom.window.navigator,
    configurable: true,
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  const React = await import("react");
  const { render, screen, fireEvent, waitFor, act, cleanup } =
    await import("@testing-library/react");
  await mkdir(".wrangler/test-metadata-editor", { recursive: true });
  await build({
    entryPoints: ["src/Editor.tsx"],
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    jsx: "automatic",
    outfile: ".wrangler/test-metadata-editor/editor.mjs",
  });
  const { Editor } = await import(
    pathToFileURL(path.resolve(".wrangler/test-metadata-editor/editor.mjs"))
      .href
  );
  const requests = [];
  let savedPayload;
  globalThis.fetch = async (url, opts) => {
    if (url === "/api/metadata")
      return new Promise((resolve) =>
        requests.push({
          url: JSON.parse(opts.body).url,
          resolve: (d) => resolve(Response.json(d)),
        }),
      );
    savedPayload = JSON.parse(opts.body);
    return Response.json({ id: "new-id" });
  };
  const mount = (entry) =>
    render(
      React.createElement(Editor, {
        entry,
        close() {},
        saved: async () => {},
        busy: false,
        setBusy() {},
        tagOptions: { material: [], fanwork: [] },
        knownPlatforms: [],
      }),
    );
  const data = {
    title: "自动标题",
    author: "自动作者",
    published_date: "2024-01-02",
    publishedAt: "2024-01-02T10:00:00Z",
    content: "自动正文",
    platform: "微博",
    postId: "post123",
    images: ["https://test.sinaimg.cn/a.jpg"],
    videos: [],
    method: "原帖数据",
  };
  try {
    mount({
      id: "existing",
      type: "material",
      title: "手写标题",
      author: "手写作者",
      published_date: "2020",
      notes: "私人备注",
      content: "",
      links: [{ platform: "微博", url: "https://weibo.com/1" }],
      tags: [],
      images: [],
    });
    await waitFor(() => assert.equal(requests.length, 1));
    await act(async () => requests[0].resolve(data));
    assert.equal(screen.getByLabelText(/标题 \*/).value, "手写标题");
    assert.equal(screen.getByLabelText("原作者 / 发布者").value, "手写作者");
    assert.equal(screen.getByLabelText("发布日期").value, "2020");
    assert.equal(screen.getByLabelText("原帖正文").value, "自动正文");
    fireEvent.click(screen.getByRole("button", { name: "保存收藏" }));
    await waitFor(() => assert.ok(savedPayload));
    assert.equal(savedPayload.source_data[0].postId, "post123");
    assert.equal(savedPayload.notes, "私人备注");
    assert.equal(savedPayload.published_date, "2020");
    cleanup();
    requests.length = 0;
    savedPayload = undefined;
    mount(null);
    fireEvent.click(
      screen.getByRole("checkbox", { name: "小红书", exact: true }),
    );
    fireEvent.change(screen.getByLabelText("发布日期精度"), {
      target: { value: "month" },
    });
    const shareUrl =
      "https://www.xiaohongshu.com/discovery/item/" +
      "a".repeat(24) +
      "?xsec_token=test-only&xsec_source=pc_share";
    fireEvent.paste(screen.getByLabelText("小红书链接 1"), {
      clipboardData: {
        getData: () => `23 【模拟分享标题 - 模拟作者 | 小红书】 ${shareUrl}`,
        items: [],
      },
    });
    assert.equal(screen.getByLabelText(/标题 \*/).value, "模拟分享标题");
    assert.equal(screen.getByLabelText("原作者 / 发布者").value, "模拟作者");
    await waitFor(() => assert.equal(requests.length, 1));
    assert.ok(screen.getByText("正在读取发布日期…"));
    await act(async () => requests[0].resolve({ ...data, platform: "小红书" }));
    assert.equal(screen.getByLabelText("发布日期").value, "2024-01-02");
    assert.equal(screen.getByLabelText("发布日期精度").value, "day");
    fireEvent.change(screen.getByLabelText("发布日期"), {
      target: { value: "" },
    });
    fireEvent.paste(screen.getByLabelText("小红书链接 1"), {
      clipboardData: {
        getData: () => `23 【模拟分享标题 - 模拟作者 | 小红书】 ${shareUrl}`,
        items: [],
      },
    });
    await waitFor(() => assert.equal(requests.length, 2));
    await act(async () => requests[1].resolve({ ...data, platform: "小红书" }));
    assert.equal(screen.getByLabelText("发布日期").value, "2024-01-02");
    fireEvent.click(screen.getByRole("button", { name: "保存收藏" }));
    await waitFor(() => assert.ok(savedPayload));
    assert.equal(savedPayload.published_date, "2024-01-02");
    cleanup();
    requests.length = 0;
    savedPayload = undefined;
    mount(null);
    fireEvent.click(
      screen.getByRole("checkbox", { name: "微博", exact: true }),
    );
    const link = screen.getByLabelText("微博链接 1");
    fireEvent.change(link, { target: { value: "https://weibo.com/old" } });
    await waitFor(() => assert.equal(requests.length, 1));
    fireEvent.change(link, { target: { value: "https://weibo.com/new" } });
    await act(async () => requests[0].resolve(data));
    assert.equal(screen.getByLabelText(/标题 \*/).value, "");
    assert.equal(screen.getByLabelText("原帖正文").value, "");
    // Saving a link while its new parse is pending is allowed and supplies a title.
    fireEvent.click(screen.getByRole("button", { name: "保存收藏" }));
    await waitFor(() => assert.ok(savedPayload));
    assert.equal(savedPayload.title, "微博收藏");
    assert.equal(savedPayload.links[0].url, "https://weibo.com/new");
    assert.deepEqual(savedPayload.source_data, []);
  } finally {
    cleanup();
    dom.window.close();
  }
});
