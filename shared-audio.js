import { FFT } from "./audio-fft.js";
import { CombFeedback } from "./comb-feedback.js";

export const PCM_FRAMES = 1024;
export const MIX_DELAY_MS = 164;
const FRAMES_PER_MS = 48;
const SIZE = 2048;
const HOP = 512;
const BINS = SIZE / 2 + 1;
const WINDOW = Float64Array.from({ length: SIZE }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / SIZE));
const WINDOW_POWER = WINDOW.map(value => value ** 2);
const AUDIO_FFT = new FFT(SIZE);
const LOCAL_FFT = new FFT(4096);
const SEARCH_FFT = new FFT(8192);
const RING = 1 << 17;
const MASK = RING - 1;
const SEARCH_STEP = 4;
const MATCH_RATE = FRAMES_PER_MS / SEARCH_STEP;
const MATCH_SAMPLES = 1320;
const clip = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const spectrum = (size = SIZE) => [new Float64Array(size), new Float64Array(size)];

class PcmTrack {
  constructor() {
    this.left = new Float32Array(RING);
    this.right = new Float32Array(RING);
    this.mono = new Float32Array(RING);
    this.rates = new Float32Array(RING / PCM_FRAMES);
    this.epoch = 0;
  }

  clear() {
    this.epoch++;
    this.end = undefined;
  }

  push(data) {
    const origin = data.startAt - data.frame / FRAMES_PER_MS;
    const reset = this.key !== data.key || this.end !== data.frame || Math.abs(origin - this.origin) > 30;
    if (reset) {
      this.origin = origin;
      this.first = data.frame;
      this.key = data.key;
      this.sourceId = data.key.split(":", 1)[0];
      this.epoch++;
    } else {
      this.origin += .08 * (origin - this.origin);
    }
    this.rates[(data.frame & MASK) / PCM_FRAMES | 0] = data.rate;
    this.gain = data.gain ?? 1;
    for (let i = 0; i < PCM_FRAMES; i++) {
      const index = (data.frame + i) & MASK;
      const left = data.samples[2 * i], right = data.samples[2 * i + 1];
      this.left[index] = left;
      this.right[index] = right;
      this.mono[index] = .5 * (left + right);
    }
    this.end = data.frame + PCM_FRAMES;
    this.first = Math.max(this.first, this.end - RING);
    return reset;
  }

  time(frame) { return this.origin + frame / FRAMES_PER_MS; }
  frame(at) { return (at - this.origin) * FRAMES_PER_MS; }

  rate(at) {
    const frame = Math.floor(clip(this.frame(at), this.first, this.end - 1));
    return this.rates[(frame & MASK) / PCM_FRAMES | 0] || 1;
  }

  contains(frame, count, step = 1) {
    return frame >= this.first + 2 && frame + (count - 1) * step < this.end - 2;
  }

  read(channel, frame) {
    const index = Math.floor(frame);
    const fraction = frame - index;
    const a = channel[(index - 1) & MASK], b = channel[index & MASK];
    const c = channel[(index + 1) & MASK], d = channel[(index + 2) & MASK];
    return b + .5 * fraction * (c - a + fraction * (2 * a - 5 * b + 4 * c - d +
      fraction * (3 * (b - c) + d - a)));
  }

  spectrum(at, step, target) {
    const start = this.frame(at);
    if (!this.contains(start, SIZE, step)) return false;
    target[1].fill(0);
    for (let i = 0; i < SIZE; i++) target[0][i] = this.read(this.mono, start + step * i) * WINDOW[i];
    AUDIO_FFT.transform(...target);
    return true;
  }
}

class PhaseSearch {
  constructor() {
    this.left = spectrum(SEARCH_FFT.length);
    this.right = spectrum(SEARCH_FFT.length);
    this.energy = new Float64Array(SEARCH_FFT.length);
    this.scores = new Float64Array(SEARCH_FFT.length);
  }

