# @holtjs/video

Deterministic programmable video production pipeline, voice acoustic `F0` & progressive-disclosure cognitive-load gates, content-addressed TTS/subtitle DAG, and interactive HTML audio/subtitle review workbench built on top of [`@holtjs/stage`](https://github.com/botiverse-play/stage).

## Why `@holtjs/video`

Ad-hoc video generation scripts silently fail in predictable ways: a mistyped TTS request key silently falls back to the wrong speaker gender, unclosed paired quotes slip into single-row captions, premature floating panels overload viewer working memory (causing split-attention deafness to the narration), and editing a single sentence forces re-synthesizing an entire 10-minute timeline.

`@holtjs/video` turns explainer and documentary production into a deterministic, content-addressed compiler with 6 machine-enforced gates:

1. **Static Script & Delimiter Gate (`compileVideoScript`)**: Compiles `<Display | spoken>` dual text and `@{anchor!}` timing anchors, verifies balanced paired quotes/brackets (`“...”`, `「...」`, `《...》`, `（...）`), and computes per-shot duration floors.
2. **Primary-Source Fact-Check Gate (`verifyFactLedger`)**: Enforces zero `'unverified'` claims, mandatory primary-source citations, and zero retracted/strawman phrases before audio synthesis.
3. **Cognitive-Load & Progressive-Disclosure Gate (`validateStoryboardAttention`)**: Enforces `alpha = 0` until spoken `@{anchor!}` (no `0.0s` screen-dumping), forbids floating text panels over B-roll/archival document shots, limits on-screen stamps (`<= 8` CJK units), and requires dimming prior panels (`dimAt`) when a new focal element enters.
4. **Schema-Locked TTS & Acoustic Pitch Gate (`createJsonRestTtsAdapter` + `verifyVoiceAudioGate`)**: Pure-TypeScript autocorrelation voiced fundamental-frequency (`F0`) analyzer (`[80..172 Hz]` male vs `[175..315 Hz]` female) that immediately catches silent default-voice fallbacks.
5. **Content-Addressed Incremental DAG (`runVideoAudioPipeline`)**: SHA-256 per-shot cache (`tts + aligner + voiceId + rate + text`) so revising one clause only recomputes that single shot while emitting structured `VideoJobEvent` telemetry.
6. **Interactive HTML Audio & Subtitle Review Workbench (`exportReviewWorkbench`)**: Exports a zero-dependency, responsive (`390px`–`1440px`), light/dark theme-aware HTML review bundle with live WebAudio waveforms, synchronized single-row subtitle highlights, `@{anchor}` seek chips, and one-click per-cue review comment triggers before running 60fps master rendering.

## Subpath Exports

| Import Path | Responsibility |
|---|---|
| `@holtjs/video` | Unified entry re-exporting all manifest builders, gates, TTS adapters, pipeline runner, and review workbench exporter |
| `@holtjs/video/manifest` | `defineVideoProject`, `VOICE_PITCH_RANGES`, `resolveExpectedPitchHz` |
| `@holtjs/video/gates` | `compileVideoScript`, `verifyFactLedger`, `analyzePcmPitchHz`, `verifyVoiceAudioGate`, `validateStoryboardAttention` |
| `@holtjs/video/tts` | `createJsonRestTtsAdapter`, `createDeterministicToneTtsAdapter`, `createPassthroughWordAligner`, `encodeMonoWavPcm16` |
| `@holtjs/video/pipeline` | `runVideoAudioPipeline`, `computeShotAudioHash`, `promoteImmutableRelease` |
| `@holtjs/video/cas` | `createLocalMediaCas`, `computeCanonicalHash` |
| `@holtjs/video/video-gen` | `createAsyncTaskVideoAdapter`, `computeShotVideoHash`, `resolveVideoTimeKnots`, `mapShotTimeToVideoTime`, `warpVideoClipToShotDuration` |
| `@holtjs/video/qa` | `runPostEncodeVideoQa`, `probeMediaStreamStats`, `measureAudioLoudnessDb`, `renderTimelineContactSheet` |
| `@holtjs/video/nle` | `buildNleProjectFromTimeline`, `exportJianyingDraft`, `inspectJianyingDraft`, `relocateJianyingDraft`, `exportFcpxml`, `validateFrameTemplateConfig` |
| `@holtjs/video/workbench` | `exportReviewWorkbench` |
| `@holtjs/video/studio` | `createVideoStudioServer` |

## License

Apache-2.0
