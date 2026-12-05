import { AUTO_SEARCH_RADIUS, getVideo, loadAudioWindow, MANUAL_SEARCH_RADIUS, parseSource, SAMPLE_RATE, sourceForPart } from "./media.js";
import { mergedDanmakuWindow, MERGE_WINDOW_SECONDS } from "./danmaku.js";
import { matchedRate, toVideoTime } from "./timeline.js";
import { createContinuousSync } from "./continuous-sync.js";
import { createAudioMonitor } from "./audio-monitor.js";
import { createSpeakerMix } from "./speaker-mix.js";
import { createFreeLayout } from "./free-layout.js";
import { createCropLayout } from "./crop-layout.js";

const SAVED_KEY = "tongmu.workspace.v1";
const PLAYER_ORIGIN = "https://www.bilibili.com";
const MAX_CARDS = 4;
const MANUAL_REFERENCE_CONTEXT = 21;
const CORNER_REVEAL_WIDTH = 224;
const CORNER_REVEAL_HEIGHT = 144;
const grid = document.querySelector("#grid");
const cornerControls = document.querySelector(".corner-controls");
const input = document.querySelector("#source");
const quickAdd = document.querySelector("#quick-add");
const quickInput = document.querySelector("#quick-source");
const quickAddToggle = document.querySelector("#quick-add-toggle");
const quickAddError = document.querySelector("#quick-add-error");
const feedback = document.querySelector("#feedback");
const tracks = document.querySelector("#tracks");
const controls = document.querySelector("#controls");
const controlsToggle = document.querySelector("#controls-toggle");
const fullscreenButton = document.querySelector("#fullscreen");
const toast = document.querySelector("#toast");
const announcements = document.querySelector("#announcements");
const mergeStatus = document.querySelector("#merge-status");
const syncButton = document.querySelector("#sync");
const rematchButton = document.querySelector("#rematch");
const speakerStatus = document.querySelector("#speaker-status");
const layoutButtons = [...document.querySelectorAll(".layout-switch button")];
const addButton = document.querySelector("#add-form button");
const cards = [];
const freeLayout = createFreeLayout(grid, cards, save,
  (card, id, dragged) => postFreePlayer(card, { type: "end", id, dragged }));
const cropLayout = createCropLayout(grid, cards, {
  requestPicture: requestCropPicture,
  changed() {
    update();
    save();
  }
});
const currentTab = chrome.tabs.getCurrent();
const pending = new Map();
const changedParts = new Map();
const audioCache = new Map();
let referenceId;
let focusId;
let layout = "grid";
let timelineResults = new Map();
let timelineReference;
let mergeSession;
let continuousEnabled = false;
let pendingSync;
let busy = false;
let toastTimer;
let partSyncTimer;
let restoreWindowState = "normal";
let cornerPointerCard;

function trackCornerPointer(x, y, card) {
  if (cornerPointerCard !== card) {
    cornerPointerCard?.element.removeAttribute("data-free-pointer");
    cornerPointerCard = card;
    card?.element.setAttribute("data-free-pointer", "");
  }
  const left = Math.max(0, innerWidth - Math.max(CORNER_REVEAL_WIDTH, cornerControls.offsetWidth + 16));
  const top = Math.max(0, innerHeight - CORNER_REVEAL_HEIGHT);
  const near = x >= left && y >= top && x < innerWidth && y < innerHeight;
  cornerControls.toggleAttribute("data-near", near);
  if (card?.source.kind === "web") {
    // The probe only covers the region the pointer has yet to enter, so ordinary input reaches the iframe.
    const frame = card.frame.getBoundingClientRect();
    const probeX = Math.max(0, Math.min(left - frame.left, frame.width));
    const probeY = Math.max(0, Math.min(top - frame.top, frame.height));
    card.element.style.setProperty("--probe-x", `${probeX}px`);
    card.element.style.setProperty("--probe-y", `${probeY}px`);
    card.element.toggleAttribute("data-corner-near", near);
  }
}

window.addEventListener("pointermove", event => {
  if (event.pointerType !== "mouse") return;
  const element = event.target.closest?.(".card");
  const card = element ? cards.find(item => item.element === element) : undefined;
  element?.removeAttribute("data-free-cursor-idle");
  trackCornerPointer(event.clientX, event.clientY, card);
}, { passive: true });
document.documentElement.addEventListener("pointerleave", () => trackCornerPointer(-1, -1));
window.addEventListener("resize", () => trackCornerPointer(-1, -1));

function notice(text, tone = "") {
  feedback.textContent = text;
  feedback.dataset.tone = tone;
  announcements.textContent = text;
  if (controls.hidden) {
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, tone === "warning" ? 6500 : 3500);
  }
}

function showControls(show) {
  if (!show && controls.contains(document.activeElement)) controlsToggle.focus();
  controls.hidden = !show;
  controlsToggle.title = show ? "收起控制面板" : "打开控制面板";
  controlsToggle.setAttribute("aria-expanded", show);
  toast.hidden = true;
  if (show) chrome.windows.getCurrent().then(syncFullscreenButton).catch(() => {});
}

function syncFullscreenButton(windowInfo) {
  const active = windowInfo.state === "fullscreen";
  fullscreenButton.setAttribute("aria-pressed", active);
  fullscreenButton.textContent = active ? "退出全屏" : "全屏";
}

function setState(card, label, tone = "") {
  const state = card.track.querySelector(".state");
  if (state.textContent !== label) state.textContent = label;
  if (state.dataset.tone !== tone) state.dataset.tone = tone;
}

