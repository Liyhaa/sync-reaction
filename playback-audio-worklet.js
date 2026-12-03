class PlaybackAudio extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.samples = new Float32Array(1024);
    this.used = 0;
    this.epoch = processorOptions?.epoch ?? 0;
    this.port.onmessage = ({ data }) => {
      if (!Number.isInteger(data.reset)) return;
      this.epoch = data.reset;
      this.resetBuffers();
    };
    if (processorOptions?.speaker) {
      this.speaker = new Float32Array(1024 * 2);
      this.speakerUsed = 0;
    }
    this.ratio = sampleRate / 8000;
    if (this.ratio > 1) {
      const middle = this.ratio * 4;
      const cutoff = 3500 / sampleRate;
      const coefficients = Float32Array.from({ length: middle * 2 + 1 }, (_, i) => {
        const offset = i - middle;
        const sinc = offset ? Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset) : 2 * cutoff;
        return sinc * (0.54 + 0.46 * Math.cos(Math.PI * offset / middle));
      });
      const sum = coefficients.reduce((total, value) => total + value, 0);
      this.coefficients = coefficients.map(value => value / sum);
      this.history = new Float32Array(coefficients.length);
      this.next = 0;
      this.delay = middle / sampleRate;
    }
  }

  resetBuffers() {
    this.used = 0;
    this.speakerUsed = 0;
    this.history?.fill(0);
  }

  process([channels]) {
    if (!channels?.length) {
      this.resetBuffers();
      return true;
    }
    if (this.speaker) {
      if (!this.speakerUsed) this.speakerFrame = currentFrame;
      const left = channels[0];
      const right = channels[1] || left;
      for (let i = 0; i < left.length; i++) {
        this.speaker[this.speakerUsed++] = left[i];
        this.speaker[this.speakerUsed++] = right[i];
      }
      if (this.speakerUsed === this.speaker.length) {
        this.port.postMessage({ speaker: this.speaker, frame: this.speakerFrame, epoch: this.epoch }, [this.speaker.buffer]);
        this.speaker = new Float32Array(1024 * 2);
        this.speakerUsed = 0;
      }
    }
    for (let i = 0; i < channels[0].length; i++) {
      let value = 0;
      for (const channel of channels) value += channel[i];
      value /= channels.length;
      const sourceFrame = currentFrame + i;
      if (this.history) {
        this.history[this.next] = value;
        this.next = (this.next + 1) % this.history.length;
        if (sourceFrame % this.ratio) continue;
        value = 0;
        let read = this.next;
        for (const coefficient of this.coefficients) {
          if (read === 0) read = this.history.length;
          value += coefficient * this.history[--read];
        }
      }
      if (!this.used) this.frame = sourceFrame / this.ratio;
      this.samples[this.used++] = value;
      if (this.used === this.samples.length) {
        this.port.postMessage({ frame: this.frame, samples: this.samples, delay: this.delay || 0, epoch: this.epoch },
          [this.samples.buffer]);
        this.samples = new Float32Array(1024);
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor("tongmu-playback-audio", PlaybackAudio);
