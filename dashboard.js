import { AUTO_SEARCH_RADIUS, MANUAL_SEARCH_RADIUS } from "./audio/settings.js";
import { getVideo, sourceForPart } from "./adapters/bilibili.js";
import { isLiveSource, isVideoSource, parseSource, sourceAt, sourceKey } from "./sources.js";
import { findFile, forgetFile, localSource, rememberFile } from "./adapters/local.js";
import { createDanmakuMerge } from "./danmaku/merge.js";
import { analyze, createAudioMatching, MANUAL_REFERENCE_CONTEXT } from "./audio/audio-matching.js";
import { createContinuousSync } from "./audio/continuous-sync.js";
import { createAudioMonitor } from "./audio/audio-monitor.js";
import { createSpeakerMix } from "./audio/speaker-mix.js";
import { createFreeLayout } from "./layouts/free.js";
import { createCropLayout } from "./layouts/crop.js";
import { createLocalFilePicker } from "./workspace/local-file-picker.js";
import { createPlayerBridge } from "./workspace/player-bridge.js";
import { readWorkspace, restoreSource, writeWorkspace } from "./workspace/storage.js";

const MAX_CARDS = 4;
const CORNER_REVEAL_WIDTH = 224;
const CORNER_REVEAL_HEIGHT = 144;
const grid = document.querySelector("#grid");
const cornerControls = document.querySelector(".corner-controls");
const input = document.querySelector("#source");
const quickAdd = document.querySelector("#quick-add");
const quickInput = document.querySelector("#quick-source");
const quickAddToggle = document.querySelector("#quick-add-toggle");
const quickAddError = document.querySelector("#quick-add-error");
const localFileInput = document.querySelector("#local-file-input");
const localFileButtons = [...document.querySelectorAll(".local-file-button")];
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
const addButton = document.querySelector('#add-form button[type="submit"]');
const cards = [];
const freeLayout = createFreeLayout(grid, cards, save,
  (card, id, dragged) => postFreePlayer(card, { type: "end", id, dragged }));
const cropLayout = createCropLayout(grid, cards, {
  requestPicture: requestCropPicture,
  remove: removeCard,
  changed() {
    update();
    save();
  }
});
const currentTab = chrome.tabs.getCurrent();
const playerBridge = createPlayerBridge();
const { send } = playerBridge;
const { applyMatches, followTransport, readAudio, readSnapshot } = createAudioMatching({
  send, setState, notice, metadata, isContinuous: () => continuousEnabled
});
const changedParts = new Map();
const liveMappings = new WeakMap();
let referenceId;
let focusId;
let layout = "grid";
let timelineResults = new Map();
let timelineReference;
let continuousEnabled = false;
let pendingSync;
let busy = false;
let toastTimer;
let partSyncTimer;
let restoreWindowState = "normal";
let cornerPointerCard;
let youtubeEmbedding;
let liveRematchTimer;

function needsHoverProbe(card) {
  return card?.source.kind === "web" || isLiveSource(card?.source);
}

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
  if (needsHoverProbe(card)) {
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
  writeWorkspace(cards, {
    referenceId, focusId, layout,
    free: freeLayout.settings(),
    crop: cropLayout.settings()
  });
}

function videoCards() {
  return cards.filter(card => isVideoSource(card.source));
}

function referenceCards(videos = videoCards()) {
  const live = videos.filter(card => isLiveSource(card.source));
  return live.length ? live : videos;
}

const danmaku = createDanmakuMerge({
  mergeStatus, send,
  context() {
    const cropBase = layout === "crop" ? cropLayout.readyBase() : undefined;
    const primary = cropBase || (layout === "focus" ? cards.find(card => card.id === focusId) : undefined);
    const previews = cropBase ? cropLayout.followers() : cards.filter(card => card !== primary);
    return { primary, previews, isCrop: !!cropBase };
  },
  mappingFor: card => timelineResults.get(card),
  isWaiting: card => follower.isWaiting(card)
});
const { refresh: refreshMergedDanmaku } = danmaku;

function showSpeakerStatus(text, tone = "") {
  speakerStatus.textContent = text;
  speakerStatus.dataset.tone = tone;
  speakerStatus.hidden = !text;
}

