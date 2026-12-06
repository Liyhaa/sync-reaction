const PLAYER_PATH = "/blackboard/live/live-activity-player.html";

export function parseBilibiliLiveSource(url) {
  const id = url.hostname === "live.bilibili.com" ? /^\/(\d+)\/?$/.exec(url.pathname)?.[1] :
    url.hostname === "www.bilibili.com" && url.pathname === PLAYER_PATH ? url.searchParams.get("cid") : undefined;
  if (!/^[1-9]\d{0,18}$/.test(id || "")) return;
  const frame = new URL(PLAYER_PATH, "https://www.bilibili.com");
  frame.searchParams.set("cid", id);
  return { kind: "bili-live", id, href: `https://live.bilibili.com/${id}`, frameHref: frame.href, title: `B 站直播 · ${id}` };
}
