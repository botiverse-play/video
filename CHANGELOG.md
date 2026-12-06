# Changelog

## 0.2.0 (2026-12-06)

- **Live Nonlinear Web NLE Studio (`@holtjs/video/studio`, `createVideoStudioServer`)**:
  - Added capability-authenticated (`?k=` -> `HttpOnly` session cookie) Web NLE Studio server with a 16:9 60fps Program Monitor (`@{anchor}` progressive-disclosure preview + SMPTE timecode), click-to-edit per-clause script & expressive prosody palette, live incremental per-shot re-synthesis (`POST /api/shot/:id`), multi-voice switching (`POST /api/voice`), HTTP `206` Range audio scrubbing, and a 3-track (`V1` / `T1` / `A1`) waveform & keyframe timeline.
- **Deterministic Inter-Clause Silence Splicing (`ShotClauseSpec.pauseAfterSec`) & Expressive Prosody Normalization**:
  - Added `{ text, pauseAfterSec }` clause specs and `normalizeExpressiveAnnotations()` so inline expressive tags (`[pause]`, `[sighs]`, `[chuckles]`, `[curious]`, `[thoughtful]`, `[excited]`) stay clean in on-screen subtitles while reaching expressive streaming WebSocket TTS models natively (and safely stripping / splicing silence on standard REST TTS models).

## 0.1.0 (2026-12-06)

- Initial release of `@holtjs/video`:
  - Declarative `defineVideoProject` manifest & progressive-disclosure storyboard schema (`@holtjs/video/manifest`).
  - Deterministic static script compiler (`compileVideoScript`), primary-source fact-check ledger gate (`verifyFactLedger`), pure-TypeScript autocorrelation `F0` pitch gate (`analyzePcmPitchHz`, `verifyVoiceAudioGate`), and progressive-disclosure cognitive-load gate (`validateStoryboardAttention`) (`@holtjs/video/gates`).
  - Schema-locked `createJsonRestTtsAdapter`, offline `createDeterministicToneTtsAdapter`, and `WordAlignerAdapter` (`@holtjs/video/tts`).
  - Content-addressed SHA-256 incremental pipeline (`runVideoAudioPipeline`), structured `VideoJobEvent` progress telemetry, and write-once `promoteImmutableRelease` (`@holtjs/video/pipeline`).
  - Responsive light/dark HTML Audio & Subtitle Review Workbench generator (`exportReviewWorkbench`, `@holtjs/video/workbench`).
