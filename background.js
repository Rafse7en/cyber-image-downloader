import { getFolderHandle } from "./shared/db.js";
import {
  buildSiteSubfolder,
  isLikelyImageResponse,
  parseDataUrl,
  resolveFinalFilename,
  sanitizeRelativeFolder,
  sanitizeSegment,
} from "./shared/utils.js";
import { buildZipParts } from "./shared/zip.js";

const JOB_STORAGE_KEY = "lastJob";
const MAX_SKIPPED_LOG = 50;
const DOWNLOAD_CONCURRENCY = 4;
const MAX_DATA_URL_BYTES = 1_000_000;
const NON_IMAGE_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "application/json",
  "text/plain",
  "application/javascript",
  "text/javascript",
  "text/css",
]);

let currentAbortController = null;
let currentJob = null;
let opfsSeq = 0;

// downloadId -> { kind: "image"|"zip", folder, baseName, usedNames, rejectedNonImage, blobUrl, opfsFileName, resolve }
const pendingDownloads = new Map();

function setBadge(text, color = "#2563eb") {
  chrome.action.setBadgeText({ text: String(text || "") });
  if (text) {
    chrome.action.setBadgeBackgroundColor({ color });
  }
}

async function persistAndBroadcast(job) {
  currentJob = job;
  const snapshot = {
    ...job,
    skippedDetails: (job.skippedDetails || []).slice(0, MAX_SKIPPED_LOG),
  };
  try {
    await chrome.storage.local.set({ [JOB_STORAGE_KEY]: snapshot });
  } catch {
    // Non-fatal storage error.
  }
  try {
    await chrome.runtime.sendMessage({ type: "job-progress", job: snapshot });
  } catch {
    // No listeners open (popup/gallery closed) - expected.
  }
}

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Convert generated ZIP and large image blobs into downloadable object URLs.",
  });
}

async function writeOpfsFile(fileName, partsOrBytes) {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  try {
    if (Array.isArray(partsOrBytes)) {
      for (const part of partsOrBytes) {
        await writable.write(part);
      }
    } else {
      await writable.write(partsOrBytes);
    }
  } finally {
    await writable.close();
  }
}

async function deleteOpfsFile(fileName) {
  if (!fileName) return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(fileName);
  } catch {
    // Ignore if already removed.
  }
}

async function createBlobUrlFromOpfs(fileName, mimeType) {
  await ensureOffscreenDocument();
  const resp = await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "opfs-to-blob-url",
    fileName,
    mimeType,
  });
  if (!resp?.ok || !resp.blobUrl) {
    throw new Error(resp?.error || "Could not create blob URL in offscreen document");
  }
  return resp.blobUrl;
}

async function revokeOffscreenBlobUrl(blobUrl) {
  if (!blobUrl) return;
  try {
    await chrome.runtime.sendMessage({
      target: "offscreen",
      type: "revoke-blob-url",
      blobUrl,
    });
  } catch {
    // Ignore if offscreen closed.
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

/**
 * Self-contained helper injected into the page tab to fetch blob: URLs or Referer-protected images.
 */
async function inTabFetchImage(targetUrl) {
  try {
    const res = await fetch(targetUrl, { credentials: "include" });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const blob = await res.blob();
    if (blob.size > 35 * 1024 * 1024) {
      return { ok: false, error: "Image exceeds 35 MB in-page transfer limit" };
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
      reader.readAsDataURL(blob);
    });
    return { ok: true, mime: blob.type || "", dataUrl };
  } catch (fetchErr) {
    // Fallback for revoked blob: URLs that are still rendered inside an <img> tag.
    if (targetUrl.startsWith("blob:")) {
      const img = [...document.images].find(
        (el) => (el.currentSrc === targetUrl || el.src === targetUrl) && el.complete && el.naturalWidth > 0
      );
      if (img) {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          return { ok: true, mime: "image/png", dataUrl: canvas.toDataURL("image/png") };
        } catch (canvasErr) {
          return { ok: false, error: `Canvas fallback failed: ${canvasErr.message}` };
        }
      }
    }
    return { ok: false, error: fetchErr?.message || String(fetchErr) };
  }
}

