const YOUTUBE_ORIGIN = "https://www.youtube.com";

export function parseYouTubeSource(url) {
  const host = url.hostname;
  const short = host === "youtu.be";
  if (!short && !["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com", "youtube-nocookie.com"].includes(host)) return;
  const pathId = /^\/(?:embed|shorts|live|v)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  const id = short ? url.pathname.split("/")[1] : url.pathname === "/watch" ? url.searchParams.get("v") : pathId;
  if (!/^[\w-]{11}$/.test(id || "")) return;
  const watch = new URL("/watch", YOUTUBE_ORIGIN);
  watch.searchParams.set("v", id);
  const frame = new URL(`/embed/${id}`, YOUTUBE_ORIGIN);
  const time = url.searchParams.get("t") ?? url.searchParams.get("start") ?? new URLSearchParams(url.hash.slice(1)).get("t");
  const units = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(time || "");
  const seconds = units ? (+units[1] || 0) * 3600 + (+units[2] || 0) * 60 + (+units[3] || 0) : 0;
  if (seconds > 0 && Number.isSafeInteger(seconds)) {
    watch.searchParams.set("t", seconds);
    frame.searchParams.set("start", seconds);
  }
  frame.searchParams.set("playsinline", 1);
  return { kind: "youtube", id, href: watch.href, frameHref: frame.href, title: `YouTube · ${id}` };
}
