import { clearFolderHandle, getFolderHandle, storeFolderHandle } from "./shared/db.js";
import { scanTabImages } from "./shared/scanner.js";
import { DEFAULT_SETTINGS, filterImages, resolveFinalFilename } from "./shared/utils.js";

const SETTINGS_KEY = "settings";
const params = new URLSearchParams(location.search);
const initialTabId = params.get("tabId") ? Number(params.get("tabId")) : null;
const initialAction = params.get("action") || "";
const supportsDirectoryPicker = typeof window.showDirectoryPicker === "function";

const el = {
  pageSub: document.getElementById("pageSub"),
  folderCard: document.getElementById("folderCard"),
  dirStatusBadge: document.getElementById("dirStatusBadge"),
  dirStatusText: document.getElementById("dirStatusText"),
  pickFolderBtn: document.getElementById("pickFolderBtn"),
  reauthFolderBtn: document.getElementById("reauthFolderBtn"),
  clearFolderBtn: document.getElementById("clearFolderBtn"),
  copyFlagBtn: document.getElementById("copyFlagBtn"),
  openDownloadsBtn: document.getElementById("openDownloadsBtn"),
  subfolderInput: document.getElementById("subfolderInput"),
  groupBySite: document.getElementById("groupBySite"),
  zipSaveAs: document.getElementById("zipSaveAs"),
  saveDownloadsBtn: document.getElementById("saveDownloadsBtn"),
  saveZipBtn: document.getElementById("saveZipBtn"),
  saveDirBtn: document.getElementById("saveDirBtn"),
  progressCard: document.getElementById("progressCard"),
  progressLine: document.getElementById("progressLine"),
  progressSub: document.getElementById("progressSub"),
  progressBar: document.getElementById("progressBar"),
  cancelBtn: document.getElementById("cancelBtn"),
  skippedList: document.getElementById("skippedList"),
  searchInput: document.getElementById("searchInput"),
  minSizeSelect: document.getElementById("minSizeSelect"),
  formatSelect: document.getElementById("formatSelect"),
  bestResOnly: document.getElementById("bestResOnly"),
  rescanBtn: document.getElementById("rescanBtn"),
  selectionSummary: document.getElementById("selectionSummary"),
  selectAllBtn: document.getElementById("selectAllBtn"),
  clearSelBtn: document.getElementById("clearSelBtn"),
  invertSelBtn: document.getElementById("invertSelBtn"),
  galleryGrid: document.getElementById("galleryGrid"),
  emptyState: document.getElementById("emptyState"),
};

let settings = { ...DEFAULT_SETTINGS };
let sourceTabId = initialTabId;
let sourcePageUrl = "";
let scannedItems = [];
let visibleItems = [];
const selectedUrls = new Set();
let dirPermission = "missing";
let jobRunning = false;

async function loadSettings() {
  const data = await chrome.storage.local.get([SETTINGS_KEY]);
  settings = { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) };
  el.subfolderInput.value = settings.subfolder || DEFAULT_SETTINGS.subfolder;
  el.groupBySite.checked = Boolean(settings.groupBySite);
  el.zipSaveAs.checked = Boolean(settings.zipSaveAs);
  el.minSizeSelect.value = String(settings.minSize || 0);
  el.formatSelect.value = settings.formatFilter || "all";
  el.bestResOnly.checked = Boolean(settings.bestResolutionOnly);
}

