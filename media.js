export const AUTO_SEARCH_RADIUS = 5;
export const MANUAL_SEARCH_RADIUS = 180;
export const SAMPLE_RATE = 8000;

async function biliApi(path, params, signal) {
  const url = new URL(path, "https://api.bilibili.com");
  url.search = new URLSearchParams(params);
  const response = await fetch(url, { signal, credentials: "omit" });
  if (!response.ok) throw new Error(`B 站接口暂不可用（HTTP ${response.status}）`);
  const { code, data, message } = await response.json();
  if (code !== 0 || !data) throw new Error(message || "无法读取 B 站视频信息");
  return data;
}

export function parseSource(value) {
  const input = value.trim();
  if (!input) throw new Error("请输入视频链接");
  const id = /^(BV[0-9A-Za-z]{10}|av\d+)$/i.exec(input)?.[0];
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
  const isBili = /^(?:[a-z0-9-]+\.)*bilibili\.com$/i.test(url.hostname);
  const videoId = isBili && /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)(?:\/|$)/i.exec(url.pathname)?.[1];
  const playerUrl = url.hostname === "player.bilibili.com" && url.pathname === "/player.html";
  if (!videoId && !playerUrl) {
    if (url.hostname === "b23.tv") throw new Error("请打开短链并粘贴浏览器地址栏里的 B 站视频链接");
    return { kind: "web", href: url.href, title: url.hostname };
  }
  const fromPlayer = url.searchParams.get("bvid") ||
    (url.searchParams.get("aid") && "av" + url.searchParams.get("aid"));
  const rawId = videoId || fromPlayer;
  if (!rawId || !/^(BV[0-9A-Za-z]{10}|av\d+)$/i.test(rawId)) {
    throw new Error("请选择包含 BV 号或 AV 号的 B 站投稿");
  }
  const partParam = url.searchParams.get("p") || url.searchParams.get("page");
  const part = /^[1-9]\d{0,4}$/.test(partParam) ? Number(partParam) : 1;
  const cid = playerUrl && /^\d+$/.test(url.searchParams.get("cid"))
    ? url.searchParams.get("cid") : null;
  const initialTime = url.searchParams.get("t");
  const bvid = /^bv/i.test(rawId) ? "BV" + rawId.slice(2) : null;
  const idParams = bvid ? { bvid } : { aid: rawId.slice(2) };
  const canonical = new URL("/video/" + (bvid || "av" + idParams.aid) + "/", "https://www.bilibili.com");
  if (part !== 1) canonical.searchParams.set("p", part);
  if (initialTime !== null && /^\d+(\.\d+)?$/.test(initialTime)) {
    canonical.searchParams.set("t", initialTime);
  }
  return {
    kind: "bili", href: canonical.href,
    part, cid, idParams, title: bvid || "av" + idParams.aid
  };
}

export function sourceForPart(source, part) {
  const url = new URL(source.href);
  url.searchParams.delete("t");
  url.searchParams.delete("p");
  if (part > 1) url.searchParams.set("p", part);
  return parseSource(url.href);
}

export async function getVideo(source, signal) {
  const id = source.idParams.bvid ? source.idParams : { aid: source.idParams.aid };
  const data = await biliApi("/x/web-interface/view", id, signal);
  const part = data.pages?.find(entry => source.cid ? String(entry.cid) === source.cid : entry.page === source.part);
  if (!part) throw new Error("这个视频分 P 不存在");
  return {
    cid: part.cid,
    bvid: data.bvid,
    part: part.page,
    parts: data.pages.map(entry => ({ page: entry.page, title: entry.part })),
    title: data.pages.length > 1 ? `${data.title} · P${part.page} ${part.part}` : data.title,
    author: data.owner?.name
  };
}

function byteRange(value) {
  const match = /^(\d+)-(\d+)$/.exec(value || "");
  if (!match) throw new Error("音轨缺少分段索引");
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(end) || end < start) throw new Error("音轨的字节范围无效");
  return { start, end };
}

export function parseSegmentIndex(buffer, fileOffset) {
  const view = new DataView(buffer);
  const uint = offset => view.getUint32(offset);
  let position = 0;
  while (position + 8 <= view.byteLength) {
    const boxSize = uint(position);
    const type = uint(position + 4);
    if (boxSize < 8 || position + boxSize > view.byteLength) break;
    if (type === 0x73696478) {
      const boxEnd = position + boxSize;
      if (boxSize < 32) break;
      const version = view.getUint8(position + 8);
      const timescale = uint(position + 16);
      const first = position + (version === 1 ? 36 : 28);
      if (!timescale || version > 1 || first + 4 > boxEnd) break;
      let time = version === 1 ? Number(view.getBigUint64(position + 20)) : uint(position + 20);
      const offset = version === 1 ? Number(view.getBigUint64(position + 28)) : uint(position + 24);
      let byte = fileOffset + boxEnd + offset;
      const count = view.getUint16(first + 2);
      if (first + 4 + count * 12 > boxEnd || !Number.isSafeInteger(byte)) break;
      const segments = [];
      for (let index = 0; index < count; index++) {
        const entry = first + 4 + index * 12;
        const size = uint(entry);
        const duration = uint(entry + 4);
        if (size === 0 || size >= 0x80000000 || !duration) {
          throw new Error("音轨的分段索引格式不受支持");
        }
        segments.push({ start: time / timescale, end: (time + duration) / timescale, byte, size });
        time += duration;
        byte += size;
      }
      return segments;
    }
    position += boxSize;
  }
  throw new Error("读取音轨的分段索引失败");
}

