---
name: video
description: Deterministic video production workflow with @holtjs/video — declarative project manifests, character identity lock & modality routing (@holtjs/stage/sdf3d), primary-source fact-check gate, voice acoustic F0 verification, progressive-disclosure cognitive-load lint, content-addressed TTS/subtitle caching, and live nonlinear Web NLE Studio.
---

# `@holtjs/video` Skill

Use `@holtjs/video` on top of `@holtjs/stage` (`>= 0.23.0`) instead of writing ad-hoc per-video TTS, AI diffusion, or timeline scripts.

## Mandatory Production Sequence

1. **Declare the Project, Lock Recurring Characters, and Route Visual Modalities (`defineVideoProject`)**:
   - **Character Identity Lock (`characters: CharacterSpec[]`)**: Any recurring character appearing across multiple shots (`shot.characterIds`) MUST be declared once in `manifest.characters` before rendering:
     - Use a canonical deterministic 3D SDF rig (`kind: 'sdf3d-rig'`, rendered via `@holtjs/stage/sdf3d`) OR lock canonical character turnaround reference images (`referenceImages: [...]`, `kind: 'r2v-sheet' | 'hybrid'`) for reference-to-video (`R2V`) generation.
     - Unanchored text-only `T2V` generation for recurring characters across multiple shots is forbidden (`UNANCHORED_CHARACTER_T2V`) because text-only diffusion mutates character design between scenes.
   - **Modality Routing (`requiresExactGeometry` & `visualMode`)**:
     - Shots demonstrating exact mathematical, geometric, or topological invariants (non-clipping surface loops, XPBD soft-rope homotopy contractions, spatial cross-sections) MUST set `requiresExactGeometry: true` and `visualMode: 'stage'`, rendered deterministically via `@holtjs/stage/sdf3d` (`createWebGpuSdfRenderer` + `createXpbdRopeSolver3D`, analytic WGSL Signed Distance Fields + frosted translucent geodesic grids so all 360° of closed curves remain visible with zero mesh clipping).
     - Reserve AI video generation (`visualMode: 'clean-broll'`) for atmospheric or narrative B-roll without strict geometric invariants, always anchored with `referenceImages` (`R2V`) when characters appear.
   - **Progressive Disclosure & Subtitle Rhythm**:
     - Author unbroken spoken prose clauses using `<Display | spoken>`, expressive prosody tags (`[curious]`, `[thoughtful]`, `[sighs]`, `[pause]`), and `@{anchor!}` timing pins (`splitIntoRhythmicSubtitleCues` automatically splits long spoken clauses into `<= 19`-unit single-row captions).
     - Bind every secondary visual element (`index > 0`) to an explicit `revealAt` spoken anchor (`alpha = 0` before spoken) and set `dimAt` on prior panels so at most 1 focal panel is undimmed at any beat.
2. **Attach Independent Primary-Source `factLedger`**:
   - Spawn an isolated zero-context subagent to verify every date, attribution, theorem scope, and number against primary sources before synthesis.
3. **Run `runVideoAudioPipeline(project, { workDir, tts, aligner })`**:
   - Enforces `compileVideoScript`, `verifyFactLedger`, `validateStoryboardAttention`, `validateCharacterConsistency`, and `verifyVoiceAudioGate` (`F0` Hz speaker pitch check) while caching audio + word alignments by SHA-256 content hash.
4. **Nonlinear Studio Review (`createVideoStudioServer`, `@holtjs/video/studio`)**:
   - Serve the capability-authenticated Web NLE Studio with live per-shot TTS re-synthesis, `<video>` A/B take comparison, and anchor-locked `mapShotTimeToVideoTime` scrubbing.
5. **Render & Archive Immutably (`renderSdfSceneToMp4` + `promoteImmutableRelease`)**:
   - Stream deterministic 60fps WebGPU SDF / Stage frames directly to `ffmpeg` (`+faststart`) and archive into a fresh `v1/`, `v2/`, `v3/` directory without overwriting prior releases.
