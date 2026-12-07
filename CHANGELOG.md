# Changelog

## 0.6.0 (2026-12-07)

- **Non-Destructive Multi-Track NLE Project Exporter (`@holtjs/video/nle`, `src/nle.ts`)**:
  - **General Scene-to-Timeline Mac Jianying Pro 5.x Draft Compiler & Inspector (`exportJianyingDraft`, `inspectJianyingDraft`, `relocateJianyingDraft`, `buildNleProjectFromTimeline`)**: Compiles variable-shot, variable-duration `@holtjs/video` timelines (`VideoTimelineManifest` or declarative `NleProjectSpec`) into complete editable Jianying draft directories (`draft_content.json`, `draft_info.json`, `draft_meta_info.json`, `Resources/{Video,Motion,Photos,Audio}/`) with microsecond-exact placement, automatic non-overlapping lane packing, native editable text materials (`title`, `subtitle`, `subhead`, `metric`, `doi`, `label`), straight-alpha motion overlay tracks (`has_alpha: true`), decoupled Voiceover/BGM/SFX stem tracks, portable `__HOLT_DRAFT_ROOT__` relocation, and structural integrity verification (`missingMedia`, `overlappingSegments`).
  - **Standards-Compliant FCPXML v1.10 Exporter (`exportFcpxml`)**: Emits frame-exact rational-time `.fcpxml` timelines for Final Cut Pro, DaVinci Resolve, and Premiere Pro with connected visual & straight-alpha lanes, 4-role `<title>` text elements, and role-tagged (`dialogue`, `music` with dB gain, `effects`) audio stems.
  - **Series Frame-Band Contract Validator (`validateFrameTemplateConfig`, `FrameTemplateConfig`)**: Mechanically verifies `template_config.json` header, central content stage, two-column comparison centers, caption baselines, and brand-mark bounds before rendering or NLE export.
- **Four-Gate Video Production Skill (`skills/video/SKILL.md` v2.0.0)**:
  - Upgraded the reproducible local video SOP with four explicit sign-off gates (① Primary-source Evidence Boundary Package → ② 1:1 continuous prose `script.md` + zero-context fact-check + 5-column beat table → ③ Opening + hardest-segment vertical slice probe + zero-redundancy 4-role typography & shared-baseline persistent comparisons → ④ Broadcast QA + non-destructive Jianying/FCPXML multi-track export + `edit-decisions.md` eye-guidance ledger).

## 0.5.1 (2026-12-06)

- **Exact `<Display | spoken>` Numeral & Compound Subtitle Timestamp Alignment (`compactEvidenceWordsForAlignment`, `appendRhythmicSubCues`)**:
  - Fixed a subtitle timing bug where character-by-character TTS/ASR streams (`["四", "百", "六", "十", "五", "页"]`, `["O", "p", "e", "n", "A", "I"]`, and punctuation tokens) caused sub-segmented cues starting with `<465 页 | 四百六十五页>` to skip the spoken Chinese digits and start on `"页"`. Sub-cues now align directly against `TimedScriptToken.display` spans from `resolveScriptAnchors`.
- **Anti-Stutter Slow-Motion Guard (`WarpVideoClipOptions.maxStretchRatio`)**:
  - `warpVideoClipToShotDuration` now rejects excessive slow-motion stretching (`> 2.5x` default) that would degrade procedural 3D animations into low-FPS slideshows.

## 0.5.0 (2026-12-06)

- **Content-Addressed Local Media Pool (`@holtjs/video/cas`, `createLocalMediaCas`, `computeCanonicalHash`)**:
  - Added deterministic key-order-independent SHA-256 recipe hashing (`resolveOrBuild`) and binary deduplication (`importFile`) under `cas/{audio,align,video,image,render}/<sha256>.<ext>` with atomic `cas-index.json` metadata mirroring S3 / Cloudflare R2 object-store semantics across immutable `v1/v2/v3` releases.
- **Offline Anchor-Locked Video Time-Warping (`warpVideoClipToShotDuration`, `resolveVideoTimeKnots` in `@holtjs/video/video-gen`)**:
  - Added single-pass FFmpeg piecewise `trim` + `setpts` + `concat` time-warping sharing the exact `resolveVideoTimeKnots` schedule with live Web NLE Studio `<video>` playback.
- **Automated Post-Encode Broadcast QA Gate (`@holtjs/video/qa`, `runPostEncodeVideoQa`)**:
  - Added `probeMediaStreamStats` (`ffprobe` stream/container sync), `measureAudioLoudnessDb` (`volumedetect` mean & peak anti-clipping), `detectVideoCutBoundaries` / `auditVideoCuts` unexpected flash-frame detection, and `renderTimelineContactSheet` (`1`-tile-per-shot midpoint visual QA grid + `qa-report.json`).

## 0.4.0 (2026-12-06)

- **Character Identity Lock & Modality Routing Workflow Gate (`CharacterSpec`, `validateCharacterConsistency`)**:
  - Added `characters: CharacterSpec[]`, `shot.characterIds`, and `shot.requiresExactGeometry` to `VideoProjectManifest`, enforced automatically in `runVideoAudioPipeline` (`UNKNOWN_CHARACTER_REF`, `UNANCHORED_CHARACTER_T2V`, `EXACT_GEOMETRY_REQUIRES_STAGE`) so exact geometric/topological shots route deterministically to `@holtjs/stage/sdf3d` while recurring characters stay locked across shots.

## 0.3.0 (2026-12-06)

- **Async AI Video Task Adapter & Anchor-Locked Time Warping (`@holtjs/video/video-gen`)**:
  - Added `createAsyncTaskVideoAdapter()`, `computeShotVideoHash()`, and `mapShotTimeToVideoTime()` for content-addressed async `submit -> poll -> download` B-roll video generation and piecewise-linear synchronization of normalized `[0..1]` video beats to spoken `@{anchor}` timestamps.
- **Multi-Take `<video>` B-Roll Playback & A/B Switcher in NLE Studio (`@holtjs/video/studio`)**:
  - Added HTTP `206 Partial Content` `/video/` byte-range streaming, `POST /api/shot/:id/select-take`, `POST /api/shot/:id/generate-video`, and hardware-accelerated `<video>` compositing inside the 60fps Program Monitor with live A/B take comparison and `1.0x` native-speed inspection mode.

## 0.2.1 (2026-12-06)

- **Decoupled Continuous TTS Breath Sentences from Single-Row Cinema Subtitles (`splitIntoRhythmicSubtitleCues`)**:
  - Automatically sub-segments long spoken clauses (`> 19` CJK units) into rhythmic `<= 19u` single-row cues aligned to `10ms` character timestamps while preserving paired quotes (`“...”`, `《...》`), numeric-unit compounds (`41.7 万行`), and Chinese word boundaries.
  - Added `maxSubtitleUnits` & `subtitleOverflowCount` telemetry on `timeline.gates`, plus `86%` broadcast safe-zone guides and pixel width auto-fit clamping in the NLE Studio Program Monitor.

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
