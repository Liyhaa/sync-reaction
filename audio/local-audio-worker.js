import { SAMPLE_RATE } from "./settings.js";
import { AudioSampleSink, BlobSource, Input, MATROSKA, MP4, OGG, QTFF, WEBM } from "../vendor/mediabunny-audio.js";

async function decodeWindow(file, from, to) {
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF, WEBM, MATROSKA, OGG] });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !await track.canDecode()) throw new Error("本地文件缺少 Chrome 可解码的音轨");
    const start = Math.round(from * SAMPLE_RATE) / SAMPLE_RATE;
    const samples = new Float32Array(Math.max(0, Math.round(to * SAMPLE_RATE) - Math.round(start * SAMPLE_RATE)));
    let copied = 0;
    const sink = new AudioSampleSink(track);
    for await (const sample of sink.samples(start, to)) {
      try {
        const { numberOfFrames: frames, numberOfChannels: channels, sampleRate, timestamp } = sample;
        const scale = sampleRate / SAMPLE_RATE;
        const first = Math.max(0, Math.ceil((timestamp - start) * SAMPLE_RATE));
        const last = Math.min(samples.length, Math.floor((timestamp - start + frames / sampleRate) * SAMPLE_RATE));
        if (last <= first) continue;
        const plane = new Float32Array(frames);
        for (let channel = 0; channel < channels; channel++) {
          sample.copyTo(plane, { planeIndex: channel, format: "f32-planar" });
          for (let i = first; i < last; i++) {
            const frame = Math.max(0, Math.floor((start + i / SAMPLE_RATE - timestamp) * sampleRate));
            const end = Math.min(frames, frame + Math.max(1, Math.round(scale)));
            let sum = 0;
            for (let index = frame; index < end; index++) sum += plane[index];
            if (end > frame) samples[i] += sum / ((end - frame) * channels);
          }
        }
        copied += last - first;
      } finally {
        sample.close();
      }
    }
    if (!copied) throw new Error("当前进度附近没有可解码的本地音频");
    return { start, samples };
  } finally {
    input.dispose();
  }
}

self.onmessage = async ({ data: { file, from, to } }) => {
  try {
    const result = await decodeWindow(file, from, to);
    self.postMessage({ result }, [result.samples.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message || "本地音轨解码失败" });
  }
};