function setAudioDelay(card, shift, precise) {
  const delay = card.track.querySelector(".audio-delay");
  const milliseconds = Number.isFinite(shift) ? (Math.abs(shift) * 1000).toFixed(precise ? 1 : 0) : null;
  const value = milliseconds === null ? "—" :
    Number(milliseconds) === 0 ? `${milliseconds} ms` : `${shift > 0 ? "落后" : "领先"} ${milliseconds} ms`;
  const label = `原声延迟 ${value}`;
  if (delay.textContent !== label) delay.textContent = label;
}

function save() {
  localStorage.setItem(SAVED_KEY, JSON.stringify({
    sources: cards.map(card => card.source.href),
    reference: cards.findIndex(card => card.id === referenceId),
    focus: cards.findIndex(card => card.id === focusId),
    layout,
    free: freeLayout.settings(),
    crop: cropLayout.settings()
  }));
}

function biliCards() {
  return cards.filter(card => card.source.kind === "bili");
}

function sourceKey(source) {
  const id = source.idParams.bvid || "av" + source.idParams.aid;
  return `${id}:${source.part}`;
}

function showSpeakerStatus(text, tone = "") {
  speakerStatus.textContent = text;
  speakerStatus.dataset.tone = tone;
  speakerStatus.hidden = !text;
}

