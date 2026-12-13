import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, Download } from "lucide-react";
import { type Entry, type Photo, videoFile } from "./model";

export const mediaUrl = (photo: Photo) =>
  photo.url || "/api/images/" + photo.id;
export const isLongImage = (width: number, height: number) =>
  width > 0 && height / width >= 2.2;
export function entryMedia(entry: Entry): Photo[] {
  return [
    ...entry.images,
    ...(entry.source_data || []).flatMap((s, i) =>
      (s.images || []).map((_, j) => ({
        id: `source-${i}-${j}`,
        name: `${s.platform}图片 ${j + 1}`,
        mime: "image/jpeg",
        size: 0,
        url: `/api/source-images/${entry.id}/${i}/${j}`,
      })),
    ),
  ];
}

export function ImageThumbnail({ photo }: { photo: Photo }) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [failed, setFailed] = useState(false);
  const long = isLongImage(size.width, size.height);
  return (
    <div
      className={"image-thumbnail" + (long ? " long-image-preview" : "")}
      style={
        !long && size.width
          ? { aspectRatio: `${size.width}/${size.height}` }
          : undefined
      }
    >
      <img
        loading="lazy"
        src={photo.url?.startsWith("/api/source-images/") ? photo.url + "?preview=1" : mediaUrl(photo)}
        alt={photo.name}
        onLoad={(e) =>
          setSize({
            width: e.currentTarget.naturalWidth,
            height: e.currentTarget.naturalHeight,
          })
        }
        onError={() => setFailed(true)}
      />
      {long && <small className="long-image-label">长图</small>}
      {failed && (
        <small className="image-unavailable">
          图片暂时无法显示，可查看原帖
        </small>
      )}
    </div>
  );
}

export function Lightbox({
  state,
  close,
  change,
}: {
  state: { images: Photo[]; index: number };
  close: () => void;
  change: (index: number) => void;
}) {
  const { images, index } = state;
  const photo = images[index];
  const [size, setSize] = useState({ id: "", width: 0, height: 0 });
  const [failed, setFailed] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const long = size.id === photo.id && isLongImage(size.width, size.height);
  const prev = () => change((index - 1 + images.length) % images.length);
  const next = () => change((index + 1) % images.length);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
    setFailed(false);
  }, [photo.id]);
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key === "ArrowLeft") prev();
      if (e.key === "ArrowRight") next();
    };
    window.addEventListener("keydown", key);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", key);
    };
  }, [index, images.length, close]);
  return (
    <section
      className={"lightbox media-reader" + (long ? " long-image-reader" : "")}
      role="dialog"
      aria-modal="true"
      aria-label="附件查看器"
    >
      <header>
        <button onClick={close} aria-label="返回收藏">
          <ArrowLeft size={20} /> 返回
        </button>
        <span>
          {index + 1} / {images.length}
        </span>
        <div>
          {images.length > 1 && (
            <>
              <button onClick={prev} aria-label="上一张">
                <ChevronLeft size={22} />
              </button>
              <button onClick={next} aria-label="下一张">
                <ChevronRight size={22} />
              </button>
            </>
          )}
          <a href={mediaUrl(photo)} download={photo.name} aria-label="下载原图">
            <Download size={22} />
          </a>
        </div>
      </header>
      <div
        className="media-scroll"
        ref={scroll}
        tabIndex={0}
        aria-label={long ? "长图阅读区域" : "附件阅读区域"}
      >
        {videoFile(photo.mime) ? (
          <video
            key={photo.id}
            src={mediaUrl(photo)}
            controls
            playsInline
            autoPlay
          />
        ) : (
          <img
            key={photo.id}
            src={mediaUrl(photo)}
            alt={photo.name}
            onLoad={(e) =>
              setSize({
                id: photo.id,
                width: e.currentTarget.naturalWidth,
                height: e.currentTarget.naturalHeight,
              })
            }
            onError={() => setFailed(true)}
          />
        )}
        {failed && <p role="status">图片暂时无法显示，请返回后查看原帖。</p>}
      </div>
    </section>
  );
}
