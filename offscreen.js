const activeUrls = new Set();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "offscreen") return false;

  if (message.type === "opfs-to-blob-url") {
    (async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const fileHandle = await root.getFileHandle(message.fileName);
        const file = await fileHandle.getFile();
        const typedBlob = message.mimeType
          ? new Blob([file], { type: message.mimeType })
          : file;
        const blobUrl = URL.createObjectURL(typedBlob);
        activeUrls.add(blobUrl);
        sendResponse({ ok: true, blobUrl });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === "revoke-blob-url") {
    if (message.blobUrl && activeUrls.has(message.blobUrl)) {
      URL.revokeObjectURL(message.blobUrl);
      activeUrls.delete(message.blobUrl);
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