function postDanmaku(card, message) {
  card.frame.contentWindow?.postMessage({ ...message, channel: "tongmu-danmaku" }, PLAYER_ORIGIN);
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
  const cropBase = layout === "crop" ? cropLayout.readyBase() : undefined;
  const live = layout === "focus" || !!cropBase;
  mergeStatus.hidden = !live;
  const focus = cropBase || (layout === "focus" ? biliCards().find(card => card.id === focusId) : undefined);
  const mapping = focus && timelineResults.get(focus);
  let sources = [];
  let matchedSources = 0;
  if (mapping && mapping.key === sourceKey(focus.source) && !follower.isWaiting(focus)) {
    const pools = new Map([[mapping.cid, { ...mapping, card: focus }]]);
    matchedSources = 1;
    const previews = cropBase ? cropLayout.followers() : cards.filter(card => card !== focus);
    for (const [index, card] of previews.entries()) {
      if (card.source.kind !== "bili" || follower.isWaiting(card)) continue;
      const result = timelineResults.get(card);
      if (result?.key !== sourceKey(card.source)) continue;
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
  if (!live) return;
  if (!signature) {
    if (!focus) showMergeStatus("聚焦 B 站视频后可合并弹幕。");
    else if (matchedSources > 1) showMergeStatus("当前已同步的视频共用同一个弹幕池。");
    else showMergeStatus(cropBase ? "同步基底和另一条 B 站视频后即可合并弹幕。" : "同步主画面和另一条 B 站视频后即可合并弹幕。");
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

function update() {
  const videos = biliCards();
  grid.dataset.count = cards.length;
  grid.dataset.rows = cards.length >= 3 ? "2" : "1";
  grid.dataset.layout = layout;
  cropLayout.update(layout === "crop");
  const cropBase = layout === "crop" ? cropLayout.base() : undefined;
  const floatingBase = cropLayout.readyBase();
  freeLayout.setCropBase(floatingBase, cropLayout.baseWindow());
  const cropLayers = ["select", "complete"].includes(grid.dataset.cropPhase);
  if (cropBase) selectReference(cropBase);
  for (const button of layoutButtons) button.setAttribute("aria-pressed", button.dataset.layout === layout);
  document.querySelector("#count").textContent = `${cards.length} / ${MAX_CARDS}`;
  addButton.disabled = cards.length >= MAX_CARDS;
  for (const card of videos) {
    const selected = card.id === referenceId;
    const delay = card.track.querySelector(".audio-delay");
    const showDelay = continuousEnabled && !selected;
    if (!showDelay || delay.hidden) setAudioDelay(card);
    delay.hidden = !showDelay;
    const reference = card.track.querySelector(".reference");
    reference.textContent = selected ? "基准视频" : "设为基准";
    reference.setAttribute("aria-pressed", selected);
    reference.disabled = busy || (!!cropBase && card !== cropBase);
    card.track.querySelector(".parts").disabled = busy;
  }
  for (const card of cards) {
    const focused = card.id === focusId;
    card.element.dataset.focused = focused;
    card.track.querySelector(".remove").disabled = busy;
    card.closeButton.disabled = busy;
    card.element.querySelector(".focus-card").hidden = layout !== "focus" || focused;
    const freeControls = card.element.querySelector(".free-controls");
    const hideFreeControls = layout !== "free" && card !== floatingBase;
    card.element.toggleAttribute("data-floating-window", !hideFreeControls);
    if (freeControls.hidden !== hideFreeControls) {
      freeControls.hidden = hideFreeControls;
      delete card.element.dataset.freeCursorIdle;
      if (card.source.kind === "bili") configureFreePlayer(card);
    }
    const interactiveCropCard = layout === "crop" && cropLayout.interactive(card);
    card.element.inert = cropLayers && !interactiveCropCard;
    card.frame.inert = layout === "crop" ? !interactiveCropCard : layout === "focus" && !focused;
  }
  freeLayout.update();
  syncButton.disabled = !continuousEnabled && (busy || videos.length < 2);
  syncButton.setAttribute("aria-busy", busy);
  syncButton.setAttribute("aria-pressed", continuousEnabled);
  syncButton.title = continuousEnabled ? "关闭持续同步" : "开启持续同步";
  rematchButton.disabled = busy || videos.length < 2;
  rematchButton.setAttribute("aria-busy", busy);
  grid.querySelectorAll(".empty").forEach(element => element.remove());
  const parallel = layout === "grid" || ["base", "restoring", "unavailable"].includes(grid.dataset.cropPhase);
  if (cards.length === 0 || (parallel && cards.length === 3)) {
    const empty = document.querySelector("#empty-card").content.firstElementChild.cloneNode(true);
    if (!cards.length) empty.querySelector(".empty-label").textContent = "添加视频后开始播放";
    else empty.classList.add("blank");
    grid.append(empty);
  }
  refreshMergedDanmaku();
}

window.addEventListener("message", event => {
  const data = event.data;
  if (event.origin !== PLAYER_ORIGIN) return;
  if (data?.channel === "tongmu-free-layout") {
    const card = biliCards().find(candidate => candidate.frame.contentWindow === event.source);
    if (!card) return;
    if (data.type === "hover" && Number.isFinite(data.x) && Number.isFinite(data.y)) {
      const box = card.frame.getBoundingClientRect();
      trackCornerPointer(box.left + data.x, box.top + data.y, card);
    } else if (data.type === "leave") {
      if (cornerPointerCard === card) trackCornerPointer(-1, -1);
    } else if (data.type === "cursor") {
      const idle = card.element.hasAttribute("data-floating-window") && data.idle === true;
      card.element.toggleAttribute("data-free-cursor-idle", idle);
      if (idle && cornerPointerCard === card) cornerControls.removeAttribute("data-near");
    } else {
      freeLayout.playerInteraction(card, data);
    }
    return;
  }
  if (data?.channel === "tongmu-danmaku-request") {
    serveMergedDanmaku(event.source, data).catch(() => {});
    return;
  }
  if (data?.channel === "tongmu-danmaku-unavailable") {
    if (mergeSession?.token === data.token && mergeSession.focus.frame.contentWindow === event.source) {
      showMergeStatus("本页的 B 站原生弹幕列表暂不可用。", "warning");
    }
    return;
  }
  if (data?.channel === "tongmu-player-page") {
    const card = biliCards().find(candidate => candidate.frame.contentWindow === event.source);
    if (card) updatePlayerPage(card, data.href);
    return;
  }
  if (data?.channel === "tongmu-player-size") {
    const card = biliCards().find(candidate => candidate.frame.contentWindow === event.source);
    if (card) updateVideoRatio(card, data);
    return;
  }
  if (data?.channel === "tongmu-playback-audio") {
    if (continuousEnabled && !document.hidden) {
      const card = biliCards().find(candidate => candidate.frame.contentWindow === event.source);
      if (card) follower.record(card, data);
    }
    return;
  }
  if (["tongmu-speaker-pcm", "tongmu-speaker-gap", "tongmu-speaker-volume"].includes(data?.channel)) {
    if (continuousEnabled && !document.hidden) {
      const card = biliCards().find(candidate => candidate.frame.contentWindow === event.source);
      if (card && data.channel === "tongmu-speaker-pcm") speaker.record(card, data);
      else if (card) speaker.event(card, data);
    }
    return;
  }
  if (data?.channel !== "tongmu-player-response") return;
  const request = pending.get(data.id);
  if (!request || request.frame !== event.source) {
    if (data.result?.bitmap instanceof ImageBitmap) data.result.bitmap.close();
    return;
  }
  request.finish(data.error ? new Error(data.error) : null, data.result);
});

function send(card, command, args = {}, channel = "tongmu-player") {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const frame = card.frame.contentWindow;
    if (!frame) return reject(new Error("播放器已移除"));
    const finish = (error, result) => {
      clearTimeout(timer);
      pending.delete(id);
      if (error) reject(error);
      else resolve(result);
    };
    const timeout = command === "crop-picture" ? 1100 : args.monitor ? 600 : channel === "tongmu-danmaku" ? 8500 :
      command === "seek" || command === "follow" || (command === "audio-adjust" && args.jump) ? 9400 :
      command === "play" || command === "transport" ? 7000 :
      command === "audio-adjust" ? Math.max(2600, args.adjustmentMs + 750) : 2600;
    const timer = setTimeout(() => finish(new Error("播放器未响应，请先在画面中点击播放")), timeout);
    pending.set(id, { frame, finish });
    frame.postMessage({ ...args, channel, id, command }, PLAYER_ORIGIN);
  });
}

async function requestCropPicture(card, input) {
  const picture = await send(card, "crop-picture", input);
  if (!picture?.bitmap) return picture;
  try {
    const source = parseSource(picture.href);
    if (source.kind === "bili" && sourceKey(source) === sourceKey(card.source)) return picture;
  } catch { /* The iframe can change pages while composing a picture. */ }
  picture.bitmap.close();
  return {};
}

function metadata(card, signal, source = card.source) {
  if (card.videoSource === source.href) return Promise.resolve(card.video);
  return getVideo(source, signal).then(video => {
    if (card.source.href !== source.href) return video;
    card.videoSource = source.href;
    card.video = video;
    card.track.querySelector("h3").textContent = video.title;
    card.track.querySelector("h3").title = video.title;
    card.frame.title = video.title;
    card.element.querySelector(".crop-base-choice").setAttribute("aria-label", `将 ${video.title} 设为基底`);
    card.closeButton.setAttribute("aria-label", `关闭 ${video.title}`);
    card.element.querySelector(".focus-card").setAttribute("aria-label", `放大 ${video.title}`);
    card.element.querySelector(".free-controls").setAttribute("aria-label", `窗口操作 ${video.title}`);
    card.track.querySelector(".author").textContent = video.author || "";
    const parts = card.track.querySelector(".parts");
    parts.replaceChildren(...video.parts.map(part =>
      new Option(`P${part.page} ${part.title || ""}`.trim(), part.page)));
    parts.value = video.part;
    parts.hidden = video.parts.length < 2;
    return video;
  });
}

function refreshMetadata(card) {
  const signal = AbortSignal.any([card.lifecycle.signal, AbortSignal.timeout(10000)]);
  const source = card.source;
  metadata(card, signal).then(video => {
    if (!source.cid || card.source !== source || video.part === source.part) return;
    const actual = sourceForPart(source, video.part);
    setSource(card, actual);
    card.frame.src = actual.href;
  }).catch(() => {});
}

function setSource(card, source) {
  if (sourceKey(card.source) !== sourceKey(source)) card.pictureReady = false;
  card.source = source;
  card.track.querySelector(".external").href = source.href;
  refreshMetadata(card);
  if (layout === "crop") update();
  else refreshMergedDanmaku();
  save();
}

function postFreePlayer(card, data) {
  card.frame.contentWindow?.postMessage({ ...data, channel: "tongmu-free-layout" }, PLAYER_ORIGIN);
}

function configureFreePlayer(card) {
  postFreePlayer(card, { enabled: layout === "free" || card === cropLayout.readyBase() });
}

function configurePlayer(card) {
  configureFreePlayer(card);
  return send(card, "configure", { playerView: card.playerView, muted: card.muted });
}

function updateVideoRatio(card, { href, width, height, pictureReady }) {
  if (typeof href !== "string" || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0) return;
  let source;
  try {
    source = parseSource(href);
  } catch {
    return;
  }
  if (source.kind !== "bili" || source.part !== card.source.part ||
      (card.requestedPart && source.part !== card.requestedPart)) return;
  const id = source.idParams.bvid || source.idParams.aid;
  const resolvedBvid = card.videoSource === card.source.href ? card.video?.bvid : undefined;
  if (id !== (card.source.idParams.bvid || card.source.idParams.aid) && id !== resolvedBvid) return;
  const firstPicture = pictureReady === true && !card.pictureReady;
  if (firstPicture) card.pictureReady = true;
  const ratio = width / height;
  const ratioChanged = card.videoRatio !== ratio;
  if (ratioChanged) card.videoRatio = ratio;
  if (firstPicture && grid.dataset.cropPhase === "restoring") update();
  else if (ratioChanged) {
    freeLayout.update();
    cropLayout.resize();
  }
}

function schedulePartSync(card) {
  if (!continuousEnabled) return;
  changedParts.set(card, card.source.part);
  clearTimeout(partSyncTimer);
  partSyncTimer = setTimeout(() => {
    partSyncTimer = undefined;
    runPartSync();
  }, 1000);
}

function selectReference(card) {
  if (referenceId === card.id) return;
  referenceId = card.id;
  if (continuousEnabled) schedulePartSync(card);
}

function runPartSync() {
  if (!continuousEnabled || busy || partSyncTimer || !changedParts.size) return;
  const parts = new Map([...changedParts].filter(([card, part]) =>
    cards.includes(card) && card.source.part === part));
  changedParts.clear();
  if (parts.size && biliCards().length > 1) synchronize(parts);
}

function updatePlayerPage(card, href) {
  if (typeof href !== "string") return;
  try {
    const source = parseSource(href);
    if (source.kind !== "bili") return;
    if (card.requestedPart && source.part !== card.requestedPart) return;
    card.requestedPart = undefined;
    if (source.href !== card.source.href) {
      const previous = card.source;
      const previousId = previous.idParams.bvid || card.video?.bvid || previous.idParams.aid;
      const nextId = source.idParams.bvid || source.idParams.aid;
      setSource(card, source);
      if (previousId === nextId && previous.part !== source.part) schedulePartSync(card);
      if (!busy) setState(card, "");
    }
    configurePlayer(card).catch(() => {});
    if (card.id === focusId || card === cropLayout.readyBase()) refreshMergedDanmaku(true);
  } catch { /* Ignore iframe navigation away from a supported video page. */ }
}

function add(source, freeSettings) {
  if (cards.length >= MAX_CARDS) throw new Error("最多可添加 4 路，请先移除一项");
  const element = document.querySelector("#card").content.firstElementChild.cloneNode(true);
  const track = document.querySelector("#track").content.firstElementChild.cloneNode(true);
  const frame = document.createElement("iframe");
  const closeButton = element.querySelector(".window-close");
  const card = { id: crypto.randomUUID(), source, element, track, frame, closeButton, muted: false, playerView: true };
  closeButton.setAttribute("aria-label", `关闭 ${source.title}`);
  freeLayout.attach(card, freeSettings);
  cropLayout.attach(card, element.querySelector(".crop-base-choice"));
  const isBili = source.kind === "bili";
  const hoverProbe = element.querySelector(".web-hover-probe");
  if (!isBili) {
    hoverProbe.hidden = false;
    hoverProbe.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") trackCornerPointer(event.clientX, event.clientY, card);
    }, { passive: true });
  }
  frame.title = source.title;
  track.querySelector("h3").textContent = source.title;
  track.querySelector(".external").href = source.href;
  frame.allow = "autoplay; fullscreen; picture-in-picture";
  frame.allowFullscreen = true;
  frame.sandbox = "allow-scripts allow-same-origin allow-forms allow-popups allow-presentation";
  if (isBili) frame.sandbox.add("allow-popups-to-escape-sandbox");
  frame.src = source.href;
  element.querySelector(".screen").append(frame);
  focusId ??= card.id;
  const focus = element.querySelector(".focus-card");
  focus.setAttribute("aria-label", `放大 ${source.title}`);
  focus.addEventListener("click", () => {
    focusId = card.id;
    update();
    save();
  });
  function close() {
    const index = cards.indexOf(card);
    const restoreFocus = document.activeElement === closeButton;
    if (cornerPointerCard === card) trackCornerPointer(-1, -1);
    cards.splice(index, 1);
    cropLayout.sourceListChanged();
    changedParts.delete(card);
    card.lifecycle.abort();
    element.remove();
    track.remove();
    if (card.id === referenceId) referenceId = biliCards()[0]?.id;
    if (card.id === focusId) focusId = cards[0]?.id;
    update();
    save();
    if (restoreFocus) (cards[Math.min(index, cards.length - 1)]?.closeButton || quickAddToggle).focus();
  }
  closeButton.addEventListener("click", close);
  track.querySelector(".remove").addEventListener("click", close);
  track.querySelector(".card-controls").hidden = !isBili;
  card.lifecycle = new AbortController();
  if (isBili) {
    frame.addEventListener("load", () => {
      delete card.element.dataset.freeCursorIdle;
      freeLayout.playerReloaded(card);
      configurePlayer(card).catch(() => {});
      if (card.id === focusId || card === cropLayout.readyBase()) refreshMergedDanmaku(true);
    });
    referenceId ??= card.id;
    const view = track.querySelector(".page-view");
    view.hidden = false;
    view.title = "切换到完整网页";
    view.addEventListener("click", async () => {
      view.disabled = true;
      try {
        await send(card, "view", { playerView: !card.playerView });
        card.playerView = !card.playerView;
        view.textContent = card.playerView ? "网页" : "播放器";
        view.title = card.playerView ? "切换到完整网页" : "铺满当前播放卡片";
        view.setAttribute("aria-pressed", !card.playerView);
      } catch (error) {
        setState(card, error.message, "warning");
      } finally {
        view.disabled = false;
      }
    });
    const parts = track.querySelector(".parts");
    parts.addEventListener("change", () => {
      const source = sourceForPart(card.source, Number(parts.value));
      if (source.part === card.source.part) return;
      card.requestedPart = source.part;
      setSource(card, source);
      setState(card, "");
      frame.src = source.href;
      schedulePartSync(card);
    });
    track.querySelector(".reference").addEventListener("click", () => {
      if (referenceId === card.id) return;
      selectReference(card);
      update();
      save();
    });
    const mute = track.querySelector(".mute");
    mute.addEventListener("click", async () => {
      mute.disabled = true;
      try {
        await send(card, "mute", { muted: !card.muted });
        card.muted = !card.muted;
        mute.textContent = card.muted ? "已静音" : "静音";
        mute.setAttribute("aria-pressed", card.muted);
      } catch (error) {
        setState(card, error.message, "warning");
      } finally {
        mute.disabled = false;
      }
    });
    refreshMetadata(card);
  } else {
    setState(card, "若网页禁止嵌入，可用右上角打开原网页");
  }
  cards.push(card);
  cropLayout.sourceListChanged();
  grid.append(element);
  tracks.append(track);
  update();
  return card;
}