  fill(track, start, step, count, output, reverse) {
    let energy = 0, previous = 0;
    for (let i = 0; i < count; i++) {
      let mean = 0;
      for (let sample = 0; sample < SEARCH_STEP; sample++) {
        mean += track.read(track.mono, start + step * (i * SEARCH_STEP + sample));
      }
      const value = i === 0 ? 0 : mean * .25 - previous;
      previous = mean * .25;
      output[reverse ? count - 1 - i : i] = value;
      energy += value ** 2;
      if (!reverse) this.energy[i + 1] = energy;
    }
    output.fill(0, count);
    return energy;
  }

  match(follower, reference, center, prediction, scale, radius) {
    const before = MATCH_SAMPLES / 2;
    const targetStart = follower.frame(center - before / MATCH_RATE);
    const predicted = reference.frame(center + prediction);
    const earlier = Math.min(radius, Math.floor((predicted - reference.first - 3) / (scale * SEARCH_STEP) - before));
    const later = Math.min(radius, Math.floor((reference.end - predicted - 3) / (scale * SEARCH_STEP) - before));
    if (earlier + later < 128) return;
    const count = MATCH_SAMPLES + earlier + later;
    const refStart = predicted - (before + earlier) * SEARCH_STEP * scale;
    if (!follower.contains(targetStart, MATCH_SAMPLES * SEARCH_STEP) ||
        !reference.contains(refStart, count * SEARCH_STEP, scale)) return;
    const [ar, ai] = this.left, [br, bi] = this.right;
    const energy = this.fill(follower, targetStart, 1, MATCH_SAMPLES, ar, true);
    if (energy < .00011) return;
    this.fill(reference, refStart, scale, count, br, false);
    ai.fill(0); bi.fill(0);
    const fft = MATCH_SAMPLES + count - 1 <= LOCAL_FFT.length ? LOCAL_FFT : SEARCH_FFT;
    fft.transform(ar, ai);
    fft.transform(br, bi);
    for (let i = 0; i < fft.length; i++) {
      const real = ar[i] * br[i] - ai[i] * bi[i];
      ai[i] = ar[i] * bi[i] + ai[i] * br[i];
      ar[i] = real;
    }
    fft.transform(ar, ai, true);
    let peak = 0;
    const last = earlier + later;
    for (let i = 0; i <= last; i++) {
      const denom = energy * (this.energy[i + MATCH_SAMPLES] - this.energy[i]);
      this.scores[i] = denom > 1e-12 ? ar[i + MATCH_SAMPLES - 1] / Math.sqrt(denom) : 0;
      if (Math.abs(this.scores[i]) > Math.abs(this.scores[peak])) peak = i;
    }
    const value = this.scores[peak], sign = Math.sign(value);
    if (peak === 0 || peak === last || Math.abs(value) < .30) return;
    for (let i = 0; i <= last; i++) {
      if (Math.abs(i - peak) > 32 && Math.abs(this.scores[i]) > .91 * Math.abs(value)) return;
    }
    const preceding = sign * this.scores[peak - 1], following = sign * this.scores[peak + 1];
    const curvature = 2 * (preceding + following - 2 * Math.abs(value));
    const fraction = curvature < 0 ? (preceding - following) / curvature : 0;
    return prediction + (peak + fraction - earlier) / MATCH_RATE * scale;
  }
}

function channelState() {
  return {
    targetPower: new Float64Array(BINS), crossR: new Float64Array(BINS), crossI: new Float64Array(BINS),
    longR: new Float64Array(BINS), longI: new Float64Array(BINS), weight: new Float64Array(BINS)
  };
}

class CommonPair {
  constructor() {
    this.reference = spectrum();
    this.power = new Float64Array(BINS);
    this.channels = [channelState(), channelState()];
    this.invalidate();
  }

  invalidate() {
    this.anchor = undefined;
    this.nextProbe = -Infinity;
    this.misses = 0;
    this.strength = 0;
    this.power.fill(0);
    for (const state of this.channels) {
      state.targetPower.fill(0);
      state.crossR.fill(0);
      state.crossI.fill(0);
    }
  }

