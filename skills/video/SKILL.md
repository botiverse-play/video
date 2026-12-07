---
name: video
description: Reproducible four-gate video production SOP with @holtjs/video — Gate 1 primary-source evidence boundary package, Gate 2 1:1 continuous prose script + zero-context fact-check ledger + 5-column beat table, Gate 3 opening + hardest-segment vertical slice probe with zero-redundancy 4-role typography & shared-baseline comparison layout, and Gate 4 Content-Addressed Media Pool (cas/), broadcast QA, non-destructive Mac Jianying Pro / FCPXML multi-track NLE export (@holtjs/video/nle), and edit-decisions eye-guidance ledger.
version: 2.0.0
---

# `@holtjs/video` Reproducible Four-Gate Video Engineering SOP

Use `@holtjs/video` (`>= 0.6.0`, 11 subpaths) on top of `@holtjs/stage` (`>= 0.28.0`) so every video project progresses through four explicit human sign-off gates, deduplicates assets via SHA-256 content addressing (`cas/`), and delivers **both** a broadcast-verified H.264 master `.mp4` **and** a non-destructive multi-track NLE timeline (`exportJianyingDraft` / `exportFcpxml`).

## Canonical Workspace Directory Layout

```text
projects/<slug>/
  raw/                         # Immutable documentary captures, primary papers, LaTeX assets
  cas/                         # Shared SHA-256 Content-Addressed Media Pool (@holtjs/video/cas)
    cas-index.json             # Atomic index (mirrors S3 / Cloudflare R2 object keys)
    audio/<sha256>.mp3         # Synthesized 1.0x TTS audio clips
    align/<sha256>.json        # 10ms word-level alignments
    video/<sha256>.mp4         # Deterministic 3D PBR/SDF & B-roll source clips
    image/<sha256>.png         # Pre-baked math formulas & character turnarounds
    render/<sha256>.mp4        # Time-warped per-shot base cuts
  v1/ ... vN/                  # Immutable per-release workspaces (NEVER overwrite prior vK/)
    evidence-package.md        # Gate 1: Primary-source bounds, counterexamples & visual inventory
    fact-ledger.json           # Gate 2: Zero-context subagent primary-source verification ledger
    script.md                  # Gate 2: Unbroken 1.0x spoken prose script
    storyboard.md              # Gate 2: 1:1 5-column beat table (Time | VO/Sub | Visual | BGM | SFX)
    template_config.json       # Gate 3: Validated series frame-band & 4-role typography contract
    manifest.ts                # Declarative defineVideoProject(...) source of truth
    scenes/                    # Deterministic @holtjs/stage/pbr3d, ./sdf3d & 2D scene scripts
    run.ts                     # Single idempotent end-to-end build script
    edit-decisions.md          # Gate 4: Post-episode 9-frame eye-guidance & transferable rules ledger
    out/
      timeline.json            # Resolved ms word anchors & <= 19u single-row subtitle cues
      <slug>-vN.mp4            # Final H.264 + AAC +faststart master video
      contact-sheet.png        # Peak-beat visual QA grid (inspected at 2x)
      qa-report.json           # Automated post-encode broadcast QA report (ok === true)
      jianying-draft/          # Non-destructive Mac Jianying Pro multi-track draft (@holtjs/video/nle)
      <slug>-vN.fcpxml         # Standards-compliant FCPXML v1.10 multi-track timeline
```

---

## Mandatory Four-Gate Production Workflow

### Gate 1 — Primary-Source Evidence Boundary Package (`evidence-package.md`)

1. **Lock Claim Boundaries Before Scripting**:
   - Inspect primary sources directly (original papers, DOIs, source repositories, official specifications). Assemble `evidence-package.md` documenting: (a) the audience's core question & evidence-bounded one-sentence answer, (b) study/proof methodology, sample/horizon, and exact signed numbers + units, (c) explicit claim boundaries, counterexamples, and limitations (never invent strawman "media myths"), and (d) authentic figure/table page numbers vs. deterministic explanatory diagrams.
   - Align with the human reviewer on thesis and scope before writing `script.md`.

### Gate 2 — 1:1 Continuous Prose, Zero-Context Audit & 5-Column Beat Table

