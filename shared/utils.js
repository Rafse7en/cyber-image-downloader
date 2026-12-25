export const DEFAULT_SETTINGS = {
  saveMode: "downloads", // "downloads" | "zip" | "directory"
  subfolder: "Cyber_Image_Downloads",
  groupBySite: false,
  zipSaveAs: true,
  bestResolutionOnly: true,
  minSize: 0,
  formatFilter: "all",
};

const MIME_TO_EXT = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/pjpeg": ".jpg",
  "image/png": ".png",
  "image/apng": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/x-ms-bmp": ".bmp",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "image/tiff": ".tiff",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/jxl": ".jxl",
};

const KNOWN_IMAGE_EXTS = new Set([
  ".jpg", ".jpeg", ".png", ".apng", ".gif", ".webp",
  ".svg", ".avif", ".bmp", ".ico", ".tiff", ".tif",
  ".heic", ".heif", ".jxl",
]);

const NON_IMAGE_DYNAMIC_EXTS = new Set([
  ".php", ".asp", ".aspx", ".jsp", ".cgi", ".ashx", ".axd", ".bin", ".img", ".tmp",
]);

const WINDOWS_RESERVED_STEMS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function isSupportedImageUrl(url) {
  if (typeof url !== "string") return false;
  return /^(?:https?:|blob:|data:image\/)/i.test(url.trim());
}

export function isRestrictedTabUrl(url) {
  if (!url || typeof url !== "string") return true;
  const lower = url.toLowerCase();
  return (
    lower.startsWith("chrome://") ||
    lower.startsWith("brave://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("about:") ||
    lower.startsWith("devtools://") ||
    lower.startsWith("view-source:") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("https://chromewebstore.google.com/") ||
    lower.startsWith("https://chrome.google.com/webstore/")
  );
}

export function extensionFromMime(mime) {
  if (!mime || typeof mime !== "string") return "";
  const base = mime.split(";")[0].trim().toLowerCase();
  return MIME_TO_EXT[base] || "";
}

export function formatCategoryFromExtOrMime(extOrFormat) {
  const normalized = (extOrFormat || "").replace(/^\./, "").toLowerCase();
  if (normalized === "jpeg" || normalized === "jpg" || normalized === "pjpeg") return "jpg";
  if (normalized === "png" || normalized === "apng") return "png";
  if (normalized === "webp") return "webp";
  if (normalized === "avif") return "avif";
  if (normalized === "gif") return "gif";
  if (normalized === "svg" || normalized === "svg+xml") return "svg";
  if (normalized === "ico" || normalized === "bmp") return "icon";
  if (normalized === "heic" || normalized === "heif" || normalized === "tiff" || normalized === "jxl") return normalized;
  return "";
}

export function inferFormatFromUrl(url) {
  if (!url || typeof url !== "string") return "";
  const trimmed = url.trim();
  if (trimmed.toLowerCase().startsWith("data:image/")) {
    const match = trimmed.match(/^data:(image\/[a-z0-9.+-]+)/i);
    if (match) {
      return formatCategoryFromExtOrMime(extensionFromMime(match[1]));
    }
    return "";
  }
  try {
    const parsed = new URL(trimmed);
    const lastSeg = parsed.pathname.split("/").pop() || "";
    const dot = lastSeg.lastIndexOf(".");
    if (dot > 0) {
      const ext = lastSeg.slice(dot).toLowerCase();
      if (KNOWN_IMAGE_EXTS.has(ext)) {
        return formatCategoryFromExtOrMime(ext);
      }
    }
    for (const key of ["format", "fm", "ext", "f", "type"]) {
      const val = parsed.searchParams.get(key);
      if (val) {
        const cat = formatCategoryFromExtOrMime(val);
        if (cat) return cat;
      }
    }
  } catch {
    return "";
  }
  return "";
}

export function parseSrcsetCandidates(srcset, baseUrl) {
  if (!srcset || typeof srcset !== "string") return [];
  const results = [];
  // Split at commas after a width/density descriptor (e.g. "800w," or "2x,"),
  // commas followed by whitespace (", "), or commas directly before another absolute/data/blob URL.
  // Preserves commas inside CDN transform paths like "/cdn-cgi/image/w=800,q=80/img.jpg 800w".
  const parts = srcset
    .trim()
    .split(/(?<=\s\d+(?:\.\d+)?[wx])\s*,|,\s+|,(?=(?:https?:|blob:|data:))/i);

  for (const rawPart of parts) {
    const part = rawPart.trim().replace(/^,+|,+$/g, "").trim();
    if (!part) continue;
    const tokens = part.split(/\s+/);
    const rawUrl = tokens[0];
    if (!rawUrl || rawUrl.startsWith("#")) continue;

    let resolved;
    try {
      resolved = baseUrl ? new URL(rawUrl, baseUrl).href : new URL(rawUrl).href;
    } catch {
      continue;
    }
    if (!isSupportedImageUrl(resolved)) continue;

    let width = 0;
    let density = 0;
    for (let i = 1; i < tokens.length; i++) {
      const desc = tokens[i];
      const wMatch = desc.match(/^(\d+)w$/i);
      if (wMatch) {
        width = Number(wMatch[1]);
        continue;
      }
      const xMatch = desc.match(/^(\d+(?:\.\d+)?)x$/i);
      if (xMatch) {
        density = Number(xMatch[1]);
      }
    }
    const score = width > 0 ? width : density > 0 ? Math.round(density * 1000) : 0;
    results.push({ url: resolved, width, density, score });
  }
  return results;
}

export function pickBestSrcsetUrl(srcset, baseUrl) {
  const candidates = parseSrcsetCandidates(srcset, baseUrl);
  if (!candidates.length) return "";
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].score >= best.score) {
      best = candidates[i];
    }
  }
  return best.url;
}