async function saveSettings(patch = {}) {
  settings = { ...settings, ...patch };
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

async function refreshFolderUI() {
  if (!supportsDirectoryPicker) {
    el.dirStatusBadge.textContent = "Direct disk folder disabled in Brave";
    el.dirStatusBadge.className = "badge warn";
    el.dirStatusText.textContent =
      "Downloads subfolder & Single ZIP work right now with no setup. To unlock direct disk folders via window.showDirectoryPicker, enable brave://flags/#file-system-access-api and relaunch Brave.";
    el.pickFolderBtn.style.display = "none";
    el.reauthFolderBtn.style.display = "none";
    el.clearFolderBtn.style.display = "none";
    el.copyFlagBtn.style.display = "inline-block";
    el.saveDirBtn.style.display = "none";
    dirPermission = "unsupported";
    updateActionButtons();
    return;
  }

  el.copyFlagBtn.style.display = "none";
  el.pickFolderBtn.style.display = "inline-block";
  el.saveDirBtn.style.display = "inline-block";

  try {
    const handle = await getFolderHandle();
    if (!handle) {
      dirPermission = "missing";
      el.dirStatusBadge.textContent = "No disk folder selected";
      el.dirStatusBadge.className = "badge";
      el.dirStatusText.textContent = "Click 'Pick Disk Folder' below to choose any folder on your computer for direct saving.";
      el.reauthFolderBtn.style.display = "none";
      el.clearFolderBtn.style.display = "none";
    } else {
      dirPermission = await handle.queryPermission({ mode: "readwrite" });
      el.clearFolderBtn.style.display = "inline-block";
      if (dirPermission === "granted") {
        el.dirStatusBadge.textContent = "Access granted";
        el.dirStatusBadge.className = "badge ok";
        el.dirStatusText.textContent = `Direct disk folder: ${handle.name}`;
        el.reauthFolderBtn.style.display = "none";
      } else {
        el.dirStatusBadge.textContent = "Permission needed";
        el.dirStatusBadge.className = "badge warn";
        el.dirStatusText.textContent = `Saved folder "${handle.name}" needs re-approval. Click 'Re-authorize Folder' to grant write access.`;
        el.reauthFolderBtn.style.display = "inline-block";
      }
    }
  } catch (err) {
    dirPermission = "missing";
    el.dirStatusBadge.textContent = "Folder unavailable";
    el.dirStatusBadge.className = "badge warn";
    el.dirStatusText.textContent = err?.message || "Choose a folder again.";
  }

  updateActionButtons();
}

function getSelectedItems() {
  return scannedItems.filter((item) => selectedUrls.has(item.url));
}

function updateActionButtons() {
  const count = getSelectedItems().length;
  el.selectionSummary.textContent = `${count} selected · ${visibleItems.length} visible · ${scannedItems.length} total`;
  el.saveDownloadsBtn.textContent = `Save ${count} (Downloads)`;
  el.saveZipBtn.textContent = `ZIP ${count}`;
  el.saveDirBtn.textContent = `Save ${count} (Disk Folder)`;

  const disabled = jobRunning || count === 0;
  el.saveDownloadsBtn.disabled = disabled;
  el.saveZipBtn.disabled = disabled;
  el.saveDirBtn.disabled = disabled || dirPermission !== "granted";
}

function renderGrid() {
  el.galleryGrid.innerHTML = "";
  visibleItems = filterImages(scannedItems, {
    minSize: Number(el.minSizeSelect.value) || 0,
    formatFilter: el.formatSelect.value,
    query: el.searchInput.value,
  });

  if (!visibleItems.length) {
    el.emptyState.style.display = "block";
    el.emptyState.textContent = sourceTabId
      ? "No images match your current filters."
      : "Open this Gallery from the extension popup on a webpage to inspect and select images.";
    updateActionButtons();
    return;
  }

  el.emptyState.style.display = "none";

  visibleItems.forEach((item, index) => {
    const card = document.createElement("div");
    card.className = "item-card" + (selectedUrls.has(item.url) ? " selected" : "");
    card.title = item.url;

    const thumbWrap = document.createElement("div");
    thumbWrap.className = "thumb-wrap";

    const img = document.createElement("img");
    img.loading = "lazy";
    img.decoding = "async";
    img.src = item.url;
    img.alt = item.alt || "";
    thumbWrap.appendChild(img);

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "item-check";
    checkbox.checked = selectedUrls.has(item.url);
    thumbWrap.appendChild(checkbox);

    const badges = document.createElement("div");
    badges.className = "item-badges";
    if (item.format) {
      const f = document.createElement("span");
      f.textContent = item.format;
      badges.appendChild(f);
    }
    const s = document.createElement("span");
    s.textContent = item.source;
    badges.appendChild(s);
    thumbWrap.appendChild(badges);

    const info = document.createElement("div");
    info.className = "item-info";

    const name = document.createElement("div");
    name.className = "item-name";
    name.textContent = item.alt || resolveFinalFilename({ url: item.url, index });
    info.appendChild(name);

    const meta = document.createElement("div");
    meta.className = "item-meta";
    meta.textContent =
      item.width > 0 && item.height > 0
        ? `${item.width} × ${item.height} px`
        : "Dimensions unknown";
    info.appendChild(meta);

    card.appendChild(thumbWrap);
    card.appendChild(info);

    const toggle = (forceValue) => {
      const next = typeof forceValue === "boolean" ? forceValue : !selectedUrls.has(item.url);
      if (next) selectedUrls.add(item.url);
      else selectedUrls.delete(item.url);
      checkbox.checked = next;
      card.classList.toggle("selected", next);
      updateActionButtons();
    };

    card.addEventListener("click", (e) => {
      if (e.target === checkbox) return;
      toggle();
    });
    checkbox.addEventListener("change", () => toggle(checkbox.checked));

    el.galleryGrid.appendChild(card);
  });

  updateActionButtons();
}

async function scanSourceTab() {
  if (!sourceTabId) {
    renderGrid();
    return;
  }
  el.rescanBtn.disabled = true;
  el.pageSub.textContent = "Scanning tab…";
  try {
    const result = await scanTabImages(sourceTabId, {
      bestResolutionOnly: el.bestResOnly.checked,
    });
    sourcePageUrl = result.pageUrl;
    el.pageSub.textContent = result.pageTitle || result.pageUrl || `Tab ${sourceTabId}`;
    scannedItems = result.items || [];
    selectedUrls.clear();
    for (const item of filterImages(scannedItems, {
      minSize: Number(el.minSizeSelect.value) || 0,
      formatFilter: el.formatSelect.value,
      query: el.searchInput.value,
    })) {
      selectedUrls.add(item.url);
    }
    renderGrid();
  } catch (err) {
    scannedItems = [];
    selectedUrls.clear();
    el.pageSub.textContent = err?.message || "Could not scan tab";
    renderGrid();
  } finally {
    el.rescanBtn.disabled = false;
  }
}

function renderJob(job) {
  if (!job) {
    el.progressCard.style.display = "none";
    jobRunning = false;
    updateActionButtons();
    return;
  }

  jobRunning = job.state === "running";
  el.progressCard.style.display = "block";
  const pct = job.total > 0 ? Math.round((job.processed / job.total) * 100) : 0;
  el.progressBar.style.width = `${job.state === "done" ? 100 : pct}%`;
  el.cancelBtn.style.display = jobRunning ? "inline-block" : "none";

  if (job.state === "running") {
    el.progressLine.textContent = job.phase || `Saving ${job.processed}/${job.total}…`;
    el.progressSub.textContent = `${job.saved} saved, ${job.failed} skipped → ${job.destinationLabel || ""}`;
  } else if (job.state === "done") {
    el.progressLine.textContent = `Finished: ${job.saved} saved, ${job.failed} skipped`;
    el.progressSub.textContent = job.destinationLabel ? `Saved to ${job.destinationLabel}` : "";
  } else if (job.state === "canceled") {
    el.progressLine.textContent = `Canceled: ${job.saved} saved, ${job.failed} skipped`;
    el.progressSub.textContent = job.hint || "";
  } else if (job.state === "error") {
    el.progressLine.textContent = `Error: ${job.error || "Save failed"}`;
    el.progressSub.textContent = job.hint || "";
  }

  el.skippedList.innerHTML = "";
  const skipped = job.skippedDetails || [];
  if (skipped.length > 0 && !jobRunning) {
    el.skippedList.style.display = "block";
    for (const entry of skipped) {
      const li = document.createElement("li");
      li.textContent = `${entry.reason}: ${entry.url}`;
      el.skippedList.appendChild(li);
    }
  } else {
    el.skippedList.style.display = "none";
  }

  updateActionButtons();
}

async function launchSave(mode) {
  const items = getSelectedItems();
  if (!items.length) return;
  const resp = await chrome.runtime.sendMessage({
    type: "start-job",
    items,
    settings: { ...settings, saveMode: mode },
    tabId: sourceTabId,
    pageUrl: sourcePageUrl,
  });
  if (!resp?.ok) {
    el.progressCard.style.display = "block";
    el.progressLine.textContent = `Could not start: ${resp?.error || "Unknown error"}`;
  }
}

el.pickFolderBtn.addEventListener("click", async () => {
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    await storeFolderHandle(handle);
    await saveSettings({ saveMode: "directory" });
    await refreshFolderUI();
    el.folderCard.classList.remove("highlight");
  } catch (err) {
    if (err?.name !== "AbortError") {
      el.dirStatusText.textContent = `Could not select folder: ${err?.message || err}`;
    }
  }
});

