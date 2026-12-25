import { inferFormatFromUrl, isRestrictedTabUrl } from "./utils.js";

/**
 * Self-contained DOM scraper injected into the webpage via chrome.scripting.executeScript.
 * Must NOT reference external imports because MV3 serializes this function to source text.
 */
function domImageScraper(bestResolutionOnly) {
  const baseUri = document.baseURI || location.href;
  const map = new Map();

  function isAllowedUrl(url) {
    return typeof url === "string" && /^(?:https?:|blob:|data:image\/)/i.test(url.trim());
  }

  function resolveUrl(raw) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return "";
    try {
      const abs = new URL(trimmed, baseUri).href;
      return isAllowedUrl(abs) ? abs : "";
    } catch {
      return "";
    }
  }

  function parseSrcset(srcset) {
    if (!srcset || typeof srcset !== "string") return [];
    const list = [];
    const parts = srcset
      .trim()
      .split(/(?<=\s\d+(?:\.\d+)?[wx])\s*,|,\s+|,(?=(?:https?:|blob:|data:))/i);
    for (const rawPart of parts) {
      const part = rawPart.trim().replace(/^,+|,+$/g, "").trim();
      if (!part) continue;
      const tokens = part.split(/\s+/);
      const url = resolveUrl(tokens[0]);
      if (!url) continue;
      let width = 0;
      let density = 0;
      for (let i = 1; i < tokens.length; i++) {
        const w = tokens[i].match(/^(\d+)w$/i);
        if (w) {
          width = Number(w[1]);
          continue;
        }
        const x = tokens[i].match(/^(\d+(?:\.\d+)?)x$/i);
        if (x) {
          density = Number(x[1]);
        }
      }
      const score = width > 0 ? width : density > 0 ? Math.round(density * 1000) : 0;
      list.push({ url, score });
    }
    return list;
  }

  function addItem(url, meta) {
    if (!url) return;
    const prev = map.get(url);
    if (!prev) {
      map.set(url, {
        url,
        alt: (meta.alt || "").trim().slice(0, 140),
        width: Number(meta.width) || 0,
        height: Number(meta.height) || 0,
        source: meta.source || "img",
      });
      return;
    }
    const prevArea = prev.width * prev.height;
    const nextArea = (Number(meta.width) || 0) * (Number(meta.height) || 0);
    if (nextArea > prevArea) {
      prev.width = Number(meta.width) || prev.width;
      prev.height = Number(meta.height) || prev.height;
    }
    if (!prev.alt && meta.alt) {
      prev.alt = meta.alt.trim().slice(0, 140);
    }
  }

  const LAZY_ATTRS = [
    "data-hi-res-src",
    "data-full-src",
    "data-zoom-image",
    "data-original",
    "data-lazy-src",
    "data-src",
    "data-lazy",
    "data-url",
  ];

  // 1. <img> and enclosing <picture> <source> elements
  for (const img of document.images) {
    const natW = img.naturalWidth || 0;
    const natH = img.naturalHeight || 0;
    const alt = img.getAttribute("alt") || "";

    const candidates = []; // { url, priority, source }
    let hasLazyOrSrcset = false;

    const picture = img.closest("picture");
    if (picture) {
      for (const source of picture.querySelectorAll("source")) {
        for (const attr of ["data-srcset", "srcset"]) {
          const val = source.getAttribute(attr);
          if (val) {
            const parsed = parseSrcset(val);
            if (parsed.length) hasLazyOrSrcset = true;
            for (const c of parsed) {
              candidates.push({ url: c.url, priority: 20000 + c.score, source: "picture" });
            }
          }
        }
      }
    }

    for (const attr of ["data-srcset", "srcset"]) {
      const val = img.getAttribute(attr);
      if (val) {
        const parsed = parseSrcset(val);
        if (parsed.length) hasLazyOrSrcset = true;
        for (const c of parsed) {
          candidates.push({ url: c.url, priority: 10000 + c.score, source: "img" });
        }
      }
    }

    for (let i = 0; i < LAZY_ATTRS.length; i++) {
      const val = img.getAttribute(LAZY_ATTRS[i]);
      const url = resolveUrl(val);
      if (url) {
        hasLazyOrSrcset = true;
        candidates.push({ url, priority: 15000 - i * 100, source: "lazy" });
      }
    }

    const currentUrl = resolveUrl(img.currentSrc);
    const srcAttrUrl = resolveUrl(img.getAttribute("src") || img.src);
    const isTinyPlaceholder = (u) =>
      u.startsWith("data:image/") && (u.length <= 240 || (natW > 0 && natW <= 2 && natH <= 2));

    if (currentUrl && !(hasLazyOrSrcset && isTinyPlaceholder(currentUrl))) {
      candidates.push({ url: currentUrl, priority: 5000 + natW, source: "img" });
    }
    if (srcAttrUrl && srcAttrUrl !== currentUrl && !(hasLazyOrSrcset && isTinyPlaceholder(srcAttrUrl))) {
      candidates.push({ url: srcAttrUrl, priority: 4000 + natW, source: "img" });
    }

    if (!candidates.length) continue;

    if (bestResolutionOnly) {
      let best = candidates[0];
      for (let i = 1; i < candidates.length; i++) {
        if (candidates[i].priority > best.priority) {
          best = candidates[i];
        }
      }
      addItem(best.url, { alt, width: natW, height: natH, source: best.source });
    } else {
      for (const c of candidates) {
        addItem(c.url, { alt, width: natW, height: natH, source: c.source });
      }
    }
  }

  // 2. <video poster="...">
  for (const video of document.querySelectorAll("video[poster]")) {
    const url = resolveUrl(video.getAttribute("poster"));
    if (url) {
      addItem(url, {
        alt: video.getAttribute("title") || "Video poster",
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        source: "video",
      });
    }
  }

  // 3. Inline <svg><image href="..."></svg>
  for (const svgImg of document.querySelectorAll("svg image")) {
    const raw = svgImg.getAttribute("href") || svgImg.getAttribute("xlink:href");
    const url = resolveUrl(raw);
    if (url) {
      const rect = svgImg.getBoundingClientRect();
      addItem(url, {
        alt: "",
        width: rect.width > 0 ? Math.round(rect.width) : 0,
        height: rect.height > 0 ? Math.round(rect.height) : 0,
        source: "svg",
      });
    }
  }

  // 4. CSS background-image URLs
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "META", "LINK", "HEAD", "TITLE", "BR", "HR"]);
  const cssUrlRegex = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
  for (const el of document.querySelectorAll("*")) {
    if (SKIP_TAGS.has(el.tagName)) continue;
    const bg = getComputedStyle(el).backgroundImage;
    if (!bg || bg === "none" || !bg.includes("url(")) continue;
    cssUrlRegex.lastIndex = 0;
    let match;
    while ((match = cssUrlRegex.exec(bg)) !== null) {
      const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      const url = resolveUrl(raw);
      if (url) {
        const rect = el.getBoundingClientRect();
        addItem(url, {
          alt: el.getAttribute("aria-label") || "",
          width: rect.width > 0 ? Math.round(rect.width) : 0,
          height: rect.height > 0 ? Math.round(rect.height) : 0,
          source: "css",
        });
      }
    }
  }

  // 5. OpenGraph / Twitter meta images
  for (const meta of document.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"], meta[name="twitter:image:src"]')) {
    const url = resolveUrl(meta.getAttribute("content"));
    if (url) {
      addItem(url, { alt: "Page preview image", width: 0, height: 0, source: "meta" });
    }
  }

  return [...map.values()];
}

export async function scanTabImages(tabId, { bestResolutionOnly = true } = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab || isRestrictedTabUrl(tab.url)) {
    throw new Error("This page is restricted by the browser. Open a standard webpage and try again.");
  }

  let frameResults;
  try {
    frameResults = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: domImageScraper,
      args: [bestResolutionOnly],
    });
  } catch {
    // Fallback to main frame if a sandboxed iframe blocks injection.
    frameResults = await chrome.scripting.executeScript({
      target: { tabId },
      func: domImageScraper,
      args: [bestResolutionOnly],
    });
  }

  const merged = new Map();
  for (const frame of frameResults || []) {
    for (const item of frame?.result || []) {
      const prev = merged.get(item.url);
      if (!prev) {
        merged.set(item.url, {
          ...item,
          format: inferFormatFromUrl(item.url),
        });
      } else {
        const prevArea = prev.width * prev.height;
        const nextArea = item.width * item.height;
        if (nextArea > prevArea) {
          prev.width = item.width;
          prev.height = item.height;
        }
        if (!prev.alt && item.alt) prev.alt = item.alt;
      }
    }
  }

  return {
    tabId: tab.id,
    pageUrl: tab.url || "",
    pageTitle: tab.title || "",
    items: [...merged.values()],
  };
}
