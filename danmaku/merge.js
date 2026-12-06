import { mergedDanmakuWindow, MERGE_WINDOW_SECONDS } from "./window.js";
import { sourceKey } from "../sources.js";

export function createDanmakuMerge({ mergeStatus, context, mappingFor, isWaiting, send }) {
  let mergeSession;

  function postDanmaku(card, message) {
    card.frame.contentWindow?.postMessage({ ...message, channel: "tongmu-danmaku" }, card.playerOrigin);
  }

  function showMergeStatus(text, tone = "") {
    mergeStatus.textContent = text;
    mergeStatus.dataset.tone = tone;
  }

  function startMergedDanmaku(session) {
    const [focus, ...others] = session.sources;
    postDanmaku(session.focus, {
      type: "start", token: session.token, href: focus.href, cid: focus.cid, duration: focus.duration,
      windowSeconds: MERGE_WINDOW_SECONDS, otherCount: others.length
    });
  }

  function refreshMergedDanmaku(reattach = false) {
    const { primary, previews, isCrop } = context();
    const focus = primary?.source.kind === "bili" ? primary : undefined;
    mergeStatus.hidden = !focus;
    const mapping = focus && mappingFor(focus);
    let sources = [];
    let matchedSources = 0;
    if (mapping?.cid && mapping.key === sourceKey(focus.source) && !isWaiting(focus)) {
      const pools = new Map([[mapping.cid, { ...mapping, card: focus }]]);
      matchedSources = 1;
      for (const [index, card] of previews.entries()) {
        if (card.source.kind !== "bili" || isWaiting(card)) continue;
        const result = mappingFor(card);
        if (!result?.cid || result.key !== sourceKey(card.source)) continue;
        matchedSources++;
        if (!pools.has(result.cid)) pools.set(result.cid, { ...result, card, previewNumber: index + 1 });
      }
      sources = [...pools.values()];
    }
    const signature = sources.length >= 2 ? JSON.stringify(sources.map(({ card, ...source }) =>
      [card.id, source])) : undefined;
    if (signature && signature === mergeSession?.signature) {
      if (reattach) startMergedDanmaku(mergeSession);
      return;
    }
    if (mergeSession) postDanmaku(mergeSession.focus, { type: "stop", token: mergeSession.token });
    mergeSession = undefined;
    if (!focus) return;
    if (!signature) {
      if (matchedSources > 1) showMergeStatus("当前已同步的视频共用同一个弹幕池。");
      else showMergeStatus(isCrop ? "同步基底和另一条 B 站视频后即可合并弹幕。" : "同步主画面和另一条 B 站视频后即可合并弹幕。");
      return;
    }
    mergeSession = { focus, sources, signature, token: crypto.randomUUID() };
    showMergeStatus("正在加载已同步视频的弹幕…");
    startMergedDanmaku(mergeSession);
  }

  async function serveMergedDanmaku(frame, request) {
    const session = mergeSession;
    if (!session || session.focus.frame.contentWindow !== frame || request.token !== session.token ||
        typeof request.request !== "string" || !Number.isInteger(request.segment) || request.segment < 0 ||
        request.segment * MERGE_WINDOW_SECONDS >= session.sources[0].duration) return;
    session.request = request.request;
    const batch = await mergedDanmakuWindow(session.sources, request.segment, (source, from, to) =>
      send(source.card, "read", { cid: source.cid, href: source.href, from, to }, "tongmu-danmaku"));
    if (mergeSession !== session || session.request !== request.request) return;
    postDanmaku(session.focus, { type: "window", token: session.token, request: request.request, batch });
    if (batch.loaded) {
      const loaded = batch.loaded + 1;
      const unavailable = session.sources.length - loaded;
      showMergeStatus(`已合并 ${loaded} 路弹幕${unavailable ? `，另有 ${unavailable} 路暂不可用` : ""}。`,
        unavailable ? "warning" : "success");
    } else {
      showMergeStatus("合并弹幕暂不可用，仍显示主画面原弹幕。", "warning");
    }
  }

  function unavailable(frame, token) {
    if (mergeSession?.token === token && mergeSession.focus.frame.contentWindow === frame) {
      showMergeStatus("本页的 B 站原生弹幕列表暂不可用。", "warning");
    }
  }

  return { refresh: refreshMergedDanmaku, serve: serveMergedDanmaku, unavailable };
}
