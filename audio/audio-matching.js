import { loadAudioWindow } from "../adapters/bilibili.js";
import { loadLocalAudioWindow } from "../adapters/local.js";
import { sourceAt } from "../sources.js";
import { SAMPLE_RATE } from "./settings.js";
import { matchedRate, toVideoTime } from "./timeline.js";

export const MANUAL_REFERENCE_CONTEXT = 21;

export function analyze(reference, targets, radius, signal) {
  const worker = new Worker(new URL("./align-worker.js", import.meta.url), { type: "module" });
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

export function createAudioMatching({ send, setState, notice, metadata, isContinuous }) {
  const audioCache = new Map();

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

  async function readSnapshot(card, part, signal) {
    const attempts = part ? 4 : isContinuous() ? 6 : 1;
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
    setState(card, error?.message || "播放器尚未就绪", "warning");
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
    const source = sourceAt(card, state.href);
    const from = Math.max(0, time - radius);
    const to = Math.min(state.duration, time + radius);
    let video, window;
    if (source.kind === "local") {
      if (!card.file) throw new Error("请重新打开本地视频文件");
      window = await loadLocalAudioWindow(card.file, from, to, signal);
    } else if (source.kind === "bili") {
      video = await metadata(card, signal, source);
      window = audioCache.get(video.cid);
      if (!window || window.start - 0.025 > from || window.start + window.samples.length / SAMPLE_RATE + 0.025 < to) {
        window = await loadAudioWindow(video, time, state.duration, signal, radius);
        if (radius <= MANUAL_REFERENCE_CONTEXT) {
          audioCache.delete(video.cid);
          audioCache.set(video.cid, window);
          if (audioCache.size > 6) audioCache.delete(audioCache.keys().next().value);
        }
      }
    } else window = await send(card, "audio-history", { from, to });
    signal.throwIfAborted();
    const first = Math.max(0, Math.round((from - window.start) * SAMPLE_RATE));
    const last = Math.round((to - window.start) * SAMPLE_RATE);
    return {
      card, state, source, video,
      data: { id: card.id, time, start: window.start + first / SAMPLE_RATE, samples: window.samples.slice(first, last) }
    };
  }

  return { applyMatches, followTransport, readAudio, readSnapshot };
}
