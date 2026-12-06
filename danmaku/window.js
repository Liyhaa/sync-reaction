import { toReferenceTime, toVideoTime } from "../audio/timeline.js";

export const MERGE_WINDOW_SECONDS = 120;

export async function mergedDanmakuWindow(sources, segment, read) {
  const [focus, ...others] = sources;
  const start = segment * MERGE_WINDOW_SECONDS;
  const end = Math.min(focus.duration, start + MERGE_WINDOW_SECONDS);
  const results = await Promise.allSettled(others.map(async source => {
    const from = Math.max(0, toVideoTime(source, toReferenceTime(focus, start)));
    const to = Math.min(source.duration, toVideoTime(source, toReferenceTime(focus, end)));
    if (from >= to) return [];
    const entries = await read(source, from, to);
    return entries.flatMap(entry => {
      const stime = Math.round(toVideoTime(focus, toReferenceTime(source, entry.stime / 1000)) * 1000);
      return stime >= start * 1000 && stime < end * 1000
        ? [{ ...entry, stime, text: `(${source.previewNumber}) ${entry.text}` }]
        : [];
    });
  }));
  const loaded = results.filter(result => result.status === "fulfilled");
  return {
    entries: loaded.flatMap(result => result.value).sort((a, b) => a.stime - b.stime),
    loaded: loaded.length
  };
}