function update() {
  const videos = videoCards();
  const choices = referenceCards(videos);
  const hasLive = choices.some(card => isLiveSource(card.source));
  grid.dataset.count = cards.length;
  grid.dataset.rows = cards.length >= 3 ? "2" : "1";
  grid.dataset.layout = layout;
  cropLayout.update(layout === "crop", busy);
  const cropBase = layout === "crop" ? cropLayout.base() : undefined;
  const floatingBase = cropLayout.readyBase();
  freeLayout.setCropBase(floatingBase, cropLayout.baseWindow());
  const cropLayers = ["select", "complete"].includes(grid.dataset.cropPhase);
  const currentReference = choices.find(card => card.id === referenceId);
  const preferred = hasLive ? currentReference || choices[0] : cropBase || currentReference || choices[0];
  if (preferred) selectReference(preferred);
  for (const button of layoutButtons) button.setAttribute("aria-pressed", button.dataset.layout === layout);
  document.querySelector("#count").textContent = `${cards.length} / ${MAX_CARDS}`;
  addButton.disabled = cards.length >= MAX_CARDS;
  for (const button of localFileButtons) button.disabled = addButton.disabled;
  for (const card of videos) {
    const selected = card.id === referenceId;
    const delay = card.track.querySelector(".audio-delay");
    const showDelay = continuousEnabled && !selected;
    if (!showDelay || delay.hidden) setAudioDelay(card);
    delay.hidden = !showDelay;
    const reference = card.track.querySelector(".reference");
    reference.textContent = selected ? "基准视频" : "设为基准";
    reference.setAttribute("aria-pressed", selected);
    const restricted = !choices.includes(card);
    reference.disabled = busy || restricted || (!hasLive && !!cropBase && card !== cropBase);
    reference.title = restricted ? "有直播时只能选择直播作为同步基准" : "";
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
      if (isVideoSource(card.source)) configureFreePlayer(card);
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
  rematchButton.setAttribute("aria-busy", busy || !!liveRematchTimer);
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
  if (typeof data === "string" && data.startsWith("playerOperation-")) {
    const card = cards.find(candidate => isLiveSource(candidate.source) && candidate.playerOrigin === event.origin &&
      candidate.frame.contentWindow === event.source);
    if (!card) return;
    try {
      const operation = JSON.parse(data.slice("playerOperation-".length));
      if (operation.type === "liveStateChange" && operation.value?.status === 0) playerUnavailable(card, "直播间当前未开播。");
    } catch { /* Ignore unknown events from the native player. */ }
    return;
  }
  if (typeof data?.channel !== "string" || !data.channel.startsWith("tongmu-")) return;
  if (data.channel === "tongmu-player-response") {
    playerBridge.receive(event);
    return;
  }
  const card = videoCards().find(candidate => candidate.frame.contentWindow === event.source &&
    candidate.playerOrigin === event.origin);
  if (!card) return;
  if (data.channel === "tongmu-free-layout") {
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
    if (card.source.kind === "bili") danmaku.serve(event.source, data).catch(() => {});
    return;
  }
  if (data?.channel === "tongmu-danmaku-unavailable") {
    if (card.source.kind === "bili") danmaku.unavailable(event.source, data.token);
    return;
  }
  if (data?.channel === "tongmu-player-page") {
    if (card.source.kind === "bili") updatePlayerPage(card, data.href);
    return;
  }
  if (data?.channel === "tongmu-player-size") {
    updateVideoRatio(card, data);
    return;
  }
  if (data.channel === "tongmu-player-unavailable" && card.source.kind !== "bili") {
    try {
      if (sourceKey(sourceAt(card, data.href)) === sourceKey(card.source)) {
        const message = isLiveSource(card.source) ? "直播播放器暂不可用，请检查直播是否仍在进行。" :
          card.source.kind === "youtube" ? "YouTube 播放器暂不可用，请尝试在原网页打开。" : "Chrome 无法播放此文件，请换用支持的格式。";
        playerUnavailable(card, message);
      }
    } catch { /* Ignore a status message from a prior video. */ }
    return;
  }
  if (data?.channel === "tongmu-playback-audio") {
    if ((continuousEnabled || liveRematchTimer) && !document.hidden) {
      follower.record(card, data);
    }
    return;
  }
  if (["tongmu-speaker-pcm", "tongmu-speaker-gap", "tongmu-speaker-volume"].includes(data?.channel)) {
    if (continuousEnabled && !document.hidden) {
      if (data.channel === "tongmu-speaker-pcm") speaker.record(card, data);
      else speaker.event(card, data);
    }
    return;
  }
});

