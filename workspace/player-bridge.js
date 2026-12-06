function responseTimeout(command, args, channel) {
  if (command === "crop-picture") return 1100;
  if (args.monitor) return 600;
  if (channel === "tongmu-danmaku") return 8500;
  if (command === "seek" || command === "follow" || (command === "audio-adjust" && args.jump)) return 9400;
  if (command === "play" || command === "transport") return 7000;
  if (command === "audio-adjust" || command === "rate-only") return Math.max(2600, args.adjustmentMs + 750);
  return 2600;
}

export function createPlayerBridge() {
  const pending = new Map();

  function send(card, command, args = {}, channel = "tongmu-player") {
    return new Promise((resolve, reject) => {
      const frame = card.frame.contentWindow;
      if (!frame) return reject(new Error("播放器已移除"));

      const id = crypto.randomUUID();
      const origin = card.playerOrigin;
      const finish = (error, result) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error("播放器未响应，请先在画面中点击播放")), responseTimeout(command, args, channel));
      pending.set(id, { card, frame, origin, finish });
      try {
        frame.postMessage({ ...args, channel, id, command }, origin);
      } catch (error) {
        finish(error);
      }
    });
  }

  function receive(event) {
    const { data } = event;
    const request = pending.get(data.id);
    if (request && request.frame === event.source && request.origin === event.origin) {
      request.finish(data.error ? new Error(data.error) : null, data.result);
    } else if (data.result?.bitmap instanceof ImageBitmap) {
      data.result.bitmap.close();
    }
  }

  function detach(card) {
    for (const request of pending.values()) {
      if (request.card === card) request.finish(new Error("播放器已移除"));
    }
  }

  return { send, receive, detach };
}