export function extractCssBackgroundUrls(cssValue, baseUrl) {
  if (!cssValue || typeof cssValue !== "string" || cssValue === "none") return [];
  const urls = [];
  const regex = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
  let match;
  while ((match = regex.exec(cssValue)) !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!raw || raw.startsWith("#")) continue;
    try {
      const resolved = baseUrl ? new URL(raw, baseUrl).href : new URL(raw).href;
      if (isSupportedImageUrl(resolved)) {
        urls.push(resolved);
      }
    } catch {
      // Skip malformed CSS url() values.
    }
  }
  return urls;
}

export function sanitizeSegment(segment, fallback = "item") {
  let cleaned = String(segment || "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");

  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = fallback;
  }
  return cleaned;
}

export function safeFilename(name, fallbackStem = "image") {
  let cleaned = sanitizeSegment(name, fallbackStem);
  if (cleaned.length > 180) {
    const dot = cleaned.lastIndexOf(".");
    if (dot > 0 && cleaned.length - dot <= 12) {
      const ext = cleaned.slice(dot);
      cleaned = cleaned.slice(0, 180 - ext.length) + ext;
    } else {
      cleaned = cleaned.slice(0, 180);
    }
  }
  const dot = cleaned.lastIndexOf(".");
  const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  const ext = dot > 0 ? cleaned.slice(dot) : "";
  if (WINDOWS_RESERVED_STEMS.test(stem)) {
    cleaned = `${stem}_file${ext}`;
  }
  return cleaned;
}

export function sanitizeRelativeFolder(input, fallback = "Cyber_Image_Downloads") {
  const raw = String(input || "").trim();
  if (!raw) return fallback;
  const segments = raw
    .split(/[/\\]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== "." && s !== "..")
    .map((s) => sanitizeSegment(s, ""))
    .filter(Boolean);
  return segments.length ? segments.join("/") : fallback;
}

export function buildSiteSubfolder(baseFolder, pageUrl, date = new Date()) {
  const cleanBase = sanitizeRelativeFolder(baseFolder);
  let host = "page";
  try {
    const parsed = new URL(pageUrl);
    host = parsed.hostname.replace(/^www\./i, "") || "page";
  } catch {
    host = "page";
  }
  const stamp = date.toISOString().slice(0, 10);
  const suffix = sanitizeSegment(`${host}_${stamp}`, "page");
  return `${cleanBase}/${suffix}`;
}

