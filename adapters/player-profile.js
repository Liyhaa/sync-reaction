(() => {
  const controls = "button, a, input, select, textarea, label, [role=button], [role=slider], [contenteditable]";
  const profiles = {
    local: {
      root: () => document.body,
      dragSurface: ".local-player video"
    },
    "bili-live": {
      root: () => document.body,
      dragSurface: "video, .web-player-video-wrap",
      controls: ".web-player-controller-wrap"
    },
    youtube: {
      root: () => document.querySelector("#movie_player:not(.ad-showing)"),
      dragSurface: "#movie_player .html5-video-container",
      controls: ".ytp-chrome-bottom, .ytp-chrome-top, .ytp-popup",
      title: () => document.querySelector(".ytp-title-link")?.textContent?.trim(),
      onUnavailable(report) {
        document.addEventListener("DOMContentLoaded", () => {
          let unavailable = false;
          const check = () => {
            const errors = document.querySelectorAll(".ytp-error-content-wrap, ytd-player-error-message-renderer, ytm-player-error-message-renderer, .ytp-offline-slate, .ytp-error");
            const visible = [...errors].some(error => error.getClientRects().length && getComputedStyle(error).visibility !== "hidden");
            if (visible && !unavailable) report();
            unavailable = visible;
          };
          const player = document.querySelector("#movie_player");
          if (player?.parentElement) new MutationObserver(check).observe(player.parentElement,
            { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden"] });
          check();
        }, { once: true });
      }
    },
    bili: {
      root: () => document.querySelector("#bilibili-player"),
      dragSurface: "#bilibili-player .bpx-player-video-area",
      controls: ".bpx-player-control-wrap, .bpx-player-contextmenu",
      setPlayerView(root, enabled) {
        const toggle = root?.querySelector(".bpx-player-ctrl-web");
        if (!toggle || root.classList.contains("mode-fullscreen")) return false;
        if (root.classList.contains("mode-webscreen") !== enabled) toggle.click();
        return true;
      }
    }
  };

  const kind = location.protocol === "chrome-extension:" ? "local" : location.hostname === "www.youtube.com" ? "youtube" :
    location.pathname === "/blackboard/live/live-activity-player.html" ? "bili-live" : "bili";
  const profile = profiles[kind];
  globalThis.tongmuPlayerProfile = Object.freeze({
    ...profile, kind, controls: [profile.controls, controls].filter(Boolean).join(", ")
  });
})();
