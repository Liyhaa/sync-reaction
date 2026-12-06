import { fitCenteredBox } from "./free.js";
import { isLiveSource, isVideoSource } from "../sources.js";

const FULL_FRAME = [0, 0, 1, 1];
const SELECTION_CORNERS = ["nw", "ne", "sw", "se"];
const MIN_SELECTION_PX = 6;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function position(element, { x, y, width, height }) {
  Object.assign(element.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
}

function validRegion(region, count, base) {
  const crop = region?.crop, box = region?.box;
  return Number.isInteger(region?.source) && region.source >= 0 && region.source < count && region.source !== base &&
    crop && [crop.x, crop.y, crop.width, crop.height].every(Number.isFinite) &&
    crop.x >= 0 && crop.y >= 0 && crop.width > 0 && crop.height > 0 &&
    crop.x + crop.width <= 1.000001 && crop.y + crop.height <= 1.000001 &&
    Number.isFinite(region.ratio) && region.ratio > 0 &&
    box && [box.x, box.y, box.width].every(Number.isFinite) && box.width > 0;
}

export function createCropLayout(stage, cards, { requestPicture, remove, changed }) {
  const layer = document.querySelector("#crop-layer");
  const backdrop = document.querySelector("#crop-backdrop");
  const preview = document.querySelector("#crop-preview");
  const previewCanvas = preview.querySelector("canvas");
  const outlines = preview.querySelector(".crop-outlines");
  const status = document.querySelector("#crop-status");
  const confirm = document.querySelector("#crop-confirm");
  const undo = document.querySelector("#crop-undo");
  const reset = document.querySelector("#crop-reset");
  const tiles = new Map();
  const streams = new Map();
  let phase;
  let saved;
  let restoring = false;
  let draft;
  let inspected;
  let previewRatio;
  let selection;

  const base = () => cards[(saved || draft)?.base];
  const readyBase = () => phase === "complete" ? base() : undefined;
  const followers = () => phase === "complete"
    ? cards.filter((card, index) => card !== base() && !saved.hidden.includes(index))
    : [];

  function selectable() {
    return cards.length > 0 && cards.every(card => isVideoSource(card.source));
  }

  function validSaved(state) {
    const count = cards.length;
    return Number.isInteger(state?.base) && state.base >= 0 && state.base < count &&
      Array.isArray(state.regions) && state.regions.every(region => validRegion(region, count, state.base)) &&
      Array.isArray(state.hidden) && state.hidden.every(index => Number.isInteger(index) && index >= 0 && index < count) &&
      cards.every((_, index) => index === state.base || state.regions.some(region => region.source === index));
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = stage;
    const primary = phase === "select" ? cards[inspected] : undefined;
    if (primary) {
      position(primary.element, fitCenteredBox(width, height, primary.videoRatio || previewRatio || 16 / 9));
    }
    if (phase === "select" && previewRatio) position(preview, fitCenteredBox(width, height, previewRatio));
    for (const [region, tile] of tiles) position(tile.element, tileBox(region));
  }

  function tileBox({ ratio, box }) {
    const { clientWidth: width, clientHeight: height } = stage;
    const tileWidth = Math.min(box.width * width, width, height * ratio);
    const tileHeight = tileWidth / ratio;
    return {
      x: clamp(box.x * width, 0, width - tileWidth), y: clamp(box.y * height, 0, height - tileHeight),
      width: tileWidth, height: tileHeight
    };
  }

  function prompt(message) {
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
  }

  function selectionPrompt(note) {
    const title = cards[inspected]?.frame.title;
    prompt(`${draft.step + 1} / ${draft.queue.length} · ${title} · ${note || "拖动空白处新建，拖动选区或四角调整"}`);
  }

  function showOutlines() {
    outlines.replaceChildren();
    for (const [index, region] of draft.regions.entries()) {
      if (region.source !== inspected) continue;
      const element = document.createElement("div");
      element.className = "crop-outline";
      element.dataset.region = index;
      drawOutline(element, region.crop);
      for (const corner of SELECTION_CORNERS) {
        const handle = document.createElement("span");
        handle.className = "crop-outline-handle";
        handle.dataset.corner = corner;
        element.append(handle);
      }
      outlines.append(element);
    }
    const hasRegion = draft.regions.some(region => region.source === inspected);
    confirm.disabled = !previewRatio || !hasRegion;
    undo.disabled = !hasRegion;
  }

  function drawOutline(element, rect) {
    Object.assign(element.style, {
      left: `${rect.x * 100}%`, top: `${rect.y * 100}%`,
      width: `${rect.width * 100}%`, height: `${rect.height * 100}%`
    });
  }

  function union(regions) {
    const crops = regions.map(region => region.crop);
    return [
      Math.min(...crops.map(crop => crop.x)), Math.min(...crops.map(crop => crop.y)),
      Math.max(...crops.map(crop => crop.x + crop.width)), Math.max(...crops.map(crop => crop.y + crop.height))
    ];
  }

  function reconcileStreams() {
    const needed = new Map();
    if (phase === "select") needed.set(inspected, FULL_FRAME);
    if (phase === "complete") {
      const visible = [...tiles.keys()];
      for (const source of new Set(visible.map(region => region.source))) {
        needed.set(source, union(visible.filter(region => region.source === source)));
      }
    }
    for (const [source, stream] of streams) {
      if (needed.has(source) && stream.card === cards[source]) continue;
      clearTimeout(stream.timer);
      streams.delete(source);
    }
    for (const [source, rect] of needed) {
      if (streams.has(source)) continue;
      const stream = { source, rect, card: cards[source] };
      streams.set(source, stream);
      readPicture(stream);
    }
  }

  async function readPicture(stream) {
    const current = () => streams.get(stream.source) === stream;
    const started = performance.now();
    let picture;
    let delay = 180;
    try {
      if (document.hidden) return;
      picture = await requestPicture(stream.card, { rect: stream.rect, previous: stream.previous });
      if (!current()) return;
      if (picture?.bitmap instanceof ImageBitmap) {
        drawPicture(stream.source, picture);
        stream.previous = picture.id;
      }
      delay = picture?.paused ? 125 : picture?.bitmap || picture?.unchanged ? 1000 / 30 : 180;
    } catch {
      if (current() && phase === "select" && !previewRatio) selectionPrompt("画面暂不可用，请先在播放器中播放");
      delay = 450;
    } finally {
      picture?.bitmap?.close();
      if (current()) stream.timer = setTimeout(() => readPicture(stream), Math.max(0, delay - (performance.now() - started)));
    }
  }

  function drawPicture(source, { bitmap, area, width, height }) {
    if (phase === "select" && source === inspected) {
      if (previewCanvas.width !== bitmap.width) previewCanvas.width = bitmap.width;
      if (previewCanvas.height !== bitmap.height) previewCanvas.height = bitmap.height;
      previewCanvas.getContext("2d", { alpha: false }).drawImage(bitmap, 0, 0);
      if (previewRatio !== width / height) {
        previewRatio = width / height;
        preview.hidden = false;
        resize();
        showOutlines();
        selectionPrompt();
      }
      return;
    }
    const [x, y, w, h] = area;
    for (const [region, { canvas, context }] of tiles) {
      if (region.source !== source) continue;
      const crop = region.crop;
      const sw = crop.width / w * bitmap.width, sh = crop.height / h * bitmap.height;
      const dw = Math.max(1, Math.round(sw)), dh = Math.max(1, Math.round(sh));
      if (canvas.width !== dw) canvas.width = dw;
      if (canvas.height !== dh) canvas.height = dh;
      context.drawImage(bitmap, (crop.x - x) / w * bitmap.width, (crop.y - y) / h * bitmap.height, sw, sh, 0, 0, dw, dh);
    }
  }

  function update(enabled, busy) {
    if (!enabled) draft = undefined;
    if (restoring && cards.every((card, index) => card.pictureReady || card.pictureUnavailable || saved.hidden.includes(index))) restoring = false;
    const nextPhase = !enabled ? undefined : !selectable() ? "unavailable" :
      saved ? restoring ? "restoring" : "complete" : draft ? "select" : "base";
    const nextInspected = nextPhase === "select" ? draft.queue[draft.step] : undefined;
    const nextFront = nextPhase === "complete" ? base() : cards[nextInspected];
    const previousFront = stage.querySelector("[data-crop-front]");
    if (previousFront && previousFront !== nextFront?.element) {
      Object.assign(previousFront.style, { left: "", top: "", width: "", height: "" });
    }
    for (const card of cards) {
      card.element.toggleAttribute("data-crop-front", card === nextFront);
      card.element.querySelector(".crop-base-choice").hidden = nextPhase !== "base";
    }
    reset.hidden = !enabled;
    reset.disabled = !selectable();
    if (nextPhase !== phase || nextInspected !== inspected || previousFront !== (nextFront?.element || null)) {
      phase = nextPhase;
      inspected = nextInspected;
      selection = undefined;
      previewRatio = undefined;
      preview.hidden = true;
      confirm.hidden = undo.hidden = phase !== "select";
      backdrop.hidden = phase !== "select" && phase !== "complete";
      stage.dataset.cropPhase = phase || "";
      if (phase === "restoring") prompt("播放器就绪后自动恢复裁切布局。");
      else if (phase === "select") {
        selectionPrompt("正在读取画面。如未开始播放，可先点击播放器");
        showOutlines();
      } else if (phase === "unavailable" && cards.length) prompt("裁切布局需要视频来源，请先移除普通网页。");
      else prompt("");
      renderTiles();
      for (const stream of streams.values()) clearTimeout(stream.timer);
      streams.clear();
      reconcileStreams();
    }
    if (phase === "base") prompt(cards.some(card => isLiveSource(card.source))
      ? "选择基底视频。同步基准可在控制面板中从直播来源里选择。" : "选择基底视频。基底将自动设为同步基准。");
    for (const { close } of tiles.values()) close.disabled = busy;
    resize();
  }

  function attach(card, choice) {
    choice.setAttribute("aria-label", `将 ${card.source.title} 设为基底`);
    choice.addEventListener("click", () => {
      if (phase !== "base") return;
      const index = cards.indexOf(card);
      const queue = cards.map((_, source) => source).filter(source => source !== index);
      draft = { base: index, queue, step: 0, regions: [] };
      if (!queue.length) finish();
      changed();
    });
  }

  function finish() {
    saved = { base: draft.base, regions: draft.regions, hidden: [], baseWindow: {} };
    draft = undefined;
  }

  function resetLayout() {
    saved = draft = undefined;
    restoring = false;
  }

  function removeSource(index) {
    if (!cards.length) {
      resetLayout();
      return;
    }
    const state = saved || draft;
    if (!state) return;

    const reindex = source => source > index ? source - 1 : source;
    if (saved) saved.hidden = saved.hidden.filter(source => source !== index).map(reindex);
    if (state.base === index) {
      state.base = Math.max(0, cards.findIndex((_, source) => !saved?.hidden.includes(source)));
      if (saved) {
        saved.hidden = saved.hidden.filter(source => source !== state.base);
        saved.baseWindow = {};
      }
    } else {
      state.base = reindex(state.base);
    }

    state.regions = state.regions.filter(region => {
      if (region.source === index) return false;
      region.source = reindex(region.source);
      return region.source !== state.base;
    });

    if (draft) {
      const keep = source => source !== index && reindex(source) !== state.base;
      draft.step = draft.queue.slice(0, draft.step).filter(keep).length;
      draft.queue = draft.queue.filter(keep).map(reindex);
      if (draft.step === draft.queue.length) finish();
      inspected = undefined;
    }
    if (phase === "complete") {
      renderTiles();
      reconcileStreams();
    }
  }

  reset.addEventListener("click", () => {
    resetLayout();
    changed();
  });
  undo.addEventListener("click", () => {
    if (!draft) return;
    const index = draft.regions.findLastIndex(region => region.source === inspected);
    if (index >= 0) draft.regions.splice(index, 1);
    showOutlines();
  });
  confirm.addEventListener("click", () => {
    if (!draft || confirm.disabled) return;
    if (++draft.step === draft.queue.length) finish();
    changed();
  });

  function previewPoint(event) {
    const rect = preview.getBoundingClientRect();
    return { x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((event.clientY - rect.top) / rect.height, 0, 1) };
  }

  function selectionRect(event) {
    const point = previewPoint(event);
    const { x, y } = selection.start;
    const original = selection.region?.crop;
    if (!original) {
      return { x: Math.min(x, point.x), y: Math.min(y, point.y), width: Math.abs(point.x - x), height: Math.abs(point.y - y) };
    }
    const dx = point.x - x, dy = point.y - y;
    if (!selection.corner) {
      return { ...original, x: clamp(original.x + dx, 0, 1 - original.width), y: clamp(original.y + dy, 0, 1 - original.height) };
    }
    const fromLeft = selection.corner.endsWith("w"), fromTop = selection.corner.startsWith("n");
    const right = original.x + original.width, bottom = original.y + original.height;
    const minWidth = Math.min(original.width, MIN_SELECTION_PX / preview.clientWidth);
    const minHeight = Math.min(original.height, MIN_SELECTION_PX / preview.clientHeight);
    const left = fromLeft ? clamp(original.x + dx, 0, right - minWidth) : original.x;
    const top = fromTop ? clamp(original.y + dy, 0, bottom - minHeight) : original.y;
    return { x: left, y: top,
      width: (fromLeft ? right : clamp(right + dx, left + minWidth, 1)) - left,
      height: (fromTop ? bottom : clamp(bottom + dy, top + minHeight, 1)) - top };
  }

  preview.addEventListener("pointerdown", event => {
    if (event.button !== 0 || selection) return;
    const existing = event.target.closest("[data-region]");
    const element = existing || document.createElement("div");
    if (!existing) {
      element.className = "crop-outline";
      outlines.append(element);
    }
    selection = { id: event.pointerId, start: previewPoint(event), element,
      region: draft.regions[existing?.dataset.region], corner: event.target.dataset.corner };
    preview.setPointerCapture(event.pointerId);
  });
  preview.addEventListener("pointermove", event => {
    if (selection?.id === event.pointerId) drawOutline(selection.element, selectionRect(event));
  });
  preview.addEventListener("pointerup", event => {
    if (selection?.id !== event.pointerId) return;
    const crop = selectionRect(event);
    const { region } = selection;
    selection = undefined;
    const { clientWidth: stageWidth, clientHeight: stageHeight } = stage;
    const frame = fitCenteredBox(stageWidth, stageHeight, previewRatio);
    if (region || (crop.width * frame.width >= MIN_SELECTION_PX && crop.height * frame.height >= MIN_SELECTION_PX)) {
      const next = {
        source: inspected, crop, ratio: previewRatio * crop.width / crop.height,
        box: { x: (frame.x + crop.x * frame.width) / stageWidth, y: (frame.y + crop.y * frame.height) / stageHeight,
          width: crop.width * frame.width / stageWidth }
      };
      if (region) Object.assign(region, next);
      else draft.regions.push(next);
    }
    showOutlines();
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    preview.addEventListener(type, event => {
      if (selection?.id !== event.pointerId) return;
      selection = undefined;
      showOutlines();
    });
  }

  function renderTiles() {
    const visible = new Set(phase === "complete"
      ? saved.regions.filter(region => !saved.hidden.includes(region.source)) : []);
    for (const [region, tile] of tiles) {
      if (visible.has(region)) continue;
      tiles.delete(region);
      tile.element.remove();
    }
    for (const region of visible) if (!tiles.has(region)) addTile(region);
  }

  function addTile(region) {
    const card = cards[region.source];
    const element = document.querySelector("#crop-tile").content.firstElementChild.cloneNode(true);
    const canvas = element.querySelector("canvas");
    const close = element.querySelector(".window-close");
    const resizeHandle = element.querySelector(".resize-corner");
    close.setAttribute("aria-label", `移除视频源 ${card.frame.title}`);
    close.addEventListener("click", () => remove(card));
    let gesture;
    element.addEventListener("pointerdown", event => {
      if (event.button !== 0 || gesture || close.contains(event.target)) return;
      const box = tileBox(region);
      gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, box, resize: event.target === resizeHandle };
      layer.append(element);
      element.dataset.dragging = "";
      const index = saved.regions.indexOf(region);
      saved.regions.splice(index, 1);
      saved.regions.push(region);
      element.setPointerCapture(event.pointerId);
    });
    element.addEventListener("pointermove", event => {
      if (gesture?.id !== event.pointerId) return;
      const { box, resize } = gesture;
      const { clientWidth: width, clientHeight: height } = stage;
      const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
      if (resize) {
        const inverse = 1 / region.ratio;
        const max = Math.min(width - box.x, (height - box.y) * region.ratio);
        const shift = (dx + dy * inverse) / (1 + inverse ** 2);
        region.box = { x: box.x / width, y: box.y / height,
          width: clamp(box.width + shift, Math.min(28, max), max) / width };
      } else {
        region.box = { x: clamp(box.x + dx, 0, width - box.width) / width,
          y: clamp(box.y + dy, 0, height - box.height) / height, width: box.width / width };
      }
      position(element, tileBox(region));
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      element.addEventListener(type, event => {
        if (gesture?.id !== event.pointerId) return;
        gesture = undefined;
        delete element.dataset.dragging;
        changed();
      });
    }
    for (const type of ["contextmenu", "wheel"]) {
      element.addEventListener(type, event => event.preventDefault(), { passive: false });
    }
    tiles.set(region, { element, canvas, close, context: canvas.getContext("2d", { alpha: false }) });
    layer.append(element);
  }

  new ResizeObserver(resize).observe(stage);
  return {
    update, resize, attach, base, readyBase, followers, resetLayout, removeSource,
    baseWindow: () => readyBase() ? saved.baseWindow : undefined,
    interactive: card => (phase === "select" && card === cards[inspected]) || card === readyBase() ||
      phase === "unavailable" || phase === "restoring",
    restore(state, coldOpen) {
      if (!validSaved(state)) return;
      const { base, regions, hidden, baseWindow } = state;
      saved = { base, regions, hidden, baseWindow: { ...baseWindow } };
      restoring = coldOpen;
    },
    settings: () => saved
  };
}
