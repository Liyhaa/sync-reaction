import { AUTO_SEARCH_RADIUS, MANUAL_SEARCH_RADIUS, SAMPLE_RATE } from "./settings.js";

const FFT_SIZE = 512;
const HOP = 160;
const STEP = HOP / SAMPLE_RATE;
const BANDS = 24;
const SHAPE_BANDS = 108;
const MIN_OVERLAP = Math.ceil(5 / STEP);
const TAPER = Float32Array.from({ length: FFT_SIZE },
  (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_SIZE - 1)));
const ORDER = Uint16Array.from({ length: FFT_SIZE }, (_, i) => {
  let reversed = 0;
  for (let bit = 1; bit < FFT_SIZE; bit *= 2) {
    reversed = 2 * reversed + (i & 1);
    i >>= 1;
  }
  return reversed;
});
const COS = Float32Array.from({ length: FFT_SIZE / 2 }, (_, i) => Math.cos(-2 * Math.PI * i / FFT_SIZE));
const SIN = Float32Array.from({ length: FFT_SIZE / 2 }, (_, i) => Math.sin(-2 * Math.PI * i / FFT_SIZE));
const EDGES = Array.from({ length: BANDS + 1 }, (_, i) =>
  Math.round((130 * (3700 / 130) ** (i / BANDS)) / (SAMPLE_RATE / FFT_SIZE)));

function spectrum(samples, offset, real, imag) {
  for (let i = 0; i < FFT_SIZE; i++) real[ORDER[i]] = samples[offset + i] * TAPER[i];
  imag.fill(0);
  for (let width = 2; width <= FFT_SIZE; width *= 2) {
    const half = width / 2;
    const stride = FFT_SIZE / width;
    for (let lower = 0; lower < FFT_SIZE; lower += width) {
      for (let i = 0; i < half; i++) {
        const left = lower + i;
        const right = left + half;
        const angle = i * stride;
        const re = COS[angle] * real[right] - SIN[angle] * imag[right];
        const im = SIN[angle] * real[right] + COS[angle] * imag[right];
        real[right] = real[left] - re;
        imag[right] = imag[left] - im;
        real[left] += re;
        imag[left] += im;
      }
    }
  }
}

export function fingerprint(samples, includeShape = false, hop = HOP) {
  const frames = Math.max(0, 1 + Math.floor((samples.length - FFT_SIZE) / hop));
  const values = new Float32Array(frames * BANDS);
  const active = new Uint8Array(frames);
  const powers = new Float32Array(frames * BANDS);
  const shape = includeShape ? new Float32Array(frames * SHAPE_BANDS) : undefined;
  const real = new Float32Array(FFT_SIZE);
  const imag = new Float32Array(FFT_SIZE);
  const energies = new Float32Array(frames);
  let peak = 0;
  for (let frame = 0; frame < frames; frame++) {
    const offset = frame * BANDS;
    spectrum(samples, frame * hop, real, imag);
    if (shape) {
      for (let band = 0; band < SHAPE_BANDS; band++) {
        const bin = 9 + band * 2;
        shape[frame * SHAPE_BANDS + band] = real[bin] ** 2 + imag[bin] ** 2 +
          real[bin + 1] ** 2 + imag[bin + 1] ** 2;
      }
    }
    for (let band = 0; band < BANDS; band++) {
      let power = 0;
      for (let i = EDGES[band]; i < EDGES[band + 1]; i++) {
        power += real[i] ** 2 + imag[i] ** 2;
      }
      energies[frame] += power;
      powers[offset + band] = power / (EDGES[band + 1] - EDGES[band]);
    }
    peak = Math.max(peak, energies[frame]);
  }

  const floor = Math.max(peak * 0.000002, 0.00000001);
  for (let i = 0; i < values.length; i++) powers[i] = Math.log1p(powers[i] / floor);
  const changeFrames = Math.round(3 * HOP / hop);
  for (let frame = changeFrames; frame < frames; frame++) {
    if (energies[frame] < Math.max(peak * 0.00004, 0.000001)) continue;
    const offset = frame * BANDS;
    let average = 0;
    for (let band = 0; band < BANDS; band++) {
      const index = offset + band;
      const change = powers[index] - powers[index - changeFrames * BANDS];
      values[index] = Math.max(-2.5, Math.min(2.5, change));
      average += values[index];
    }
    average /= BANDS;
    let magnitude = 0;
    for (let band = 0; band < BANDS; band++) {
      values[offset + band] -= average;
      magnitude += values[offset + band] ** 2;
    }
    if (magnitude < 0.18) continue;
    active[frame] = 1;
    const scale = 1 / Math.sqrt(magnitude);
    for (let band = 0; band < BANDS; band++) values[offset + band] *= scale;
  }
  if (shape) normalizeShape(shape, frames, peak, Math.round(8 * HOP / hop));
  return { values, active, frames, shape, step: hop / SAMPLE_RATE };
}

