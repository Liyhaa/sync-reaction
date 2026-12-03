const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export function createFreeLayout(stage, cards, changed, endPlayerDrag) {
  let gesture;
  let playerPress;
  let zoom = 1;
  const enabled = () => stage.dataset.layout === "free";

  function box(card, index, width, height, gestureRatio) {
    const across = cards.length > 1 ? 2 : 1;
    const down = cards.length > 2 ? 2 : 1;
    const slotWidth = width / across, slotHeight = height / down;
    const ratio = gestureRatio || card.videoRatio || card.freeBox?.ratio || slotWidth / slotHeight;
    if (!card.freeBox) {
      const w = Math.min(slotWidth, slotHeight * ratio);
      return { x: (index % across) * slotWidth + (slotWidth - w) / 2,
        y: Math.floor(index / across) * slotHeight + (slotHeight - w / ratio) / 2, width: w, ratio };
    }
    const settings = card.freeBox;
    const w = Math.min(settings.width * width, width, height * ratio);
    return { x: clamp(settings.x * width, 0, width - w),
      y: clamp(settings.y * height, 0, height - w / ratio), width: w, ratio };
  }

  function update() {
    if (playerPress && (!enabled() || !cards.includes(playerPress.card))) clearPlayerPress();
    if (gesture && (!enabled() || !cards.includes(gesture.card))) {
      const { surface, id } = gesture;
      gesture = undefined;
      delete stage.dataset.freeDrag;
      if (surface?.hasPointerCapture(id)) surface.releasePointerCapture(id);
    }
    if (!enabled()) return;
    const { width, height } = stage.getBoundingClientRect();
    if (!width || !height) return;
    const layers = [...cards].sort((a, b) => Number(a.freePinned) - Number(b.freePinned) || a.freeOrder - b.freeOrder);
    for (const [index, card] of cards.entries()) {
      const current = box(card, index, width, height, gesture?.card === card ? gesture.original.ratio : undefined);
      const style = card.element.style;
      style.setProperty("--window-x", `${current.x}px`);
      style.setProperty("--window-y", `${current.y}px`);
      style.setProperty("--window-width", `${current.width}px`);
      style.setProperty("--window-height", `${current.width / current.ratio}px`);
      style.setProperty("--window-order", layers.indexOf(card));
    }
  }

  function bringForward(card) {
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
    card.freeBox = { x: next.x / width, y: next.y / height, width: next.width / width, ratio: next.ratio };
    update();
  }

  function startGesture(card, input) {
    if (gesture || !enabled()) return;
    const { width, height } = stage.getBoundingClientRect();
    gesture = { ...input, card, width, height, zoom, original: box(card, cards.indexOf(card), width, height) };
    stage.dataset.freeDrag = input.resize ? "resize" : "move";
  }

  function moveGesture(dx, dy) {
    const { card, original, resize, width, height, surface } = gesture;
    // screenX/Y are in screen units, while the saved layout uses zoomed page coordinates.
    const scale = surface ? 1 : gesture.zoom;
    apply(card, original, dx / scale, dy / scale, resize, width, height);
  }

  function finishGesture() {
    const { surface } = gesture;
    gesture = undefined;
    delete stage.dataset.freeDrag;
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
    if (!enabled()) return;
    if (data.type === "activate") {
      activate(card);
      return;
    }
    if (data.type === "press" && !gesture && Number.isInteger(data.id) && Number.isInteger(data.pointerId) &&
        [data.x, data.y, data.threshold].every(Number.isFinite)) {
      clearPlayerPress();
      playerPress = { card, id: data.id, pointerId: data.pointerId, startX: data.x, startY: data.y, threshold: data.threshold };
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

  function attach(card, saved) {
    if (saved && [saved.x, saved.y, saved.width, saved.ratio].every(Number.isFinite) &&
        saved.width > 0 && saved.width <= 1 && saved.ratio > 0) card.freeBox = saved;
    const maxOrder = Math.max(-1, ...cards.map(other => other.freeOrder));
    const controls = card.element.querySelector(".free-controls");
    const pin = controls.querySelector(".free-pin");
    const move = controls.querySelector(".free-move");
    card.freeOrder = Number.isSafeInteger(saved?.order) ? saved.order : maxOrder + 1;
    card.freePinned = saved?.pinned === true;
    controls.setAttribute("aria-label", `窗口操作 ${card.source.title}`);
    function updatePin() {
      pin.setAttribute("aria-pressed", card.freePinned);
      pin.title = card.freePinned ? "取消置顶" : "置顶窗口";
    }
    updatePin();
    pin.addEventListener("click", () => {
      card.freePinned = !card.freePinned;
      bringForward(card);
      updatePin();
      update();
      changed();
    });
    move.addEventListener("click", () => activate(card));

    for (const surface of [move, controls.querySelector(".resize-corner")]) {
      surface.addEventListener("pointerdown", event => {
        if (gesture || event.button !== 0) return;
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
      if (!direction) return;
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
    setZoom: factor => { zoom = factor; },
    settings: () => cards.map(card => ({ ...card.freeBox, order: card.freeOrder, pinned: card.freePinned }))
  };
}
