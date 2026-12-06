import type { ShotVisualKind } from '@holtjs/stage/subtitles';
import type { VideoCutTransition } from '@holtjs/stage/headless';

/** Standard voiced fundamental frequency (`F0`) bounds in Hz for acoustic speaker verification. */
export const VOICE_PITCH_RANGES = {
  male: [80, 172] as readonly [number, number],
  female: [175, 315] as readonly [number, number],
  neutral: [75, 325] as readonly [number, number],
} as const;

export type VoiceGenderPreset = keyof typeof VOICE_PITCH_RANGES;

export interface VoiceProfileSpec {
  /** Stable profile identifier within the project (e.g. `'narrator-male-01'`). */
  readonly id: string;
  /** Human-readable display label shown in review workbenches. */
  readonly label: string;
  /** Provider-specific voice identifier locked into typed TTS requests (e.g. `'tide'`). */
  readonly providerVoiceId: string;
  /** Gender preset providing default acoustic `F0` pitch bounds when `expectedPitchHz` is omitted. */
  readonly gender?: VoiceGenderPreset;
  /** Expected median voiced fundamental frequency `[minHz, maxHz]` enforced by `verifyVoiceAudioGate`. */
  readonly expectedPitchHz?: readonly [number, number];
  /** Natural speech rate multiplier (`default = 1.0`). */
  readonly speechRate?: number;
}

export type VisualGrammarMode = 'stage' | 'document-highlight' | 'clean-broll';

export type StoryboardElementKind =
  | 'shape'
  | 'stamp'
  | 'equation'
  | 'highlighter'
  | 'panel';

/**
 * Declarative visual element inside a shot governed by 3Blue1Brown / Vox progressive-disclosure rules:
 * - Elements stay completely invisible (`alpha = 0`) until their spoken `revealAt` anchor fires.
 * - Multi-line floating HUD boxes (`floatingOverlay: true` or `kind: 'panel'`) are forbidden over B-roll/document shots.
 * - Prior comparison panels dim via `dimAt` when a new focal element enters.
 */
export interface StoryboardElementSpec {
  readonly id: string;
  readonly kind: StoryboardElementKind;
  /** Short non-subtitle on-screen text (`<= maxStampUnits`, default `8` CJK units). */
  readonly text?: string;
  /** Spoken `@{anchor}` ID when this element appears (`'start'` allowed only for the single primary subject). */
  readonly revealAt?: string | 'start';
  /** Spoken `@{anchor}` ID when this element dims (`<= 0.4` opacity) or exits to yield focus. */
  readonly dimAt?: string;
  /** Marks floating B-roll overlay boxes (flagged by `validateStoryboardAttention`). */
  readonly floatingOverlay?: boolean;
}

export interface ShotClauseSpec {
  /** Annotated clause text (`<Display | spoken>`, `< | [sighs]>`, and `@{anchor!}` supported). */
  readonly text: string;
  /** Optional deterministic post-clause silence hold in seconds spliced into the audio track (`0..5s`). */
  readonly pauseAfterSec?: number;
}

export type ShotClauseInput = string | ShotClauseSpec;

export function normalizeShotClause(input: ShotClauseInput): ShotClauseSpec {
  return typeof input === 'string'
    ? { text: input, pauseAfterSec: 0 }
    : { text: input.text, pauseAfterSec: Math.max(0, input.pauseAfterSec ?? 0) };
}

export interface ShotVideoTimeAnchor {
  /** Spoken `@{anchor}` ID (`'start'`, `'end'`, or a named clause anchor such as `'walk'`). */
  readonly anchor: string;
  /** Normalized progress `[0..1]` inside the video asset that coincides with that spoken anchor. */
  readonly videoProgress: number;
}

export interface ShotVideoTakeSpec {
  /** Stable take identifier within the shot (e.g. `'model-a'`, `'model-b'`, `'diagram'`). */
  readonly id: string;
  /** Display label shown in the Studio A/B switcher bar. */
  readonly label: string;
  /** Relative video filename inside `<workDir>/video/` (omit for procedural Stage/Canvas diagram mode). */
  readonly file?: string;
  /** Optional short badge shown inside the switcher button (e.g. `'12s · 720p'`). */
  readonly badge?: string;
  /** Optional piecewise anchor-to-video-progress keyframes locking visual beats to spoken `@{anchor}` cues. */
  readonly timeAnchors?: readonly ShotVideoTimeAnchor[];
}

export type CharacterAssetKind = 'sdf3d-rig' | 'r2v-sheet' | 'hybrid';

/**
 * Canonical recurring character identity locked at the project root so multi-shot pipelines
 * never drift character appearance across deterministic 3D (`sdf3d-rig`) and AI R2V (`r2v-sheet`) shots.
 */
export interface CharacterSpec {
  /** Stable character identifier (e.g. `'astro-sprout'`). */
  readonly id: string;
  /** Display name in storyboards and Studio inspectors. */
  readonly name: string;
  /** Asset backing mode (`'sdf3d-rig'`, `'r2v-sheet'`, or `'hybrid'` supporting both). */
  readonly kind: CharacterAssetKind;
  /** Canonical deterministic 3D SDF rig identifier when rendered via `@holtjs/video/sdf3d`. */
  readonly sdfRigId?: string;
  /** Locked turnaround / reference image URLs or paths auto-injected into AI `R2V` adapters. */
  readonly referenceImages?: readonly string[];
  /** Concise visual design note locked across prompts. */
  readonly visualSummary?: string;
}