el.reauthFolderBtn.addEventListener("click", async () => {
  try {
    const handle = await getFolderHandle();
    if (!handle) {
      await refreshFolderUI();
      return;
    }
    const perm = await handle.requestPermission({ mode: "readwrite" });
    if (perm === "granted") {
      el.folderCard.classList.remove("highlight");
    }
    await refreshFolderUI();
  } catch (err) {
    el.dirStatusText.textContent = `Could not re-authorize folder: ${err?.message || err}`;
  }
});

el.clearFolderBtn.addEventListener("click", async () => {
  await clearFolderHandle();
  if (settings.saveMode === "directory") {
    await saveSettings({ saveMode: "downloads" });
  }
  await refreshFolderUI();
});

el.copyFlagBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText("brave://flags/#file-system-access-api");
    el.copyFlagBtn.textContent = "Copied!";
    setTimeout(() => {
      el.copyFlagBtn.textContent = "Copy brave://flags/#file-system-access-api";
    }, 1500);
  } catch {
    el.copyFlagBtn.textContent = "brave://flags/#file-system-access-api";
  }
});

el.openDownloadsBtn.addEventListener("click", () => chrome.downloads.showDefaultFolder());
el.subfolderInput.addEventListener("input", () => saveSettings({ subfolder: el.subfolderInput.value }));
el.groupBySite.addEventListener("change", () => saveSettings({ groupBySite: el.groupBySite.checked }));
el.zipSaveAs.addEventListener("change", () => saveSettings({ zipSaveAs: el.zipSaveAs.checked }));