async function fetchViaTab(tabId, url) {
  if (!tabId) throw new Error("No source tab available for fallback fetch");
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: inTabFetchImage,
    args: [url],
  });
  const payload = results?.[0]?.result;
  if (!payload?.ok || !payload.dataUrl) {
    throw new Error(payload?.error || "In-page fetch failed");
  }
  const parsed = parseDataUrl(payload.dataUrl);
  const mime = payload.mime || parsed.mime;
  const check = isLikelyImageResponse(mime, parsed.bytes, url);
  if (!check.ok) throw new Error(check.reason);
  return { bytes: parsed.bytes, mime: check.mime || mime };
}

async function fetchImageBytes(url, tabId, signal) {
  if (signal?.aborted) {
    const err = new Error("Canceled");
    err.name = "AbortError";
    throw err;
  }

  if (url.startsWith("data:")) {
    const parsed = parseDataUrl(url);
    const check = isLikelyImageResponse(parsed.mime, parsed.bytes, url);
    if (!check.ok) throw new Error(check.reason);
    return { bytes: parsed.bytes, mime: check.mime || parsed.mime };
  }

  if (url.startsWith("blob:")) {
    return fetchViaTab(tabId, url);
  }

  let primaryError = null;
  try {
    const res = await fetch(url, { signal, credentials: "include" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = await res.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const ct = res.headers.get("content-type") || "";
    const check = isLikelyImageResponse(ct, bytes, url);
    if (!check.ok) throw new Error(check.reason);
    return { bytes, mime: check.mime || ct };
  } catch (err) {
    if (err.name === "AbortError") throw err;
    primaryError = err;
  }

  if (tabId) {
    try {
      return await fetchViaTab(tabId, url);
    } catch {
      // Keep original error message if fallback also fails.
    }
  }
  throw primaryError || new Error("Fetch failed");
}

function startTrackedDownload({ url, fullPath, saveAs = false, meta }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    chrome.downloads.download(
      {
        url,
        filename: fullPath,
        conflictAction: "uniquify",
        saveAs,
      },
      (downloadId) => {
        if (chrome.runtime.lastError || typeof downloadId !== "number") {
          finish({
            ok: false,
            error: chrome.runtime.lastError?.message || "Failed to start download",
          });
          return;
        }
        pendingDownloads.set(downloadId, {
          ...meta,
          resolve: finish,
        });
      }
    );
  });
}

async function cleanupDownloadTemp(meta) {
  if (!meta) return;
  if (meta.blobUrl) {
    await revokeOffscreenBlobUrl(meta.blobUrl);
    meta.blobUrl = null;
  }
  if (meta.opfsFileName) {
    await deleteOpfsFile(meta.opfsFileName);
    meta.opfsFileName = null;
  }
}

async function downloadBytesViaDownloadsApi({ bytes, mime, fullPath, folder, fileName, saveAs = false, kind = "image" }) {
  if (bytes.length <= MAX_DATA_URL_BYTES) {
    const dataUrl = `data:${mime || "application/octet-stream"};base64,${bytesToBase64(bytes)}`;
    return startTrackedDownload({
      url: dataUrl,
      fullPath,
      saveAs,
      meta: { kind, folder, fixedName: fileName },
    });
  }

  const opfsFileName = `temp_dl_${Date.now()}_${++opfsSeq}`;
  await writeOpfsFile(opfsFileName, bytes);
  let blobUrl = null;
  try {
    blobUrl = await createBlobUrlFromOpfs(opfsFileName, mime || "application/octet-stream");
    const result = await startTrackedDownload({
      url: blobUrl,
      fullPath,
      saveAs,
      meta: { kind, folder, fixedName: fileName, blobUrl, opfsFileName },
    });
    return result;
  } catch (err) {
    await revokeOffscreenBlobUrl(blobUrl);
    await deleteOpfsFile(opfsFileName);
    return { ok: false, error: err?.message || String(err) };
  }
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) {
    suggest();
    return false;
  }

  const meta = pendingDownloads.get(item.id);
  if (!meta) {
    suggest();
    return false;
  }

  if (meta.kind === "zip") {
    suggest({
      filename: meta.fixedPath || item.filename,
      conflictAction: "uniquify",
    });
    return false;
  }

  const mimeBase = (item.mime || "").split(";")[0].trim().toLowerCase();
  if (meta.kind === "image" && NON_IMAGE_MIMES.has(mimeBase)) {
    meta.rejectedNonImage = mimeBase;
    chrome.downloads.cancel(item.id);
    suggest();
    return false;
  }

  if (meta.fixedName && meta.folder) {
    suggest({
      filename: `${meta.folder}/${meta.fixedName}`,
      conflictAction: "uniquify",
    });
    return false;
  }

  const resolvedName = resolveFinalFilename({
    url: item.url,
    serverFilename: item.filename,
    mime: item.mime,
    index: meta.index || 0,
    usedNames: meta.usedNames,
  });

  const targetPath = meta.folder ? `${meta.folder}/${resolvedName}` : resolvedName;
  suggest({
    filename: targetPath,
    conflictAction: "uniquify",
  });
  return false;
});

