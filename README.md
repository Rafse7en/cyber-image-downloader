<p align="center">
  <img src="docs/promo-marquee-1400x560.png" width="100%" alt="Cyber Image Downloader. Save every image on a page in one click.">
</p>

<p align="center">
  A free Chrome extension to download all images from any web page in one click.<br>
  Also works in Brave and Microsoft Edge. Local, private, no tracking.
</p>

<p align="center">
  <a href="#install"><img alt="Chrome" src="https://img.shields.io/badge/Chrome-extension-1C1C1C?style=flat&labelColor=080808&logo=googlechrome&logoColor=white"></a>
  <a href="#install"><img alt="Brave" src="https://img.shields.io/badge/Brave-supported-1C1C1C?style=flat&labelColor=080808&logo=brave&logoColor=white"></a>
  <a href="#install"><img alt="Edge" src="https://img.shields.io/badge/Edge-supported-1C1C1C?style=flat&labelColor=080808&logo=microsoftedge&logoColor=white"></a>
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-EDEDED?style=flat&labelColor=080808"></a>
</p>

<p align="center">
  <a href="https://cybersalazar.com">Website</a>
  &nbsp;&nbsp;&nbsp;
  <a href="https://cybersalazar.com/privacy.html">Privacy</a>
  &nbsp;&nbsp;&nbsp;
  <a href="https://github.com/Rafse7en/cyber-image-downloader/issues">Issues</a>
</p>

<p align="center">
  <img src="docs/screenshot-1-1280x800.png" width="100%" alt="172 images found on the page, ready to save as one ZIP">
</p>

<p align="center">
  <img src="docs/screenshot-2-1280x800.png" width="100%" alt="Every image on the page listed, one click to save them all">
</p>

## What it does

Click the toolbar button on any page. Cyber Image Downloader scans the page and lists every image it finds: `<img>` tags, `picture` and `srcset` sources (best resolution only, duplicates removed), CSS backgrounds, lazy-loaded images, video posters, SVGs, and Open Graph images. 1x1 placeholders are skipped.

Then save your way:

- **Downloads folder**, with an optional subfolder and site/date organization
- **Single ZIP**, one save dialog for everything
- **Direct disk folder**, where the File System Access API is available

A gallery preview lets you cherry-pick: thumbnails, dimensions, formats, search, and filters before anything downloads.

Hard cases handled: blob and data URLs, revoked blobs via canvas fallback, hotlink and Referer-protected images via in-page fetch, magic-byte validation so mislabeled files do not slip through, Windows-safe filenames, no overwrites. Progress shows on the toolbar badge with live status, cancel, and skipped reasons.

## Privacy

Local only. No account, no analytics, no tracking, no remote code. The extension acts only when you click it. Settings stay in your browser. Privacy policy: https://cybersalazar.com/privacy.html

## Install

Chrome Web Store: [Cyber Image Downloader v2.0.1](https://chromewebstore.google.com/detail/lcgjmfgcblejldomlfdpijoedpnmeicj), published December 27, 2026.

Manual: download this repo, open `chrome://extensions` (or `brave://extensions`), enable Developer mode, choose "Load unpacked", select the folder.

Note: Disk Folder mode in Brave needs `brave://flags/#file-system-access-api` enabled.

## Permissions

- `activeTab` and `scripting`: list images on the current tab when you click
- Host permissions: download the image files you selected, including cross-origin and hotlink-protected ones, the same as right-click save without the work
- `downloads`: save to your Downloads folder
- `storage`: remember your settings locally
- `offscreen`: build ZIP archives locally

## License

MIT. See [LICENSE](LICENSE).

Built by CyberSage Technologies. https://cybersalazar.com