function analyze(reference, targets, radius, signal) {
  const worker = new Worker("align-worker.js", { type: "module" });
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      worker.terminate();
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error("音频分析超时，请重新同步")), 30000);
    const aborted = () => finish(signal.reason);
    if (signal?.aborted) return aborted();
    signal?.addEventListener("abort", aborted, { once: true });
    worker.onerror = () => finish(new Error("音频分析无法启动"));
    worker.onmessage = ({ data }) => finish(data.error ? new Error(data.error) : null, data.results);
    const buffers = [reference, ...targets].map(item => item.samples.buffer);
    worker.postMessage({ reference, targets, radius }, buffers);
  });
}

function samePlayback(previous, current) {
  return current.paused === previous.paused && !current.seeking && current.revision === previous.revision &&
    current.documentId === previous.documentId && current.href === previous.href;
}

function playbackIdentity({ documentId, href }) {
  return { documentId, href };
}

async function settlePlayback(referenceCard, aligned, resumed, run, signal) {
  const previous = resumed.get(referenceCard);
  if (!previous || !aligned.size) return;
  await new Promise(resolve => setTimeout(resolve, 220));
  if (signal.aborted) return;

  const entries = [...aligned];
  const states = await Promise.allSettled([
    send(referenceCard, "state"),
    ...entries.map(([card]) => send(card, "state"))
  ]);
  const baseline = states[0].value;
  if (!baseline?.clockReady || !samePlayback(previous, baseline) || baseline.paused) return;

  const corrections = entries.flatMap(([card, match], index) => {
    const state = states[index + 1].value;
    const prior = resumed.get(card);
    if (!prior || !state?.clockReady || !samePlayback(prior, state) || state.paused ||
        Math.abs(state.rate - matchedRate(match, baseline.rate)) > 0.001 ||
        Math.abs(state.sampledAt - baseline.sampledAt) > 100) return [];
    // Readings may arrive from different renderers. Compare them at the same instant.
    const elapsed = (state.sampledAt - baseline.sampledAt) / 1000;
    const desiredTime = toVideoTime(match, baseline.time + elapsed * baseline.rate);
    const error = desiredTime - state.time;
    if (Math.abs(error) < 0.014 || Math.abs(error) > 0.24) return [];
    return [{ card, state, desiredTime }];
  });
  if (!corrections.length || signal.aborted) return;
  notice("正在校准恢复播放后的时差…");
  await Promise.allSettled(corrections.map(({ card, state, desiredTime }) => send(card, "trim", {
    ...playbackIdentity(state), revision: state.revision, rate: state.rate, sampledAt: state.sampledAt, desiredTime,
    followToken: run.token
  })));
}

