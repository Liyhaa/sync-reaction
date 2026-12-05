const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export function fitCenteredBox(width, height, ratio) {
  const fittedWidth = Math.min(width, height * ratio);
  const fittedHeight = fittedWidth / ratio;
  return { x: (width - fittedWidth) / 2, y: (height - fittedHeight) / 2, width: fittedWidth, height: fittedHeight };
}

function validBox(box) {
  return box && [box.x, box.y, box.width, box.ratio].every(Number.isFinite) &&
    box.width > 0 && box.width <= 1 && box.ratio > 0;
}

function placeBox(settings, width, height, ratio) {
  const w = Math.min(settings.width * width, width, height * ratio);
  return { x: clamp(settings.x * width, 0, width - w),
    y: clamp(settings.y * height, 0, height - w / ratio), width: w, ratio };
}

export function createFreeLayout(stage, cards, changed, endPlayerDrag) {
  let gesture;
  let playerPress;
  let maximized;
  let cropBase;
  let cropWindow;
  let zoom = 1;
  const isFree = () => stage.dataset.layout === "free";
  const enabled = card => isFree() || card === cropBase;
  const interactionMode = () => cropWindow || stage.dataset.layout;
  const movable = card => enabled(card) && (card === cropBase || maximized?.card !== card);

  function box(card, index, width, height, gestureRatio) {
    if (card === cropBase) {
      const ratio = gestureRatio || card.videoRatio || cropWindow.box?.ratio || 16 / 9;
      return cropWindow.maximized !== false || !cropWindow.box
        ? { ...fitCenteredBox(width, height, ratio), ratio }
        : placeBox(cropWindow.box, width, height, ratio);
    }
    if (maximized?.card === card) {
      const ratio = card.videoRatio || maximized.ratio;
      return { ...fitCenteredBox(width, height, ratio), ratio };
    }
    const across = cards.length > 1 ? 2 : 1;
    const down = cards.length > 2 ? 2 : 1;
    const slotWidth = width / across, slotHeight = height / down;
    const ratio = gestureRatio || card.videoRatio || card.freeBox?.ratio || slotWidth / slotHeight;
    if (!card.freeBox) {
      const w = Math.min(slotWidth, slotHeight * ratio);
      return { x: (index % across) * slotWidth + (slotWidth - w) / 2,
        y: Math.floor(index / across) * slotHeight + (slotHeight - w / ratio) / 2, width: w, ratio };
    }
    return placeBox(card.freeBox, width, height, ratio);
  }

  function isCurrent({ card, mode }) {
    return mode === interactionMode() && enabled(card) && cards.includes(card);
  }

  function update() {
    if (maximized && !cards.includes(maximized.card)) setMaximized();
    if (playerPress && !isCurrent(playerPress)) clearPlayerPress();
    if (gesture && !isCurrent(gesture)) {
      const { card, surface, id } = gesture;
      gesture = undefined;
      delete stage.dataset.freeDrag;
      delete card.element.dataset.freeGesture;
      if (surface?.hasPointerCapture(id)) surface.releasePointerCapture(id);
    }
    const windows = cropBase ? [cropBase] : isFree() ? cards : [];
    if (!windows.length) return;
    const { width, height } = stage.getBoundingClientRect();
    if (!width || !height) return;
    const layers = [...windows].sort((a, b) => Number(a.freePinned) - Number(b.freePinned) || a.freeOrder - b.freeOrder);
    for (const [index, card] of windows.entries()) {
      const current = box(card, index, width, height, gesture?.card === card ? gesture.original.ratio : undefined);
      const style = card.element.style;
      style.setProperty("--window-x", `${current.x}px`);
      style.setProperty("--window-y", `${current.y}px`);
      style.setProperty("--window-width", `${current.width}px`);
      style.setProperty("--window-height", `${current.width / current.ratio}px`);
      style.setProperty("--window-order", layers.indexOf(card));
      updatePinButton(card);
      updateMaximizeButton(card, card === cropBase ? cropWindow.maximized !== false : maximized?.card === card);
    }
  }

  function bringForward(card) {
    if (!isFree()) return false;
    const ordered = [...cards].sort((a, b) => a.freeOrder - b.freeOrder);
    if (ordered.at(-1) === card) return false;
    ordered.splice(ordered.indexOf(card), 1);
    ordered.push(card);
    ordered.forEach((item, index) => { item.freeOrder = index; });
    return true;
  }

  function activate(card) {
    if (!bringForward(card)) return;
    update();
    changed();
  }

  function apply(card, original, dx, dy, resize, width, height) {
    const next = { ...original };
    if (resize) {
      // Project a diagonal pointer drag onto the window's fixed aspect ratio.
      const inverse = 1 / original.ratio;
      const shift = (dx + dy * inverse) / (1 + inverse ** 2);
      const maximum = Math.min(width - original.x, (height - original.y) * original.ratio);
      const minimum = Math.min(maximum, 96, 72 * original.ratio);
      next.width = clamp(original.width + shift, minimum, maximum);
    } else {
      next.x = clamp(original.x + dx, 0, width - original.width);
      next.y = clamp(original.y + dy, 0, height - original.width / original.ratio);
    }
    const settings = { x: next.x / width, y: next.y / height, width: next.width / width, ratio: next.ratio };
    if (card === cropBase) {
      // A full-width or full-height base may have no room to move on one axis.
      // Keep the fitted size until a drag or resize actually changes the window.
      if (next.x === original.x && next.y === original.y && next.width === original.width && cropWindow.maximized !== false) return;
      cropWindow.box = settings;
      cropWindow.maximized = false;
    } else {
      card.freeBox = settings;
    }
    update();
  }

  function startGesture(card, input) {
    if (gesture || !movable(card)) return;
    const { width, height } = stage.getBoundingClientRect();
    gesture = { ...input, card, width, height, zoom, mode: interactionMode(),
      original: box(card, cards.indexOf(card), width, height) };
    stage.dataset.freeDrag = input.resize ? "resize" : "move";
    card.element.dataset.freeGesture = "";
  }

  function moveGesture(dx, dy) {
    const { card, original, resize, width, height, surface } = gesture;
    // screenX/Y are in screen units, while the saved layout uses zoomed page coordinates.
    const scale = surface ? 1 : gesture.zoom;
    apply(card, original, dx / scale, dy / scale, resize, width, height);
  }

  function finishGesture() {
    const { card, surface } = gesture;
    gesture = undefined;
    delete stage.dataset.freeDrag;
    delete card.element.dataset.freeGesture;
    if (!surface) clearPlayerPress(true);
    update();
    changed();
  }

  function clearPlayerPress(dragged = false) {
    if (!playerPress) return;
    const { card, id } = playerPress;
    playerPress = undefined;
    endPlayerDrag(card, id, dragged);
  }

  function followPlayerPress(pointerId, x, y, held) {
    if (!playerPress || playerPress.pointerId !== pointerId || gesture?.surface) return;
    if (!held) {
      if (gesture) finishGesture();
      else clearPlayerPress();
      return;
    }
    const { card, startX, startY, threshold } = playerPress;
    const dx = x - startX, dy = y - startY;
    if (!gesture && Math.hypot(dx, dy) >= threshold) startGesture(card, playerPress);
    if (gesture) moveGesture(dx, dy);
  }

  function playerInteraction(card, data) {
    if (!enabled(card)) return;
    if (data.type === "activate") {
      activate(card);
      return;
    }
    if (data.type === "press" && !gesture && movable(card) &&
        Number.isInteger(data.id) && Number.isInteger(data.pointerId) &&
        [data.x, data.y, data.threshold].every(Number.isFinite)) {
      clearPlayerPress();
      playerPress = { card, id: data.id, pointerId: data.pointerId, startX: data.x, startY: data.y,
        threshold: data.threshold, mode: interactionMode() };
    } else if (data.type === "position" && [data.x, data.y].every(Number.isFinite)) {
      followPlayerPress(data.pointerId, data.x, data.y, data.held === true);
    } else if (data.type === "finish" && playerPress?.card === card && playerPress.id === data.id) {
      if (gesture && !gesture.surface) finishGesture();
      else clearPlayerPress();
    }
  }

  // The same press can cross from the player into the workspace or another iframe.
  for (const type of ["pointermove", "pointerup", "pointercancel"]) {
    window.addEventListener(type, event => {
      followPlayerPress(event.pointerId, event.screenX, event.screenY, type === "pointermove" && !!(event.buttons & 1));
    }, true);
  }

  function playerReloaded(card) {
    if (gesture?.card === card && !gesture.surface) finishGesture();
    else if (playerPress?.card === card) clearPlayerPress();
  }

  function setMaximized(next) {
    const previous = maximized?.card;
    maximized = next;
    if (previous) updateMaximizeButton(previous, false);
    if (next) updateMaximizeButton(next.card, true);
  }

  function updateMaximizeButton(card, active) {
    if (card.element.hasAttribute("data-free-maximized") === active) return;
    card.element.toggleAttribute("data-free-maximized", active);
    card.maximizeButton.setAttribute("aria-pressed", active);
    card.maximizeButton.title = active ? "还原窗口" : "最大化窗口";
  }

  function updatePinButton(card) {
    const pinned = card === cropBase ? cropWindow.pinned === true : card.freePinned;
    card.element.toggleAttribute("data-window-pinned", pinned);
    const pressed = String(pinned);
    if (card.pinButton.getAttribute("aria-pressed") === pressed) return;
    card.pinButton.setAttribute("aria-pressed", pressed);
    card.pinButton.title = pinned ? "取消置顶" : "置顶窗口";
  }

  function toggleCropMaximized() {
    const restoring = cropWindow.maximized !== false;
    if (restoring && !cropWindow.box) {
      const { width, height } = stage.getBoundingClientRect();
      const ratio = cropBase.videoRatio || 16 / 9;
      const normal = fitCenteredBox(width * .75, height * .75, ratio);
      cropWindow.box = { x: (width - normal.width) / (2 * width),
        y: (height - normal.height) / (2 * height), width: normal.width / width, ratio };
    }
    cropWindow.maximized = !restoring;
  }

  function attach(card, saved) {
    if (validBox(saved)) card.freeBox = saved;
    const maxOrder = Math.max(-1, ...cards.map(other => other.freeOrder));
    const controls = card.element.querySelector(".free-controls");
    card.pinButton = controls.querySelector(".free-pin");
    const move = controls.querySelector(".free-move");
    card.maximizeButton = controls.querySelector(".free-maximize");
    card.freeOrder = Number.isSafeInteger(saved?.order) ? saved.order : maxOrder + 1;
    card.freePinned = saved?.pinned === true;
    if (Number.isFinite(saved?.maximizedRatio) && saved.maximizedRatio > 0) {
      setMaximized({ card, ratio: saved.maximizedRatio });
    }
    controls.setAttribute("aria-label", `窗口操作 ${card.source.title}`);
    updatePinButton(card);
    card.pinButton.addEventListener("click", () => {
      if (!enabled(card)) return;
      if (card === cropBase) {
        cropWindow.pinned = cropWindow.pinned !== true;
      } else {
        card.freePinned = !card.freePinned;
        bringForward(card);
      }
      update();
      changed();
    });
    card.maximizeButton.addEventListener("click", () => {
      if (!enabled(card) || gesture) return;
      if (card === cropBase) {
        toggleCropMaximized();
      } else if (maximized?.card === card) {
        setMaximized();
      } else {
        const { width, height } = stage.getBoundingClientRect();
        const { ratio } = box(card, cards.indexOf(card), width, height);
        setMaximized({ card, ratio });
      }
      bringForward(card);
      update();
      changed();
    });
    move.addEventListener("click", () => activate(card));

    for (const surface of [move, controls.querySelector(".resize-corner")]) {
      surface.addEventListener("pointerdown", event => {
        if (gesture || !movable(card) || event.button !== 0) return;
        clearPlayerPress();
        activate(card);
        const { pointerId: id, clientX: startX, clientY: startY } = event;
        startGesture(card, { id, surface, startX, startY, resize: surface !== move });
        surface.setPointerCapture(id);
      });
      surface.addEventListener("pointermove", event => {
        if (gesture?.surface !== surface || gesture.id !== event.pointerId) return;
        moveGesture(event.clientX - gesture.startX, event.clientY - gesture.startY);
      });
      const finish = event => {
        if (gesture?.surface === surface && gesture.id === event.pointerId) finishGesture();
      };
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) surface.addEventListener(type, finish);
    }

    move.addEventListener("keydown", event => {
      const direction = directions[event.key];
      if (!direction || !movable(card)) return;
      event.preventDefault();
      event.stopPropagation();
      bringForward(card);
      const { width, height } = stage.getBoundingClientRect();
      const original = box(card, cards.indexOf(card), width, height);
      if (event.shiftKey) {
        const sign = direction[0] || -direction[1];
        apply(card, original, sign * 16, sign * 16 / original.ratio, true, width, height);
      } else {
        apply(card, original, direction[0] * 10, direction[1] * 10, false, width, height);
      }
      changed();
    });
  }

  new ResizeObserver(update).observe(stage);
  return {
    attach, update, playerInteraction, playerReloaded,
    setCropBase(card, settings) {
      if (cropBase === card && cropWindow === settings) return;
      cropBase = card;
      cropWindow = settings;
      if (cropWindow && !validBox(cropWindow.box)) delete cropWindow.box;
    },
    setZoom: factor => { zoom = factor; },
    settings: () => cards.map(card => ({
      ...card.freeBox, order: card.freeOrder, pinned: card.freePinned,
      maximizedRatio: maximized?.card === card ? maximized.ratio : undefined
    }))
  };
}
