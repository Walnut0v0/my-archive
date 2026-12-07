import { useEffect, useRef, useState } from "react";
import {
  X,
  Plus,
  Upload,
  Bookmark,
  LoaderCircle,
  Star,
  Copy,
} from "lucide-react";
import { api } from "./client";
import { parseAo3Html } from "./ao3";
import { ChapterEditor } from "./ChapterEditor";
import { type Chapter, chaptersFor, countCharacters } from "./model";
import { extractSharedUrl, parseSharedText } from "./share";
import type { SourceMetadata } from "./source";
import {
  type Entry,
  type Kind,
  type Photo,
  type SourceLink,
  type TagGroup,
  tagGroupFor,
  platformsFor,
  platformFor,
  publication,
  videoFile,
} from "./model";
const kinds = { material: "物料", fiction: "同人文", art: "同人图" };
export function Editor({
  entry,
  close,
  saved,
  busy,
  setBusy,
  tagOptions,
  knownPlatforms,
}: {
  entry: Entry | null;
  close: () => void;
  saved: () => Promise<void>;
  busy: boolean;
  setBusy: (b: boolean) => void;
  tagOptions: Record<TagGroup, string[]>;
  knownPlatforms: string[];
}) {
  const [draft, setDraft] = useState({
    type: "material" as Kind,
    title: "",
    author: "",
    notes: "",
    content: "",
    starred: false,
    backup_url: "",
    published_date: "",
    ...entry,
  });
  const knownTags = tagOptions[tagGroupFor(draft.type)];
  const [chapters, setChapters] = useState<Chapter[]>(() => {
    const existing = entry ? chaptersFor(entry) : [];
    return existing.length
      ? existing
      : [{ id: crypto.randomUUID(), title: "", content: "" }];
  });
  const [importPreview, setImportPreview] = useState<ReturnType<
    typeof parseAo3Html
  > | null>(null);
  const [importNote, setImportNote] = useState("");
  function applyImport(data: ReturnType<typeof parseAo3Html>) {
    setChapters(data.chapters);
    setDraft((d) => ({
      ...d,
      title: d.title.trim() ? d.title : data.title,
      author: d.author.trim() ? d.author : data.author,
      notes: d.notes.trim() ? d.notes : data.notes.slice(0, 10000),
      published_date: d.published_date || data.published_date,
    }));
    if (!draft.published_date && data.published_date) setPrecision("day");
    if (data.url)
      setLinks((v) =>
        v.some((l) => l.url === data.url)
          ? v
          : v.some((l) => l.platform === "AO3" && !l.url)
            ? v.map((l) =>
                l.platform === "AO3" && !l.url ? { ...l, url: data.url } : l,
              )
            : [...v, { platform: "AO3", url: data.url }],
      );
    setImportNote(
      `已导入 ${data.chapters.length} 章 · ${data.word_count.toLocaleString()} 字，保存收藏后生效`,
    );
    setImportPreview(null);
  }
  async function importFile(file: File | undefined) {
    if (!file) return;
    setErr("");
    try {
      if (file.size > 10 * 1024 * 1024) throw Error("导入文件最多 10 MB");
      const text = await file.text();
      const data = /\.html?$/i.test(file.name)
        ? parseAo3Html(text)
        : {
            title: "",
            author: "",
            url: "",
            published_date: "",
            notes: "",
            chapters: [
              {
                id: crypto.randomUUID(),
                title: file.name.replace(/\.txt$/i, ""),
                content: text,
              },
            ],
            word_count: countCharacters(text),
          };
      if (data.chapters.reduce((n, c) => n + c.content.length, 0) > 1000000)
        throw Error("文稿最多 100 万字符");
      if (chapters.some((c) => c.content.trim() || c.title.trim()))
        setImportPreview(data);
      else applyImport(data);
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  const [links, setLinks] = useState<SourceLink[]>(entry?.links || []),
    [tags, setTags] = useState<string[]>(entry?.tags || []),
    [tagInput, setTagInput] = useState(""),
    [custom, setCustom] = useState("");
  const [precision, setPrecision] = useState(
    entry?.published_date?.length === 4
      ? "year"
      : entry?.published_date?.length === 7
        ? "month"
        : "day",
  );
  const [files, setFiles] = useState<File[]>([]),
    [photos, setPhotos] = useState<Photo[]>(entry?.images || []),
    [removed, setRemoved] = useState<string[]>([]),
    [previews, setPreviews] = useState<string[]>([]);
  const [err, setErr] = useState(""),
    [progress, setProgress] = useState(""),
    [savedId, setSavedId] = useState(entry?.id || ""),
    [metadataNote, setMetadataNote] = useState(""),
    [reading, setReading] = useState(false);
  const attempted = useRef(new Set<string>()),
    readingCount = useRef(0);
  const linksRef = useRef(links);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  linksRef.current = links;
  const alive = useRef(true);
  const requests = useRef(new Map<string, number>());
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [sources, setSources] = useState<SourceMetadata[]>(
    entry?.source_data || [],
  );
  const field = (key: string, value: unknown) =>
    setDraft((d) => ({ ...d, [key]: value }));
  useEffect(() => {
    const urls = files.map((f) => URL.createObjectURL(f));
    setPreviews(urls);
    return () => urls.forEach(URL.revokeObjectURL);
  }, [files]);
  async function getTitle(url: string, refresh = false) {
    attempted.current.add(url);
    const request = (requests.current.get(url) || 0) + 1;
    requests.current.set(url, request);
    const current = () =>
      alive.current &&
      linksRef.current.some((l) => l.url === url) &&
      requests.current.get(url) === request;
    readingCount.current++;
    setReading(true);
    setMetadataNote("正在读取原帖信息…");
    try {
      const data = await api<SourceMetadata>("/metadata", {
        method: "POST",
        body: JSON.stringify({ url, refresh }),
      });
      if (!current()) return;
      if (!draftRef.current.published_date && data.published_date)
        setPrecision("day");
      setSources((v) =>
        data.message && v.some((s) => s.originalUrl === url)
          ? v
          : [
              ...v.filter((s) => s.originalUrl !== url),
              { ...data, originalUrl: url },
            ],
      );
      setDraft((d) => ({
        ...d,
        title: d.title.trim() ? d.title : data.title || "",
        author: d.author.trim() ? d.author : data.author || "",
        published_date: d.published_date || data.published_date || "",
        content:
          d.type !== "fiction" && !d.content.trim()
            ? data.content || ""
            : d.content,
      }));
      setMetadataNote(
        data.message ||
          (data.title || data.author || data.content
            ? `已读取${data.method ? " · " + data.method : ""}${data.published_date ? " · 发布日期 " + data.published_date : ""}${data.images?.length ? " · " + data.images.length + " 张图片" : ""}${data.videos?.length ? " · 视频链接" : ""}${data.missingFields?.length ? "；未读取到：" + data.missingFields.map((k) => ({ title: "标题", author: "作者", publishedAt: "发布日期", content: "正文" })[k] || k).join("、") : ""}。`
            : "未能读取更多信息，链接仍可保存。"),
      );
    } catch {
      if (current())
        setMetadataNote("未能读取更多信息，链接仍可保存，可稍后重新解析。");
    } finally {
      if (--readingCount.current === 0 && alive.current) setReading(false);
    }
  }
  const linkKey = links.map((l) => l.url).join("\n");
  useEffect(() => {
    const url = links.find(
      (l) => /^https?:\/\//.test(l.url) && !attempted.current.has(l.url),
    )?.url;
    if (!url) return;
    const t = setTimeout(() => {
      if (attempted.current.has(url)) return;
      attempted.current.add(url);
      void getTitle(url);
    }, 650);
    return () => clearTimeout(t);
  }, [linkKey]);
  function addTag(value: string) {
    const t = value.trim();
    if (!t) return;
    if (t.length > 40) {
      setErr("标签最多 40 个字");
      return;
    }
    if (tags.length >= 30 && !tags.includes(t)) {
      setErr("最多添加 30 个标签");
      return;
    }
    setTags((v) => (v.includes(t) ? v : [...v, t]));
    setTagInput("");
  }
  function addFiles(input: File[]) {
    if (!input.length) return;
    if (files.length + photos.length + input.length > 30) {
      setErr("每条收藏最多添加 30 个附件");
      return;
    }
    if (
      input.some(
        (f) =>
          ![
            "image/jpeg",
            "image/png",
            "image/gif",
            "image/webp",
            "video/mp4",
            "video/webm",
          ].includes(f.type),
      )
    ) {
      setErr("支持 JPG、PNG、GIF、WebP 图片及 MP4、WebM 视频");
      return;
    }
    if (
      input.some((f) => f.size > (videoFile(f.type) ? 50 : 15) * 1024 * 1024)
    ) {
      setErr("图片最多 15 MB，视频最多 50 MB");
      return;
    }
    setErr("");
    setFiles((v) => [...v, ...input]);
  }
  function togglePlatform(platform: string) {
    if (links.some((l) => l.platform === platform))
      setLinks((v) => v.filter((l) => l.platform !== platform));
    else setLinks((v) => [...v, { platform, url: "" }]);
  }
  function changeLink(i: number, value: string) {
    const old = linksRef.current[i]?.url;
    if (old !== value)
      requests.current.set(old, (requests.current.get(old) || 0) + 1);
    setLinks((v) => v.map((l, j) => (j === i ? { ...l, url: value } : l)));
  }
  function pasteSource(e: React.ClipboardEvent<HTMLInputElement>, i: number) {
    const raw =
      e.clipboardData.getData("text/plain") || e.clipboardData.getData("text");
    const info = parseSharedText(raw);
    if (!info.url) return;
    e.preventDefault();
    changeLink(i, info.url);
    setDraft((d) => ({
      ...d,
      title: d.title.trim() ? d.title : info.title,
      author: d.author.trim() ? d.author : info.author,
    }));
    if (info.title || info.author)
      setMetadataNote("已从分享文案提取信息，可以自行修改。");
    // Re-pasting the same URL is an explicit retry, including after a failure.
    setTimeout(() => {
      if (alive.current && linksRef.current.some((l) => l.url === info.url))
        void getTitle(info.url);
    }, 0);
  }
  function addCustom() {
    const name = custom.trim();
    if (!name) return;
    if (name.length > 60) {
      setErr("平台名称最多 60 个字");
      return;
    }
    setLinks((v) => [...v, { platform: name, url: "" }]);
    setCustom("");
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    let id = savedId;
    try {
      publication(draft.published_date);
      const pendingTag = tagInput.trim();
      if (pendingTag.length > 40) throw new Error("标签最多 40 个字");
      const allTags = [
        ...new Set([...tags, ...(pendingTag ? [pendingTag] : [])]),
      ];
      const payload = {
        ...draft,
        title: draft.title.trim() || (links[0]?.platform || "") + "收藏",
        source_data: sources.filter((s) =>
          links.some((l) => l.url === s.originalUrl),
        ),
        content: draft.type === "fiction" ? "" : draft.content,
        chapters: draft.type === "fiction" ? chapters : [],
        links: links.filter((l) => l.url.trim()),
        tags: allTags,
      };
      if (id)
        await api("/entries/" + id, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
      else {
        id = (
          await api("/entries", {
            method: "POST",
            body: JSON.stringify(payload),
          })
        ).id;
        setSavedId(id);
      }
      for (const imageId of removed) {
        await api("/images/" + imageId, { method: "DELETE" });
        setRemoved((v) => v.filter((x) => x !== imageId));
      }
      const remaining = [...files];
      for (let i = 0; i < files.length; i++) {
        setProgress(`上传附件 ${i + 1} / ${files.length}`);
        const form = new FormData();
        form.set("file", files[i]);
        const photo = await api("/entries/" + id + "/images", {
          method: "POST",
          body: form,
        });
        setPhotos((v) => [...v, photo]);
        remaining.shift();
        setFiles([...remaining]);
      }
      await saved();
    } catch (e) {
      setErr(
        (e as Error).message +
          (id ? "（记录已保存，重试可继续更新或上传）" : ""),
      );
    } finally {
      setBusy(false);
      setProgress("");
    }
  }
  const platforms = [
    ...new Set([
      ...platformsFor(draft.type),
      ...knownPlatforms,
      ...links.map((l) => l.platform),
    ]),
  ];
  return (
    <div className="overlay">
      <form
        className="modal editor"
        role="dialog"
        aria-modal="true"
        aria-label={entry ? "编辑收藏" : "新增收藏"}
        onSubmit={submit}
        onPaste={(e) => {
          if (busy) return;
          const items = Array.from(e.clipboardData.items)
            .filter((i) => i.kind === "file")
            .map((i) => i.getAsFile())
            .filter((f): f is File => !!f);
          if (items.length) {
            e.preventDefault();
            addFiles(items);
          }
        }}
      >
        <header>
          <h2>{entry ? "编辑收藏" : "新增收藏"}</h2>
          <button
            type="button"
            className="icon-button"
            disabled={busy}
            onClick={close}
            aria-label="关闭"
          >
            <X />
          </button>
        </header>
        <fieldset disabled={busy}>
          <div className="kind-picker">
            {Object.entries(kinds).map(([kind, name]) => (
              <button
                type="button"
                key={kind}
                className={draft.type === kind ? "active" : ""}
                onClick={() => field("type", kind)}
              >
                {name}
              </button>
            ))}
          </div>
          <section className="source-editor">
            <h3>原帖平台与链接</h3>
            <div className="platform-options">
              {platforms.map((p) => (
                <label key={p}>
                  <input
                    type="checkbox"
                    checked={links.some((l) => l.platform === p)}
                    onChange={() => togglePlatform(p)}
                  />
                  {p}
                </label>
              ))}
            </div>
            <div className="custom-platform">
              <input
                aria-label="自定义平台名称"
                placeholder="其他平台名称"
                maxLength={60}
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    addCustom();
                  }
                }}
              />
              <button type="button" className="secondary" onClick={addCustom}>
                添加平台
              </button>
            </div>
            {links.map((l, i) => (
              <div className="source-input" key={i}>
                <span>{l.platform}</span>
                <input
                  aria-label={l.platform + "链接 " + (i + 1)}
                  type="url"
                  required
                  maxLength={3000}
                  placeholder="粘贴链接或平台分享文案"
                  value={l.url}
                  onChange={(e) => changeLink(i, e.target.value)}
                  onPaste={(e) => pasteSource(e, i)}
                  onBlur={(e) => {
                    const url = extractSharedUrl(e.target.value);
                    if (url) changeLink(i, url);
                  }}
                />
                <button
                  type="button"
                  className="icon-button"
                  aria-label={"再添加一个" + l.platform + "链接"}
                  onClick={() =>
                    setLinks((v) => [...v, { platform: l.platform, url: "" }])
                  }
                >
                  <Plus size={16} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="删除此链接"
                  onClick={() => setLinks((v) => v.filter((_, j) => i !== j))}
                >
                  <X size={16} />
                </button>
                <button
                  type="button"
                  className="title-fetch"
                  disabled={reading || !l.url}
                  onClick={() => void getTitle(l.url, true)}
                >
                  重新解析
                </button>
              </div>
            ))}
            {metadataNote && (
              <p className="metadata-note" role="status">
                {metadataNote}
              </p>
            )}
          </section>
          <label>
            标题 <span>*</span>
            <input
              autoFocus
              maxLength={200}
              value={draft.title}
              onChange={(e) => field("title", e.target.value)}
              placeholder="输入标题，或先粘贴链接自动读取"
            />
          </label>
          <div className="form-row">
            <label>
              原作者 / 发布者
              <input
                maxLength={200}
                value={draft.author}
                onChange={(e) => field("author", e.target.value)}
                placeholder="作者名称（选填）"
              />
            </label>
            <label>
              备份链接
              <input
                type="url"
                maxLength={3000}
                value={draft.backup_url}
                onChange={(e) => field("backup_url", e.target.value)}
                onPaste={(e) => {
                  const url = extractSharedUrl(
                    e.clipboardData.getData("text/plain") ||
                      e.clipboardData.getData("text"),
                  );
                  if (url) {
                    e.preventDefault();
                    field("backup_url", url);
                  }
                }}
                onBlur={(e) => {
                  const url = extractSharedUrl(e.target.value);
                  if (url) field("backup_url", url);
                }}
                placeholder="例如仅自己可见的微博链接"
              />
            </label>
          </div>
          <div className="publication-input">
            <label>
              发布日期精度
              <select
                aria-label="发布日期精度"
                value={precision}
                onChange={(e) => {
                  setPrecision(e.target.value);
                  field("published_date", "");
                }}
              >
                <option value="day">年月日</option>
                <option value="month">年月</option>
                <option value="year">年</option>
              </select>
            </label>
            <label>
              发布日期（选填）
              <input
                key={precision}
                aria-label="发布日期"
                type={
                  precision === "year"
                    ? "text"
                    : precision === "month"
                      ? "month"
                      : "date"
                }
                inputMode={precision === "year" ? "numeric" : undefined}
                pattern={precision === "year" ? "[0-9]{4}" : undefined}
                maxLength={precision === "year" ? 4 : undefined}
                value={draft.published_date}
                onChange={(e) => field("published_date", e.target.value)}
                placeholder={precision === "year" ? "例如 2020" : undefined}
              />
              {reading && !draft.published_date && (
                <small className="metadata-note" role="status">
                  正在读取发布日期…
                </small>
              )}
            </label>
          </div>
          <label>
            标签
            <input
              aria-label="新增标签"
              maxLength={40}
              placeholder="输入标签后按回车添加"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  addTag(tagInput);
                }
              }}
            />
          </label>
          <div className="tag-chips">
            {tags.map((t) => (
              <button
                type="button"
                key={t}
                onClick={() => setTags((v) => v.filter((x) => x !== t))}
                aria-label={"删除标签 " + t}
              >
                {t}
                <X size={13} />
              </button>
            ))}
          </div>
          {knownTags.filter(
            (t) =>
              !tags.includes(t) &&
              (!tagInput || t.toLowerCase().includes(tagInput.toLowerCase())),
          ).length > 0 && (
            <div className="tag-suggestions">
              <span>已有标签</span>
              {knownTags
                .filter(
                  (t) =>
                    !tags.includes(t) &&
                    (!tagInput ||
                      t.toLowerCase().includes(tagInput.toLowerCase())),
                )
                .map((t) => (
                  <button type="button" key={t} onClick={() => addTag(t)}>
                    {t}
                  </button>
                ))}
            </div>
          )}
          <label>
            备注 / 简介
            <textarea
              rows={3}
              maxLength={10000}
              value={draft.notes}
              onChange={(e) => field("notes", e.target.value)}
              placeholder="备注或简介（选填）"
            />
          </label>
          {draft.type !== "fiction" && (
            <label>
              原帖正文
              <textarea
                aria-label="原帖正文"
                rows={5}
                maxLength={1000000}
                value={draft.content}
                onChange={(e) => field("content", e.target.value)}
                placeholder="粘贴链接后自动读取，也可以手动填写"
              />
            </label>
          )}
          {sources
            .filter(
              (s) =>
                links.some((l) => l.url === s.originalUrl) &&
                (s.images?.length || 0) + (s.videos?.length || 0) > 0,
            )
            .map((s) => (
              <p className="metadata-note" key={s.originalUrl}>
                {s.platform}：{s.images?.length || 0} 张图片，
                {s.videos?.length || 0} 个视频链接（来自原平台）
              </p>
            ))}
          {draft.type === "fiction" && (
            <div className="fiction-editor">
              <label className="file-import">
                <Upload size={16} />
                导入 AO3 HTML / TXT
                <input
                  aria-label="导入 AO3 HTML 或 TXT"
                  type="file"
                  accept=".html,.htm,.txt,text/html,text/plain"
                  onChange={(e) => {
                    void importFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </label>
              {importNote && (
                <p role="status" className="metadata-note">
                  {importNote}
                </p>
              )}
              {importPreview && (
                <div className="import-preview">
                  <p>
                    文件包含 {importPreview.chapters.length} 章 ·{" "}
                    {importPreview.word_count.toLocaleString()}{" "}
                    字。导入将替换当前章节，现有标题、作者等信息会保留。
                  </p>
                  <button
                    type="button"
                    className="primary"
                    onClick={() => applyImport(importPreview)}
                  >
                    替换章节
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => setImportPreview(null)}
                  >
                    取消导入
                  </button>
                </div>
              )}
              <ChapterEditor chapters={chapters} onChange={setChapters} />
            </div>
          )}
          <label>
            图片 / 视频{" "}
            <span className="optional">
              可直接 Ctrl+V 粘贴；图片 ≤15 MB，视频 ≤50 MB
            </span>
          </label>
          <div
            className="paste-zone"
            tabIndex={0}
            aria-label="粘贴图片或视频区域"
          >
            <Copy size={17} /> 点击此处后按 Ctrl+V 粘贴剪贴板中的图片或视频文件
          </div>
          <div className="upload-grid">
            {photos.map((p) => (
              <div key={p.id}>
                {videoFile(p.mime) ? (
                  <video
                    src={"/api/images/" + p.id}
                    controls
                    preload="metadata"
                    playsInline
                  />
                ) : (
                  <img src={"/api/images/" + p.id} alt={p.name} />
                )}
                <button
                  type="button"
                  aria-label="移除附件"
                  onClick={() => {
                    setRemoved((v) => [...v, p.id]);
                    setPhotos((v) => v.filter((x) => x.id !== p.id));
                  }}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            {previews.map((url, i) => (
              <div key={url}>
                {videoFile(files[i]?.type || "") ? (
                  <video src={url} muted preload="metadata" />
                ) : (
                  <img src={url} alt={files[i]?.name} />
                )}
                <button
                  type="button"
                  aria-label="移除待上传附件"
                  onClick={() => setFiles((v) => v.filter((_, j) => j !== i))}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            <label className="upload-button">
              <Plus size={24} />
              <span>选择文件</span>
              <input
                type="file"
                multiple
                accept="image/jpeg,image/png,image/gif,image/webp,video/mp4,video/webm"
                onChange={(e) => {
                  addFiles(Array.from(e.target.files || []));
                  e.target.value = "";
                }}
              />
            </label>
          </div>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={draft.starred}
              onChange={(e) => field("starred", e.target.checked)}
            />
            <Star size={15} />
            标为特别喜欢
          </label>
        </fieldset>
        {err && (
          <p className="form-error" role="alert">
            {err}
          </p>
        )}
        <footer className="modal-footer">
          <span>{progress}</span>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={close}
          >
            取消
          </button>
          <button className="primary" disabled={busy}>
            {busy ? (
              <LoaderCircle size={16} className="spin" />
            ) : (
              <Bookmark size={16} />
            )}{" "}
            {busy ? "正在保存…" : "保存收藏"}
          </button>
        </footer>
      </form>
    </div>
  );
}