async function applyMatches(reference, matches, run, signal) {
  const referenceState = await send(reference.card, "state");
  if (!samePlayback(reference.state, referenceState)) throw new Error("基准视频的播放状态已改变，请重新同步");

  const available = await Promise.all(matches.map(async entry => {
    try {
      const state = await send(entry.card, "state");
      if (!samePlayback(entry.state, state)) throw new Error("播放状态已改变，请重新同步");
      const time = toVideoTime(entry, referenceState.time);
      if (time < 0 || time >= state.duration || Math.abs(time - state.time) > run.radius) {
        throw new Error("匹配位置超出本次搜索范围或视频边界");
      }
      return { ...entry, state };
    } catch (error) {
      setState(entry.card, error.message, "warning");
      return null;
    }
  }));
  const usable = available.filter(Boolean);
  if (!usable.length) return new Map();
  signal.throwIfAborted();

  const stopped = new Map();
  const pause = async entry => {
    const identity = playbackIdentity(entry.state);
    const state = await send(entry.card, "pause", { ...identity, revision: entry.state.revision });
    if (!referenceState.paused && !entry.state.paused) stopped.set(entry.card, identity);
    return state;
  };
  const aligned = new Map();
  const resumed = new Map();
  const referencePause = pause({ ...reference, state: referenceState });
  try {
    await Promise.allSettled(usable.map(async entry => {
      try {
        const [baseline, paused] = await Promise.all([referencePause, pause(entry)]);
        signal.throwIfAborted();
        const time = toVideoTime(entry, baseline.time);
        const shift = time - paused.time;
        const identity = playbackIdentity(entry.state);
        await send(entry.card, "seek", { ...identity, time, radius: run.radius });
        const rate = matchedRate(entry, referenceState.rate);
        if (Math.abs(rate - entry.state.rate) > 0.001) {
          await send(entry.card, "rate", { ...identity, rate });
        }
        aligned.set(entry.card, { shift, offset: entry.offset, anchorTime: entry.anchorTime, rateRatio: entry.rateRatio || 1 });
        if (!referenceState.paused) stopped.set(entry.card, identity);
      } catch (error) {
        setState(entry.card, error.message, "warning");
      }
    }));
    await referencePause;
  } finally {
    await Promise.all([...stopped].map(async ([card, identity]) => {
      try {
        const captureClock = !run.continuous && (card === reference.card || aligned.has(card));
        const result = await send(card, "play", { ...identity, captureClock });
        if (captureClock) resumed.set(card, result);
      } catch (error) {
        aligned.delete(card);
        setState(card, error.message, "warning");
      }
    }));
  }
  if (!run.continuous) await settlePlayback(reference.card, aligned, resumed, run, signal);
  for (const [card, { shift }] of aligned) {
    setState(card, Math.abs(shift) < 0.06 ? "已对齐" :
      `已对齐 · ${shift > 0 ? "+" : "−"}${Math.abs(shift).toFixed(2)} 秒`, "success");
  }
  return aligned;
}

