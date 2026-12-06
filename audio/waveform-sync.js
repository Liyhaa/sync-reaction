import { SAMPLE_RATE } from "./settings.js";

const WINDOW_SAMPLES = Math.round(0.32 * SAMPLE_RATE);
const SEARCH_SAMPLES = Math.round(0.012 * SAMPLE_RATE);
const DISTINCT_PEAK = Math.round(0.0008 * SAMPLE_RATE);

function prepare(window) {
  if (window.waveform) return window.waveform;
  const pcm = window.samples;
  const signal = new Float32Array(pcm.length);
  const energy = new Float64Array(pcm.length + 1);
  for (let i = 3; i < pcm.length; i++) {
    const value = pcm[i] + pcm[i - 1] - pcm[i - 2] - pcm[i - 3];
    signal[i] = value;
    energy[i + 1] = energy[i] + value * value;
  }
  window.waveform = { signal, energy };
  return window.waveform;
}

function peakAt(left, right, first, predicted) {
  const end = first + WINDOW_SAMPLES;
  const low = predicted - SEARCH_SAMPLES;
  const high = predicted + SEARCH_SAMPLES;
  if (first < 3 || end > left.signal.length || low < 3 || high + WINDOW_SAMPLES > right.signal.length) return;
  const baseEnergy = left.energy[end] - left.energy[first];
  if (baseEnergy < 1e-6) return;

  const scores = new Float64Array(high - low + 1);
  let best = 0;
  for (let offset = low; offset <= high; offset++) {
    const targetEnergy = right.energy[offset + WINDOW_SAMPLES] - right.energy[offset];
    if (targetEnergy < 1e-6) continue;
    let dot = 0;
    for (let i = 0; i < WINDOW_SAMPLES; i++) dot += left.signal[first + i] * right.signal[offset + i];
    const index = offset - low;
    scores[index] = dot / Math.sqrt(baseEnergy * targetEnergy);
    if (scores[index] > scores[best]) best = index;
  }
  if (best < 1 || best >= scores.length - 1 || scores[best] < 0.27) return;
  const strength = scores[best];
  for (let i = 0; i < scores.length; i++) {
    if (Math.abs(i - best) > DISTINCT_PEAK && scores[i] >= strength - 0.055) return;
  }
  const prior = scores[best - 1];
  const next = scores[best + 1];
  const curvature = 2 * (prior + next - 2 * strength);
  const fraction = curvature < 0 ? (prior - next) / curvature : 0;
  return { index: low + best + fraction, strength };
}

export function refineWaveformShift(reference, target, time, coarseShift) {
  const left = prepare(reference);
  const right = prepare(target);
  const startDelta = (reference.start - target.start) * SAMPLE_RATE;
  const peaks = [-0.52, 0, 0.52].flatMap(center => {
    const first = Math.round((time + center - reference.start) * SAMPLE_RATE - WINDOW_SAMPLES / 2);
    const predicted = Math.round(first + startDelta + coarseShift * SAMPLE_RATE);
    const peak = peakAt(left, right, first, predicted);
    return peak ? [{ shift: (peak.index - first - startDelta) / SAMPLE_RATE, strength: peak.strength }] : [];
  });
  const agreeing = peaks.map(peak => peaks.filter(other => Math.abs(other.shift - peak.shift) <= 0.0006))
    .sort((a, b) => b.length - a.length)[0];
  if (!agreeing || agreeing.length < 2) return;
  const strength = agreeing.reduce((total, peak) => total + peak.strength, 0);
  return agreeing.reduce((total, peak) => total + peak.shift * peak.strength, 0) / strength;
}