1. **Continuous Spoken Prose (`script.md`) + 1:1 Five-Column Beat Table (`storyboard.md`)**:
   - Draft unbroken conversational prose at **`speed: 1.00`** (`~4.0–4.4` CJK chars/sec), placing everyday physical baselines *before* counter-intuitive twists and unifying TTS/subtitles via `<Display | spoken>` + `@{anchor!}` (`compileVideoScript`).
   - Spawn a fresh **zero-context read-only subagent** to audit every date, attribution, scope qualifier, and number against primary sources (`fact-ledger.json` + `verifyFactLedger`).
   - Expand `script.md` into a **5-column beat table** (`Time / Budget | Narration & Subtitle | Visual & Eye-Guidance Motion | BGM | SFX`) whose `Narration & Subtitle` column reproduces `script.md` word-for-word 1:1.

### Gate 3 — Vertical Slice Probe ("Opening + Hardest Segment") & Visual Contract

1. **Render "Opening + Hardest Segment" With Sound First**:
   - Synthesize (`runVideoAudioPipeline` + `verifyVoiceAudioGate` `F0` pitch guard) and render **only the Opening Hook and the single hardest conceptual shot/sequence** first (`createLocalMediaCas` + `warpVideoClipToShotDuration`).
   - Watch at target desktop/mobile scale with audio on to confirm: (a) spoken words match the viewer's first visual landing point at every `@{anchor}`, (b) a viewer can restate *what was compared to what* after one pass, and (c) exact geometric invariants (`requiresExactGeometry: true`) run on deterministic `@holtjs/stage/pbr3d` or `./sdf3d` rather than generative AI diffusion. Only after this vertical slice passes, render the remaining shots.
2. **Enforce Zero-Redundancy Typography & Shared-Baseline Comparisons**:
   - **On-Screen Text ≠ Subtitle Repeater**: Remove central sentences that duplicate subtitles; forbid self-describing meta-captions like `"Original journal page"`. Keep only short labels (`<= 8u`), units, aligned numbers, and DOIs (`validateStoryboardAttention`).
   - **4-Role Typography & `template_config.json`**: Lock Sans-serif (hook/subtitles), Serif (concise observational subheads), Tabular numerals (aligned comparisons + units), and Monospace (DOIs/SHAs) inside a validated [`assets/template_config.json`](./assets/template_config.json) (`validateFrameTemplateConfig`).
   - **Shared-Baseline Persistent Comparisons & Observed Points Only**: Keep Condition A visible on screen at matching scale/baseline when Condition B enters (`dimAt` shifts focus without erasing A); reveal raw signed values + units with reading hold before drawing the delta bracket; plot only measured timepoints (never hallucinate intermediate slopes or AI-generated fake radiographs/charts).

### Gate 4 — Broadcast QA, Non-Destructive Multi-Track NLE Export & `edit-decisions.md`

1. **Master Mix & Broadcast QA (`runPostEncodeVideoQa`)**:
   - Composite 60fps straight-alpha layers (`composeVideoLayers` with `preserveCutTimings: true`) and run `runPostEncodeVideoQa` (`<= 0.25s` A/V drift, zero mid-shot flash frames, `volumedetect` mean `-26..-19 dBFS` & peak `-6..-1 dBFS`, `contact-sheet.png` visually inspected).
2. **Non-Destructive Multi-Track NLE Export (`@holtjs/video/nle`)**:
   ```ts
   import {
     buildNleProjectFromTimeline,
     exportFcpxml,
     exportJianyingDraft,
     inspectJianyingDraft,
   } from '@holtjs/video/nle';

   const nleSpec = buildNleProjectFromTimeline(timeline, {
     shotVisualPaths,
     overlays: [{ path: 'v1/out/overlay.webm', startSec: 0, durationSec: timeline.totalDurationSec }],
     episodeTitle: { text: timeline.title, startSec: 0, durationSec: 3.5 },
     extraTextClips: [
       { text: 'DOI: 10.1000/example.2026', role: 'doi', startSec: 12.0, durationSec: 4.5 },
     ],
     bgm: { path: 'raw/ambient.mp3', volume: 0.22 },
     templateConfig,
   });

   exportJianyingDraft(nleSpec, { draftDir: 'v1/out/jianying-draft' });
   const check = inspectJianyingDraft('v1/out/jianying-draft');
   if (!check.ok) throw new Error(JSON.stringify(check));

   exportFcpxml(nleSpec, { outputPath: 'v1/out/project-v1.fcpxml' });
   ```
3. **Post-Episode Eye-Guidance Ledger ([`references/edit-decisions-template.md`](./references/edit-decisions-template.md))**:
   - Pair a `3×3` keyframe sheet with `vN/edit-decisions.md` documenting *how each beat guided viewer attention* and *what transferable rule applies to future episodes without cloning layout*.