function timelineFor(entry, match = { offset: 0, rateRatio: 1, anchorTime: entry.state.time }) {
  return {
    key: sourceKey(entry.source), cid: entry.video.cid, duration: entry.state.duration,
    href: entry.state.href, offset: match.offset, rateRatio: match.rateRatio || 1, anchorTime: match.anchorTime
  };
}

function saveTimelines(reference, targets, aligned) {
  const results = new Map();
  results.set(reference.card, timelineFor(reference));
  for (const target of targets) {
    const match = aligned.get(target.card);
    if (match) results.set(target.card, timelineFor(target, match));
  }
  timelineResults = results;
  timelineReference = reference.card;
  refreshMergedDanmaku();
}

async function readSnapshot(card, part, signal) {
  const attempts = part ? 4 : continuousEnabled ? 6 : 1;
  let error;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal.aborted) return null;
    try {
      const state = await send(card, "state", { part });
      if (!state.seeking || attempt === attempts - 1) return { card, state };
    } catch (failure) {
      error = failure;
    }
    if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 250));
  }
  setState(card, error.message, "warning");
  return null;
}

async function followTransport(entry, paused) {
  if (entry.state.paused === paused) return entry;
  try {
    const state = await send(entry.card, "transport", {
      ...playbackIdentity(entry.state), revision: entry.state.revision, paused
    });
    return { ...entry, state };
  } catch (error) {
    setState(entry.card, error.message, "warning");
    return { ...entry, transportError: error.message };
  }
}

async function readAudio(card, state, time, radius, signal) {
  const source = parseSource(state.href);
  if (source.kind !== "bili") throw new Error("当前页面没有可分析的 B 站投稿");
  const video = await metadata(card, signal, source);
  const from = Math.max(0, time - radius);
  const to = Math.min(state.duration, time + radius);
  let window = audioCache.get(video.cid);
  if (!window || window.start - 0.025 > from || window.start + window.samples.length / SAMPLE_RATE + 0.025 < to) {
    window = await loadAudioWindow(video, time, state.duration, signal, radius);
    if (radius <= MANUAL_REFERENCE_CONTEXT) {
      audioCache.delete(video.cid);
      audioCache.set(video.cid, window);
      if (audioCache.size > 6) audioCache.delete(audioCache.keys().next().value);
    }
  }
  signal.throwIfAborted();
  const first = Math.max(0, Math.round((from - window.start) * SAMPLE_RATE));
  const last = Math.round((to - window.start) * SAMPLE_RATE);
  return {
    card, state, source, video,
    data: { id: card.id, time, start: window.start + first / SAMPLE_RATE, samples: window.samples.slice(first, last) }
  };
}

function isCurrentTimeline(card, mapping, snapshot) {
  if (!mapping || !cards.includes(card) || mapping.key !== sourceKey(card.source)) return false;
  try {
    const source = parseSource(snapshot.href);
    return source.kind === "bili" && mapping.key === sourceKey(source);
  } catch {
    return false;
  }
}