chrome.downloads.onChanged.addListener((delta) => {
  const meta = pendingDownloads.get(delta.id);
  if (!meta) return;

  if (delta.state?.current === "complete") {
    pendingDownloads.delete(delta.id);
    cleanupDownloadTemp(meta);
    meta.resolve({ ok: true });
  } else if (delta.state?.current === "interrupted") {
    pendingDownloads.delete(delta.id);
    cleanupDownloadTemp(meta);
    if (meta.rejectedNonImage) {
      meta.resolve({
        ok: false,
        needsFallback: true,
        error: `Server returned ${meta.rejectedNonImage} instead of an image`,
      });
    } else {
      meta.resolve({
        ok: false,
        error: delta.error?.current || "INTERRUPTED",
      });
    }
  }
});

async function runWithConcurrency(items, limit, worker, signal) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      if (signal.aborted) break;
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

async function runDownloadsMode(job, items, settings, tabId, pageUrl, signal) {
  const baseFolder = sanitizeRelativeFolder(settings.subfolder);
  const targetFolder = settings.groupBySite ? buildSiteSubfolder(baseFolder, pageUrl) : baseFolder;
  const usedNames = new Set();
  let consecutiveCancels = 0;

  job.destinationLabel = `Downloads/${targetFolder}`;
  await persistAndBroadcast(job);

  await runWithConcurrency(
    items,
    DOWNLOAD_CONCURRENCY,
    async (item, index) => {
      if (signal.aborted) return;
      const url = item.url;
      let outcome = { ok: false, error: "Unknown error" };

      try {
        if (url.startsWith("data:") || url.startsWith("blob:")) {
          const { bytes, mime } = await fetchImageBytes(url, tabId, signal);
          const fileName = resolveFinalFilename({ url, mime, index, usedNames });
          outcome = await downloadBytesViaDownloadsApi({
            bytes,
            mime,
            fullPath: `${targetFolder}/${fileName}`,
            folder: targetFolder,
            fileName,
            saveAs: false,
            kind: "image",
          });
        } else {
          const initialName = resolveFinalFilename({ url, index });
          outcome = await startTrackedDownload({
            url,
            fullPath: `${targetFolder}/${initialName}`,
            saveAs: false,
            meta: { kind: "image", folder: targetFolder, index, usedNames },
          });

          // Automatic fallback if blocked (Referer/hotlink/403/HTML page/network error)
          if (
            !outcome.ok &&
            !signal.aborted &&
            (outcome.needsFallback ||
              /SERVER_FORBIDDEN|SERVER_UNAUTHORIZED|SERVER_FAILED|NETWORK_FAILED/i.test(outcome.error || ""))
          ) {
            try {
              const { bytes, mime } = await fetchImageBytes(url, tabId, signal);
              const fallbackName = resolveFinalFilename({ url, mime, index, usedNames });
              outcome = await downloadBytesViaDownloadsApi({
                bytes,
                mime,
                fullPath: `${targetFolder}/${fallbackName}`,
                folder: targetFolder,
                fileName: fallbackName,
                saveAs: false,
                kind: "image",
              });
            } catch {
              // Keep initial outcome error.
            }
          }
        }
      } catch (err) {
        if (err.name === "AbortError") return;
        outcome = { ok: false, error: err?.message || String(err) };
      }

      if (outcome.ok) {
        job.saved++;
        consecutiveCancels = 0;
      } else {
        job.failed++;
        if (outcome.error === "USER_CANCELED") {
          consecutiveCancels++;
          if (consecutiveCancels >= 2) {
            job.hint = 'Tip: Turn off "Ask where to save each file before downloading" in brave://settings/downloads, or use Single ZIP mode.';
            currentAbortController?.abort();
          }
        } else {
          consecutiveCancels = 0;
        }
        if (job.skippedDetails.length < MAX_SKIPPED_LOG) {
          job.skippedDetails.push({ url, reason: outcome.error || "Skipped" });
        }
      }

      job.processed++;
      setBadge(`${job.processed}/${job.total}`, "#2563eb");
      await persistAndBroadcast(job);
    },
    signal
  );
}

