(() => {
  const parentOrigin = chrome.runtime.getURL("").slice(0, -1);
  if (window === window.parent || location.ancestorOrigins[0] !== parentOrigin) return;

  const CURSOR_IDLE_MS = 2000;
  const DRAG_THRESHOLD = 6;
  const { kind, dragSurface, controls } = globalThis.tongmuPlayerProfile;
  let enabled = false;
  let press;
  let pressSequence = 0;
  let suppressClick = false;
  let idleTimer;
  let idleArea;
  let hoverFrame;
  let hoverPosition;
  let lastPointerY;

  function post(type, data = {}) {
    window.parent.postMessage({ channel: "tongmu-free-layout", type, ...data }, parentOrigin);
  }

  function reportPosition(event, held) {
    post("position", { pointerId: event.pointerId, x: event.screenX, y: event.screenY, held });
  }

  function reportHover(event) {
    if (event.pointerType !== "mouse" || document.fullscreenElement) return;
    lastPointerY = event.clientY;
    hoverPosition = { x: event.clientX, y: event.clientY };
    if (hoverFrame !== undefined) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = undefined;
      post("hover", hoverPosition);
    });
  }

  function videoArea(target, y = lastPointerY) {
    if (!(target instanceof Element) || target.closest(controls)) return;
    const area = target.closest(dragSurface);
    if (area && kind === "local" && y >= area.getBoundingClientRect().bottom - 48) return;
    return area;
  }

  function showCursor() {
    clearTimeout(idleTimer);
    if (!idleArea) return;
    idleArea.removeAttribute("data-tongmu-cursor");
    idleArea = undefined;
    post("cursor", { idle: false });
  }

  function hideCursorAfterDelay(area) {
    idleTimer = setTimeout(() => {
      const hovered = [...document.querySelectorAll(":hover")].at(-1);
      if (videoArea(hovered) !== area) return;
      idleArea = area;
      idleArea.setAttribute("data-tongmu-cursor", "idle");
      post("cursor", { idle: true });
    }, CURSOR_IDLE_MS);
  }

  function scheduleCursorHide(event) {
    showCursor();
    const area = !event.buttons && videoArea(event.target);
    if (area) hideCursorAfterDelay(area);
  }

  function consume(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function finishPress(notify = true) {
    const current = press;
    press = undefined;
    if (!current) return;
    if (current.dragging) current.area.removeAttribute("data-tongmu-cursor");
    if (notify) post("finish", { id: current.id });
    if (current.target.hasPointerCapture(current.pointerId)) current.target.releasePointerCapture(current.pointerId);
  }

  window.addEventListener("message", ({ origin, source, data }) => {
    if (origin !== parentOrigin || source !== window.parent || data?.channel !== "tongmu-free-layout") return;
    if (data.type === "end") {
      if (press?.id === data.id) {
        const { area } = press;
        suppressClick ||= data.dragged === true;
        finishPress(false);
        if (enabled && data.dragged) {
          showCursor();
          hideCursorAfterDelay(area);
        }
      }
      return;
    }
    enabled = data.enabled === true;
    document.documentElement?.toggleAttribute("data-tongmu-free-layout", enabled);
    if (!enabled) {
      finishPress();
      showCursor();
    }
  });

  window.addEventListener("pointerdown", event => {
    if (!event.isTrusted || !event.isPrimary) return;
    suppressClick = false;
    if (!enabled || document.fullscreenElement) return;
    post("activate");
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    finishPress();
    showCursor();
    const { target, pointerId, screenX: x, screenY: y } = event;
    const area = videoArea(target, event.clientY);
    if (!area) return;
    target.setPointerCapture(pointerId);
    const id = ++pressSequence;
    press = { id, pointerId, target, area, x, y };
    post("press", { id, pointerId, x, y, threshold: DRAG_THRESHOLD });
  }, true);

  window.addEventListener("pointerover", reportHover, true);
  window.addEventListener("pointermove", event => {
    reportHover(event);
    if (!enabled || document.fullscreenElement || event.pointerType !== "mouse") return;
    if (press?.pointerId !== event.pointerId) {
      if (event.buttons & 1) reportPosition(event, true);
      else scheduleCursorHide(event);
      return;
    }
    if (!(event.buttons & 1)) {
      finishPress();
      scheduleCursorHide(event);
      return;
    }
    if (!press.dragging) {
      if (Math.hypot(event.screenX - press.x, event.screenY - press.y) < DRAG_THRESHOLD) return;
      press.area.setAttribute("data-tongmu-cursor", "drag");
      press.dragging = suppressClick = true;
    }
    consume(event);
    reportPosition(event, true);
  }, true);

  window.addEventListener("pointerup", event => {
    if (press?.pointerId === event.pointerId) {
      if (press.dragging) consume(event);
      finishPress();
    } else if (enabled && event.pointerType === "mouse") {
      reportPosition(event, false);
    }
    if (enabled && !document.fullscreenElement && event.pointerType === "mouse") scheduleCursorHide(event);
  }, true);

  for (const type of ["pointercancel", "lostpointercapture"]) {
    window.addEventListener(type, event => {
      if (press?.pointerId === event.pointerId) finishPress();
    }, true);
  }
  for (const type of ["click", "dblclick"]) {
    window.addEventListener(type, event => {
      if (suppressClick && event.isTrusted && event.detail > 0) consume(event);
    }, true);
  }
  window.addEventListener("pointerout", event => {
    if (event.relatedTarget) return;
    cancelAnimationFrame(hoverFrame);
    hoverFrame = undefined;
    if (event.pointerType === "mouse") post("leave");
    showCursor();
  }, true);
  window.addEventListener("blur", () => {
    finishPress();
    showCursor();
  });
  document.addEventListener("fullscreenchange", () => {
    finishPress();
    showCursor();
  });
})();
