# Third-party notices

microThings source is GPL-3.0-only (see LICENSE). Third-party components retain
their respective licenses; the root license does not relicense their artwork or
library files. Full cached dependency notices and exact version/source links are
in THIRD-PARTY-LICENSES.txt, generated from package-lock.json and Cargo.lock by
`python scripts/third-party-licenses.py`. Preserve these notices in distributions.

## Mediabunny

Mediabunny 1.65.0 by Vanilagy is used for browser media processing under MPL-2.0.
License: https://www.mozilla.org/MPL/2.0/ . Exact unmodified source is included in
https://registry.npmjs.org/mediabunny/-/mediabunny-1.65.0.tgz (including `src/`).
Project: https://github.com/Vanilagy/mediabunny . The full MPL text and upstream
copyright notices are retained in THIRD-PARTY-LICENSES.txt. The bundled source
retains its upstream MPL notices. Any distributed modifications to MPL-covered
files must also be made available under MPL; microThings does not claim ownership
of the upstream files.

## Lucide UI icons and Inter font

Lucide 0.468.0: original local SVG from https://github.com/lucide-icons/lucide/tree/0.468.0/icons . License ISC with Feather-derived MIT portions. Full upstream notice: assets/icons/lucide/LICENSE.txt; per-file SHA256 and action aliases: manifest.json. No CDN/runtime download. The selected release contains the complete required set, including Bold; versions are not mixed.

Inter 4.1: original InterVariable.woff2 from https://github.com/rsms/inter/tree/v4.1/docs/font-files . SIL Open Font License 1.1, Rasmus Andersson. Full upstream license and hash: assets/fonts/inter/. Both licenses are also included in THIRD-PARTY-LICENSES.txt for binary distributions.

## Historical Solar attribution and project artwork

Original icon artwork: 480 Design / Damir Tuarshe, Solar Icon Set.
Collection: https://github.com/480-Design/Solar-Icon-Set . Website/licensing:
https://solar-icons.dev/ . License: Creative Commons Attribution 4.0 International,
https://creativecommons.org/licenses/by/4.0/ . Selected icons may be renamed,
recolored, resized or combined by microThings; no endorsement is implied.
Keep `assets/icons/ATTRIBUTION.txt` and `assets/icons/PROVENANCE.md` with source;
portable packages retain them in `licenses/`. Project brand compositions are
identified separately in PROVENANCE.md rather than falsely attributed as unchanged
Solar exports. Original Solar artwork keeps its CC BY 4.0 license.

## Tauri, npm and Rust libraries

Tauri and tauri-plugin components use MIT OR Apache-2.0. Other locked packages
include MIT, Apache-2.0, BSD, ISC, MPL-2.0, Unicode and other licenses recorded per
package in THIRD-PARTY-LICENSES.txt. `npm audit` and `cargo audit` check known
security advisories; they are not license-compliance checkers. Source releases are
available at the exact package/version URLs in the license inventory.

## FFmpeg / libx264 (separately downloaded binary)

Windows builds use Gyan's FFmpeg 9.0.2 Essentials static build under GPLv3,
including libx264. The executable is excluded from source Git and prepared by
`scripts/prepare-ffmpeg.ps1`. Preserve `bin/COPYING.GPLv3`, `FFmpeg-LICENSES.md` and
`FFmpeg-BUILD-INFO.md`. Exact upstream revision:
https://github.com/FFmpeg/FFmpeg/commit/946fcce07b6dcd0331c8cc609192aeff5e1924f8 .
Build-provider source/build metadata:
https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2 . Publishing a binary requires
retaining corresponding source/build materials for that exact static build and
its libraries; a generic FFmpeg homepage alone is not a source offer. No installer
or FFmpeg binary is supplied by the source-only publication preparation.

## Microsoft WebView2

The optional Windows portable fixed runtime is Microsoft's redistributable,
not GPL software. Preserve Microsoft's license/notices carried by the verified
runtime. Source/preparation details are recorded by scripts/ci/prepare-webview2.ps1.
A fixed runtime receives security fixes through updating the pin and rebuilding.
No Microsoft runtime is included in the source-only publication copy.

## Catppuccin and fonts

Catppuccin palette: MIT, https://github.com/catppuccin/catppuccin .
Inter is an interface font-family preference; no Inter font file is currently
vendored. If font files are added, include the upstream SIL OFL 1.1 copyright and
license: https://rsms.me/inter/ . System font fallbacks remain supplied by the OS.
