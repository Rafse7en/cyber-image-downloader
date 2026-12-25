import { getFolderHandle } from "./shared/db.js";
import { scanTabImages } from "./shared/scanner.js";
import {
  buildSiteSubfolder,
  DEFAULT_SETTINGS,
  filterImages,
  sanitizeRelativeFolder,
} from "./shared/utils.js";

const SETTINGS_KEY = "settings";

const el = {
  scanCount: document.getElementById("scanCount"),
  scanMeta: document.getElementById("scanMeta"),
  rescanBtn: document.getElementById("rescanBtn"),
  minSize: document.getElementById("minSize"),
  formatFilter: document.getElementById("formatFilter"),
  bestResOnly: document.getElementById("bestResOnly"),
  tabs: [...document.querySelectorAll(".tab")],
  panels: {
    downloads: document.getElementById("panel-downloads"),
    zip: document.getElementById("panel-zip"),
    directory: document.getElementById("panel-directory"),
  },
  subfolderInput: document.getElementById("subfolderInput"),
  groupBySite: document.getElementById("groupBySite"),
  openDownloadsBtn: document.getElementById("openDownloadsBtn"),
  copyDownloadsSettingBtn: document.getElementById("copyDownloadsSettingBtn"),
  downloadsHint: document.getElementById("downloadsHint"),
  zipSaveAs: document.getElementById("zipSaveAs"),
  dirSupportedBox: document.getElementById("dirSupportedBox"),
  dirUnsupportedBox: document.getElementById("dirUnsupportedBox"),
  dirBadge: document.getElementById("dirBadge"),
  dirLabel: document.getElementById("dirLabel"),
  chooseDiskFolderBtn: document.getElementById("chooseDiskFolderBtn"),
  reauthDiskFolderBtn: document.getElementById("reauthDiskFolderBtn"),
  copyFlagBtn: document.getElementById("copyFlagBtn"),
  saveBtn: document.getElementById("saveBtn"),
  galleryBtn: document.getElementById("galleryBtn"),
  openGalleryTop: document.getElementById("openGalleryTop"),
  progressCard: document.getElementById("progressCard"),
  statusLine: document.getElementById("statusLine"),
  statusSub: document.getElementById("statusSub"),
  progressBar: document.getElementById("progressBar"),
  cancelBtn: document.getElementById("cancelBtn"),
  skippedList: document.getElementById("skippedList"),
};

const supportsDirectoryPicker = typeof window.showDirectoryPicker === "function";
let settings = { ...DEFAULT_SETTINGS };
let activeTabId = null;
let activePageUrl = "";
let scannedItems = [];
let filteredItems = [];
let savedDirPermission = "missing";
let activeJobState = "idle";

async function loadSettings() {
  const data = await chrome.storage.local.get([SETTINGS_KEY]);
  settings = { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) };
  if (settings.saveMode === "directory" && !supportsDirectoryPicker) {
    settings.saveMode = "downloads";
  }

  el.minSize.value = String(settings.minSize || 0);
  el.formatFilter.value = settings.formatFilter || "all";
  el.bestResOnly.checked = Boolean(settings.bestResolutionOnly);
  el.subfolderInput.value = settings.subfolder || DEFAULT_SETTINGS.subfolder;
  el.groupBySite.checked = Boolean(settings.groupBySite);
  el.zipSaveAs.checked = Boolean(settings.zipSaveAs);

  applyModeUI(settings.saveMode);
  updateDownloadsHint();
}

async function saveSettings(patch = {}) {
  settings = { ...settings, ...patch };
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  updateDownloadsHint();
  updateSaveButton();
}

function applyModeUI(mode) {
  for (const tab of el.tabs) {
    tab.classList.toggle("active", tab.dataset.mode === mode);
  }
  for (const [key, panel] of Object.entries(el.panels)) {
    panel.classList.toggle("active", key === mode);
  }
}

function updateDownloadsHint() {
  const base = sanitizeRelativeFolder(el.subfolderInput.value || settings.subfolder);
  const preview = settings.groupBySite && activePageUrl
    ? buildSiteSubfolder(base, activePageUrl)
    : base;
  el.downloadsHint.textContent = `Saves to Downloads/${preview}. If prompted per file, turn off "Ask where to save each file" in brave://settings/downloads.`;
}

