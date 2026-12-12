# Artwork provenance

## Current UI

Official unmodified Lucide SVG 0.468.0 live only in lucide/. Source, aliases and SHA256: lucide/manifest.json. Upstream license, including Feather attribution: lucide/LICENSE.txt. All app entry points share src/ui-icons.js; microcapture-icons.js and meet-icons.js only adapt existing APIs. No external runtime requests. Development reproduction: node scripts/vendor-ui-assets.mjs.

## Project logos (unchanged)

`providers/openai.svg` and `providers/claude.svg` restore the existing provider logos byte for byte from the former `app-current/solar-openai.svg` and `app-current/solar-claude.svg`. Their historical filenames do not establish Solar authorship. These provider marks are retained separately from ordinary Lucide UI glyphs.

public/brand/, src/assets/hub.svg, src-tauri/icons/ and assets/icons/micromeet-brand/ are existing project-specific compositions. The owner recalls other graphics probably being created with ChatGPT; this is owner-provided provenance, not independently verified authorship. Possible Solar-derived elements retain CC BY 4.0 attribution in ATTRIBUTION.txt. These logos have not been replaced by Lucide.

## Retired UI

Unused Solar UI originals/copies were removed from app-current/, microrecord-source/, microthings-source/, src/assets/icons/ and src/assets/microcapture-icons/ after checking production references. Historical attribution is retained for existing project compositions; it does not claim the new Lucide SVG are Solar exports.
