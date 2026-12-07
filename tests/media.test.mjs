import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { JSDOM } from "jsdom";

test("long images open as scrollable readers, reset at next image and return", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "https://archive.example",
  });
  for (const k of [
    "window",
    "document",
    "HTMLElement",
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
  const React = await import("react");
  const { render, screen, fireEvent, cleanup, act } =
    await import("@testing-library/react");
  await mkdir(".wrangler/test-media", { recursive: true });
  await build({
    entryPoints: ["src/Media.tsx"],
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    jsx: "automatic",
    outfile: ".wrangler/test-media/media.mjs",
  });
  const { ImageThumbnail, Lightbox, entryMedia } = await import(
    pathToFileURL(path.resolve(".wrangler/test-media/media.mjs")).href
  );
  const images = [
    { id: "long", name: "长图测试", mime: "image/png", size: 1 },
    { id: "normal", name: "普通图测试", mime: "image/png", size: 1 },
  ];
  const loaded = (img, w, h) => {
    Object.defineProperties(img, {
      naturalWidth: { value: w, configurable: true },
      naturalHeight: { value: h, configurable: true },
    });
    fireEvent.load(img);
  };
  try {
    const thumb = render(
      React.createElement(ImageThumbnail, { photo: images[0] }),
    );
    loaded(screen.getByRole("img"), 1000, 12000);
    assert.ok(thumb.container.querySelector(".long-image-preview"));
    assert.ok(screen.getByText("长图"));
    cleanup();
    let returns = 0;
    function Harness() {
      const [index, change] = React.useState(0);
      return React.createElement(Lightbox, {
        state: { images, index },
        change,
        close() {
          returns++;
        },
      });
    }
    const view = render(React.createElement(Harness));
    loaded(screen.getByRole("img"), 1000, 12000);
    assert.ok(view.container.querySelector(".long-image-reader"));
    const area = screen.getByLabelText("长图阅读区域");
    area.scrollTop = 5000;
    fireEvent.click(screen.getByLabelText("下一张"));
    loaded(screen.getByRole("img"), 1200, 800);
    assert.equal(area.scrollTop, 0);
    assert.equal(view.container.querySelector(".long-image-reader"), null);
    fireEvent.click(screen.getByLabelText("上一张"));
    loaded(screen.getByRole("img"), 1000, 12000);
    assert.equal(area.scrollTop, 0);
    assert.ok(view.container.querySelector(".long-image-reader"));
    fireEvent.click(screen.getByLabelText("返回收藏"));
    assert.equal(returns, 1);
    await act(async () => fireEvent.keyDown(window, { key: "Escape" }));
    assert.equal(returns, 2);
    const merged = entryMedia({
      id: "entry",
      images,
      source_data: [
        { platform: "微博", images: ["https://test.sinaimg.cn/a.jpg"] },
      ],
    });
    assert.equal(merged[2].url, "/api/source-images/entry/0/0");
    assert.equal(merged.length, 3);
  } finally {
    cleanup();
    dom.window.close();
  }
});
