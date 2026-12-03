export class FFT {
  constructor(length) {
    this.length = length;
    this.reverse = new Uint16Array(length);
    this.cos = new Float64Array(length / 2);
    this.sin = new Float64Array(length / 2);
    for (let i = 1; i < length; i++) this.reverse[i] = (this.reverse[i >> 1] >> 1) | ((i & 1) * (length / 2));
    for (let i = 0; i < length / 2; i++) {
      this.cos[i] = Math.cos(2 * Math.PI * i / length);
      this.sin[i] = Math.sin(2 * Math.PI * i / length);
    }
  }

  transform(real, imag, inverse = false) {
    const { length, reverse, cos, sin } = this;
    for (let i = 0; i < length; i++) {
      const j = reverse[i];
      if (j <= i) continue;
      const r = real[i], v = imag[i];
      real[i] = real[j]; imag[i] = imag[j];
      real[j] = r; imag[j] = v;
    }
    for (let size = 2; size <= length; size *= 2) {
      const half = size / 2, stride = length / size;
      for (let offset = 0; offset < length; offset += size) {
        for (let k = 0; k < half; k++) {
          const phase = k * stride, a = offset + k, b = a + half;
          const s = inverse ? sin[phase] : -sin[phase], c = cos[phase];
          const r = real[b] * c - imag[b] * s, v = real[b] * s + imag[b] * c;
          real[b] = real[a] - r; imag[b] = imag[a] - v;
          real[a] += r; imag[a] += v;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < length; i++) real[i] /= length;
    }
  }
}