export function uniqueName(name, used) {
  let candidate = name;
  let i = 2;
  while (used.has(candidate.toLowerCase())) {
    const dot = name.lastIndexOf(".");
    candidate = dot > 0 ? `${name.slice(0, dot)}_${i}${name.slice(dot)}` : `${name}_${i}`;
    i++;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function resolveFinalFilename({ url, serverFilename = "", mime = "", index = 0, usedNames }) {
  let candidate = "";
  if (serverFilename) {
    const basePart = serverFilename.split(/[/\\]/).pop() || "";
    candidate = basePart;
  }
  if (!candidate && url && !url.startsWith("data:") && !url.startsWith("blob:")) {
    try {
      const parsed = new URL(url);
      const tail = decodeURIComponent(parsed.pathname.split("/").pop() || "");
      candidate = tail;
    } catch {
      candidate = "";
    }
  }

  candidate = candidate ? safeFilename(candidate, `image_${String(index + 1).padStart(3, "0")}`) : "";

  const mimeExt = extensionFromMime(mime);
  const urlFormat = inferFormatFromUrl(url);
  const urlExt = urlFormat ? `.${urlFormat}` : "";

  if (!candidate) {
    const ext = mimeExt || urlExt || ".jpg";
    candidate = `image_${String(index + 1).padStart(3, "0")}${ext}`;
  } else {
    const dot = candidate.lastIndexOf(".");
    const existingExt = dot > 0 ? candidate.slice(dot).toLowerCase() : "";
    if (!existingExt) {
      candidate += mimeExt || urlExt || ".jpg";
    } else if (NON_IMAGE_DYNAMIC_EXTS.has(existingExt) && (mimeExt || urlExt)) {
      candidate = candidate.slice(0, dot) + (mimeExt || urlExt);
    } else if (!KNOWN_IMAGE_EXTS.has(existingExt) && (mimeExt || urlExt)) {
      candidate += mimeExt || urlExt;
    }
  }

  const finalSafe = safeFilename(candidate);
  return usedNames ? uniqueName(finalSafe, usedNames) : finalSafe;
}

export function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 4) return "";
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  // ICO: 00 00 01 00
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return "image/x-icon";
  }
  // AVIF / HEIC ISO BMFF ftyp box
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "heic" || brand === "heix" || brand === "hevc" || brand === "mif1") return "image/heic";
    if (brand === "jxl ") return "image/jxl";
  }
  // Text/SVG/HTML check on first 512 bytes
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.length, 512))).trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    return "image/svg+xml";
  }
  return "";
}

export function looksLikeHtmlOrTextError(bytes) {
  if (!bytes || bytes.length < 4) return false;
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.length, 256))).trimStart().toLowerCase();
  return (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<head") ||
    head.startsWith("<body") ||
    head.startsWith("{\"error") ||
    head.startsWith("access denied")
  );
}

export function isLikelyImageResponse(contentType, bytes, url = "") {
  const sniffed = sniffImageMime(bytes);
  if (sniffed) {
    return { ok: true, mime: sniffed };
  }
  if (looksLikeHtmlOrTextError(bytes)) {
    return { ok: false, reason: "Server returned HTML/error instead of an image" };
  }
  const cleanType = (contentType || "").split(";")[0].trim().toLowerCase();
  if (cleanType.startsWith("image/")) {
    return { ok: true, mime: cleanType };
  }
  if ((cleanType === "application/octet-stream" || !cleanType) && inferFormatFromUrl(url)) {
    return { ok: true, mime: "" };
  }
  return { ok: false, reason: `Not an image (${cleanType || "unknown type"})` };
}

export function parseDataUrl(dataUrl) {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) throw new Error("Malformed data URL");
  const header = dataUrl.slice(5, commaIdx);
  const payload = dataUrl.slice(commaIdx + 1);
  const isBase64 = /;base64$/i.test(header) || /;base64;/i.test(header);
  const mime = header.split(";")[0].trim().toLowerCase() || "application/octet-stream";

  if (isBase64) {
    const binary = atob(payload.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { mime, bytes };
  }
  const decoded = decodeURIComponent(payload);
  return { mime, bytes: new TextEncoder().encode(decoded) };
}

export function filterImages(items, options = {}) {
  const minSize = Number(options.minSize) || 0;
  const formatFilter = options.formatFilter || "all";
  const query = (options.query || "").trim().toLowerCase();

  return (items || []).filter((item) => {
    if (!item || !item.url) return false;

    const maxDim = Math.max(item.width || 0, item.height || 0);
    // Keep unknown-dimension lazy/CSS/meta items unless user explicitly picks minSize >= 300?
    // Actually: if dimensions are known (> 0) and below minSize, exclude; if unknown (0), keep for lazy/CSS/meta unless hideUnknown is set.
    if (minSize > 0 && maxDim > 0 && maxDim < minSize) {
      return false;
    }

    const fmt = (item.format || inferFormatFromUrl(item.url) || "").toLowerCase();
    if (formatFilter === "photos") {
      if (fmt && !["jpg", "png", "webp", "avif", "heic", "jxl"].includes(fmt)) return false;
      if (fmt === "svg" || fmt === "gif" || fmt === "icon") return false;
    } else if (formatFilter === "svg") {
      if (fmt !== "svg" && fmt !== "icon") return false;
    } else if (formatFilter === "gif") {
      if (fmt !== "gif") return false;
    }

    if (query) {
      const hay = `${item.url} ${item.alt || ""} ${item.source || ""} ${fmt}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}