export interface ShotSpec {
  /** Stable shot identifier (e.g. `'shot-01'`). */
  readonly id: string;
  /** Act number (`1..N`). */
  readonly act: number;
  /** Short editorial title for storyboards and review workbenches. */
  readonly title?: string;
  /** Visual presentation grammar (`'stage'`, `'document-highlight'`, or `'clean-broll'`). */
  readonly visualMode: VisualGrammarMode;
  /** Quantitative timing density archetype for `@holtjs/stage/subtitles` budget checks. */
  readonly kind: ShotVisualKind;
  /** Number of distinct progressive visual beats inside this shot (`default = 1`). */
  readonly steps?: number;
  /** Pre-speech visual lead-in in seconds (`default = 0.24`). */
  readonly leadInSec?: number;
  /** Post-speech digestion hold in seconds (`default = 0.95`). */
  readonly postHoldSec?: number;
  /** Outgoing timeline-preserving `xfade` transition (`preserveCutTimings: true`). */
  readonly transition?: VideoCutTransition | null;
  /** Ordered spoken/annotated narration clauses (`string` or `{ text, pauseAfterSec }`). */
  readonly clauses: readonly ShotClauseInput[];
  /** Declarative visual elements audited by `validateStoryboardAttention`. */
  readonly elements?: readonly StoryboardElementSpec[];
  /** Optional recurring character IDs appearing in this shot (enforced by `validateCharacterConsistency`). */
  readonly characterIds?: readonly string[];
  /** Marks strict geometric/topological proof shots that must use deterministic `'stage'` / 3D SDF rendering (`forbids` AI diffusion clipping). */
  readonly requiresExactGeometry?: boolean;
  /** Optional external B-roll or pre-rendered video asset path/key for `'clean-broll'` / `'document-highlight'`. */
  readonly assetPath?: string;
  /** Optional visual prompt used by async video generation adapters. */
  readonly videoPrompt?: string;
  /** Optional candidate A/B video takes selectable inside `@holtjs/video/studio`. */
  readonly videoTakes?: readonly ShotVideoTakeSpec[];
  /** Currently active `ShotVideoTakeSpec.id` (`defaults` to the first take with a `file`, or `'diagram'`). */
  readonly activeVideoTakeId?: string;
}

export interface CognitiveBudgetOptions {
  /** Maximum CJK visual width units per on-screen stamp/label (`default = 8`). */
  readonly maxStampUnits?: number;
  /** Maximum simultaneously active (undimmed) non-subtitle CJK units in a single beat (`default = 18`). */
  readonly maxVisibleUnits?: number;
  /** Maximum simultaneously active (undimmed) focal `panel` elements (`default = 1`). */
  readonly maxConcurrentPanels?: number;
  /** Forbid `panel` or `floatingOverlay` elements on `'clean-broll'` and `'document-highlight'` shots (`default = true`). */
  readonly forbidFloatingBrollBoxes?: boolean;
  /** Require secondary elements (`index > 0`) to bind an explicit spoken `@{anchor}` rather than `'start'` (`default = true`). */
  readonly requireJustInTimeAnchors?: boolean;
}

export interface FactClaimEntry {
  readonly id: string;
  /** Exact claim or excerpt verified in the script. */
  readonly claim: string;
  readonly status: 'verified' | 'corrected' | 'unverified';
  /** Authoritative primary source path, DOI, commit SHA, or URL. */
  readonly primarySource: string;
  /** Optional verbatim quote or line number from the primary source. */
  readonly evidenceNote?: string;
}

export interface FactCheckLedger {
  /** Identifier of the independent zero-context fact-check run or reviewer. */
  readonly reviewerId: string;
  /** ISO-8601 UTC timestamp of verification. */
  readonly checkedAt: string;
  readonly claims: readonly FactClaimEntry[];
  /** Retracted, outdated, or strawman phrases that must never appear in the compiled script. */
  readonly forbiddenPhrases?: readonly string[];
}

export interface SubtitleRhythmOptions {
  /** Maximum CJK visual width units per single-row subtitle screen (`default = 19`, ~47% of 1280px at 32px). */
  readonly maxCueUnits?: number;
  /** Preferred target CJK units when splitting long spoken clauses (`default = 13.5`). */
  readonly targetCueUnits?: number;
  /** Minimum CJK units before merging tiny adjacent list fragments (`default = 5.5`). */
  readonly minCueUnits?: number;
}

export interface VideoProjectManifest {
  readonly slug: string;
  readonly title: string;
  readonly version: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly voiceProfile: VoiceProfileSpec;
  readonly characters?: readonly CharacterSpec[];
  readonly shots: readonly ShotSpec[];
  readonly factLedger?: FactCheckLedger;
  readonly cognitiveBudget?: CognitiveBudgetOptions;
  readonly subtitleStyle?: SubtitleRhythmOptions;
}

/** Identity helper providing strict type inference for declarative video project manifests. */
export function defineVideoProject<T extends VideoProjectManifest>(manifest: T): T {
  return manifest;
}

/** Resolve the concrete `[minHz, maxHz]` fundamental-frequency bounds for a `VoiceProfileSpec`. */
export function resolveExpectedPitchHz(profile: VoiceProfileSpec): readonly [number, number] {
  if (profile.expectedPitchHz) return profile.expectedPitchHz;
  const preset = profile.gender ?? 'neutral';
  return VOICE_PITCH_RANGES[preset];
}