function monitoringContext() {
  const reference = biliCards().find(card => card.id === referenceId);
  if (!reference || timelineReference !== reference) return null;
  const referenceMapping = timelineResults.get(reference);
  if (!referenceMapping || referenceMapping.key !== sourceKey(reference.source)) return null;
  const targets = [...timelineResults].flatMap(([card, mapping]) =>
    card !== reference && cards.includes(card) && mapping.key === sourceKey(card.source) ? [{ card, mapping }] : []);
  return { reference, referenceMapping, targets, busy, isCurrent: isCurrentTimeline };
}

function retimeContent(entry, shift) {
  if (timelineResults.get(entry.card) !== entry.mapping || !isCurrentTimeline(entry.card, entry.mapping, entry.snapshot)) return false;
  timelineResults.set(entry.card, { ...entry.mapping, offset: entry.mapping.offset + shift });
  return true;
}

const speaker = createSpeakerMix({
  send,
  status: showSpeakerStatus,
  failed(text) {
    showSpeakerStatus(text, "warning");
    notice(text, "warning");
  }
});

const follower = createContinuousSync({
  context: monitoringContext, send, monitor: createAudioMonitor, retime: retimeContent, status: setState,
  reportDelay: setAudioDelay, changed: refreshMergedDanmaku, speaker
});

async function synchronize(parts = new Map(), radius = AUTO_SEARCH_RADIUS) {
  if (busy) return;
  busy = true;
  const wide = radius === MANUAL_SEARCH_RADIUS;
  const run = { abort: new AbortController(), token: crypto.randomUUID(), continuous: continuousEnabled, radius };
  pendingSync = run;
  if (run.continuous) follower.stop();
  update();
  notice(parts.size ? "分 P 已切换，正在自动同步…" : "正在读取各播放器的当前进度…");
  const signal = AbortSignal.any([run.abort.signal, AbortSignal.timeout(wide ? 75000 : 36000)]);
  let transportSummary = "";
  try {
    const videos = biliCards();
    const snapshots = (await Promise.all(videos.map(card => readSnapshot(card, parts.get(card), signal)))).filter(Boolean);
    signal.throwIfAborted();
    const baseline = snapshots.find(entry => entry.card.id === referenceId);
    if (!baseline) throw new Error("基准视频未就绪，请等播放器加载后重新同步。");
    const otherVideos = snapshots.filter(entry => entry !== baseline);
    if (!otherVideos.length) throw new Error("至少需要两个已加载的 B 站播放器。");

    const following = await Promise.all(otherVideos.map(entry => followTransport(entry, baseline.state.paused)));
    const followingCount = following.filter(entry => !entry.transportError).length;
    const stateLabel = baseline.state.paused ? "暂停" : "播放";
    transportSummary = followingCount === videos.length - 1 ? `已同步${stateLabel}状态。` :
      followingCount ? `已有 ${followingCount} 路跟随基准${stateLabel}。` : "其他播放器未能跟随基准的播放状态。";
    setState(baseline.card, `基准 · ${stateLabel}`);

    const candidates = [baseline, ...following].filter(entry => {
      if (entry.state.seeking) setState(entry.card, "正在跳转，已跳过音频匹配", "warning");
      else if (!entry.transportError) setState(entry.card, "读取音轨中…");
      return !entry.state.seeking;
    });
    if (baseline.state.seeking || candidates.length < 2) throw new Error("请等进度跳转完成后重新同步音频。");

    notice(transportSummary + `正在搜索当前进度前后 ${wide ? "3 分钟" : "5 秒"}的共同原声。`);
    const access = await chrome.runtime.sendMessage({ type: "audio-access" });
    if (!access?.ok) throw new Error("无法初始化 B 站音轨访问，请重载扩展");
    const audio = await Promise.all(candidates.map(async entry => {
      try {
        const contextRadius = wide && entry === baseline ? MANUAL_REFERENCE_CONTEXT : radius;
        const audio = await readAudio(entry.card, entry.state, entry.state.time, contextRadius, signal);
        setState(entry.card, "匹配音频中…");
        return { ...entry, ...audio };
      } catch (error) {
        setState(entry.card, signal.aborted ? "读取音轨超时" : error.message, "warning");
        return null;
      }
    }));
    const loaded = audio.filter(Boolean);
    const reference = loaded.find(entry => entry.card === baseline.card);
    if (!reference || loaded.length < 2) {
      for (const entry of loaded) setState(entry.card, "音轨已读取");
      throw new Error("基准或其他视频的音轨暂不可用，请查看控制面板中的提示。");
    }

    const targets = loaded.filter(entry => entry !== reference);
    setState(reference.card, `基准 · ${stateLabel}`);
    notice("正在比较共同音频。");
    const results = await analyze(reference.data, targets.map(entry => entry.data), radius, signal);
    const matches = [];
    for (const entry of targets) {
      const result = results.find(item => item.id === entry.card.id)?.match;
      if (result) matches.push({ ...entry, ...result, anchorTime: reference.data.time });
      else setState(entry.card, entry.transportError || "未找到可信的共同音频", "warning");
    }
    if (!matches.length) {
      notice(transportSummary + "未找到可信的音频匹配，可先手动移到同一场景。", "warning");
      return;
    }

    notice("已找到共同音频，正在调整播放进度。");
    const aligned = await applyMatches(reference, matches, run, signal);
    signal.throwIfAborted();
    const count = aligned.size;
    if (count) saveTimelines(reference, targets, aligned);
    notice(count ? `已对齐 ${count} 个视频。${count < videos.length - 1 ? " 其余视频请查看控制面板中的提示。" : ""}` :
      transportSummary + "音频未能对齐，请查看控制面板中的提示。", count ? "success" : "warning");
  } catch (error) {
    for (const card of biliCards()) {
      const state = card.track.querySelector(".state");
      if (["读取音轨中…", "匹配音频中…"].includes(state.textContent)) setState(card, "同步已中止", "warning");
    }
    if (!run.abort.signal.aborted) notice(transportSummary + error.message, "warning");
  } finally {
    pendingSync = undefined;
    busy = false;
    if (continuousEnabled) follower.start();
    update();
    runPartSync();
  }
}

