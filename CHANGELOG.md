# Changelog

## 0.1.0 (2026-12-06)

- Initial release of `@holtjs/video`:
  - Declarative `defineVideoProject` manifest & progressive-disclosure storyboard schema (`@holtjs/video/manifest`).
  - Deterministic static script compiler (`compileVideoScript`), primary-source fact-check ledger gate (`verifyFactLedger`), pure-TypeScript autocorrelation `F0` pitch gate (`analyzePcmPitchHz`, `verifyVoiceAudioGate`), and progressive-disclosure cognitive-load gate (`validateStoryboardAttention`) (`@holtjs/video/gates`).
  - Schema-locked `createJsonRestTtsAdapter`, offline `createDeterministicToneTtsAdapter`, and `WordAlignerAdapter` (`@holtjs/video/tts`).
  - Content-addressed SHA-256 incremental pipeline (`runVideoAudioPipeline`), structured `VideoJobEvent` progress telemetry, and write-once `promoteImmutableRelease` (`@holtjs/video/pipeline`).
  - Responsive light/dark HTML Audio & Subtitle Review Workbench generator (`exportReviewWorkbench`, `@holtjs/video/workbench`).