el.searchInput.addEventListener("input", renderGrid);
el.minSizeSelect.addEventListener("change", () => {
  saveSettings({ minSize: Number(el.minSizeSelect.value) || 0 });
  renderGrid();
});
el.formatSelect.addEventListener("change", () => {
  saveSettings({ formatFilter: el.formatSelect.value });
  renderGrid();
});
el.bestResOnly.addEventListener("change", async () => {
  await saveSettings({ bestResolutionOnly: el.bestResOnly.checked });
  await scanSourceTab();
});
el.rescanBtn.addEventListener("click", scanSourceTab);

el.selectAllBtn.addEventListener("click", () => {
  for (const item of visibleItems) selectedUrls.add(item.url);
  renderGrid();
});
el.clearSelBtn.addEventListener("click", () => {
  selectedUrls.clear();
  renderGrid();
});
el.invertSelBtn.addEventListener("click", () => {
  for (const item of visibleItems) {
    if (selectedUrls.has(item.url)) selectedUrls.delete(item.url);
    else selectedUrls.add(item.url);
  }
  renderGrid();
});

el.saveDownloadsBtn.addEventListener("click", () => launchSave("downloads"));
el.saveZipBtn.addEventListener("click", () => launchSave("zip"));
el.saveDirBtn.addEventListener("click", () => launchSave("directory"));
el.cancelBtn.addEventListener("click", () => chrome.runtime.sendMessage({ type: "cancel-job" }));

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "job-progress") {
    renderJob(message.job);
  }
});

// Initialize
(async () => {
  await loadSettings();
  await refreshFolderUI();
  if (initialAction === "pick-folder" || initialAction === "reauth-folder") {
    el.folderCard.classList.add("highlight");
  }
  const statusResp = await chrome.runtime.sendMessage({ type: "get-job-status" }).catch(() => null);
  if (statusResp?.job && statusResp.job.state === "running") {
    renderJob(statusResp.job);
  }
  await scanSourceTab();
})();
