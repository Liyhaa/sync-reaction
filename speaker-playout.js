const RING_SIZE = 1 << 15;
const MASK = RING_SIZE - 1;
const FADE_FRAMES = Math.round(sampleRate * .009);
const MAX_BRIDGE = 192;

class PcmBuffer {
  constructor() {
    this.left = new Float32Array(RING_SIZE);
    this.right = new Float32Array(RING_SIZE);
    this.frames = new Float64Array(RING_SIZE);
  }

  has(frame) {
    return this.frames[frame & MASK] === frame + 1;
  }

  clear() {
    this.frames.fill(0);
    this.end = undefined;
  }

  write(frame, samples, bridge = false) {
    const end = this.end;
    if (bridge && end !== undefined && frame > end && frame - end <= MAX_BRIDGE && this.has(end - 1)) {
      const left = this.left[(end - 1) & MASK], right = this.right[(end - 1) & MASK];
      for (let i = end; i < frame; i++) {
        const fraction = (i - end + 1) / (frame - end + 1);
        this.frames[i & MASK] = i + 1;
        this.left[i & MASK] = left + fraction * (samples[0] - left);
        this.right[i & MASK] = right + fraction * (samples[1] - right);
      }
    }
    for (let i = 0; i < samples.length / 2; i++) {
      const absolute = frame + i, index = absolute & MASK;
      this.frames[index] = absolute + 1;
      this.left[index] = samples[2 * i];
      this.right[index] = samples[2 * i + 1];
    }
    this.end = Math.max(end ?? frame, frame + samples.length / 2);
  }
}

class MixLane {
  constructor() {
    this.raw = new PcmBuffer();
    this.gain = 0;
    this.target = 0;
    this.presence = 0;
    this.mix = 0;
    this.lastLeft = 0;
    this.lastRight = 0;
    this.lastDifferenceL = 0;
    this.lastDifferenceR = 0;
  }

  clear() {
    this.raw.clear();
    this.wet?.clear();
    this.origin = undefined;
    this.mix = 0;
  }

  add(data) {
    if (data.type === "processed") {
      if (this.origin === undefined || data.frame + data.samples.length / 2 <= currentFrame - this.origin) return;
      this.wet ??= new PcmBuffer();
      this.wet.write(data.frame, data.samples);
      return;
    }

    const observed = data.playoutFrame - data.frame;
    if (this.origin === undefined) this.origin = this.desiredOrigin = observed;
    this.desiredOrigin += 0.08 * Math.max(-480, Math.min(480, observed - this.desiredOrigin));
    if (data.frame + data.samples.length / 2 <= currentFrame - this.origin) return;
    this.raw.write(data.frame, data.samples, true);
  }

  render(left, right) {
    for (let i = 0; i < left.length; i++) {
      this.gain += (this.target - this.gain) * .003;
      if (this.origin !== undefined) {
        const error = this.desiredOrigin - this.origin;
        this.origin += Math.max(-.0015, Math.min(.0015, error));
      }
      const time = currentFrame + i - this.origin;
      const frame = Math.floor(time);
      const fraction = time - frame;
      const at = frame & MASK;
      const next = (frame + 1) & MASK;
      const rawReady = this.raw.has(frame);
      const wetReady = rawReady && this.wet?.has(frame);
      const wetAhead = wetReady && this.wet.has(frame + FADE_FRAMES);
      this.mix += ((wetAhead ? 1 : 0) - this.mix) * (wetAhead ? .0012 : .008);

      if (rawReady) {
        const rawFraction = this.raw.has(frame + 1) ? fraction : 0;
        const dryL = this.raw.left[at] * (1 - rawFraction) + this.raw.left[next] * rawFraction;
        const dryR = this.raw.right[at] * (1 - rawFraction) + this.raw.right[next] * rawFraction;
        if (wetReady) {
          const wetFraction = this.wet.has(frame + 1) ? fraction : 0;
          const wetL = this.wet.left[at] * (1 - wetFraction) + this.wet.left[next] * wetFraction;
          const wetR = this.wet.right[at] * (1 - wetFraction) + this.wet.right[next] * wetFraction;
          this.lastDifferenceL = wetL - dryL;
          this.lastDifferenceR = wetR - dryR;
        } else {
          this.lastDifferenceL *= .97;
          this.lastDifferenceR *= .97;
        }
        this.lastLeft = dryL + this.mix * this.lastDifferenceL;
        this.lastRight = dryR + this.mix * this.lastDifferenceR;
      } else {
        this.lastLeft *= .97;
        this.lastRight *= .97;
      }

      const nearGap = !rawReady || !this.raw.has(frame + FADE_FRAMES);
      this.presence += ((nearGap ? 0 : 1) - this.presence) * (nearGap ? .008 : .005);
      left[i] += this.lastLeft * this.gain * this.presence;
      right[i] += this.lastRight * this.gain * this.presence;
    }
  }
}

class SpeakerPlayout extends AudioWorkletProcessor {
  constructor() {
    super();
    this.lanes = new Map();
    this.port.onmessage = ({ data }) => {
      if (data.type === "clear") {
        if (data.reset) this.lanes.clear();
        else if (data.lane) this.lanes.get(data.lane)?.clear();
        else for (const lane of this.lanes.values()) lane.clear();
        return;
      }
      let lane = this.lanes.get(data.lane);
      if (!lane) {
        lane = new MixLane();
        this.lanes.set(data.lane, lane);
      }
      if (Number.isFinite(data.gain)) lane.target = data.gain;
      if (data.type === "audio" || data.type === "processed") lane.add(data);
    };
  }

  process(_, [[left, right]]) {
    if (right) {
      for (const lane of this.lanes.values()) lane.render(left, right);
    }
    return true;
  }
}

registerProcessor("tongmu-speaker-playout", SpeakerPlayout);
