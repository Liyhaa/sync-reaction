import { FFT } from "./audio-fft.js";
import { SAMPLE_RATE } from "./settings.js";

const DECIMATION = 4;
const RATE = SAMPLE_RATE / DECIMATION;
const MIN_OVERLAP = RATE * 3;
const fft = new FFT(65536);

function transform(samples) {
  const real = new Float64Array(fft.length);
  const imag = new Float64Array(fft.length);
  const length = Math.floor(samples.length / DECIMATION);
  const energy = new Float64Array(length + 1);
  let previous = 0;
  for (let i = 0; i < length; i++) {
    const index = i * DECIMATION;
    const mean = (samples[index] + samples[index + 1] + samples[index + 2] + samples[index + 3]) / DECIMATION;
    const value = mean - previous;
    real[i] = value;
    energy[i + 1] = energy[i] + value * value;
    previous = mean;
  }
  fft.transform(real, imag);
  return { real, imag, energy, length };
}

export function matchLiveWaveform(reference, target, radius) {
  const left = transform(reference.samples);
  const right = transform(target.samples);
  for (let i = 0; i < fft.length; i++) {
    const re = left.real[i], im = left.imag[i];
    left.real[i] = re * right.real[i] + im * right.imag[i];
    left.imag[i] = re * right.imag[i] - im * right.real[i];
  }
  fft.transform(left.real, left.imag, true);

  const startDelta = target.start - reference.start;
  const first = Math.max(MIN_OVERLAP - left.length, Math.ceil((-radius - startDelta) * RATE));
  const last = Math.min(right.length - MIN_OVERLAP, Math.floor((radius - startDelta) * RATE));
  if (last < first) return;
  const scores = new Float64Array(last - first + 1);
  let best = first;
  for (let lag = first; lag <= last; lag++) {
    const low = Math.max(0, -lag);
    const high = Math.min(left.length, right.length - lag);
    const energy = (left.energy[high] - left.energy[low]) * (right.energy[high + lag] - right.energy[low + lag]);
    if (energy <= 1e-7) continue;
    const score = left.real[(lag + fft.length) % fft.length] / Math.sqrt(energy);
    scores[lag - first] = score;
    if (score > scores[best - first]) best = lag;
  }
  const peak = scores[best - first];
  if (peak < 0.56) return;
  for (let lag = first; lag <= last; lag++) {
    if (Math.abs(lag - best) > 0.028 * RATE && scores[lag - first] >= peak * 0.85) return;
  }
  return startDelta + best / RATE;
}
