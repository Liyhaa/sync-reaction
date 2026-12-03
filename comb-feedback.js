import { FFT } from "./audio-fft.js";

const MIN_DELAY = 10;
const MAX_DELAY = 576;
const PROBE_INTERVAL = 8;
const MIN_BLOCKS = 24;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export class CombFeedback {
  constructor(size, sampleRate) {
    this.bins = size / 2 + 1;
    this.first = Math.ceil(300 * size / sampleRate);
    this.last = Math.floor(8000 * size / sampleRate);
    this.size = size;
    this.sampleRate = sampleRate;
    this.fft = new FFT(size * 2);
    this.workR = new Float64Array(size * 2);
    this.workI = new Float64Array(size * 2);
    this.correlation = new Float64Array(2 * MAX_DELAY + 1);
    this.weights = new Float64Array(this.bins);
    this.responseR = new Float64Array(this.bins);
    this.responseI = new Float64Array(this.bins);
    this.stats = Array.from({ length: 6 }, () => new Float64Array(this.bins));
    this.reset();
  }

  reset() {
    for (const stat of this.stats) stat.fill(0);
    this.blocks = 0;
    this.previous = undefined;
    this.desired = undefined;
    this.delay = undefined;
    this.gain = 0;
    this.failures = 0;
  }

  observe([xr, xi], [[leftR, leftI], [rightR, rightI]], audibleRatio) {
    const [refPower, residuePower, crossR, crossI, leftCrossR, leftCrossI] = this.stats;
    const alpha = .055;
    for (let i = this.first; i <= this.last; i++) {
      const yr = (leftR[i] + rightR[i]) * .5, yi = (leftI[i] + rightI[i]) * .5;
      refPower[i] += alpha * (xr[i] ** 2 + xi[i] ** 2 - refPower[i]);
      residuePower[i] += alpha * (yr ** 2 + yi ** 2 - residuePower[i]);
      crossR[i] += alpha * (yr * xr[i] + yi * xi[i] - crossR[i]);
      crossI[i] += alpha * (yi * xr[i] - yr * xi[i] - crossI[i]);
      leftCrossR[i] += alpha * (leftR[i] * xr[i] + leftI[i] * xi[i] - leftCrossR[i]);
      leftCrossI[i] += alpha * (leftI[i] * xr[i] - leftR[i] * xi[i] - leftCrossI[i]);
    }
    this.blocks++;
    if (this.blocks < MIN_BLOCKS || this.blocks % PROBE_INTERVAL) return;
    const match = this.fit(audibleRatio);
    if (!match) {
      this.previous = undefined;
      if (++this.failures >= 3) this.desired = undefined;
      return;
    }
    const previous = this.previous;
    this.previous = match;
    if (previous && Math.abs(previous.delay - match.delay) <= 5 &&
        Math.sign(previous.gain) === Math.sign(match.gain) &&
        Math.max(Math.abs(previous.gain), Math.abs(match.gain)) <= 1.8 * Math.min(Math.abs(previous.gain), Math.abs(match.gain))) {
      this.desired = { delay: (previous.delay + match.delay) * .5, gain: (previous.gain + match.gain) * .5 * .82 };
      this.failures = 0;
    } else if (++this.failures >= 3) {
      this.desired = undefined;
    }
  }

  leftShare(bin) {
    const [, , crossR, crossI, leftR, leftI] = this.stats;
    const norm = crossR[bin] ** 2 + crossI[bin] ** 2;
    return clamp((crossR[bin] * leftR[bin] + crossI[bin] * leftI[bin]) / Math.max(2 * norm, 1e-12), 0, 1);
  }

  fit(audibleRatio) {
    const [refPower, residuePower, crossR, crossI] = this.stats;
    let power = 0;
    for (let i = this.first; i <= this.last; i++) power += refPower[i];
    const floor = Math.max(1e-6, power * .018 / (this.last - this.first + 1));
    let weightSum = 0, responseSum = 0, energySum = 0;
    let low = Infinity, high = -Infinity;
    for (let i = this.first; i <= this.last; i++) {
      const px = refPower[i], py = residuePower[i];
      const cr = crossR[i], ci = crossI[i];
      const coherence = (cr ** 2 + ci ** 2) / Math.max(px * py, 1e-12);
      const weight = this.weights[i] = px >= floor ? clamp(coherence - .12, 0, 1) : 0;
      if (weight === 0) continue;
      const real = this.responseR[i] = cr / px;
      const imag = this.responseI[i] = ci / px;
      weightSum += weight;
      responseSum += weight * real;
      energySum += weight * (real ** 2 + imag ** 2);
      if (weight > .12) {
        low = Math.min(low, i);
        high = i;
      }
    }
    if (weightSum < 8 || low >= high) return;
    const mean = responseSum / weightSum;
    const total = energySum - responseSum * mean;
    if (total <= 1e-6) return;

    // Match a delayed copy across frequency, allowing a separate constant gain at zero delay.
    this.inverse(true);
    const n = this.workR.length;
    const scale = n / 2;
    for (let delay = -MAX_DELAY; delay <= MAX_DELAY; delay++) {
      this.correlation[delay + MAX_DELAY] = this.workR[(delay + n) % n] * scale;
    }
    this.inverse(false);
    let best;
    const score = delay => {
      const constant = this.workR[(delay + n) % n] * scale;
      const norm = weightSum - constant ** 2 / weightSum;
      const dot = this.correlation[delay + MAX_DELAY] - mean * constant;
      return dot ** 2 / Math.max(norm, 1e-9);
    };
    let peak = 0, bestDelay = 0;
    for (let delay = -MAX_DELAY; delay <= MAX_DELAY; delay++) {
      if (Math.abs(delay) < MIN_DELAY) continue;
      const fit = score(delay);
      if (fit > peak) {
        peak = fit;
        bestDelay = delay;
      }
    }
    if (peak / total < .49 || (high - low) * Math.abs(bestDelay) / this.size < .95) return;
    const constant = this.workR[(bestDelay + n) % n] * scale;
    const gain = (this.correlation[bestDelay + MAX_DELAY] - mean * constant) /
      Math.max(weightSum - constant ** 2 / weightSum, 1e-9);
    if (Math.abs(gain) * audibleRatio < .075 || Math.abs(gain) > .75) return;
    const separation = Math.max(12, Math.abs(bestDelay) / 8);
    for (let delay = -MAX_DELAY; delay <= MAX_DELAY; delay++) {
      if (Math.abs(delay) < MIN_DELAY || Math.abs(delay - bestDelay) <= separation) continue;
      if (score(delay) >= peak * .85) return;
    }
    if (Math.abs(bestDelay) > MIN_DELAY && Math.abs(bestDelay) < MAX_DELAY) {
      const left = score(bestDelay - 1), right = score(bestDelay + 1);
      const curvature = 2 * (left + right - 2 * peak);
      if (curvature < 0) bestDelay += clamp((left - right) / curvature, -.5, .5);
    }
    return { delay: bestDelay, gain };
  }

  inverse(response) {
    const real = this.workR, imag = this.workI;
    const n = real.length;
    real.fill(0);
    imag.fill(0);
    for (let i = this.first; i <= this.last; i++) {
      const w = this.weights[i];
      if (!w) continue;
      const bin = 2 * i;
      const r = response ? w * this.responseR[i] : w;
      const v = response ? w * this.responseI[i] : 0;
      real[bin] = real[n - bin] = r;
      imag[bin] = v;
      imag[n - bin] = -v;
    }
    this.fft.transform(real, imag, true);
  }

  correction() {
    const desired = this.desired;
    if (Math.abs(this.gain) < .005) this.delay = desired?.delay;
    const same = desired && this.delay !== undefined && Math.abs(this.delay - desired.delay) <= 5 &&
      (Math.abs(this.gain) < .005 || Math.sign(desired.gain) === Math.sign(this.gain));
    if (same) this.delay += .1 * (desired.delay - this.delay);
    const target = same ? desired.gain : 0;
    this.gain += .12 * (target - this.gain);
    return Math.abs(this.gain) >= .005 ? { delay: this.delay, gain: this.gain } : undefined;
  }
}