async function refreshDirectoryStatus() {
  if (!supportsDirectoryPicker) {
    el.dirSupportedBox.style.display = "none";
    el.dirUnsupportedBox.style.display = "block";
    savedDirPermission = "unsupported";
    updateSaveButton();
    return;
  }

  el.dirSupportedBox.style.display = "block";
  el.dirUnsupportedBox.style.display = "none";

  try {
    const handle = await getFolderHandle();
    if (!handle) {
      savedDirPermission = "missing";
      el.dirBadge.textContent = "Ready to pick folder";
      el.dirBadge.className = "badge";
      el.dirLabel.textContent = "No disk folder selected yet.";
      el.reauthDiskFolderBtn.style.display = "none";
      updateSaveButton();
      return;
    }

    const perm = await handle.queryPermission({ mode: "readwrite" });
    savedDirPermission = perm;
    el.dirLabel.textContent = `Saved folder: ${handle.name}`;
    if (perm === "granted") {
      el.dirBadge.textContent = "Access granted";
      el.dirBadge.className = "badge ok";
      el.reauthDiskFolderBtn.style.display = "none";
    } else {
      el.dirBadge.textContent = "Permission needed";
      el.dirBadge.className = "badge warn";
      el.reauthDiskFolderBtn.style.display = "inline-block";
    }
  } catch {
    savedDirPermission = "missing";
    el.dirLabel.textContent = "Could not read saved folder. Pick again.";
  }
  updateSaveButton();
}

function updateFiltered() {
  filteredItems = filterImages(scannedItems, {
    minSize: Number(el.minSize.value) || 0,
    formatFilter: el.formatFilter.value,
  });

  const counts = {};
  for (const item of scannedItems) {
    counts[item.source] = (counts[item.source] || 0) + 1;
  }
  const summaryParts = [];
  if (counts.img) summaryParts.push(`${counts.img} <img>`);
  if (counts.picture) summaryParts.push(`${counts.picture} <picture>`);
  if (counts.lazy) summaryParts.push(`${counts.lazy} lazy`);
  if (counts.css) summaryParts.push(`${counts.css} CSS`);
  if (counts.video) summaryParts.push(`${counts.video} video`);
  if (counts.meta) summaryParts.push(`${counts.meta} meta`);

  el.scanCount.textContent =
    filteredItems.length === scannedItems.length
      ? `${scannedItems.length} image(s) found`
      : `${filteredItems.length} of ${scannedItems.length} match filters`;
  el.scanMeta.textContent = summaryParts.length
    ? summaryParts.join(" · ")
    : "No images detected on this page";

  updateSaveButton();
}

function updateSaveButton() {
  if (activeJobState === "running") {
    el.saveBtn.disabled = true;
    el.saveBtn.textContent = "Saving…";
    return;
  }

  const count = filteredItems.length;
  if (settings.saveMode === "zip") {
    el.saveBtn.textContent = `Save ${count} as ZIP`;
    el.saveBtn.disabled = count === 0;
  } else if (settings.saveMode === "directory") {
    if (!supportsDirectoryPicker) {
      el.saveBtn.textContent = "Disk Folder Unavailable";
      el.saveBtn.disabled = true;
    } else if (savedDirPermission === "missing") {
      el.saveBtn.textContent = "Pick Disk Folder First";
      el.saveBtn.disabled = false;
    } else if (savedDirPermission !== "granted") {
      el.saveBtn.textContent = "Re-authorize Folder";
      el.saveBtn.disabled = false;
    } else {
      el.saveBtn.textContent = `Save ${count} to Folder`;
      el.saveBtn.disabled = count === 0;
    }
  } else {
    el.saveBtn.textContent = `Save ${count} Image${count === 1 ? "" : "s"}`;
    el.saveBtn.disabled = count === 0;
  }
}

async function scanCurrentTab() {
  el.scanCount.textContent = "Scanning page…";
  el.scanMeta.textContent = "Checking images, srcset, lazy & CSS backgrounds";
  el.rescanBtn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("No active tab found.");
    activeTabId = tab.id;
    activePageUrl = tab.url || "";
    updateDownloadsHint();

    const result = await scanTabImages(tab.id, {
      bestResolutionOnly: el.bestResOnly.checked,
    });
    scannedItems = result.items || [];
    updateFiltered();
  } catch (err) {
    scannedItems = [];
    filteredItems = [];
    el.scanCount.textContent = "Cannot scan this page";
    el.scanMeta.textContent = err?.message || String(err);
    updateSaveButton();
  } finally {
    el.rescanBtn.disabled = false;
  }
}

function renderJob(job) {
  if (!job) {
    el.progressCard.classList.remove("visible");
    activeJobState = "idle";
    updateSaveButton();
    return;
  }

  activeJobState = job.state;
  el.progressCard.classList.add("visible");

  const pct = job.total > 0 ? Math.round((job.processed / job.total) * 100) : 0;
  el.progressBar.style.width = `${job.state === "done" ? 100 : pct}%`;
  el.cancelBtn.style.display = job.state === "running" ? "inline-block" : "none";

  if (job.state === "running") {
    el.statusLine.textContent = job.phase || `Saving ${job.processed}/${job.total}…`;
    el.statusSub.textContent = `${job.saved} saved, ${job.failed} skipped → ${job.destinationLabel || ""}`;
  } else if (job.state === "done") {
    el.statusLine.textContent = `Finished: ${job.saved} saved, ${job.failed} skipped`;
    el.statusSub.textContent = job.destinationLabel ? `Saved to ${job.destinationLabel}` : "";
  } else if (job.state === "canceled") {
    el.statusLine.textContent = `Canceled: ${job.saved} saved, ${job.failed} skipped`;
    el.statusSub.textContent = job.hint || "Stopped before finishing all images.";
  } else if (job.state === "error") {
    el.statusLine.textContent = `Error: ${job.error || "Save failed"}`;
    el.statusSub.textContent = job.hint || "";
  }

  const skipped = job.skippedDetails || [];
  el.skippedList.innerHTML = "";
  if (skipped.length > 0 && job.state !== "running") {
    el.skippedList.style.display = "block";
    for (const entry of skipped.slice(0, 12)) {
      const li = document.createElement("li");
      li.textContent = `${entry.reason}: ${entry.url}`;
      el.skippedList.appendChild(li);
    }
    if (skipped.length > 12) {
      const li = document.createElement("li");
      li.textContent = `…and ${skipped.length - 12} more skipped item(s).`;
      el.skippedList.appendChild(li);
    }
  } else {
    el.skippedList.style.display = "none";
  }

  updateSaveButton();
}

