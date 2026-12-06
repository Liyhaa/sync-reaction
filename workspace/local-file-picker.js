export function createLocalFilePicker({ localFileInput, localFileButtons, onFiles, onError }) {
  let fileReopening;

  async function selectLocalFiles(reopening) {
    try {
      const previous = reopening?.fileHandle;
      if (previous) {
        try {
          if (await previous.requestPermission({ mode: "read" }) === "granted") {
            await onFiles([{ handle: previous, file: await previous.getFile() }], reopening);
            return;
          }
        } catch { /* Try choosing the file again if its saved handle is stale. */ }
        reopening.fileHandle = undefined;
      }
      if (typeof showOpenFilePicker === "function") {
        try {
          const handles = await showOpenFilePicker({ multiple: !reopening, types: [{ description: "视频文件",
            accept: { "video/*": [".mp4", ".m4v", ".webm", ".mov", ".mkv", ".ogv"] }
          }] });
          const files = await Promise.all(handles.map(async handle => ({ handle, file: await handle.getFile() })));
          await onFiles(files, reopening);
          return;
        } catch (error) {
          if (error.name === "AbortError") return;
          if (error.name !== "SecurityError" && error.name !== "NotAllowedError") throw error;
        }
      }
      fileReopening = reopening;
      localFileInput.multiple = !reopening;
      localFileInput.click();
    } catch (error) {
      onError(error);
    }
  }

  for (const button of localFileButtons) button.addEventListener("click", () => selectLocalFiles());
  localFileInput.addEventListener("cancel", () => { fileReopening = undefined; });
  localFileInput.addEventListener("change", () => {
    const reopening = fileReopening;
    fileReopening = undefined;
    const files = Array.from(localFileInput.files, file => ({ file }));
    localFileInput.value = "";
    if (files.length) onFiles(files, reopening).catch(onError);
  });

  return selectLocalFiles;
}
