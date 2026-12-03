import { matchedRate, toVideoTime } from "./timeline.js";
import { AUTO_SEARCH_RADIUS } from "./media.js";

const POLL_MS = 250;
const TRIM_THRESHOLD = 0.003;
const WAVEFORM_TRIM_THRESHOLD = 0.0007;
const SEEK_THRESHOLD = 0.23;
const TRIM_RATE = 0.06;
const MIX_TRIM_THRESHOLD = 0.015;
const MIX_TRIM_RATE = 0.012;
const MIX_TRIM_RAMP_MS = 240;

function identity(state) {
  return { documentId: state.documentId, href: state.href, revision: state.revision };
}

export function createContinuousSync({ context, send, monitor, retime, status, reportDelay, changed, speaker }) {
  let session;

  function start() {
    stop();
    const abort = new AbortController();
    const token = crypto.randomUUID();
    const state = { token, abort, audio: monitor(abort.signal, token), lanes: new Map(), captured: new Set() };
    session = state;
    state.timer = setInterval(() => tick(state), POLL_MS);
    tick(state);
  }

  function cancel(state, card) {
    send(card, "cancel-follow", { followToken: state.token }).catch(() => {});
    reportDelay(card);
  }

  function stop() {
    if (!session) return;
    const previous = session;
    session = undefined;
    speaker?.clear(previous.token);
    previous.abort.abort();
    clearInterval(previous.timer);
    for (const card of previous.captured) cancel(previous, card);
    changed();
  }

  function laneFor(state, card, now) {
    if (!state.lanes.has(card)) state.lanes.set(card, { listeningSince: now });
    return state.lanes.get(card);
  }

  function action(state, card, lane, snapshot, command, options) {
    const operation = {};
    lane.operation = operation;
    send(card, command, { ...identity(snapshot), followToken: state.token, ...options })
      .catch(error => {
        if (session === state) {
          lane.retryAt = performance.now() + 1000;
          status(card, error.message, "warning");
        }
      }).finally(() => {
        if (lane.operation === operation) lane.operation = undefined;
      });
  }

  function followTransport(state, entry, baseline, now, groupPaused) {
    const { card, mapping, snapshot } = entry;
    const lane = laneFor(state, card, now);
    if (baseline.seeking || (snapshot.ended && !lane.userJump)) return;
    if (groupPaused && !snapshot.paused) {
      if (lane.pausing) return;
      lane.pausing = true;
      send(card, "follow", { ...identity(snapshot), followToken: state.token, paused: true })
        .catch(() => {}).finally(() => { lane.pausing = false; });
      return;
    }
    if (lane.operation || snapshot.seeking || now < (lane.retryAt || 0)) return;
    if (!snapshot.clockReady && !snapshot.paused) {
      status(card, "等待本路缓冲", "warning");
      return;
    }
    const rate = matchedRate(mapping, baseline.rate);
    if (lane.userJump && (baseline.clockReady || baseline.paused)) {
      lane.userJump = false;
      const elapsed = groupPaused ? 0 : (snapshot.sampledAt - baseline.sampledAt) / 1000;
      const time = toVideoTime(mapping, baseline.time + elapsed * baseline.rate);
      if (time >= 0 && time < snapshot.duration - 0.03) {
        action(state, card, lane, snapshot, "follow", { time, paused: groupPaused, rate, manual: true });
        return;
      }
    }
    if (snapshot.paused !== groupPaused || Math.abs(snapshot.rate - rate) > 0.001) {
      action(state, card, lane, snapshot, "follow", { paused: groupPaused, rate });
      return;
    }
    if (groupPaused) status(card, "跟随基准 · 暂停", "success");
  }

  function correctPhase(state, entry, baseline, sample, now) {
    const { card, mapping, snapshot } = entry;
    const lane = laneFor(state, card, now);
    if (!sample) {
      if (now - (lane.lastAudioAt ?? lane.listeningSince) < 14000) {
        status(card, "正在确认共同原声…");
        return false;
      }
      if (!lane.waiting) {
        lane.waiting = true;
        status(card, "未确认共同原声，等待匹配", "warning");
        return true;
      }
      return false;
    }
    lane.lastAudioAt = now;
    let updated = lane.waiting === true;
    lane.waiting = false;
    status(card, "原声持续同步", "success");

    if (lane.operation || lane.userJump || now < (lane.retryAt || 0) || sample.at < (lane.listenAfter || 0)) return updated;
    const previous = lane.phase;
    if (!previous || sample.at > previous.at) lane.phase = sample;
    const spacing = previous && sample.at - previous.at;
    if (!(spacing >= 100 && spacing <= (sample.wide ? 4200 : 650)) ||
        Math.abs(sample.shift - previous.shift) > (sample.wide ? 0.12 : 0.055)) return updated;

    // The timeline is an output of the audio measurement for danmaku and explicit navigation.
    const elapsed = (baseline.sampledAt - snapshot.sampledAt) / 1000;
    const aligned = snapshot.time + (elapsed + sample.shift) * snapshot.rate;
    const offset = aligned - toVideoTime(mapping, baseline.time);
    if (Math.abs(offset) >= 0.045 && Math.abs(offset) <= AUTO_SEARCH_RADIUS) {
      updated = retime(entry, offset) || updated;
    }
    const preciseTrim = sample.precise && previous.precise && Math.abs(snapshot.rate - 1) <= 0.001 &&
      Math.abs(sample.shift - previous.shift) <= 0.0012;
    const mixed = speaker?.isRouted(card, state.token);
    const threshold = mixed ? MIX_TRIM_THRESHOLD : preciseTrim ? WAVEFORM_TRIM_THRESHOLD : TRIM_THRESHOLD;
    if (Math.abs(sample.shift) < threshold || Math.abs(previous.shift) < threshold ||
        Math.sign(sample.shift) !== Math.sign(previous.shift)) return updated;

    const jump = Math.abs(sample.shift) > SEEK_THRESHOLD;
    if (Math.abs(sample.shift * snapshot.rate) > AUTO_SEARCH_RADIUS) return updated;
    const correction = (sample.shift + previous.shift) / 2;
    const rampMs = !jump && mixed ? MIX_TRIM_RAMP_MS : 0;
    const maxRate = mixed ? MIX_TRIM_RATE : TRIM_RATE;
    const idealMs = Math.abs(correction) * 1000 / maxRate + rampMs;
    const adjustmentMs = jump ? 0 : Math.max(mixed ? 900 : 450, Math.min(mixed ? 4200 : 1900, idealMs));
    const rateStep = jump ? 0 : Math.min(maxRate, Math.abs(correction) * 1000 / (adjustmentMs - rampMs));
    lane.phase = undefined;
    // Wait for the analysis windows to contain audio played after this correction.
    lane.listenAfter = performance.timeOrigin + performance.now() + adjustmentMs + 1150;
    action(state, card, lane, snapshot, "audio-adjust", {
      shift: sample.shift, jump, adjustmentMs, rateStep, rampMs, rate: snapshot.rate
    });
    return updated;
  }

  async function measurePhase(state, group, baseline, entries, cards, now) {
    if (state.measuring) return;
    state.measuring = true;
    try {
      const probes = entries.map(entry => {
        const lane = laneFor(state, entry.card, now);
        const wide = now - (lane.lastAudioAt ?? lane.listeningSince) > 1800 && now >= (lane.nextWide || 0);
        if (wide) lane.nextWide = now + 2000;
        return { ...entry, wide };
      });
      const results = await state.audio.measure(group.reference, baseline, probes, cards);
      const current = context();
      if (session !== state || document.hidden || current?.busy || current?.reference !== group.reference ||
          current.referenceMapping !== group.referenceMapping || state.masterSeek || state.seekCount !== baseline.seekCount ||
          performance.timeOrigin + performance.now() - baseline.sampledAt > 230) return;
      let updated = false;
      for (const entry of entries) {
        if (current.targets.some(target => target.card === entry.card && target.mapping === entry.mapping)) {
          const sample = results.get(entry.card);
          reportDelay(entry.card, sample?.shift, sample?.precise);
          updated = correctPhase(state, entry, baseline, sample, now) || updated;
        }
      }
      if (updated) changed();
    } finally {
      state.measuring = false;
    }
  }

  async function tick(state) {
    if (session !== state || state.polling || document.hidden) return;
    const group = context();
    const cards = group ? [group.reference, ...group.targets.map(entry => entry.card)] : [];
    for (const card of state.captured) if (!cards.includes(card)) cancel(state, card);
    state.captured = new Set(cards);
    if (!group || group.busy || !group.targets.length) {
      speaker?.clear(state.token);
      return;
    }
    speaker?.attach(group, state.token);
    state.polling = true;
    try {
      const reads = await Promise.allSettled(cards.map(card => send(card, "state", {
        monitor: true, captureToken: state.token, audioFollower: card !== group.reference,
        speaker: speaker?.capture(card, state.token) === true
      })));
      const current = context();
      if (session !== state || document.hidden || current?.busy || current?.reference !== group.reference ||
          current.referenceMapping !== group.referenceMapping) return;
      const baseline = reads[0].value;
      if (!baseline || !group.isCurrent(group.reference, group.referenceMapping, baseline)) {
        for (const { card } of group.targets) reportDelay(card);
        return;
      }
      const now = performance.now();
      if (baseline.seeking || (state.seekCount !== undefined && baseline.seekCount !== state.seekCount)) state.masterSeek = true;
      state.seekCount = baseline.seekCount;
      if (!baseline.seeking && state.masterSeek) {
        for (const entry of group.targets) {
          const lane = laneFor(state, entry.card, now);
          lane.userJump = true;
          lane.listeningSince = now;
          lane.lastAudioAt = undefined;
          lane.phase = undefined;
          lane.listenAfter = 0;
        }
        state.masterSeek = false;
      }
      if (baseline.clockReady || baseline.seeking || baseline.paused) state.stallSince = undefined;
      else state.stallSince ??= now;
      const groupPaused = baseline.paused || baseline.ended || now - (state.stallSince ?? now) >= 700;
      status(group.reference, baseline.paused ? "基准 · 暂停" :
        groupPaused ? "基准 · 等待缓冲" : "基准 · 播放");
      const entries = group.targets.map((entry, i) => ({ ...entry, snapshot: reads[i + 1].value }))
        .filter(entry => entry.snapshot && group.isCurrent(entry.card, entry.mapping, entry.snapshot) &&
          current.targets.some(target => target.card === entry.card && target.mapping === entry.mapping));
      for (const entry of entries) followTransport(state, entry, baseline, now, groupPaused);
      const canMeasure = !groupPaused && !baseline.seeking && baseline.clockReady;
      const playing = canMeasure ? entries.filter(({ snapshot }) => snapshot.clockReady && !snapshot.seeking && !snapshot.paused &&
        Math.abs(snapshot.sampledAt - baseline.sampledAt) <= 100) : [];
      for (const { card } of group.targets) {
        if (!playing.some(entry => entry.card === card)) reportDelay(card);
      }
      if (canMeasure) {
        if (playing.length) measurePhase(state, group, baseline, playing, cards, now).catch(() => {});
      } else {
        for (const lane of state.lanes.values()) {
          lane.phase = undefined;
          lane.lastAudioAt = undefined;
          lane.listeningSince = now;
        }
      }
    } finally {
      state.polling = false;
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (!session) return;
    for (const lane of session.lanes.values()) {
      lane.phase = undefined;
      lane.lastAudioAt = undefined;
      lane.listeningSince = performance.now();
    }
    if (document.hidden) {
      speaker?.clear(session.token);
      for (const card of session.captured) cancel(session, card);
    } else {
      tick(session);
    }
  });

  return {
    start, stop,
    record: (card, data) => session?.audio.record(card, data),
    isWaiting: card => session?.lanes.get(card)?.waiting === true
  };
}
