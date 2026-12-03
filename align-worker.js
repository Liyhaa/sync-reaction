import { align, alignChangingOffset, fingerprint } from "./align.js";

self.onmessage = ({ data }) => {
  try {
    const reference = { ...data.reference, fingerprint: fingerprint(data.reference.samples, true) };
    const results = data.targets.map(target => {
      const audio = { ...target, fingerprint: fingerprint(target.samples, true) };
      return { id: target.id, match: align(reference, audio, data.radius) || alignChangingOffset(reference, audio, data.radius) };
    });
    self.postMessage({ results });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