function normalizeShape(shape, frames, peak, sampleStride) {
  for (let band = 0; band < SHAPE_BANDS; band++) {
    const levels = [];
    for (let frame = 0; frame < frames; frame += sampleStride) levels.push(shape[frame * SHAPE_BANDS + band]);
    levels.sort((a, b) => a - b);
    const floor = (levels[Math.floor(levels.length * 0.55)] || 0) + Math.max(peak * 0.000001, 1e-9);
    let sum = 0;
    for (let i = band; i < shape.length; i += SHAPE_BANDS) {
      shape[i] = Math.log1p(shape[i] / floor);
      sum += shape[i];
    }
    const mean = sum / frames;
    for (let i = band; i < shape.length; i += SHAPE_BANDS) shape[i] -= mean;
  }
  for (let frame = 0; frame < frames; frame++) {
    const start = frame * SHAPE_BANDS;
    let sum = 0;
    for (let b = 0; b < SHAPE_BANDS; b++) sum += shape[start + b];
    const mean = sum / SHAPE_BANDS;
    let square = 0;
    for (let b = 0; b < SHAPE_BANDS; b++) {
      shape[start + b] -= mean;
      square += shape[start + b] ** 2;
    }
    const norm = Math.max(Math.sqrt(square), 0.2);
    for (let b = 0; b < SHAPE_BANDS; b++) shape[start + b] /= norm;
  }
}

function shapeScore(left, right, center, lag, slope, half, stride) {
  let total = 0;
  let count = 0;
  for (let i = Math.max(0, center - half); i < Math.min(left.frames, center + half); i += stride) {
    const j = Math.round(i + lag + (i - center) * slope);
    if (j < 0 || j >= right.frames || !left.active[i] || !right.active[j]) continue;
    const a = i * SHAPE_BANDS;
    const b = j * SHAPE_BANDS;
    for (let band = 0; band < SHAPE_BANDS; band++) total += left.shape[a + band] * right.shape[b + band];
    count++;
  }
  return count >= Math.ceil(half / stride) ? total / count : -1;
}

export function playbackAudioShift(reference, target, time, seconds) {
  const left = reference.fingerprint;
  const right = target.fingerprint;
  const resolution = left.step;
  const center = (time - reference.start) / resolution;
  const lag = (reference.start - target.start) / resolution;
  const half = Math.round(0.52 / resolution);
  const radius = Math.round(seconds / resolution);
  const step = seconds > 2 ? 2 : 1;
  const stride = Math.round(0.08 / resolution);
  const centers = [-0.58, 0.58].map(delta => Math.round(center + delta / resolution));
  if (centers.some(center => center - half < 0 || center + half >= left.frames)) return;

  const scores = [];
  const low = Math.max(-radius, Math.ceil(half - centers[0] - lag));
  const high = Math.min(radius, Math.floor(right.frames - 1 - half - centers[1] - lag));
  const position = extra => {
    const sides = centers.map(frame => shapeScore(left, right, frame, lag + extra, 0, half, stride));
    return { extra, sides, score: (sides[0] + sides[1]) / 2 };
  };
  for (let extra = low; extra <= high; extra += step) scores.push(position(extra));
  if (!scores.length) return;
  let best = scores.reduce((a, b) => a.score >= b.score ? a : b);
  if (step > 1) {
    for (const extra of [best.extra - 1, best.extra + 1]) {
      if (extra < low || extra > high) continue;
      const neighbor = position(extra);
      if (neighbor.score > best.score) best = neighbor;
    }
  }
  const minimum = seconds > 2 ? 0.24 : 0.16;
  if (best.score < minimum || best.sides.some(score => score < minimum * 0.7)) return;
  const competing = scores.filter(candidate => Math.abs(candidate.extra - best.extra) * resolution >= 0.16);
  if (competing.some(candidate => candidate.score >= best.score * 0.84) ||
      best.sides.some((score, side) => competing.some(candidate => candidate.sides[side] > score + 0.025))) {
    return;
  }

  if (best.extra <= low || best.extra >= high) return;
  const previous = position(best.extra - 1).score;
  const next = position(best.extra + 1).score;
  const curvature = 2 * (previous + next - 2 * best.score);
  const fractional = curvature < 0 ? (previous - next) / curvature : 0;
  return (best.extra + fractional) * resolution;
}