function openGalleryTab(extraParams = {}) {
  const params = new URLSearchParams();
  if (activeTabId) params.set("tabId", String(activeTabId));
  for (const [k, v] of Object.entries(extraParams)) {
    params.set(k, String(v));
  }
  const url = chrome.runtime.getURL(`gallery.html?${params.toString()}`);
  chrome.tabs.create({ url });
}

async function copyText(button, text, originalLabel) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied!";
    setTimeout(() => {
      button.textContent = originalLabel;
    }, 1500);
  } catch {
    button.textContent = text;
  }
}

// Event bindings
for (const tab of el.tabs) {
  tab.addEventListener("click", async () => {
    const mode = tab.dataset.mode;
    applyModeUI(mode);
    await saveSettings({ saveMode: mode });
    if (mode === "directory") {
      await refreshDirectoryStatus();
    }
  });
}

el.minSize.addEventListener("change", () => {
  saveSettings({ minSize: Number(el.minSize.value) || 0 });
  updateFiltered();
});
el.formatFilter.addEventListener("change", () => {
  saveSettings({ formatFilter: el.formatFilter.value });
  updateFiltered();
});
el.bestResOnly.addEventListener("change", async () => {
  await saveSettings({ bestResolutionOnly: el.bestResOnly.checked });
  await scanCurrentTab();
});
el.subfolderInput.addEventListener("input", () => {
  saveSettings({ subfolder: el.subfolderInput.value });
});
el.groupBySite.addEventListener("change", () => {
  saveSettings({ groupBySite: el.groupBySite.checked });
});
el.zipSaveAs.addEventListener("change", () => {
  saveSettings({ zipSaveAs: el.zipSaveAs.checked });
});

el.rescanBtn.addEventListener("click", scanCurrentTab);
el.openDownloadsBtn.addEventListener("click", () => chrome.downloads.showDefaultFolder());
el.copyDownloadsSettingBtn.addEventListener("click", () =>
  copyText(el.copyDownloadsSettingBtn, "brave://settings/downloads", "Copy downloads settings URL")
);
el.copyFlagBtn.addEventListener("click", () =>
  copyText(el.copyFlagBtn, "brave://flags/#file-system-access-api", "Copy brave://flags/#file-system-access-api")
);
el.chooseDiskFolderBtn.addEventListener("click", () => openGalleryTab({ action: "pick-folder" }));
el.reauthDiskFolderBtn.addEventListener("click", () => openGalleryTab({ action: "reauth-folder" }));
el.galleryBtn.addEventListener("click", () => openGalleryTab());
el.openGalleryTop.addEventListener("click", () => openGalleryTab());

el.cancelBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "cancel-job" });
});

el.saveBtn.addEventListener("click", async () => {
  if (settings.saveMode === "directory") {
    if (savedDirPermission === "missing") {
      openGalleryTab({ action: "pick-folder" });
      return;
    }
    if (savedDirPermission !== "granted") {
      openGalleryTab({ action: "reauth-folder" });
      return;
    }
  }

  if (!filteredItems.length) return;
  const resp = await chrome.runtime.sendMessage({
    type: "start-job",
    items: filteredItems,
    settings,
    tabId: activeTabId,
    pageUrl: activePageUrl,
  });
  if (!resp?.ok) {
    el.progressCard.classList.add("visible");
    el.statusLine.textContent = `Could not start: ${resp?.error || "Unknown error"}`;
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "job-progress") {
    renderJob(message.job);
  }
});

// Initialize
(async () => {
  chrome.runtime.sendMessage({ type: "clear-badge" }).catch(() => {});
  await loadSettings();
  await refreshDirectoryStatus();
  const statusResp = await chrome.runtime.sendMessage({ type: "get-job-status" }).catch(() => null);
  if (statusResp?.job && (statusResp.job.state === "running" || Date.now() - (statusResp.job.finishedAt || 0) < 300_000)) {
    renderJob(statusResp.job);
  }
  await scanCurrentTab();
})();
