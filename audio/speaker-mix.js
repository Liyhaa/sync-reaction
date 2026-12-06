import { MIX_DELAY_MS, PCM_FRAMES } from "./shared-audio.js";

const realNow = () => performance.timeOrigin + performance.now();

export function createSpeakerMix({ send, status, failed }) {
  let session;

  function route(state, lane, enabled, audibleAt) {
    if (!lane.packet) return Promise.resolve(false);
    const { mixId, documentId, href } = lane.packet;
    return send(lane.card, "speaker-route", { followToken: state.group.token, mixId, documentId,
      href, enabled, audibleAt, monitor: true }).then(result => result.routed === enabled, () => false);
  }

  function silence(state) {
    if (!state.output) return;
    const at = state.context.currentTime;
    state.output.gain.cancelScheduledValues(at);
    state.output.gain.setValueAtTime(0, at);
    state.node.port.postMessage({ type: "clear", reset: true });
  }

  function detach(state) {
    if (!state.group) return;
    for (const lane of state.group.lanes.values()) route(state, lane, false);
    silence(state);
    state.group = undefined;
  }

  function stop() {
    if (!session) return;
    const state = session;
    session = undefined;
    detach(state);
    clearInterval(state.watchdog);
    state.worker?.terminate();
    state.context?.close().catch(() => {});
  }

  function fail(state, text) {
    if (session !== state) return;
    stop();
    failed(text);
  }

  function clear(token) {
    if (session && (session.group?.token === token || session.nativeToken === token)) {
      detach(session);
      session.nativeToken = undefined;
      status("等待持续同步恢复…");
    }
  }

  async function start() {
    stop();
    const state = {};
    session = state;
    status("等待同步音轨…");
    try {
      const context = state.context = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
      state.worker = new Worker(new URL("./shared-audio-worker.js", import.meta.url), { type: "module" });
      state.worker.onmessage = ({ data }) => receive(state, data);
      state.worker.onerror = () => fail(state, "音频消重中断，已恢复播放器原声。");
      await Promise.all([context.resume(), context.audioWorklet.addModule(new URL("./speaker-playout.js", import.meta.url))]);
      if (session !== state) return;
      state.node = new AudioWorkletNode(context, "tongmu-speaker-playout", { outputChannelCount: [2] });
      state.node.onprocessorerror = () => fail(state, "音频输出中断，已恢复播放器原声。");
      state.output = context.createGain();
      state.output.gain.value = 0;
      state.node.connect(state.output).connect(context.destination);
      state.watchdog = setInterval(() => health(state), 400);
    } catch {
      fail(state, "无法启动音频消重，已恢复播放器原声。");
    }
  }

  function attach(group, token) {
    const state = session;
    if (!state?.node || !group?.targets.length) return;
    if (document.hidden || group.busy) return;
    if (group.speakerAllowed === false) {
      if (state.nativeToken !== token) {
        detach(state);
        state.nativeToken = token;
        status("含 YouTube 的同步组使用播放器原声。");
      }
      return;
    }
    state.nativeToken = undefined;
    const cards = [group.reference, ...group.targets.map(({ card }) => card)];
    const current = state.group;
    if (current?.token === token && cards.length === current.cards.length &&
        cards.every((card, index) => card === current.cards[index])) return;
    detach(state);
    const lanes = new Map(cards.map((card, index) => [index === 0 ? "base" : card.id, { card }]));
    state.group = { id: crypto.randomUUID(), token, cards, lanes };
    status("正在缓冲音频…");
    state.worker.postMessage({ type: "configure", group: state.group.id, lanes: [...lanes.keys()] });
  }

  function capture(card, token) {
    const group = session?.group;
    return group?.token === token && group.cards.includes(card);
  }

  function isRouted(card, token) {
    return session?.group?.active && capture(card, token);
  }

  function keyOf(data) {
    return `${data.mixId}:${data.epoch}`;
  }

  function accept(state, card, data) {
    const group = state?.group;
    if (!group || group.token !== data.token || !group.cards.includes(card)) return;
    return group.lanes.get(card === group.cards[0] ? "base" : card.id);
  }

  function toFrame(state, at) {
    const clock = state.context.getOutputTimestamp();
    if (!clock.performanceTime) return;
    return Math.round((clock.contextTime + (at - performance.timeOrigin - clock.performanceTime) / 1000) * 48000);
  }

  function queueRaw(state, laneId, lane, data) {
    const at = data.startAt + MIX_DELAY_MS;
    const playoutFrame = toFrame(state, at);
    if (!Number.isFinite(playoutFrame) || at + PCM_FRAMES / 48 < realNow()) return;
    lane.playoutEnd = at + PCM_FRAMES / 48;
    const samples = data.samples.slice();
    state.node.port.postMessage({ type: "audio", lane: laneId, frame: data.frame, playoutFrame, samples, gain: lane.gain },
      [samples.buffer]);
    activate(state);
  }

  function activate(state) {
    const { group } = state;
    if (!group || group.active || group.starting) return;
    const audibleAt = realNow() + 34;
    if ([...group.lanes.values()].some(lane => !(lane.playoutEnd > audibleAt + 8))) return;
    group.starting = true;
    Promise.all([...group.lanes.values()].map(lane => route(state, lane, true, audibleAt))).then(routed => {
      if (state.group !== group || session !== state) return;
      group.starting = false;
      if (!routed.every(Boolean)) {
        for (const lane of group.lanes.values()) route(state, lane, false);
        return;
      }
      group.active = true;
      const frame = toFrame(state, audibleAt);
      const activateAt = Number.isFinite(frame) ? frame / 48000 : state.context.currentTime;
      state.output.gain.setTargetAtTime(1, Math.max(state.context.currentTime, activateAt), 0.009);
      status("已合并音频 · 正在识别共同原声");
    });
  }

  function record(card, data) {
    const state = session;
    const lane = accept(state, card, data);
    if (!lane || !(data.samples instanceof Float32Array) || data.samples.length !== 2 * PCM_FRAMES ||
        !Number.isSafeInteger(data.frame) || data.frame < 0 || !Number.isInteger(data.epoch) ||
        !Number.isFinite(data.startAt) || Math.abs(data.startAt - realNow()) > 800 ||
        !Number.isFinite(data.rate) || data.rate < .25 || data.rate > 4 || typeof data.mixId !== "string") return;
    const laneId = card === state.group.cards[0] ? "base" : card.id;
    const key = keyOf(data);
    if (lane.key !== key) {
      lane.key = key;
      lane.playoutEnd = undefined;
      lane.lastOutput = undefined;
      lane.lastMatch = undefined;
      lane.lastComb = undefined;
      lane.startedAt = realNow();
      if (lane.packet && lane.packet.mixId !== data.mixId) state.node.port.postMessage({ type: "clear", lane: laneId });
    }
    lane.packet = { mixId: data.mixId, documentId: data.documentId, href: data.href };
    lane.lastInput = realNow();
    lane.gain = Number.isFinite(data.gain) ? Math.min(1, Math.max(0, data.gain)) : 0;
    // Put the raw packet on the playback clock before sending it to the worker. A late result can never
    // make an already buffered packet disappear, and both paths use the same capture frame numbers.
    queueRaw(state, laneId, lane, data);
    state.worker.postMessage({ type: "pcm", group: state.group.id, lane: laneId, key, startAt: data.startAt,
      frame: data.frame, rate: data.rate, gain: lane.gain, samples: data.samples }, [data.samples.buffer]);
  }

  function event(card, data) {
    const state = session;
    const lane = accept(state, card, data);
    if (!lane?.packet || lane.packet.mixId !== data.mixId) return;
    const laneId = card === state.group.cards[0] ? "base" : card.id;
    if (data.channel === "tongmu-speaker-gap" && Number.isInteger(data.epoch)) {
      lane.key = keyOf(data);
      lane.playoutEnd = undefined;
      lane.lastInput = undefined;
      lane.lastOutput = undefined;
      lane.lastMatch = undefined;
      lane.lastComb = undefined;
      lane.startedAt = undefined;
      if (data.reason !== "waiting") {
        state.node.port.postMessage({ type: "clear", ...(laneId === "base" ? {} : { lane: laneId }) });
      }
      state.worker.postMessage({ type: "gap", group: state.group.id, lane: laneId });
    } else if (Number.isFinite(data.gain)) {
      lane.gain = Math.min(1, Math.max(0, data.gain));
      state.node.port.postMessage({ type: "gain", lane: laneId, gain: lane.gain });
    }
  }

  function receive(state, message) {
    if (session !== state) return;
    const { group } = state;
    if (!group || message.group !== group.id) return;
    const lane = group.lanes.get(message.lane);
    if (!lane || lane.key !== message.key || !lane.lastInput || !Number.isFinite(message.at)) return;
    const now = realNow();
    if (message.at + MIX_DELAY_MS > now - message.samples.length / 96 + 12) lane.lastOutput = now;
    if (message.matched) lane.lastMatch = now;
    if (message.comb) lane.lastComb = now;
    state.node.port.postMessage({
      type: "processed", lane: message.lane, frame: message.frame, samples: message.samples
    }, [message.samples.buffer]);
  }

  function health(state) {
    const { group } = state;
    if (!group) return;
    const now = realNow();
    for (const [id, lane] of group.lanes) {
      if (id !== "base" && now - lane.lastInput < 250 &&
          now - (lane.lastOutput ?? lane.startedAt) > 1600) {
        fail(state, "音频处理未能跟上播放，已恢复播放器原声。");
        return;
      }
    }
    if (group.active) {
      for (const lane of group.lanes.values()) route(state, lane, true);
      const locked = [...group.lanes.entries()].filter(([id, lane]) => id !== "base" && now - lane.lastMatch < 1100).length;
      const correcting = [...group.lanes.values()].some(lane => now - lane.lastComb < 600);
      const description = correcting ? "正在微调残留原声" : locked ? `${locked} 路正在减去重复原声 · 缓冲约 ${MIX_DELAY_MS} ms` :
        "已合并音频 · 等待可信的共同原声";
      if (description !== group.status) {
        group.status = description;
        status(description, correcting || locked ? "success" : "");
      }
    }
  }

  return { start, stop, attach, capture, isRouted, clear, record, event };
}
