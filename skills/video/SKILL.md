---
name: video
description: Reproducible 7-stage local video production SOP with @holtjs/video — Content-Addressed Media Pool (cas/), declarative manifests, character identity & modality routing (@holtjs/stage/sdf3d), primary-source fact-check gate, voice acoustic F0 verification, anchor-locked video time-warping, and post-encode broadcast QA.
---

# `@holtjs/video` Reproducible Local Video Engineering SOP

Use `@holtjs/video` (`>= 0.5.0`) on top of `@holtjs/stage` (`>= 0.23.0`) so every video project compiles from a single deterministic `run.ts` entrypoint with content-addressed media deduplication across `v1/`, `v2/`, `v3/` iterations.

## Canonical Workspace Directory Layout

```text
projects/<slug>/
  raw/                         # Immutable documentary captures, papers, LaTeX assets
  cas/                         # Shared SHA-256 Content-Addressed Media Pool (@holtjs/video/cas)
    cas-index.json             # Atomic index (mirrors S3 / Cloudflare R2 object keys)
    audio/<sha256>.mp3         # Synthesized TTS audio clips
    align/<sha256>.json        # 10ms word-level alignments
    video/<sha256>.mp4         # Deterministic 3D SDF & B-roll source clips
    image/<sha256>.png         # Pre-baked math formulas & character turnarounds
    render/<sha256>.mp4        # Time-warped per-shot base cuts
  v1/ ... vN/                  # Immutable per-release workspaces (NEVER overwrite prior vK/)
    goal.md                    # Core thesis, target audience, duration & tone constraints
    fact-ledger.json           # Independent subagent primary-source verification ledger
    manifest.ts                # Declarative defineVideoProject(...) source of truth
    scenes/                    # Deterministic @holtjs/stage & @holtjs/stage/sdf3d scene scripts
    run.ts                     # Single idempotent end-to-end build script (`bun vN/run.ts`)
    out/
      timeline.json            # Resolved ms word anchors & <= 19u single-row subtitle cues
      <slug>-vN.mp4            # Final H.264 + AAC +faststart master video
      contact-sheet.png        # 1-tile-per-shot midpoint visual QA grid
      qa-report.json           # Automated post-encode broadcast QA report (ok === true)
```

## Mandatory 7-Stage Local SOP

1. **Stage 1 — Goal, Script & Progressive-Disclosure Manifest (`goal.md` + `manifest.ts`)**:
   - Declare `characters: CharacterSpec[]` once (`kind: 'sdf3d-rig'` or `referenceImages` for `R2V`). Unanchored `T2V` for recurring characters is rejected (`UNANCHORED_CHARACTER_T2V`).
   - Route exact geometric/topological invariants (`requiresExactGeometry: true`) to `visualMode: 'stage'` (`@holtjs/stage/sdf3d` WGSL ray-marching + `createXpbdRopeSolver3D` soft-body physics).
   - Author continuous spoken sentences with `<Display | spoken>`, expressive prosody tags (`[curious]`, `[thoughtful]`, `[pause]`), balanced quotes (`“...”`), and `@{anchor!}` pins. Bind every secondary visual element (`index > 0`) to `revealAt` and prior panels to `dimAt`.
2. **Stage 1.5 — Independent Zero-Context Fact-Check Gate (`fact-ledger.json` + `verifyFactLedger`)**:
   - Spawn a fresh zero-context subagent to audit every date, attribution, theorem scope, and number against primary sources, recording verified sources and `forbiddenPhrases` in `fact-ledger.json`.
3. **Stage 2 — Voice Synthesis, Acoustic `F0` Gate & `10ms` Word Alignment (`runVideoAudioPipeline`)**:
   - Synthesize `1.0x` natural-cadence speech, enforce `verifyVoiceAudioGate` (`F0` Hz speaker pitch guard against silent API voice fallbacks), align `10ms` word timestamps, and split long sentences into `<= 19u` single-row cues (`splitIntoRhythmicSubtitleCues`).
4. **Stage 3 — Content-Addressed Visual Rendering (`createLocalMediaCas`)**:
   - Wrap every expensive WebGPU 3D SDF (`renderSdfSceneToMp4`) or 60fps Stage diagram render in `cas.resolveOrBuild({ kind: 'video', recipe, extension: 'mp4', build })` so unchanged shots resolve in `0ms` across iterations.
5. **Stage 4 — Anchor-Locked Shot Time-Warping (`warpVideoClipToShotDuration`)**:
   - Remap source 3D SDF / B-roll clips onto each shot's exact spoken `shotDurSec` using `warpVideoClipToShotDuration` (`@holtjs/video/video-gen`), which shares the exact `resolveVideoTimeKnots` schedule with live Studio `<video>` preview.
6. **Stage 5 — 60fps Alpha Subtitle/HUD Compositing & Master Mix (`composeVideoLayers`)**:
   - Render 60fps straight-alpha (`unpremultiplyRgbaInPlace`) boxless single-row subtitles and progressive callouts, then composite cuts (`preserveCutTimings: true` `xfade`), voiceover segments, and `sidechaincompress`-ducked ambient BGM.
7. **Stage 6 & 7 — Post-Encode Broadcast QA Gate (`runPostEncodeVideoQa`) & Visual Inspection**:
   - Run `runPostEncodeVideoQa` (`@holtjs/video/qa`) to enforce container/stream A/V sync (`<= 0.25s` drift), zero unexpected mid-shot flash frames (`detectVideoCutBoundaries` + `auditVideoCuts`), broadcast loudness (`volumedetect` mean & peak dBFS), and emit `contact-sheet.png` + `qa-report.json`. Visually inspect `contact-sheet.png` before delivery.