  align(follower, reference, at, search) {
    if (this.source !== reference.sourceId) {
      this.source = reference.sourceId;
      for (const state of this.channels) {
        state.longR.fill(0);
        state.longI.fill(0);
        state.weight.fill(0);
      }
    }
    if (this.referenceEpoch !== reference.epoch || this.targetEpoch !== follower.epoch) {
      this.invalidate();
      this.referenceEpoch = reference.epoch;
      this.targetEpoch = follower.epoch;
    }
    const center = at - 58;
    if (center >= this.nextProbe) {
      this.nextProbe = center + 53;
      const last = this.anchor;
      const lag = last?.lag || 0;
      const rate = follower.rate(center) / reference.rate(center + lag);
      const prediction = last ? clip(lag + (last.scale - 1) * (center - last.center), -235, 100) : 0;
      let matched = search.match(follower, reference, center, prediction, rate, last ? 420 : 2352);
      if (matched === undefined && last && this.misses >= 1) {
        matched = search.match(follower, reference, center, 0, rate, 2352);
      }
      if (matched !== undefined) {
        // A large change has to repeat in an earlier window before it can train the filter.
        if (Math.abs(matched - prediction) > 22) {
          const check = search.match(follower, reference, center - 62, matched - (rate - 1) * 62, rate, 180);
          if (check === undefined || Math.abs(matched - check - (rate - 1) * 62) > 5) matched = undefined;
        }
      }
      if (matched === undefined) {
        this.misses++;
      } else {
        const measured = last && this.misses === 0 ? 1 + (matched - lag) / (center - last.center) : rate;
        const scale = .72 * rate + .28 * clip(measured, rate - .016, rate + .016);
        this.anchor = { center, lag: matched, scale };
        this.misses = 0;
      }
    }
    const anchor = this.anchor;
    if (!anchor || at - anchor.center > 250) return false;
    const rate = follower.rate(at) / reference.rate(at + anchor.lag);
    const project = clip(at - anchor.center, 0, 250) * ((rate + anchor.scale) * .5 - 1);
    return reference.spectrum(at + anchor.lag + project, (rate + anchor.scale) * .5, this.reference);
  }

  estimate(target, projected, crossWeights) {
    const [xr, xi] = this.reference;
    const rate = this.misses ? 0 : .09;
    const keep = 1 - rate;
    for (let i = 0; i < BINS; i++) this.power[i] = keep * this.power[i] + rate * (xr[i] ** 2 + xi[i] ** 2);
    for (let channel = 0; channel < 2; channel++) {
      const [yr, yi] = target[channel], [outR, outI] = projected[channel];
      const { targetPower, crossR, crossI, longR, longI, weight } = this.channels[channel];
      for (let i = 2; i < BINS - 1; i++) {
        const px = this.power[i];
        const py = targetPower[i] = keep * targetPower[i] + rate * (yr[i] ** 2 + yi[i] ** 2);
        const covR = crossR[i] = keep * crossR[i] + rate * (yr[i] * xr[i] + yi[i] * xi[i]);
        const covI = crossI[i] = keep * crossI[i] + rate * (yi[i] * xr[i] - yr[i] * xi[i]);
        const coherence = (covR ** 2 + covI ** 2) / Math.max(px * py, 1e-12);
        const confidence = clip((coherence - .43) / .49);
        if (confidence <= 0 || px < 1e-7 || py < 1e-7) continue;
        const hr = covR / px, hi = covI / px;
        const alpha = this.misses ? 0 : .12 * confidence ** 2;
        longR[i] += alpha * (hr - longR[i]);
        longI[i] += alpha * (hi - longI[i]);
        weight[i] += alpha * (1 - weight[i]);
        const norm = Math.hypot(hr, hi) * Math.hypot(longR[i], longI[i]);
        const consistency = clip((hr * longR[i] + hi * longI[i]) / Math.max(norm, 1e-10));
        const confidenceWeight = confidence * consistency * this.strength;
        const stable = .25 * weight[i] * consistency;
        const estimateR = hr * (1 - stable) + stable * longR[i] / Math.max(weight[i], .1);
        const estimateI = hi * (1 - stable) + stable * longI[i] / Math.max(weight[i], .1);
        const r = xr[i] * estimateR - xi[i] * estimateI, v = xr[i] * estimateI + xi[i] * estimateR;
        const mag = r ** 2 + v ** 2;
        const support = clip((r * yr[i] + v * yi[i]) / Math.max(mag, 1e-10));
        const reliability = confidenceWeight * confidenceWeight;
        outR[i] += r * support * confidenceWeight * reliability;
        outI[i] += v * support * confidenceWeight * reliability;
        crossWeights[channel][i] += reliability;
      }
    }
  }
}