export function alignChangingOffset(reference, target, searchRadius = MANUAL_SEARCH_RADIUS) {
  const left = reference.fingerprint;
  const right = target.fingerprint;
  const center = Math.round((reference.time - reference.start) / STEP);
  const startDifference = target.start - reference.start;
  const nearestLag = (target.time - reference.time - startDifference) / STEP;
  const radius = searchRadius / STEP;
  const short = searchRadius === AUTO_SEARCH_RADIUS;
  const half = Math.round((short ? 0.85 : 2.6) / STEP);
  const positions = short ? [-3.6, -2.4, -1.2, 0, 1.2, 2.4, 3.6] : [-17, -11, -6, 0, 6, 11, 17];
  const blocks = [];
  for (const seconds of positions) {
    const frame = center + Math.round(seconds / STEP);
    if (frame - half < 0 || frame + half >= left.frames) continue;
    const points = [];
    const allowance = Math.abs(frame - center) * 0.10 + 4;
    const min = Math.max(half - frame, Math.ceil(nearestLag - radius - allowance));
    const max = Math.min(right.frames - half - frame, Math.floor(nearestLag + radius + allowance));
    for (let lag = min; lag <= max; lag += 2) {
      points.push({ lag, score: shapeScore(left, right, frame, lag, 0, half, short ? 3 : 8) });
    }
    const peaks = [];
    for (const point of points.sort((a, b) => b.score - a.score)) {
      if (point.score < (short ? 0.17 : 0.125) || peaks.length === 4) break;
      if (peaks.every(p => Math.abs(p.lag - point.lag) >= 18)) peaks.push(point);
    }
    if (peaks.length) blocks.push({ frame, peaks });
  }
  const models = [];
  for (let i = 0; i < blocks.length; i++) {
    for (const a of blocks[i].peaks) {
      for (const next of blocks.slice(i + 1)) {
        for (const b of next.peaks) {
          const slope = (b.lag - a.lag) / (next.frame - blocks[i].frame);
          if (Math.abs(slope) > 0.09) continue;
          const lag = a.lag + (center - blocks[i].frame) * slope;
          if (Math.abs(lag - nearestLag) > radius + 8) continue;
          const support = blocks.flatMap(({ frame, peaks }) => {
            const expected = lag + (frame - center) * slope;
            const peak = peaks.find(point => Math.abs(point.lag - expected) <= 7);
            return peak ? [{ frame, score: peak.score }] : [];
          });
          const close = support.filter(p => Math.abs(p.frame - center) <= (short ? 180 : 550));
          if (support.length < 3 || close.length < 2 || !close.some(p => p.score >= 0.17)) continue;
          const score = support.reduce((sum, p) => sum + p.score * (1 - Math.abs(p.frame - center) / 2600), 0);
          models.push({ lag, slope, score });
        }
      }
    }
  }
  models.sort((a, b) => b.score - a.score);
  const model = models[0];
  if (!model || models.some(p => Math.abs(p.lag - model.lag) > 20 && p.score > model.score * 0.86)) return null;

  let best;
  const refinement = Math.round((short ? 2.8 : 7) / STEP);
  for (let slopeStep = -5; slopeStep <= 5; slopeStep++) {
    const slope = model.slope + slopeStep * 0.002;
    for (let step = -8; step <= 8; step++) {
      const lag = model.lag + step;
      const score = shapeScore(left, right, center, lag, slope, refinement, 3);
      if (!best || score > best.score) best = { lag, slope, score };
    }
  }
  if (best.score < (short ? 0.18 : 0.13)) return null;
  const actualCenter = (reference.time - reference.start) / STEP;
  const offset = startDifference + (best.lag + (actualCenter - center) * best.slope) * STEP;
  return Math.abs(reference.time + offset - target.time) <= searchRadius ? { offset, rateRatio: 1 + best.slope } : null;
}
function similarity(left, right, lag, from, to, stride = 1) {
  let total = 0;
  let count = 0;
  for (let frame = from; frame < to; frame += stride) {
    if (!left.active[frame] || !right.active[frame + lag]) continue;
    const a = frame * BANDS;
    const b = (frame + lag) * BANDS;
    for (let band = 0; band < BANDS; band++) total += left.values[a + band] * right.values[b + band];
    count++;
  }
  return { total, count };
}

