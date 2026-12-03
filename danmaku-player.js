(() => {
  const parentOrigin = location.ancestorOrigins[0];
  if (window === window.parent || !/^chrome-extension:\/\/[a-p]{32}$/.test(parentOrigin || "")) return;

  const IMPORTED = "__tongmuDanmaku";
  const FIELDS = [
    "stime", "mode", "rawMode", "size", "color", "uhash", "uid", "uname", "text",
    "date", "weight", "pool", "dmid", "attr", "animation", "colorful", "colorfulImg",
    "oid", "dmFrom", "likes", "modeInfo", "emoticons", "prefix", "suffix", "resUrl"
  ];
  let session;

  function pageKey(href) {
    const url = new URL(href);
    return `${url.pathname.replace(/\/$/, "")}:${Number(url.searchParams.get("p")) || 1}`;
  }

  function nativeDanmaku(cid) {
    const players = window.nano?.valueOf?.();
    const root = Array.isArray(players) && players.find(candidate => candidate.api === window.player);
    const list = root?.dmListStore;
    const store = root?.danmakuStore;
    const manager = store?.danmakuX?.manager;
    if (Number(root?.configStore?.cid) !== Number(cid) || !Array.isArray(list?.allDm) ||
        typeof list?.appendDm !== "function" || typeof store?.loadDmPb !== "function" ||
        !manager?.dataBase) return null;
    return { root, list, store, manager };
  }

  function plainComment(row) {
    const copy = Object.fromEntries(FIELDS.filter(key => row[key] !== undefined).map(key => [key, row[key]]));
    // These two activity effects use separate stores in the native player.
    if (copy.animation) {
      try {
        const id = JSON.parse(copy.animation)?.id;
        if (id === 1002 || id === 20016) delete copy.animation;
      } catch { delete copy.animation; }
    }
    return JSON.parse(JSON.stringify(copy));
  }

  async function readNative(message) {
    if (pageKey(message.href) !== pageKey(location.href)) throw new Error("分 P 已切换");
    const native = nativeDanmaku(message.cid);
    if (!native) throw new Error("B 站原生弹幕列表未就绪");
    const { from, to } = message;
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from || to - from > 155) {
      throw new Error("弹幕时间范围无效");
    }
    const size = Number(native.store.pageSize) || 360;
    const startOffset = Number(native.root.mpdStore?.dmStartOffset) || 0;
    const first = Math.floor((from + startOffset) / size) + 1;
    const last = Math.ceil((to + startOffset) / size);
    const segments = [];
    for (let index = first; index <= last; index++) {
      if (index !== 1 || from + startOffset < 120) segments.push(index);
      if (index === 1 && to + startOffset > 120) segments.push(1.5);
    }
    const loaded = await Promise.all(segments.map(index => native.store.loadDmPb(index)));
    if (loaded.some(rows => rows === undefined) || nativeDanmaku(message.cid)?.list !== native.list ||
        pageKey(message.href) !== pageKey(location.href)) throw new Error("B 站原生弹幕列表暂不可用");
    const start = from * 1000;
    const end = to * 1000;
    return native.list.allDm.filter(row => !row[IMPORTED] && row.dmid && typeof row.text === "string" &&
      row.mode >= 1 && row.mode <= 6 && row.stime >= start && row.stime < end).map(plainComment);
  }

  function removeImported(binding, token) {
    if (!binding) return;
    const { list, manager } = binding;
    const own = row => row?.[IMPORTED] === token;
    const remaining = list.allDm?.filter(row => !own(row));
    if (remaining && remaining.length !== list.allDm.length) {
      list.allDm = remaining;
      list.setState({
        count: remaining.length,
        addDmList: (list.state.addDmList || []).filter(row => !own(row))
      });
      list.refresh?.();
    }
    const db = manager.dataBase;
    if (!db) return;
    db.dmArray = db.dmArray.filter(row => !own(row));
    if (Array.isArray(db.timeLine?.list)) {
      db.timeLine.list = db.timeLine.list.filter(row => !own(row));
    }
    for (const item of manager.visualArray?.slice() || []) {
      if (!own(item.textData)) continue;
      const index = manager.visualArray.indexOf(item);
      if (index !== -1) manager.visualArray.splice(index, 1);
      item.destroy?.();
    }
    const worker = db.worker;
    if (db.isInsertingDm && typeof worker?.addEventListener === "function") {
      // The original worker may still return a snapshot containing the removed entries.
      const after = () => {
        worker.removeEventListener("message", after);
        clearTimeout(timeout);
        setTimeout(() => removeImported(binding, token), 0);
      };
      const timeout = setTimeout(() => worker.removeEventListener("message", after), 6000);
      worker.addEventListener("message", after);
    }
  }

  function stop() {
    if (!session) return;
    const previous = session;
    session = undefined;
    clearInterval(previous.timer);
    removeImported(previous.binding, previous.token);
  }

  function applyBatch(state, native, batch) {
    const { list, root } = native;
    const existing = new Set(list.allDm.map(row => row.dmid));
    const startOffset = (Number(root.mpdStore?.dmStartOffset) || 0) * 1000;
    const additions = [];
    for (const row of batch.entries) {
      if (typeof row.dmid !== "string" || !row.dmid || typeof row.text !== "string" ||
          !Number.isFinite(row.stime) || row.mode < 1 || row.mode > 6 || existing.has(row.dmid)) continue;
      existing.add(row.dmid);
      additions.push({ ...row, stime: row.stime + startOffset, [IMPORTED]: state.token });
    }
    if (!additions.length) return;
    state.binding = native;
    list.appendDm(additions);
    list.refresh?.();
  }

  function notify(data) {
    window.parent.postMessage(data, parentOrigin);
  }

  function tick() {
    const state = session;
    if (!state) return;
    const native = nativeDanmaku(state.cid);
    const video = window.player?.mediaElement?.();
    if (!native || !video || !Number.isFinite(video.duration)) {
      if (!state.reported && performance.now() - state.startedAt > 6000) {
        state.reported = true;
        notify({ channel: "tongmu-danmaku-unavailable", token: state.token });
      }
      return;
    }
    if (state.batch) {
      const db = native.manager.dataBase;
      if (db.isInsertingDm || native.list.state.addDmList?.length) return;
      const { segment, batch } = state.batch;
      state.batch = undefined;
      applyBatch(state, native, batch);
      state.nextAttempt.set(segment, batch.loaded === state.otherCount ? Infinity : performance.now() + 6500);
    }
    if (video.seeking) return;

    const windowSize = state.windowSeconds;
    const segment = Math.floor(video.currentTime / windowSize);
    const lookahead = Math.floor(Math.min(video.duration - 0.001, video.currentTime + 20) / windowSize);
    const now = performance.now();
    const next = [segment, lookahead].find(index => index >= 0 && index * windowSize < state.duration &&
      now >= (state.nextAttempt.get(index) || 0));
    if (next === undefined || (state.request?.segment === next && now < state.request.at + 9000)) return;
    const request = crypto.randomUUID();
    state.request = { id: request, segment: next, at: now };
    notify({ channel: "tongmu-danmaku-request", token: state.token, request, segment: next });
  }

  navigation.addEventListener("currententrychange", () => {
    if (session && pageKey(location.href) !== session.key) stop();
  });

  window.addEventListener("message", event => {
    const message = event.data;
    if (event.origin !== parentOrigin || event.source !== window.parent ||
        message?.channel !== "tongmu-danmaku") return;
    if (message.command === "read" && typeof message.id === "string") {
      const response = { channel: "tongmu-player-response", id: message.id };
      readNative(message).then(result => notify({ ...response, result }),
        error => notify({ ...response, error: error.message }));
    } else if (message.type === "stop") {
      if (message.token === session?.token) stop();
    } else if (message.type === "start") {
      const key = pageKey(message.href);
      if (key !== pageKey(location.href) || session?.token === message.token) return;
      stop();
      session = { ...message, key, nextAttempt: new Map(), startedAt: performance.now() };
      session.timer = setInterval(tick, 260);
      tick();
    } else if (message.type === "window" && session?.token === message.token &&
        session.request?.id === message.request) {
      session.batch = { segment: session.request.segment, batch: message.batch };
      session.request = undefined;
      tick();
    }
  });
})();
