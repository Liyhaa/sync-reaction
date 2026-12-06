function streamOf({ documentId, href, seekCount }) {
  return JSON.stringify([documentId, href, seekCount]);
}

export function createAudioMonitor(signal, token) {
  const worker = new Worker(new URL("./playback-audio-worker.js", import.meta.url), { type: "module" });
  let resolveMeasurement;
  let closed = false;

  function finish(result) {
    const resolve = resolveMeasurement;
    resolveMeasurement = undefined;
    resolve?.(result);
  }

  function close() {
    closed = true;
    worker.terminate();
    finish([]);
  }

  signal.addEventListener("abort", close, { once: true });
  worker.onmessage = ({ data }) => finish(data);
  worker.onerror = close;

  return {
    record(card, data) {
      if (closed || data.token !== token || !(data.samples instanceof Float32Array) || data.samples.length !== 1024 ||
          !Number.isSafeInteger(data.frame) || Math.abs(data.startAt - (performance.timeOrigin + performance.now())) > 2500 ||
          !Number.isFinite(data.startAt)) return;
      worker.postMessage({ id: card.id, stream: streamOf(data), frame: data.frame, startAt: data.startAt,
        samples: data.samples }, [data.samples.buffer]);
    },
    async measure(reference, baseline, entries, cards, live = false) {
      if (closed || resolveMeasurement) return new Map();
      const results = await new Promise(resolve => {
        resolveMeasurement = resolve;
        worker.postMessage({
          reference: { id: reference.id, stream: streamOf(baseline) },
          targets: entries.map(({ card, snapshot, wide }) => ({ id: card.id, stream: streamOf(snapshot), wide })),
          keep: cards.map(card => card.id),
          live,
          now: performance.timeOrigin + performance.now()
        });
      });
      const byId = new Map(results.map(result => [result.id, result]));
      return new Map(entries.map(({ card }) => [card, byId.get(card.id)]));
    }
  };
}