function addAddress(address, reportError = message => notice(message, "warning")) {
  try {
    const card = add(parseSource(address));
    if (continuousEnabled && card.source.kind === "bili") schedulePartSync(card);
    save();
    if (!busy) notice(card.source.kind === "bili" ? "视频已添加。在画面中播放后即可参与同步。" : "网页已添加。");
    return true;
  } catch (error) {
    reportError(error.message);
    return false;
  }
}

document.querySelector("#add-form").addEventListener("submit", event => {
  event.preventDefault();
  if (addAddress(input.value)) input.value = "";
});
quickAdd.addEventListener("beforetoggle", event => {
  if (event.newState === "open") {
    quickAddError.hidden = true;
    if (!controls.hidden) showControls(false);
  }
});
quickAdd.addEventListener("toggle", event => {
  quickAddToggle.setAttribute("aria-expanded", event.newState === "open");
});
window.addEventListener("blur", () => {
  if (!quickAdd.matches(":popover-open")) return;
  setTimeout(() => {
    if (document.activeElement instanceof HTMLIFrameElement && quickAdd.matches(":popover-open")) quickAdd.hidePopover();
  });
});
quickInput.addEventListener("input", () => { quickAddError.hidden = true; });
quickAdd.addEventListener("submit", event => {
  event.preventDefault();
  const added = addAddress(quickInput.value, message => {
    quickAddError.textContent = message;
    quickAddError.hidden = false;
  });
  if (added) {
    quickInput.value = "";
    quickAdd.hidePopover();
  }
});
syncButton.addEventListener("click", () => {
  continuousEnabled = !continuousEnabled;
  update();
  if (continuousEnabled) {
    speaker.start();
    synchronize();
  } else {
    speaker.stop();
    showSpeakerStatus("");
    follower.stop();
    clearTimeout(partSyncTimer);
    partSyncTimer = undefined;
    changedParts.clear();
    if (pendingSync?.continuous) {
      pendingSync.abort.abort();
      for (const card of biliCards()) {
        send(card, "cancel-follow", { followToken: pendingSync.token }).catch(() => {});
      }
    }
    notice("持续同步已关闭。");
  }
});
rematchButton.addEventListener("click", () => synchronize(new Map(), MANUAL_SEARCH_RADIUS));
controlsToggle.addEventListener("click", () => showControls(controls.hidden));
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !controls.hidden) showControls(false);
});
fullscreenButton.addEventListener("click", async () => {
  fullscreenButton.disabled = true;
  try {
    const { id, state } = await chrome.windows.getCurrent();
    const entering = state !== "fullscreen";
    if (entering) restoreWindowState = state === "maximized" ? "maximized" : "normal";
    const windowInfo = await chrome.windows.update(id, { state: entering ? "fullscreen" : restoreWindowState });
    syncFullscreenButton(windowInfo);
    if (windowInfo.state === "fullscreen") showControls(false);
  } catch {
    notice("当前窗口无法切换全屏。", "warning");
  } finally {
    fullscreenButton.disabled = false;
  }
});
window.addEventListener("resize", () => {
  if (!controls.hidden) chrome.windows.getCurrent().then(syncFullscreenButton).catch(() => {});
});
for (const button of layoutButtons) {
  button.addEventListener("click", () => {
    layout = button.dataset.layout;
    if (layout === "crop" && !controls.hidden) showControls(false);
    update();
    save();
  });
}
try {
  const saved = JSON.parse(localStorage.getItem(SAVED_KEY) || "{}");
  for (const [index, source] of (saved.sources || []).slice(0, MAX_CARDS).entries()) {
    try { add(parseSource(source), saved.free?.[index]); } catch { /* Skip invalid saved addresses. */ }
  }
  const previous = cards[saved.reference];
  if (previous?.source.kind === "bili") referenceId = previous.id;
  focusId = cards[saved.focus]?.id || focusId;
  cropLayout.restore(saved.crop, saved.layout === "crop");
  layout = ["focus", "free", "crop"].includes(saved.layout) ? saved.layout : "grid";
} catch { /* Start with an empty workspace if saved data cannot be read. */ }
update();
showControls(cards.length === 0);

async function receiveWorkspaceLinks() {
  const tab = await currentTab;
  if (!tab) return;
  const prefix = `tongmu.add.${tab.id}.`;
  let pending = Promise.resolve();

  function loadLinks() {
    pending = pending.then(async () => {
      const stored = await chrome.storage.session.get();
      const keys = Object.keys(stored).filter(key => key.startsWith(prefix)).sort();
      for (const key of keys) addAddress(stored[key]);
      if (keys.length) await chrome.storage.session.remove(keys);
    }).catch(console.error);
  }

  chrome.storage.session.onChanged.addListener(changes => {
    if (Object.keys(changes).some(key => key.startsWith(prefix) && changes[key].newValue)) loadLinks();
  });
  loadLinks();
}

receiveWorkspaceLinks().catch(console.error);
currentTab.then(async tab => {
  if (!tab) return;
  chrome.tabs.onZoomChange.addListener(({ tabId, newZoomFactor }) => {
    if (tabId === tab.id) freeLayout.setZoom(newZoomFactor);
  });
  freeLayout.setZoom(await chrome.tabs.getZoom(tab.id));
}).catch(console.error);