async function runZipMode(job, items, settings, tabId, pageUrl, signal) {
  const usedNames = new Set();
  const zipEntries = [];
  const baseFolder = sanitizeRelativeFolder(settings.subfolder);
  let host = "page";
  try {
    host = new URL(pageUrl).hostname.replace(/^www\./i, "") || "page";
  } catch {
    host = "page";
  }
  const stamp = new Date().toISOString().slice(0, 10);
  const zipFileName = `${sanitizeSegment(host, "page")}_images_${stamp}.zip`;
  const zipPath = settings.zipSaveAs ? zipFileName : `${baseFolder}/${zipFileName}`;

  job.destinationLabel = settings.zipSaveAs ? zipFileName : `Downloads/${zipPath}`;
  job.phase = "Fetching images for ZIP…";
  await persistAndBroadcast(job);

  await runWithConcurrency(
    items,
    DOWNLOAD_CONCURRENCY,
    async (item, index) => {
      if (signal.aborted) return;
      try {
        const { bytes, mime } = await fetchImageBytes(item.url, tabId, signal);
        const name = resolveFinalFilename({ url: item.url, mime, index, usedNames });
        zipEntries.push({ name, data: bytes });
        job.saved++;
      } catch (err) {
        if (err.name === "AbortError") return;
        job.failed++;
        if (job.skippedDetails.length < MAX_SKIPPED_LOG) {
          job.skippedDetails.push({ url: item.url, reason: err?.message || "Skipped" });
        }
      }
      job.processed++;
      setBadge(`${job.processed}/${job.total}`, "#2563eb");
      await persistAndBroadcast(job);
    },
    signal
  );

  if (signal.aborted) return;
  if (!zipEntries.length) {
    throw new Error("No valid images could be fetched to create the ZIP archive.");
  }

  job.phase = `Packaging ${zipEntries.length} image(s) into ZIP…`;
  await persistAndBroadcast(job);

  const zipParts = buildZipParts(zipEntries);
  const opfsFileName = `export_${Date.now()}_${++opfsSeq}.zip`;
  await writeOpfsFile(opfsFileName, zipParts);

  let blobUrl = null;
  try {
    blobUrl = await createBlobUrlFromOpfs(opfsFileName, "application/zip");
    const result = await startTrackedDownload({
      url: blobUrl,
      fullPath: zipPath,
      saveAs: Boolean(settings.zipSaveAs),
      meta: { kind: "zip", fixedPath: zipPath, blobUrl, opfsFileName },
    });
    if (!result.ok) {
      throw new Error(result.error || "ZIP download was interrupted");
    }
  } catch (err) {
    await revokeOffscreenBlobUrl(blobUrl);
    await deleteOpfsFile(opfsFileName);
    throw err;
  }
}

