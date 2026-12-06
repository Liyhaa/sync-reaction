import { BILIBILI_ID, parseBilibiliSource } from "./adapters/bilibili.js";
import { parseBilibiliLiveSource } from "./adapters/bilibili-live.js";
import { parseYouTubeSource } from "./adapters/youtube.js";

const onlineAdapters = {
  youtube: parseYouTubeSource,
  "bili-live": parseBilibiliLiveSource,
  bili: parseBilibiliSource
};

export const isLiveSource = source => source?.kind === "bili-live";
export const isVideoSource = source => source?.kind === "local" || Object.hasOwn(onlineAdapters, source?.kind);

export function parseSource(value) {
  const input = value.trim();
  if (!input) throw new Error("请输入视频链接");
  const id = BILIBILI_ID.exec(input)?.[0];
  let url;
  try {
    const address = id ? "https://www.bilibili.com/video/" + id : input;
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(address) ? address : "https://" + address);
  } catch {
    throw new Error("请输入有效的网页地址或 B 站 BV 号");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("请输入 HTTP 或 HTTPS 网页地址");
  }
  for (const parse of Object.values(onlineAdapters)) {
    const source = parse(url);
    if (source) return source;
  }
  return { kind: "web", href: url.href, title: url.hostname };
}

export function sourceKey(source) {
  if (source.kind !== "bili") return `${source.kind}:${source.id}`;
  const id = source.idParams.bvid || "av" + source.idParams.aid;
  return `${id}:${source.part}`;
}

export function sourceAt(card, href) {
  if (card.source.kind === "local") {
    if (href === card.source.href) return card.source;
    throw new Error("本地播放器已切换");
  }
  const source = parseSource(href);
  if (source.kind !== card.source.kind) throw new Error("视频来源已切换");
  return source;
}
