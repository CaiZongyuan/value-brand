# Fioly Website (`apps/site`) — Asset Provenance & License Ledger

Every visual, font, and audio asset bundled into `apps/site` is tracked below. Zero unverified third-party screenshots, reference site rips, or private instance assets are included.

| Asset Path | Source / Provenance | License / Rights | Usage |
| --- | --- | --- | --- |
| `public/media/hero/{morning,golden,dusk,night}-{desk,mob}.{avif,webp}` | Original 4-season pixel-aligned alpine garden series commissioned specifically for Fioly (`Issue #9`) following Fioly Air v0.1 palette (`docs/design-language.md`) | First-party project asset (Value Brand repo license) | Hero D1 Living Daylight Stage (Desktop 1600×900, Mobile 760×1014) |
| `public/media/club/atelier.{avif,webp}` | Original sunlit wellness atelier editorial photograph generated specifically for Fioly Club showcase | First-party project asset | Section 5 & `/showcase/club/` backdrop |
| `public/media/fio/bonbon*.{avif,webp}` | Derived directly from repo `packages/companion/bonbon*.webp` | First-party project asset | Hero Fio presence, D2/D4/D5 companion states |
| `src/assets/fioly-petal.svg` | Vector path ported verbatim from repo `products/fioly/android/drawable/ic_flower.xml` | First-party project asset | Header/Footer/CTA monochrome mark |
| `public/fioly-mark.{png,avif,webp}`, `public/icons/**` | Explicit allowlist copy from `products/fioly-web.png` and `products/fioly/web/{light,dark}/` | First-party project asset | Site mark & browser favicons |
| `public/og-{en,zh-cn}.png` | Build-composited from first-party Morning Hero master | First-party project asset | Open Graph / Twitter social cards |
| `public/audio/d5-fio-{en,zh}.mp3` | Generated locally offline via `local-qwen3-tts` (`serena` EN / `vivian` ZH) on operator workstation | First-party project demo sample | D5 Voice & Multi-Device Continuity demo (explicit play only) |
| `@fontsource/instrument-serif` (`6.0.1`) | SIL Open Font License 1.1 | SIL OFL 1.1 | EN Editorial Display Headings (`>= 28px`, weight 400 / 400i) |
| `@fontsource/inter` (`6.0.3`, `latin-400` + `latin-500`) | SIL Open Font License 1.1 | SIL OFL 1.1 | EN / UI Body Sans (weights 400 & 500 only) |
| `public/fonts/noto-serif-sc-display-400.woff2` *(build output)* | Subsetted at build time via `subset-font` from Google `notofonts/noto-cjk` `NotoSerifSC-Regular.otf` (SHA-256 verified, cached in `.cache/fonts/`, never committed as multi-MB binary) | SIL OFL 1.1 | ZH-CN Marketing Display Headings (`h1` / `h2` only; ~25–45 KB) |