class Residual {
  constructor() {
    this.target = [spectrum(), spectrum()];
    this.projected = [spectrum(), spectrum()];
    this.weights = [new Float64Array(BINS), new Float64Array(BINS)];
    this.ola = [new Float64Array(SIZE), new Float64Array(SIZE)];
    this.energy = new Float64Array(SIZE);
    this.pairs = new Map();
    this.comb = new CombFeedback(SIZE, FRAMES_PER_MS * 1000);
    this.combReference = spectrum();
  }

  reset() {
    this.energy.fill(0);
    for (const channel of this.ola) channel.fill(0);
    for (const pair of this.pairs.values()) pair.invalidate();
    this.comb.reset();
  }

  correctComb(track, base, at) {
    if (this.baseEpoch !== base.epoch) {
      this.baseEpoch = base.epoch;
      this.comb.reset();
    }
    if (!(base.gain > .01) || !(track.gain > .01)) {
      if (this.comb.blocks) this.comb.reset();
      return false;
    }
    if (!base.spectrum(at, 1, this.combReference)) return false;
    this.comb.observe(this.combReference, this.target, track.gain / base.gain);
    const correction = this.comb.correction();
    if (!correction || !base.spectrum(at - correction.delay / FRAMES_PER_MS, 1, this.combReference)) return false;

    const [xr, xi] = this.combReference;
    const [[leftR, leftI], [rightR, rightI]] = this.target;
    for (let i = this.comb.first; i <= this.comb.last; i++) {
      const edge = Math.min(1, (i - this.comb.first) / 5, (this.comb.last - i) / 12);
      const strength = 2 * clip((this.comb.weights[i] - .08) / .55) * correction.gain * edge;
      // Use the accumulated coherence for each band. A single frame of commentary can have
      // any phase relative to the duplicate and should not turn cancellation on and off.
      const left = strength * this.comb.leftShare(i), right = strength - left;
      leftR[i] -= xr[i] * left;
      leftI[i] -= xi[i] * left;
      rightR[i] -= xr[i] * right;
      rightI[i] -= xi[i] * right;
    }
    return true;
  }

