---
name: video
description: Deterministic video production workflow with @holtjs/video — declarative project manifests, primary-source fact-check gate, voice acoustic F0 verification, progressive-disclosure cognitive-load lint, content-addressed TTS/subtitle caching, and interactive HTML audio/subtitle review workbenches.
---

# `@holtjs/video` Skill

Use `@holtjs/video` on top of `@holtjs/stage` (`>= 0.20.0`) instead of writing ad-hoc per-video TTS and timeline scripts.

## Mandatory Production Sequence

1. **Declare the Project (`defineVideoProject`)**:
   - Author unbroken prose clauses using `<Display | spoken>` and `@{anchor!}` timing pins.
   - Bind every secondary visual element (`index > 0`) to an explicit `revealAt` spoken anchor (`alpha = 0` before spoken) and set `dimAt` on prior panels so at most 1 focal panel is undimmed at any beat.
   - Never place multi-line floating panels over `'clean-broll'` or `'document-highlight'` shots; use camera zoom + `'highlighter'` sweeps and concise `<= 8`-unit `'stamp'` labels.
2. **Attach Independent Primary-Source `factLedger`**:
   - Spawn an isolated zero-context subagent to verify every date, attribution, theorem scope, and number against primary sources before synthesis.
3. **Run `runVideoAudioPipeline(project, { workDir, tts, aligner })`**:
   - Uses a schema-locked `createJsonRestTtsAdapter({ id, endpoint, token, voiceField })` (never raw untyped `fetch`).
   - Automatically verifies voiced fundamental frequency (`F0` Hz) via `verifyVoiceAudioGate` on every shot and caches audio + word alignments by SHA-256 content hash.
4. **Human Audio & Subtitle Sign-Off (`exportReviewWorkbench`)**:
   - Export the interactive HTML Review Workbench (`index.html` + `audio/*` + `workbench-data.json`) and review the voiceover + single-row captions before running 60fps `@holtjs/stage` frame encoding.
5. **Render & Archive Immutably (`promoteImmutableRelease`)**:
   - Render 60fps layers via `@holtjs/stage/headless` (`validateStageLayout`, `auditVideoCuts`, `composeVideoLayers`) and archive into a new `v1/`, `v2/`, `v3/` directory without overwriting prior versions.