export function align(reference, target, searchRadius = MANUAL_SEARCH_RADIUS) {
  const left = reference.fingerprint;
  const right = target.fingerprint;
  const startDifference = target.start - reference.start;
  const centerDifference = target.time - reference.time;
  const centerLag = (centerDifference - startDifference) / STEP;
  const overlap = searchRadius === AUTO_SEARCH_RADIUS ? Math.ceil(4 / STEP) : MIN_OVERLAP;
  const allowance = searchRadius / STEP + 4;
  const min = Math.max(overlap - left.frames, Math.ceil(centerLag - allowance));
  const max = Math.min(right.frames - overlap, Math.floor(centerLag + allowance));
  function measure(lag, stride) {
    const from = Math.max(0, -lag);
    const to = Math.min(left.frames, right.frames - lag);
    const { total, count } = similarity(left, right, lag, from, to, stride);
    if (count * stride < 150) return;
    // Longer matches have more independent evidence than short, coincidental overlaps.
    const support = searchRadius === AUTO_SEARCH_RADIUS ? 250 : 650;
    const score = total / count * Math.sqrt(Math.min(count * stride / support, 1));
    return { lag, from, to, score };
  }

  const long = max - min > 4000;
  let scores = [];
  for (let lag = min; lag <= max; lag++) {
    const candidate = measure(lag, long ? 8 : 1);
    if (candidate) scores.push(candidate);
  }
  if (long) {
    const peaks = [];
    const candidates = new Set();
    for (const { lag } of scores.sort((a, b) => b.score - a.score)) {
      if (peaks.some(peak => Math.abs(peak - lag) < 5)) continue;
      peaks.push(lag);
      for (let near = Math.max(lag - 4, min); near <= Math.min(lag + 4, max); near++) candidates.add(near);
      if (peaks.length === 36) break;
    }
    scores = [...candidates].map(lag => measure(lag, 1)).filter(Boolean);
  }
  const best = scores.reduce((peak, point) => !peak || point.score > peak.score ? point : peak, undefined);
  if (!best || best.score < 0.075) return null;

  const alternative = scores.reduce((peak, point) =>
    Math.abs(point.lag - best.lag) * STEP >= 0.4 ? Math.max(peak, point.score) : peak, 0);
  if (best.score < alternative * 1.25 || best.score - alternative < 0.02) return null;

  let supportingBlocks = 0;
  const block = Math.round(2 / STEP);
  for (let from = best.from; from < best.to; from += block) {
    const { total, count } = similarity(left, right, best.lag, from, Math.min(best.to, from + block));
    if (count >= 35 && total / count >= Math.max(0.065, best.score * 0.45)) supportingBlocks++;
  }
  if (supportingBlocks < 2) return null;

  const before = scores.find(point => point.lag === best.lag - 1);
  const after = scores.find(point => point.lag === best.lag + 1);
  const correction = before && after
    ? 0.5 * (before.score - after.score) / (before.score + after.score - 2 * best.score)
    : 0;
  const offset = startDifference + (best.lag + (Number.isFinite(correction) ? correction : 0)) * STEP;
  return Math.abs(offset - centerDifference) <= searchRadius ? { offset } : null;
}