function cdnUrl(address) {
  try {
    const url = new URL(address);
    if (url.protocol === "https:" && !url.username && !url.password &&
        /(^|\.)(bilivideo\.com|bilivideo\.cn)$/.test(url.hostname)) return url.href;
  } catch {
    return null;
  }
  return null;
}

async function fetchBytes(address, range, signal) {
  const expected = range.end - range.start + 1;
  if (expected > 12_000_000) throw new Error("音轨分段过大");
  const response = await fetch(address, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8500)]),
    headers: { Range: `bytes=${range.start}-${range.end}` },
    credentials: "omit"
  });
  const contentRange = /^bytes (\d+)-(\d+)\//.exec(response.headers.get("Content-Range") || "");
  if (response.status !== 206 || (contentRange &&
      (Number(contentRange[1]) !== range.start || Number(contentRange[2]) !== range.end))) {
    await response.body?.cancel();
    throw new Error(`B 站音轨分段请求失败（HTTP ${response.status}）`);
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== expected) throw new Error("音轨分段不完整");
  return bytes;
}

async function decodeWindow(bytes, segmentStart, start, end) {
  const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const decoded = await context.decodeAudioData(bytes);
  const from = Math.max(0, Math.round((start - segmentStart) * SAMPLE_RATE));
  const to = Math.min(decoded.length, Math.round((end - segmentStart) * SAMPLE_RATE));
  const samples = new Float32Array(Math.max(0, to - from));
  for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
    const audio = decoded.getChannelData(channel);
    for (let index = from; index < to; index++) samples[index - from] += audio[index] / decoded.numberOfChannels;
  }
  if (samples.length < 5 * SAMPLE_RATE) throw new Error("可用音频不足 5 秒");
  return { samples, start: segmentStart + from / SAMPLE_RATE };
}

export async function loadAudioWindow(video, time, duration, signal, radius) {
  const start = Math.max(0, time - radius);
  const end = Math.min(duration, time + radius);
  const result = await biliApi("/x/player/playurl", { bvid: video.bvid, cid: video.cid, fnval: 16 }, signal);
  const tracks = (result.dash?.audio || [])
    .filter(track => /^mp4a\.40\./.test(track.codecs) && (track.SegmentBase || track.segment_base))
    .sort((a, b) => Number(b.codecs === "mp4a.40.2") - Number(a.codecs === "mp4a.40.2") ||
      b.bandwidth - a.bandwidth);
  if (!tracks.length) throw new Error("这个投稿没有可分析的独立 AAC 音轨");

  const track = tracks[0];
  const base = track.SegmentBase || track.segment_base;
  const initRange = byteRange(base.Initialization || base.initialization);
  const indexRange = byteRange(base.indexRange || base.index_range);
  const addresses = [...new Set([track.baseUrl || track.base_url,
    ...(track.backupUrl || track.backup_url || [])].map(cdnUrl).filter(Boolean))];
  let error;
  for (const address of addresses) {
    signal.throwIfAborted();
    try {
      const headerRange = { start: Math.min(initRange.start, indexRange.start), end: Math.max(initRange.end, indexRange.end) };
      const header = await fetchBytes(address, headerRange, signal);
      const init = new Uint8Array(header, initRange.start - headerRange.start, initRange.end - initRange.start + 1);
      const index = header.slice(indexRange.start - headerRange.start, indexRange.end - headerRange.start + 1);
      const segments = parseSegmentIndex(index, indexRange.start)
        .filter(segment => segment.start < end && segment.end > start);
      if (!segments.length) throw new Error("该时间范围内没有音频");
      const first = segments[0];
      const last = segments.at(-1);
      const fragments = await fetchBytes(address, { start: first.byte, end: last.byte + last.size - 1 }, signal);
      const bytes = new Uint8Array(init.byteLength + fragments.byteLength);
      bytes.set(init);
      bytes.set(new Uint8Array(fragments), init.byteLength);
      return await decodeWindow(bytes.buffer, first.start, start, end);
    } catch (failure) {
      error = failure;
    }
  }
  signal.throwIfAborted();
  throw new Error(error?.message || "当前 B 站音轨地址不可用");
}
