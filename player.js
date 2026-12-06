(() => {
  const parentOrigin = chrome.runtime.getURL("").slice(0, -1);
  if (window === window.parent || location.ancestorOrigins[0] !== parentOrigin) return;

  const documentId = crypto.randomUUID();
  const { kind, root: playerRoot, title, setPlayerView, onUnavailable } = globalThis.tongmuPlayerProfile;
  const local = kind === "local";
  const youtube = kind === "youtube";
  const live = kind === "bili-live";
  const loadedParts = new WeakMap();
  const currentPart = () => Number(new URL(location.href).searchParams.get("p")) || 1;
  let reportedPart = currentPart();

  function currentVideo() {
    return [...(playerRoot()?.querySelectorAll("video") || [])]
      .filter(video => (live || Number.isFinite(video.duration)) && video.duration > 0)
      .sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0];
  }

  let watchedVideo;
  let revision = 0;
  let seekCount = 0;
  let followTask;
  let trimTask;
  let audioCapture;
  let captureRetryAt = 0;
  let forceMute = false;
  let viewing;
  let viewObserver;
  let cropPicture;
  let localUrl;
  let recentAudio = [];
  let historyEnd;
  const advanceRevision = event => {
    revision++;
    if (event?.type === "seeking") seekCount++;
  };
  const revisionEvents = ["seeking", "pause", "play", "ratechange", "emptied"];

  function applyView() {
    return setPlayerView(playerRoot(), viewing);
  }

  function configureView(enabled) {
    if (!setPlayerView) return;
    viewing = enabled;
    viewObserver?.disconnect();
    if (applyView()) return;
    viewObserver = new MutationObserver(() => {
      if (applyView()) viewObserver.disconnect();
    });
    viewObserver.observe(document, { childList: true, subtree: true });
  }

  function publishPage() {
    if (local || youtube || live) return;
    const part = currentPart();
    if (reportedPart !== part) {
      const video = currentVideo();
      const metadata = video && loadedParts.get(video);
      // The native playlist can publish its new URL just after loadedmetadata.
      if (metadata && metadata.source === video.currentSrc && performance.now() - metadata.at < 250) {
        metadata.part = part;
      }
      reportedPart = part;
    }
    window.parent.postMessage({ channel: "tongmu-player-page", href: location.href }, parentOrigin);
    publishVideoSize();
  }
  navigation.addEventListener("currententrychange", publishPage);
  document.addEventListener("DOMContentLoaded", publishPage, { once: true });

  function publishVideoSize(video = currentVideo()) {
    if (!video?.videoWidth || !video.videoHeight) return;
    const metadata = loadedParts.get(video);
    if (metadata && (metadata.part !== currentPart() || metadata.source !== video.currentSrc)) return;
    window.parent.postMessage({ channel: "tongmu-player-size", href: location.href,
      width: video.videoWidth, height: video.videoHeight,
      title: title?.(),
      pictureReady: video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA }, parentOrigin);
  }

  function reportUnavailable() {
    window.parent.postMessage({ channel: "tongmu-player-unavailable", href: location.href }, parentOrigin);
  }

  if (local || youtube || live) {
    document.addEventListener("error", ({ target }) => {
      if (target instanceof HTMLVideoElement && !target.videoWidth && playerRoot()?.contains(target)) reportUnavailable();
    }, true);
  }
  onUnavailable?.(reportUnavailable);

  for (const event of ["resize", "loadeddata", "playing"]) {
    document.addEventListener(event, ({ target }) => {
      if (target instanceof HTMLVideoElement && target === currentVideo()) publishVideoSize(target);
    }, true);
  }

  function setMute(muted, video) {
    forceMute = muted === true;
    if (audioCapture?.routed && audioCapture.video === video) {
      audioCapture.userMuted = forceMute;
      publishSpeakerVolume(audioCapture);
    } else if (video) video.muted = forceMute;
  }

  for (const event of ["loadedmetadata", "play", "volumechange"]) {
    document.addEventListener(event, ({ target }) => {
      if (!(target instanceof HTMLVideoElement) || !playerRoot()?.contains(target)) return;
      if (event === "loadedmetadata") {
        loadedParts.set(target, { part: currentPart(), source: target.currentSrc, at: performance.now() });
        if (target === currentVideo()) publishVideoSize(target);
      }
      if (audioCapture?.routed && audioCapture.video === target) {
        if (!target.muted) {
          if (!forceMute) audioCapture.userMuted = false;
          target.muted = true;
        }
        publishSpeakerVolume(audioCapture);
      }
      if (forceMute && !target.muted) target.muted = true;
      if (youtube && event === "play") startHistory(target);
    }, true);
  }

  for (const event of ["pause", "seeking", "waiting", "ended", "emptied"]) {
    document.addEventListener(event, ({ target }) => {
      const capture = audioCapture;
      if (!capture || capture.video !== target) return;
      capture.audioEpoch++;
      capture.node?.port.postMessage({ reset: capture.audioEpoch });
      if (!capture.speaker) return;
      window.parent.postMessage({ channel: "tongmu-speaker-gap", token: capture.token, mixId: capture.id,
        epoch: capture.audioEpoch, reason: event }, parentOrigin);
    }, true);
  }

  function watch(video) {
    if (watchedVideo === video) return;
    for (const event of revisionEvents) {
      watchedVideo?.removeEventListener(event, advanceRevision);
      video.addEventListener(event, advanceRevision);
    }
    watchedVideo = video;
    advanceRevision();
  }

  function seek(video, time, tolerance = 0.03) {
    if (Math.abs(video.currentTime - time) < tolerance && !video.seeking) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = error => {
        clearTimeout(timer);
        video.removeEventListener("seeked", onSeek);
        if (error) reject(error);
        else resolve();
      };
      const onSeek = () => done();
      const timer = setTimeout(() => done(new Error("播放器跳转超时")), 8000);
      video.addEventListener("seeked", onSeek);
      try {
        video.currentTime = time;
      } catch (error) {
        done(error);
      }
    });
  }

  function stateOf(video) {
    watch(video);
    const time = video.currentTime;
    const sampledAt = performance.timeOrigin + performance.now();
    let bufferAhead;
    if (live) {
      const ranges = video.buffered;
      for (let index = 0; index < ranges.length; index++) {
        const end = ranges.end(index);
        if (ranges.start(index) <= time && end >= time) bufferAhead = end - time;
      }
    }
    return {
      time,
      sampledAt,
      bufferAhead,
      clockReady: video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA,
      duration: video.duration,
      paused: video.paused || video.ended,
      ended: video.ended,
      seeking: video.seeking,
      seekCount,
      href: location.href,
      documentId,
      revision,
      rate: video.playbackRate
    };
  }

  function startHistory(video) {
    if (!audioCapture && video && video === currentVideo()) {
      try { captureAudio(video, "youtube-history", false, false); } catch { /* Playback remains available if PCM capture is unavailable. */ }
    }
  }

  function recordHistory(video, samples, startedAt) {
    if (Math.abs(video.playbackRate - 1) > 0.001) return;
    const measured = video.currentTime + (startedAt - performance.timeOrigin - performance.now()) / 1000;
    if (measured < -0.2) return;
    const start = Math.max(0, Math.abs(measured - historyEnd) < 0.18 ? historyEnd : measured);
    if (Math.abs(start - historyEnd) >= 0.18) recentAudio = [];
    recentAudio.push(samples);
    historyEnd = start + samples.length / 8000;
    if (recentAudio.length > 1410) recentAudio.shift();
  }

  function readHistory({ from, to }) {
    const first = historyEnd - recentAudio.reduce((length, chunk) => length + chunk.length, 0) / 8000;
    const start = Math.max(from, first);
    const end = Math.min(to, historyEnd);
    const length = Math.round((end - start) * 8000);
    if (!(length >= 32000)) throw new Error("请先让 YouTube 播放几秒，以积累可匹配的音频");
    const samples = new Float32Array(length);
    const offset = Math.round((start - first) * 8000);
    let read = 0;
    for (const chunk of recentAudio) {
      const left = Math.max(0, offset - read);
      const right = Math.min(chunk.length, offset + length - read);
      if (right > left) samples.set(chunk.subarray(left, right), read + left - offset);
      read += chunk.length;
      if (read >= offset + length) break;
    }
    return { start, samples };
  }

  function restoreCapturePitch(capture) {
    if (!capture.resampling) return;
    capture.video.preservesPitch = capture.originalPitch;
    capture.resampling = false;
  }

  function speakerVolume(capture) {
    const muted = capture.routed ? capture.userMuted || forceMute : capture.video.muted;
    return muted ? 0 : capture.video.volume;
  }

  function publishSpeakerVolume(capture) {
    window.parent.postMessage({ channel: "tongmu-speaker-volume", token: capture.token, mixId: capture.id,
      gain: speakerVolume(capture) }, parentOrigin);
  }

  function restoreNativeAudio(capture) {
    clearTimeout(capture.routeLease);
    clearTimeout(capture.routeStart);
    if (!capture.routed) return;
    capture.routed = false;
    capture.video.muted = forceMute || capture.userMuted;
  }

  function routeSpeaker(capture, enabled, audibleAt) {
    if (!enabled) {
      restoreNativeAudio(capture);
      return;
    }
    clearTimeout(capture.routeLease);
    capture.routeLease = setTimeout(() => restoreNativeAudio(capture), 1600);
    if (capture.routed) return;
    clearTimeout(capture.routeStart);
    capture.routeStart = setTimeout(() => {
      if (audioCapture !== capture || capture.context.state !== "running") return;
      capture.userMuted = capture.video.muted;
      capture.routed = true;
      capture.video.muted = true;
    }, Math.max(0, Math.min(180, (audibleAt || 0) - performance.timeOrigin - performance.now())));
  }

  function configurePhaseResampling(capture, nominalRate) {
    if (!capture.follower || Math.abs(nominalRate - 1) > 0.001) {
      restoreCapturePitch(capture);
      return;
    }
    if (!capture.resampling) capture.originalPitch = capture.video.preservesPitch;
    // Keep Chromium in resampling mode between fine rate changes around 1×.
    capture.video.preservesPitch = false;
    capture.resampling = true;
  }

  function closeAudioCapture() {
    if (!audioCapture) return;
    const { stream, context } = audioCapture;
    restoreNativeAudio(audioCapture);
    restoreCapturePitch(audioCapture);
    audioCapture = undefined;
    for (const track of stream.getTracks()) track.stop();
    context.close().catch(() => {});
  }

  function captureAudio(video, token, follower, speaker) {
    if (audioCapture?.token === token && audioCapture.video === video && audioCapture.src === video.currentSrc &&
        audioCapture.href === location.href && audioCapture.follower === follower && audioCapture.speaker === speaker) {
      const { context } = audioCapture;
      if (context.state !== "running") restoreNativeAudio(audioCapture);
      if (!video.paused && context.state === "suspended") context.resume().catch(() => {});
      return;
    }
    closeAudioCapture();
    if (video.paused || video.seeking || performance.now() < captureRetryAt) return;
    const stream = video.captureStream();
    for (const track of stream.getVideoTracks()) track.stop();
    const audio = stream.getAudioTracks()[0];
    if (!audio) return;
    let context;
    try {
      context = new AudioContext({ sampleRate: speaker ? 48000 : 8000 });
    } catch (error) {
      audio.stop();
      throw error;
    }
    const capture = { token, stream, context, video, follower, speaker, id: speaker && crypto.randomUUID(),
      src: video.currentSrc, href: location.href, audioEpoch: 0 };
    audioCapture = capture;
    audio.addEventListener("ended", () => { if (audioCapture === capture) closeAudioCapture(); }, { once: true });
    context.resume().catch(() => {});
    context.audioWorklet.addModule(chrome.runtime.getURL("audio/playback-audio-worklet.js")).then(() => {
      if (audioCapture !== capture) return;
      const node = new AudioWorkletNode(context, "tongmu-playback-audio", {
        channelCount: 2, channelCountMode: "explicit", outputChannelCount: [1],
        processorOptions: { speaker, epoch: capture.audioEpoch }
      });
      capture.node = node;
      configurePhaseResampling(capture, video.playbackRate);
      node.connect(context.destination);
      node.onprocessorerror = () => {
        if (audioCapture === capture) closeAudioCapture();
      };
      node.port.onmessage = ({ data }) => {
        if (audioCapture !== capture || data.epoch !== capture.audioEpoch || video.paused || video.seeking || document.hidden ||
            location.href !== capture.href || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
        const { contextTime, performanceTime } = context.getOutputTimestamp();
        if (!performanceTime) return;
        if (data.speaker) {
          const startAt = performance.timeOrigin + performanceTime + 1000 * (data.frame / 48000 - contextTime);
          window.parent.postMessage({ channel: "tongmu-speaker-pcm", token, documentId, mixId: capture.id,
            href: capture.href, epoch: capture.audioEpoch, frame: data.frame, startAt, rate: video.playbackRate,
            gain: speakerVolume(capture), samples: data.speaker }, parentOrigin, [data.speaker.buffer]);
          return;
        }
        if (trimTask?.rateOnly) return;
        const startAt = performance.timeOrigin + performanceTime + 1000 * (data.frame / 8000 - data.delay - contextTime);
        if (youtube) {
          if (video !== currentVideo()) return;
          recordHistory(video, data.samples, startAt);
        }
        if (token === "youtube-history") return;
        window.parent.postMessage({ channel: "tongmu-playback-audio", token, documentId, seekCount,
          href: capture.href, frame: data.frame, startAt, samples: data.samples }, parentOrigin, [data.samples.buffer]);
      };
      context.createMediaStreamSource(new MediaStream([audio])).connect(node);
    }).catch(() => {
      if (audioCapture === capture) {
        captureRetryAt = performance.now() + 5000;
        closeAudioCapture();
      }
    });
  }

  async function getState(data) {
    const deadline = performance.now() + (data.part ? 1200 : 0);
    do {
      const video = currentVideo();
      const metadata = video && loadedParts.get(video);
      if (video && (!data.part || (currentPart() === data.part && metadata?.part === data.part &&
          metadata.source === video.currentSrc && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking))) {
        if (data.captureToken) {
          try { captureAudio(video, data.captureToken, data.audioFollower === true, !youtube && data.speaker === true); } catch { /* Playback itself can continue without a capture. */ }
        } else if (youtube) startHistory(video);
        return stateOf(video);
      }
      if (performance.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 80));
    } while (true);
    throw new Error(data.part ? "新分 P 的播放器尚未就绪" : "播放器未就绪，请先在画面中点击播放");
  }

  async function setTransport(video, paused) {
    if (!paused) {
      if (video.paused || video.ended) await video.play();
      return;
    }
    if (video.paused) return;
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        video.removeEventListener("pause", done);
        resolve();
      };
      const timer = setTimeout(done, 500);
      video.addEventListener("pause", done);
      video.pause();
    });
  }

  function trimPlayback(video, data) {
    const rate = video.playbackRate;
    const age = performance.timeOrigin + performance.now() - data.sampledAt;
    const error = data.desiredTime + age / 1000 * rate - video.currentTime;
    if (data.revision !== revision || rate !== data.rate || video.paused || video.seeking ||
        video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || !(age >= 0 && age < 200) ||
        !Number.isFinite(error) || Math.abs(error) < 0.012 || Math.abs(error) > 0.24) return;

    const direction = Math.sign(error);
    let nearTarget = 0;
    return temporarilyChangeRate(video, data.followToken, direction, 2150, () => {
      const elapsed = (performance.timeOrigin + performance.now() - data.sampledAt) / 1000;
      const remaining = data.desiredTime + elapsed * rate - video.currentTime;
      nearTarget = direction * remaining <= 0.004 ? nearTarget + 1 : 0;
      return nearTarget >= 2;
    });
  }

  function temporarilyChangeRate(video, token, direction, duration, reachedTarget, rateStep = 0.06, rampMs = 0) {
    const rate = video.playbackRate;
    const adjusted = Math.max(0.25, Math.min(4, rate * (1 + direction * rateStep)));
    if (adjusted === rate) return;

    return new Promise(resolve => {
      let appliedRate = rate;
      const startedAt = performance.now();
      const interrupts = ["pause", "seeking", "waiting", "emptied", "ended"];
      const finish = () => {
        clearTimeout(timer);
        clearInterval(samples);
        for (const event of interrupts) video.removeEventListener(event, finish);
        video.removeEventListener("ratechange", checkRate);
        if (video.playbackRate === appliedRate) video.playbackRate = rate;
        if (trimTask?.finish === finish) trimTask = undefined;
        resolve({});
      };
      const checkRate = () => {
        if (video.playbackRate !== appliedRate) finish();
      };
      const applyRate = value => {
        appliedRate = value;
        if (video.playbackRate !== value) video.playbackRate = value;
      };
      if (!rampMs) applyRate(adjusted);
      for (const event of interrupts) video.addEventListener(event, finish);
      video.addEventListener("ratechange", checkRate);
      const samples = (reachedTarget || rampMs) && setInterval(() => {
        if (video.playbackRate !== appliedRate || reachedTarget?.()) {
          finish();
          return;
        }
        if (rampMs) {
          const elapsed = performance.now() - startedAt;
          const amount = Math.max(0, Math.min(1, elapsed / rampMs, (duration - elapsed) / rampMs));
          applyRate(rate + (adjusted - rate) * amount);
        }
      }, rampMs ? 60 : 40);
      const timer = setTimeout(finish, duration);
      if (token) trimTask = { token, finish };
    });
  }

  async function adjustAudioPhase(video, data) {
    const { shift, rate, jump, adjustmentMs, rateStep, followToken, rampMs = 0 } = data;
    if (data.revision !== revision || rate !== video.playbackRate || video.paused || video.seeking ||
        video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || !Number.isFinite(shift)) return;
    if (jump) {
      const offset = shift * rate;
      const time = video.currentTime + offset;
      if (Math.abs(offset) <= 5 && time >= 0 && time < video.duration - 0.03) await seek(video, time, 0.008);
    } else if (Number.isFinite(rateStep) && rateStep > 0 && rateStep <= 0.06 &&
        Number.isFinite(rampMs) && rampMs >= 0 && rampMs <= 240 && rampMs * 2 <= adjustmentMs &&
        Number.isFinite(adjustmentMs) && adjustmentMs >= 450 && adjustmentMs <= (rampMs ? 4200 : 1900)) {
      await temporarilyChangeRate(video, followToken, Math.sign(shift), adjustmentMs, undefined, rateStep, rampMs);
    }
  }

  async function readCropPicture({ rect, previous }) {
    const video = currentVideo();
    if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.seeking) return {};
    const href = location.href;
    const { videoWidth: width, videoHeight: height, currentTime: time, currentSrc: src, paused } = video;
    if (!width || !height) return {};
    if (!(Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite))) return {};
    const [left, top, right, bottom] = rect;
    const x = Math.min(width - 1, Math.max(0, Math.floor(left * width)));
    const y = Math.min(height - 1, Math.max(0, Math.floor(top * height)));
    const w = Math.max(1, Math.min(width, Math.ceil(right * width)) - x);
    const h = Math.max(1, Math.min(height, Math.ceil(bottom * height)) - y);
    const area = [x / width, y / height, w / width, h / height];
    const key = area.join(",");
    if (previous && previous === cropPicture?.id && cropPicture.video === video &&
        cropPicture.src === src && cropPicture.time === time && cropPicture.key === key) return { paused, unchanged: true };
    const scale = Math.min(1, 1280 / Math.max(w, h));
    const bitmap = await createImageBitmap(video, x, y, w, h, {
      resizeWidth: Math.max(1, Math.round(w * scale)),
      resizeHeight: Math.max(1, Math.round(h * scale)),
      resizeQuality: "medium"
    });
    const id = crypto.randomUUID();
    cropPicture = { id, video, src, time, key };
    return { bitmap, id, href, width, height, area, paused };
  }

  async function command(data) {
    if (local && data.command === "load-file" && data.file instanceof File) {
      closeAudioCapture();
      if (localUrl) URL.revokeObjectURL(localUrl);
      localUrl = URL.createObjectURL(data.file);
      playerRoot().querySelector("video").src = localUrl;
      return {};
    }
    if (youtube && data.command === "audio-history" && Number.isFinite(data.from) && Number.isFinite(data.to) &&
        data.to > data.from && data.to - data.from <= 360) return readHistory(data);
    if (data.command === "crop-picture") return readCropPicture(data);
    if (data.command === "state") return getState(data);
    if (data.command === "cancel-follow") {
      if (followTask?.token === data.followToken) followTask.cancelled = true;
      if (trimTask?.token === data.followToken) trimTask.finish();
      if (audioCapture?.token === data.followToken) {
        closeAudioCapture();
        if (youtube) startHistory(currentVideo());
      }
      return {};
    }
    const video = currentVideo();
    if (data.command === "configure" || data.command === "view" || data.command === "mute") {
      if (data.command === "configure" || data.command === "view") {
        document.documentElement.setAttribute("data-tongmu-embedded", "");
        if (live) document.documentElement.setAttribute("data-tongmu-live", "");
        configureView(data.playerView === true);
        publishVideoSize(video);
      }
      if (data.command === "mute" || data.muted === true) {
        setMute(data.muted, video || playerRoot()?.querySelector("video"));
      }
      if (youtube) startHistory(video);
      return {};
    }
    if (!video) throw new Error("播放器未就绪，请先在画面中点击播放");
    watch(video);
    const href = location.href;
    if (data.documentId !== undefined && (data.documentId !== documentId || data.href !== href)) {
      throw new Error("视频或分 P 已切换，请重新同步");
    }
    if (live && (data.command === "seek" || data.command === "follow" && data.time !== undefined ||
        data.command === "audio-adjust" && data.jump)) throw new Error("直播同步仅调整倍速");
    switch (data.command) {
      case "follow": {
        if (data.revision !== revision) throw new Error("播放器状态已改变，等待下一轮校正");
        const task = { token: data.followToken };
        followTask = task;
        try {
          if (data.paused) await setTransport(video, true);
          if (task.cancelled) return {};
          if (data.time !== undefined) {
            if (!Number.isFinite(data.time) || data.time < 0 || data.time >= video.duration ||
                (!data.manual && Math.abs(data.time - video.currentTime) > 5)) {
              throw new Error("同步位置超出视频边界或自动跳转范围");
            }
            await seek(video, data.time, 0.008);
          }
          if (task.cancelled || video !== currentVideo() || href !== location.href) return {};
          if (Number.isFinite(data.rate) && data.rate >= 0.25 && data.rate <= 4) {
            if (audioCapture?.video === video) configurePhaseResampling(audioCapture, data.rate);
            video.playbackRate = data.rate;
          }
          if (!data.paused) await setTransport(video, false);
        } finally {
          if (followTask === task) followTask = undefined;
        }
        break;
      }
      case "transport":
        if (data.revision !== revision) throw new Error("播放状态已改变，请重新同步");
        await setTransport(video, data.paused);
        return stateOf(video);
      case "play":
        await video.play();
        if (data.captureClock) return stateOf(video);
        break;
      case "pause":
        if (data.revision !== undefined && (data.revision !== revision || video.seeking)) {
          throw new Error("播放状态已改变，请重新同步");
        }
        video.pause();
        return { time: video.currentTime };
      case "seek":
        if (![5, 180].includes(data.radius) || !Number.isFinite(data.time) || data.time < 0 || data.time >= video.duration ||
            Math.abs(data.time - video.currentTime) > data.radius) {
          throw new Error("目标超出本次搜索范围或视频边界");
        }
        await seek(video, data.time, 0.006);
        if (Math.abs(video.currentTime - data.time) > 0.06) throw new Error("播放器未跳到匹配位置");
        break;
      case "trim":
        await trimPlayback(video, data);
        break;
      case "audio-adjust":
        await adjustAudioPhase(video, data);
        break;
      case "rate-only": {
        const { shift, adjustmentMs, followToken } = data;
        if (trimTask || data.revision !== revision || data.rate !== video.playbackRate || video.paused || video.seeking ||
            video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || !Number.isFinite(shift) || !shift ||
            !(adjustmentMs >= 650 && adjustmentMs <= 7000) || typeof followToken !== "string") return { applied: false };
        if (live && shift > 0 && (stateOf(video).bufferAhead ?? 0) < 0.65) return { applied: false };
        const correction = temporarilyChangeRate(video, followToken, Math.sign(shift), adjustmentMs, undefined, 0.02, 180);
        if (trimTask) trimTask.rateOnly = true;
        await correction;
        return { applied: Boolean(correction) };
      }
      case "speaker-route":
        if (audioCapture?.video === video && audioCapture.token === data.followToken && audioCapture.id === data.mixId) {
          routeSpeaker(audioCapture, data.enabled, data.audibleAt);
          return { routed: data.enabled };
        }
        break;
      case "rate":
        if (Number.isFinite(data.rate) && data.rate >= 0.25 && data.rate <= 4) {
          video.playbackRate = data.rate;
        }
        break;
      default:
        throw new Error("未知操作");
    }
    return {};
  }

  window.addEventListener("message", async event => {
    const data = event.data;
    if (event.origin !== parentOrigin || event.source !== window.parent ||
        data?.channel !== "tongmu-player" || typeof data.id !== "string") return;
    const response = { channel: "tongmu-player-response", id: data.id };
    try {
      response.result = await command(data);
    } catch (error) {
      response.error = error.name === "NotAllowedError" ? "请先在该播放器中手动点击播放" : error.message;
    }
    const transfer = response.result?.bitmap || response.result?.samples?.buffer;
    window.parent.postMessage(response, parentOrigin, transfer ? [transfer] : []);
  });
})();
