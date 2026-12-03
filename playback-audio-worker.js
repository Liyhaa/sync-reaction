import { fingerprint, playbackAudioShift } from "./align.js";
import { AUTO_SEARCH_RADIUS, SAMPLE_RATE } from "./media.js";
import { refineWaveformShift } from "./waveform-sync.js";

const LIVE_RADIUS = 0.65;
const HISTORY_SECONDS = AUTO_SEARCH_RADIUS + 2.5;
const LIVE_HOP = SAMPLE_RATE / 100;
const tracks = new Map();

function ingest({ id, stream, frame, startAt, samples }) {
  const origin = startAt - frame * 1000 / SAMPLE_RATE;
  let track = tracks.get(id);
  if (!track || track.stream !== stream || track.next !== frame || Math.abs(origin - track.origin) > 90) {
    track = { stream, origin, chunks: [] };
    tracks.set(id, track);
  } else {
    track.origin += (origin - track.origin) * 0.12;
  }
  track.next = frame + samples.length;
  track.chunks.push({ frame, samples });
  while (track.chunks[0].frame < track.next - SAMPLE_RATE * HISTORY_SECONDS) track.chunks.shift();
}

function endOf(track) {
  return track.origin / 1000 + track.next / SAMPLE_RATE;
}

function features(track, from, to, hop) {
  const first = Math.max(track.chunks[0].frame, Math.round((from - track.origin / 1000) * SAMPLE_RATE));
  const last = Math.min(track.next, Math.round((to - track.origin / 1000) * SAMPLE_RATE));
  if (last - first < SAMPLE_RATE * 2.25) return;
  const samples = new Float32Array(last - first);
  for (const chunk of track.chunks) {
    const start = Math.max(chunk.frame, first);
    const end = Math.min(chunk.frame + chunk.samples.length, last);
    if (start < end) samples.set(chunk.samples.subarray(start - chunk.frame, end - chunk.frame), start - first);
  }
  return { start: track.origin / 1000 + first / SAMPLE_RATE, samples, fingerprint: fingerprint(samples, true, hop) };
}

function matchHistory(left, right, time) {
  // The earlier copies of a sound are in the history of whichever player is ahead.
  if (!left || !right) return;
  const forward = playbackAudioShift(left, right, time, AUTO_SEARCH_RADIUS);
  const backward = playbackAudioShift(right, left, time, AUTO_SEARCH_RADIUS);
  if (Number.isFinite(forward) && Number.isFinite(backward) && Math.abs(forward + backward) > 0.10) return;
  const shift = Number.isFinite(forward) ? forward : -backward;
  if (Number.isFinite(shift)) return { shift, at: time * 1000, wide: true };
}

self.onmessage = ({ data }) => {
  if (data.samples) {
    ingest(data);
    return;
  }
  const { reference, targets, keep, now } = data;
  for (const id of tracks.keys()) if (!keep.includes(id)) tracks.delete(id);
  const baseline = tracks.get(reference.id);
  const results = [];
  const fresh = track => track && now / 1000 - endOf(track) <= 0.65;
  const ready = targets.flatMap(target => {
    const track = tracks.get(target.id);
    return track?.stream === target.stream && fresh(track) ? [{ target, track }] : [];
  });
  if (baseline?.stream === reference.stream && fresh(baseline) && ready.length) {
    const end = Math.min(endOf(baseline), ...ready.map(({ track }) => endOf(track)));
    const time = end - 1.81;
    const left = features(baseline, end - 3.65, end, LIVE_HOP);
    let history;
    for (const { target, track } of ready) {
      const right = features(track, end - 3.65, end, LIVE_HOP);
      const shift = left && right && playbackAudioShift(left, right, time, LIVE_RADIUS);
      if (Number.isFinite(shift)) {
        const recentTime = end - 1.31;
        const recentShift = Math.abs(shift) <= 0.13 && playbackAudioShift(left, right, recentTime, 0.16);
        const useRecent = Number.isFinite(recentShift) && Math.abs(recentShift - shift) < 0.032;
        const measured = useRecent ? recentShift : shift;
        const center = useRecent ? recentTime : time;
        const waveform = Math.abs(measured) <= 0.030 ? refineWaveformShift(left, right, center, measured) : undefined;
        const phase = waveform ?? measured;
        results.push({ id: target.id, shift: phase, at: center * 1000,
          precise: waveform !== undefined, wide: false });
      } else if (target.wide) {
        history ??= features(baseline, end - HISTORY_SECONDS, end);
        const match = matchHistory(history, features(track, end - HISTORY_SECONDS, end), end - 1.25);
        if (match) results.push({ id: target.id, ...match });
      }
    }
  }
  self.postMessage(results);
};