async function requestCropPicture(card, input) {
  const picture = await send(card, "crop-picture", input);
  if (!picture?.bitmap) return picture;
  try {
    if (sourceKey(sourceAt(card, picture.href)) === sourceKey(card.source)) return picture;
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
    setCardTitle(card, video.title);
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
  card.frame.contentWindow?.postMessage({ ...data, channel: "tongmu-free-layout" }, card.playerOrigin);
}

function configureFreePlayer(card) {
  postFreePlayer(card, { enabled: layout === "free" || card === cropLayout.readyBase() });
}

function configurePlayer(card) {
  configureFreePlayer(card);
  return send(card, "configure", { playerView: card.playerView, muted: card.muted });
}

function updateVideoRatio(card, { href, width, height, pictureReady, title }) {
  if (typeof href !== "string" || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0) return;
  let source;
  try {
    source = sourceAt(card, href);
  } catch {
    return;
  }
  if (source.kind === "bili") {
    if (source.part !== card.source.part || (card.requestedPart && source.part !== card.requestedPart)) return;
    const id = source.idParams.bvid || source.idParams.aid;
    const resolvedBvid = card.videoSource === card.source.href ? card.video?.bvid : undefined;
    if (id !== (card.source.idParams.bvid || card.source.idParams.aid) && id !== resolvedBvid) return;
  } else if (sourceKey(source) !== sourceKey(card.source)) return;
  if (source.kind === "youtube" && typeof title === "string" && title && card.frame.title !== title) {
    setCardTitle(card, title);
  }
  const firstPicture = pictureReady === true && !card.pictureReady;
  if (firstPicture) {
    card.pictureReady = true;
    if (card.pictureUnavailable) {
      card.pictureUnavailable = false;
      if (!busy) setState(card, "");
    }
  }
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
  if (referenceId === card.id || !referenceCards().includes(card)) return;
  const previous = cards.find(item => item.id === referenceId);
  referenceId = card.id;
  if (isLiveSource(previous?.source) || isLiveSource(card.source)) {
    timelineResults.clear();
    timelineReference = undefined;
  }
  if (isLiveSource(card.source) && pendingSync) pendingSync.abort.abort();
  if (continuousEnabled) schedulePartSync(card);
}

function runPartSync() {
  if (!continuousEnabled || busy || partSyncTimer || !changedParts.size) return;
  const parts = new Map([...changedParts].filter(([card, part]) =>
    cards.includes(card) && card.source.part === part));
  changedParts.clear();
  if (parts.size && videoCards().length > 1) synchronize(parts);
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

function removeCard(card) {
  const index = cards.indexOf(card);
  if (index < 0 || busy) return;
  const active = document.activeElement;
  const restoreFocus = active === card.closeButton || active?.matches(".crop-tile .window-close");
  if (cornerPointerCard === card) trackCornerPointer(-1, -1);
  cards.splice(index, 1);
  cropLayout.removeSource(index);
  changedParts.delete(card);
  timelineResults.delete(card);
  card.lifecycle.abort();
  playerBridge.detach(card);
  if (card.source.kind === "local") forgetFile(card.source.id).catch(() => {});
  card.element.remove();
  card.track.remove();
  if (card.id === referenceId) {
    referenceId = undefined;
    if (isLiveSource(card.source)) {
      timelineResults.clear();
      timelineReference = undefined;
    }
  }
  if (card.id === focusId) focusId = cards[0]?.id;
  update();
  if (videoCards().length < 2 || !cards.some(item => isLiveSource(item.source))) finishLiveRematch();
  save();
  if (restoreFocus) {
    const next = cropLayout.readyBase() || cards[Math.min(index, cards.length - 1)];
    (next?.closeButton || quickAddToggle).focus();
  }
}

function setCardTitle(card, title) {
  card.frame.title = title;
  const heading = card.track.querySelector("h3");
  heading.textContent = heading.title = title;
  card.closeButton.setAttribute("aria-label", `关闭 ${title}`);
  card.element.querySelector(".crop-base-choice").setAttribute("aria-label", `将 ${title} 设为基底`);
  card.element.querySelector(".focus-card").setAttribute("aria-label", `放大 ${title}`);
  card.element.querySelector(".free-controls").setAttribute("aria-label", `窗口操作 ${title}`);
}

function playerUnavailable(card, message) {
  const first = !card.pictureUnavailable;
  card.pictureReady = false;
  card.pictureUnavailable = true;
  setState(card, message, "warning");
  if (first && grid.dataset.cropPhase === "restoring") update();
}

function sendLocalFile(card) {
  if (!card.frameLoaded || !card.file) return;
  send(card, "load-file", { file: card.file }).catch(error => {
    if (cards.includes(card)) playerUnavailable(card, error.message);
  });
}

function setLocalFile(card, file) {
  if (!cards.includes(card)) return;
  if (card.file) timelineResults.delete(card);
  card.file = file;
  card.source.title = file.name;
  card.pictureReady = false;
  setCardTitle(card, file.name);
  for (const button of card.reopenFile) button.hidden = true;
  sendLocalFile(card);
  setState(card, "");
  if (continuousEnabled) schedulePartSync(card);
}

async function restoreLocalFile(card) {
  try {
    card.fileHandle = await findFile(card.source.id);
    if (await card.fileHandle?.queryPermission({ mode: "read" }) === "granted") {
      setLocalFile(card, await card.fileHandle.getFile());
      return;
    }
  } catch { /* The file was moved or Chrome no longer grants access. */ }
  if (!cards.includes(card)) return;
  for (const button of card.reopenFile) button.hidden = false;
  playerUnavailable(card, "请重新打开文件以恢复本地视频。");
}

function loadYoutubeFrame(card) {
  youtubeEmbedding ??= chrome.runtime.sendMessage({ type: "youtube-embed" }).then(result => {
    if (result?.ok !== true) throw new Error("无法初始化 YouTube 播放器");
  }).catch(error => {
    youtubeEmbedding = undefined;
    throw error;
  });
  youtubeEmbedding.then(() => {
    if (cards.includes(card)) card.frame.src = card.source.frameHref;
  }).catch(error => {
    if (cards.includes(card)) playerUnavailable(card, error.message);
  });
}

function add(source, freeSettings, file, fileHandle) {
  if (cards.length >= MAX_CARDS) throw new Error("最多可添加 4 路，请先移除一项");
  const element = document.querySelector("#card").content.firstElementChild.cloneNode(true);
  const track = document.querySelector("#track").content.firstElementChild.cloneNode(true);
  const frame = document.createElement("iframe");
  const closeButton = element.querySelector(".window-close");
  const playerOrigin = source.kind === "local" ? location.origin : new URL(source.frameHref || source.href).origin;
  const card = { id: crypto.randomUUID(), source, element, track, frame, closeButton, playerOrigin, muted: false, playerView: true };
  closeButton.setAttribute("aria-label", `关闭 ${source.title}`);
  freeLayout.attach(card, freeSettings);
  cropLayout.attach(card, element.querySelector(".crop-base-choice"));
  const isBili = source.kind === "bili";
  const isLocal = source.kind === "local";
  const isYoutube = source.kind === "youtube";
  const isVideo = isVideoSource(source);
  const hoverProbe = element.querySelector(".web-hover-probe");
  if (needsHoverProbe(card)) {
    hoverProbe.hidden = false;
    hoverProbe.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") trackCornerPointer(event.clientX, event.clientY, card);
    }, { passive: true });
  }
  frame.title = source.title;
  track.querySelector("h3").textContent = source.title;
  const external = track.querySelector(".external");
  external.href = source.href;
  external.hidden = isLocal;
  frame.allow = "autoplay; fullscreen; picture-in-picture";
  frame.allowFullscreen = true;
  if (!isLocal) {
    frame.sandbox = "allow-scripts allow-same-origin allow-forms allow-popups allow-presentation";
    if (isVideo) frame.sandbox.add("allow-popups-to-escape-sandbox");
  }
  if (!isYoutube) frame.src = source.frameHref || source.href;
  element.querySelector(".screen").append(frame);
  focusId ??= card.id;
  const focus = element.querySelector(".focus-card");
  focus.setAttribute("aria-label", `放大 ${source.title}`);
  focus.addEventListener("click", () => {
    focusId = card.id;
    update();
    save();
  });
  closeButton.addEventListener("click", () => removeCard(card));
  track.querySelector(".remove").addEventListener("click", () => removeCard(card));
  track.querySelector(".card-controls").hidden = !isVideo;
  card.lifecycle = new AbortController();
  if (isVideo) {
    frame.addEventListener("load", () => {
      if (!frame.hasAttribute("src")) return;
      card.frameLoaded = true;
      delete card.element.dataset.freeCursorIdle;
      freeLayout.playerReloaded(card);
      if (isLocal) sendLocalFile(card);
      configurePlayer(card).catch(() => {});
      if (card.id === focusId || card === cropLayout.readyBase()) refreshMergedDanmaku(true);
    });
    referenceId ??= card.id;
  }
  if (isLocal) {
    card.reopenFile = [element.querySelector(".reopen-file"), track.querySelector(".reopen-file")];
    card.fileHandle = fileHandle;
    for (const button of card.reopenFile) button.addEventListener("click", () => selectLocalFiles(card));
  }
  if (isBili) {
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
    refreshMetadata(card);
  }
  if (isVideo) {
    track.querySelector(".reference").addEventListener("click", () => {
      if (referenceId === card.id || !referenceCards().includes(card)) return;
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
  } else {
    setState(card, "若网页禁止嵌入，可用右上角打开原网页");
  }
  cards.push(card);
  cropLayout.resetLayout();
  grid.append(element);
  tracks.append(track);
  if (isYoutube) loadYoutubeFrame(card);
  if (isLocal) {
    if (file) setLocalFile(card, file);
    else restoreLocalFile(card);
  }
  update();
  return card;
}

function timelineFor(entry, match = { offset: 0, rateRatio: 1, anchorTime: entry.state.time }) {
  return {
    key: sourceKey(entry.source), cid: entry.video?.cid, duration: entry.state.duration,
    href: entry.state.href, offset: match.offset, rateRatio: match.rateRatio || 1, anchorTime: match.anchorTime,
    clockOnly: match.clockOnly === true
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

function isCurrentTimeline(card, mapping, snapshot) {
  if (!mapping || !cards.includes(card) || mapping.key !== sourceKey(card.source)) return false;
  try {
    return mapping.key === sourceKey(sourceAt(card, snapshot.href));
  } catch {
    return false;
  }
}

function monitoringContext() {
  const reference = videoCards().find(card => card.id === referenceId);
  if (isLiveSource(reference?.source)) {
    const mappingFor = card => {
      const key = sourceKey(card.source);
      let mapping = liveMappings.get(card);
      if (mapping?.key !== key) {
        mapping = { key };
        liveMappings.set(card, mapping);
      }
      return mapping;
    };
    const targets = videoCards().filter(card => card !== reference).map(card => ({ card, mapping: mappingFor(card) }));
    const speakerAllowed = continuousEnabled && targets.every(({ card }) => card.source.kind !== "youtube");
    return { reference, referenceMapping: mappingFor(reference), targets, busy, live: true, speakerAllowed, isCurrent: isCurrentTimeline };
  }
  if (!reference || timelineReference !== reference) return null;
  const referenceMapping = timelineResults.get(reference);
  if (!referenceMapping || referenceMapping.key !== sourceKey(reference.source)) return null;
  const targets = [...timelineResults].flatMap(([card, mapping]) =>
    card !== reference && cards.includes(card) && mapping.key === sourceKey(card.source) ? [{ card, mapping }] : []);
  const speakerAllowed = reference.source.kind !== "youtube" && targets.every(({ card }) => card.source.kind !== "youtube");
  return { reference, referenceMapping, targets, busy, speakerAllowed, isCurrent: isCurrentTimeline };
}

function retimeContent(entry, shift, matched = false) {
  if (timelineResults.get(entry.card) !== entry.mapping || !isCurrentTimeline(entry.card, entry.mapping, entry.snapshot)) return false;
  timelineResults.set(entry.card, { ...entry.mapping, offset: entry.mapping.offset + shift,
    clockOnly: entry.mapping.clockOnly && !matched });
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
  reportDelay: setAudioDelay, changed: refreshMergedDanmaku, speaker,
  liveMatched(group, entry, baseline, shift) {
    const { card, snapshot } = entry;
    if (card.source.kind !== "bili" || !card.video?.cid || card.videoSource !== card.source.href) return;
    const anchorTime = baseline.time + (snapshot.sampledAt - baseline.sampledAt) / 1000 * baseline.rate;
    const offset = snapshot.time + shift * snapshot.rate - anchorTime;
    const previous = timelineResults.get(card);
    if (previous?.key === entry.mapping.key && Math.abs(previous.offset - offset) < 0.045) return;
    timelineResults.set(card, { key: entry.mapping.key, cid: card.video.cid, duration: snapshot.duration,
      href: snapshot.href, offset, anchorTime, rateRatio: 1 });
    refreshMergedDanmaku();
  },
  liveSettled() {
    if (liveRematchTimer) finishLiveRematch("当前各路音频已对齐。");
  }
});

function finishLiveRematch(message) {
  if (!liveRematchTimer) return;
  clearTimeout(liveRematchTimer);
  liveRematchTimer = undefined;
  if (!continuousEnabled) follower.stop();
  update();
  if (message) notice(message);
}

async function synchronize(parts = new Map(), radius = AUTO_SEARCH_RADIUS) {
  if (busy) return;
  if (isLiveSource(cards.find(card => card.id === referenceId)?.source)) {
    if (videoCards().length < 2) return;
    if (liveRematchTimer) finishLiveRematch();
    if (!continuousEnabled) liveRematchTimer = setTimeout(() => finishLiveRematch("本次直播匹配结束，可开启持续同步继续追齐。"), 95000);
    timelineResults.clear();
    timelineReference = undefined;
    follower.start();
    update();
    notice("正在匹配直播原声。直播只调倍速，请保持各路播放器正常播放。");
    return;
  }
  busy = true;
  const wide = radius === MANUAL_SEARCH_RADIUS;
  const run = { abort: new AbortController(), token: crypto.randomUUID(), continuous: continuousEnabled, radius };
  pendingSync = run;
  if (run.continuous) follower.stop();
  update();
  notice(parts.size ? "视频来源或分 P 已更新，正在自动同步…" : "正在读取各播放器的当前进度…");
  const signal = AbortSignal.any([run.abort.signal, AbortSignal.timeout(wide ? 75000 : 36000)]);
  let transportSummary = "";
  try {
    const videos = videoCards();
    const snapshots = (await Promise.all(videos.map(card => readSnapshot(card, parts.get(card), signal)))).filter(Boolean);
    signal.throwIfAborted();
    const baseline = snapshots.find(entry => entry.card.id === referenceId);
    if (!baseline) throw new Error("基准视频未就绪，请等播放器加载后重新同步。");
    const otherVideos = snapshots.filter(entry => entry !== baseline);
    if (!otherVideos.length) throw new Error("至少需要两个已加载的视频播放器。");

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
    if (candidates.some(({ card }) => card.source.kind === "bili")) {
      const access = await chrome.runtime.sendMessage({ type: "audio-access" });
      if (!access?.ok) throw new Error("无法初始化 B 站音轨访问，请重载扩展");
    }
    const audio = await Promise.all(candidates.map(async entry => {
      try {
        const contextRadius = wide && entry === baseline ? MANUAL_REFERENCE_CONTEXT : radius;
        const audio = await readAudio(entry.card, entry.state, entry.state.time, contextRadius, signal);
        setState(entry.card, "匹配音频中…");
        return { ...entry, ...audio };
      } catch (error) {
        setState(entry.card, signal.aborted ? "读取音轨超时" : error.message, "warning");
        return { ...entry, source: entry.card.source };
      }
    }));
    signal.throwIfAborted();
    const reference = audio.find(entry => entry.card === baseline.card);
    const targets = audio.filter(entry => entry !== reference);
    const readable = targets.filter(entry => entry.data);
    setState(reference.card, `基准 · ${stateLabel}`);
    let results = [];
    if (reference.data && readable.length) {
      notice("正在比较共同音频。");
      results = await analyze(reference.data, readable.map(entry => entry.data), radius, signal);
    }
    const matches = [];
    const clockMatches = new Map();
    const canFollowClock = entry => run.continuous && continuousEnabled &&
      (reference.source.kind === "youtube" || entry.source.kind === "youtube");
    const followClock = entry => {
      const elapsed = reference.state.paused ? 0 : (entry.state.sampledAt - reference.state.sampledAt) / 1000;
      clockMatches.set(entry.card, { clockOnly: true, offset: entry.state.time - reference.state.time - elapsed * reference.state.rate,
        anchorTime: reference.state.time, rateRatio: 1 });
      setState(entry.card, "按当前进度跟随 · 等待原声匹配", "warning");
    };
    for (const entry of targets) {
      const result = results.find(item => item.id === entry.card.id)?.match;
      if (result) matches.push({ ...entry, ...result, anchorTime: reference.data.time });
      else if (canFollowClock(entry)) followClock(entry);
      else if (entry.data) setState(entry.card, entry.transportError || "未找到可信的共同音频", "warning");
    }
    if (!matches.length && !clockMatches.size) {
      const message = !reference.data || !readable.length ? "音轨暂不可用，请查看各路提示。" : "未找到可信的音频匹配，可先手动移到同一场景。";
      notice(transportSummary + message, "warning");
      return;
    }

    if (matches.length) notice("已找到共同音频，正在调整播放进度。");
    const aligned = matches.length ? await applyMatches(reference, matches, run, signal) : new Map();
    signal.throwIfAborted();
    const count = aligned.size;
    for (const entry of matches) {
      if (!aligned.has(entry.card) && canFollowClock(entry)) followClock(entry);
    }
    for (const [card, match] of clockMatches) aligned.set(card, match);
    if (aligned.size) saveTimelines(reference, targets, aligned);
    if (clockMatches.size) {
      notice(`${count ? `已按原声对齐 ${count} 路。` : ""}${clockMatches.size} 路按当前进度跟随，等待可匹配的 YouTube 原声。`, "warning");
      return;
    }
    notice(count ? `已对齐 ${count} 个视频。${count < videos.length - 1 ? " 其余视频请查看控制面板中的提示。" : ""}` :
      transportSummary + "音频未能对齐，请查看控制面板中的提示。", count ? "success" : "warning");
  } catch (error) {
    for (const card of videoCards()) {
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
    if (continuousEnabled && isVideoSource(card.source)) schedulePartSync(card);
    save();
    if (!busy) notice(isVideoSource(card.source) ? "视频已添加。在画面中播放后即可参与同步。" : "网页已添加。");
    return true;
  } catch (error) {
    reportError(error.message);
    return false;
  }
}

async function addLocalFiles(files, reopening) {
  if (reopening && !cards.includes(reopening)) return;
  const capacity = reopening ? 1 : MAX_CARDS - cards.length;
  if (!capacity) throw new Error("最多可添加 4 路，请先移除一项");
  for (const { file, handle } of files.slice(0, capacity)) {
    if (!file.size) throw new Error("该文件没有视频数据");
    const card = reopening || add(localSource(crypto.randomUUID(), file.name), undefined, file, handle);
    if (reopening) {
      card.fileHandle = handle;
      setLocalFile(card, file);
    }
    save();
    if (handle) rememberFile(card.source.id, handle).catch(() => {});
    else if (reopening) forgetFile(card.source.id).catch(() => {});
  }
  if (quickAdd.matches(":popover-open")) quickAdd.hidePopover();
  if (files.length > capacity) notice("最多可添加 4 路，已添加可用位置内的文件。", "warning");
}

function reportFileError(error) {
  if (quickAdd.matches(":popover-open")) {
    quickAddError.textContent = error.message;
    quickAddError.hidden = false;
  } else notice(error.message, "warning");
}

const selectLocalFiles = createLocalFilePicker({
  localFileInput, localFileButtons, onFiles: addLocalFiles, onError: reportFileError
});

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
      for (const card of videoCards()) {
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
  const saved = readWorkspace();
  for (const [index, source] of (saved.sources || []).slice(0, MAX_CARDS).entries()) {
    try { add(restoreSource(source), saved.free?.[index]); } catch { /* Skip invalid saved sources. */ }
  }
  const previous = cards[saved.reference];
  if (isVideoSource(previous?.source)) referenceId = previous.id;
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
