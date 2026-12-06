import { SharedAudioMixer } from "./shared-audio.js";

let group;
let mixer;

self.onmessage = ({ data }) => {
  if (data.type === "configure") {
    group = data.group;
    mixer = new SharedAudioMixer(data.lanes, message =>
      self.postMessage({ ...message, group }, [message.samples.buffer]));
  } else if (data.group === group && data.type === "gap") {
    mixer?.gap(data.lane);
  } else if (data.group === group && data.type === "pcm") {
    mixer?.push(data);
  }
};