async function runDirectoryMode(job, items, settings, tabId, pageUrl, signal) {
  const folderHandle = await getFolderHandle();
  if (!folderHandle) {
    const err = new Error("No disk folder selected yet.");
    err.code = "NO_FOLDER";
    throw err;
  }
  const permission = await folderHandle.queryPermission({ mode: "readwrite" });
  if (permission !== "granted") {
    const err = new Error("Folder permission needs re-approval. Open Gallery / Folder Setup to re-authorize.");
    err.code = "NEEDS_PERMISSION";
    throw err;
  }

  let targetDir = folderHandle;
  let label = folderHandle.name;
  if (settings.groupBySite) {
    let host = "page";
    try {
      host = new URL(pageUrl).hostname.replace(/^www\./i, "") || "page";
    } catch {
      host = "page";
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const subName = sanitizeSegment(`${host}_${stamp}`, "page");
    targetDir = await folderHandle.getDirectoryHandle(subName, { create: true });
    label = `${folderHandle.name}/${subName}`;
  }

  const usedNames = new Set();
  for await (const existingName of targetDir.keys()) {
    usedNames.add(existingName.toLowerCase());
  }

  job.destinationLabel = label;
  await persistAndBroadcast(job);

  await runWithConcurrency(
    items,
    DOWNLOAD_CONCURRENCY,
    async (item, index) => {
      if (signal.aborted) return;
      try {
        const { bytes, mime } = await fetchImageBytes(item.url, tabId, signal);
        const fileName = resolveFinalFilename({ url: item.url, mime, index, usedNames });
        const fileHandle = await targetDir.getFileHandle(fileName, { create: true });
        const writable = await fileHandle.createWritable();
        try {
          await writable.write(bytes);
        } finally {
          await writable.close();
        }
        job.saved++;
      } catch (err) {
        if (err.name === "AbortError") return;
        job.failed++;
        if (job.skippedDetails.length < MAX_SKIPPED_LOG) {
          job.skippedDetails.push({ url: item.url, reason: err?.message || "Skipped" });
        }
      }
      job.processed++;
      setBadge(`${job.processed}/${job.total}`, "#2563eb");
      await persistAndBroadcast(job);
    },
    signal
  );
}

async function startJob({ items, settings, tabId, pageUrl }) {
  if (currentJob?.state === "running") {
    return { ok: false, error: "A save job is already running. Wait or cancel it first." };
  }
  if (!Array.isArray(items) || !items.length) {
    return { ok: false, error: "No images selected to save." };
  }

  currentAbortController = new AbortController();
  const signal = currentAbortController.signal;

  const job = {
    id: `job_${Date.now()}`,
    state: "running",
    mode: settings.saveMode || "downloads",
    destinationLabel: "",
    phase: "",
    total: items.length,
    processed: 0,
    saved: 0,
    failed: 0,
    skippedDetails: [],
    error: "",
    errorCode: "",
    hint: "",
    startedAt: Date.now(),
    finishedAt: null,
  };

  setBadge(`0/${job.total}`, "#2563eb");
  await persistAndBroadcast(job);

  // Run asynchronously so the message response returns immediately.
  (async () => {
    try {
      if (job.mode === "zip") {
        await runZipMode(job, items, settings, tabId, pageUrl, signal);
      } else if (job.mode === "directory") {
        await runDirectoryMode(job, items, settings, tabId, pageUrl, signal);
      } else {
        await runDownloadsMode(job, items, settings, tabId, pageUrl, signal);
      }

      job.state = signal.aborted ? "canceled" : "done";
      job.phase = "";
      job.finishedAt = Date.now();
      if (job.state === "canceled") {
        setBadge("!", "#d97706");
      } else if (job.failed > 0 && job.saved === 0) {
        setBadge("!", "#dc2626");
      } else {
        setBadge("✓", "#16a34a");
      }
    } catch (err) {
      job.state = "error";
      job.phase = "";
      job.error = err?.message || String(err);
      job.errorCode = err?.code || "";
      job.finishedAt = Date.now();
      setBadge("!", "#dc2626");
    } finally {
      currentAbortController = null;
      await persistAndBroadcast(job);
    }
  })();

  return { ok: true, jobId: job.id };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === "offscreen") return false;

  if (message.type === "start-job") {
    startJob(message).then(sendResponse);
    return true;
  }

  if (message.type === "cancel-job") {
    if (currentAbortController) {
      currentAbortController.abort();
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false });
    }
    return false;
  }

  if (message.type === "get-job-status") {
    if (currentJob) {
      sendResponse({ ok: true, job: currentJob });
      return false;
    }
    chrome.storage.local.get([JOB_STORAGE_KEY]).then((data) => {
      sendResponse({ ok: true, job: data[JOB_STORAGE_KEY] || null });
    });
    return true;
  }

  if (message.type === "clear-badge") {
    if (currentJob?.state !== "running") {
      setBadge("");
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