  render(track, frame, references, search) {
    const at = track.time(frame);
    for (let channel = 0; channel < 2; channel++) {
      const [real, imag] = this.target[channel], source = channel === 0 ? track.left : track.right;
      for (let i = 0; i < SIZE; i++) real[i] = source[(frame + i) & MASK] * WINDOW[i];
      imag.fill(0);
      AUDIO_FFT.transform(real, imag);
      this.projected[channel][0].fill(0);
      this.projected[channel][1].fill(0);
      this.weights[channel].fill(0);
    }
    let matched = false;
    for (const [id, reference] of references) {
      if (reference === track || !reference.end) continue;
      if (!this.pairs.has(id)) this.pairs.set(id, new CommonPair());
      const pair = this.pairs.get(id);
      if (pair.align(track, reference, at, search)) {
        // A short gap in confidence fades the learned subtraction out while the raw track continues.
        pair.strength = clip(pair.strength + (pair.misses ? -.065 : .065));
        pair.estimate(this.target, this.projected, this.weights);
        matched ||= pair.misses === 0;
      } else {
        pair.strength = Math.max(0, pair.strength - .065);
      }
    }
    for (let channel = 0; channel < 2; channel++) {
      const [real, imag] = this.target[channel], [projR, projI] = this.projected[channel];
      for (let i = 2; i < BINS - 1; i++) {
        const weight = this.weights[channel][i];
        if (weight <= 0) continue;
        // Independent recordings vote on one common component. Their estimates are never added together.
        const r = projR[i] / weight, v = projI[i] / weight;
        const support = clip((r * real[i] + v * imag[i]) / Math.max(r ** 2 + v ** 2, 1e-10));
        real[i] -= r * support;
        imag[i] -= v * support;
      }
    }
    const comb = this.correctComb(track, references.get("base"), at);
    const output = new Float32Array(HOP * 2);
    for (let channel = 0; channel < 2; channel++) {
      const [real, imag] = this.target[channel], out = this.ola[channel];
      for (let i = 2; i < BINS - 1; i++) {
        real[SIZE - i] = real[i];
        imag[SIZE - i] = -imag[i];
      }
      AUDIO_FFT.transform(real, imag, true);
      for (let i = 0; i < SIZE; i++) out[i] += WINDOW[i] * real[i];
    }
    for (let i = 0; i < SIZE; i++) this.energy[i] += WINDOW_POWER[i];
    for (let i = 0; i < HOP; i++) {
      const source = (frame + i) & MASK;
      output[2 * i] = this.energy[i] > 0.05 ? this.ola[0][i] / this.energy[i] : track.left[source];
      output[2 * i + 1] = this.energy[i] > 0.05 ? this.ola[1][i] / this.energy[i] : track.right[source];
    }
    for (const accumulator of [this.energy, ...this.ola]) {
      accumulator.copyWithin(0, HOP);
      accumulator.fill(0, SIZE - HOP);
    }
    return { output, matched, comb };
  }
}

export class SharedAudioMixer {
  constructor(ids, emit) {
    this.emit = emit;
    this.tracks = new Map(ids.map(id => [id, new PcmTrack()]));
    this.followers = new Map(ids.slice(1).map(id => [id, {}]));
    this.search = new PhaseSearch();
  }

  gap(id) {
    this.tracks.get(id)?.clear();
  }

  push(data) {
    const track = this.tracks.get(data.lane);
    if (!track) return;
    const fresh = track.push(data);
    const follower = this.followers.get(data.lane);
    if (fresh && follower) {
      follower.frame = data.frame;
      const source = track.sourceId;
      if (!follower.filter || follower.source !== source) follower.filter = new Residual();
      else follower.filter.reset();
      follower.source = source;
    }
    for (const [id, lane] of this.followers) this.render(id, lane);
  }

  render(id, lane) {
    if (!lane.filter) return;
    const track = this.tracks.get(id);
    if (!track.end) return;
    const reference = this.tracks.get("base");
    const initial = lane.frame;
    const blocks = [];
    let matched = 0;
    let comb = false;
    while (track.end >= lane.frame + SIZE + 1024) {
      const at = track.time(lane.frame);
      // Give the reference capture a short lead for the local search, without waiting for a stalled player.
      if (reference.end && reference.time(reference.end) < at + 106 && track.end < lane.frame + SIZE + 3584) break;
      const block = lane.filter.render(track, lane.frame, this.tracks, this.search);
      blocks.push(block.output);
      matched += Number(block.matched);
      comb ||= block.comb;
      lane.frame += HOP;
    }
    if (blocks.length === 0) return;
    const samples = new Float32Array(blocks.length * HOP * 2);
    for (let i = 0; i < blocks.length; i++) samples.set(blocks[i], i * HOP * 2);
    this.emit({ lane: id, at: track.time(initial), frame: initial, key: track.key, samples, matched, blocks: blocks.length, comb });
  }
}
