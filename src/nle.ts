// General-purpose non-destructive multi-track NLE timeline exporter & series frame-contract validator (`src/nle.ts`).
//
// Exports structured `@holtjs/video` timelines (base cuts, transparent straight-alpha motion overlays, native editable
// titles/subtitles/metrics/DOIs, and decoupled Voiceover/BGM/SFX audio stems) into:
// 1. Mac Jianying Pro 5.x editable draft directories (`draft_content.json`, `draft_info.json`, `draft_meta_info.json`,
//    `Resources/`, plus `inspectJianyingDraft` & `relocateJianyingDraft` integrity/relocation tools).
// 2. Standards-compliant Apple Final Cut Pro / DaVinci Resolve / Premiere Pro FCPXML v1.10 (`.fcpxml`).

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { VideoTimelineManifest } from './pipeline.ts';

// ---------------------------------------------------------------- Series Frame Band Contract (`template_config.json`)

export interface FrameTemplateConfig {
  readonly schemaVersion?: number;
  readonly profile?: string;
  readonly canvas: {
    readonly width: number;
    readonly height: number;
    readonly fps: number;
  };
  readonly bands: {
    readonly topHeight: number;
    readonly bottomStart: number;
    readonly fill?: string;
  };
  readonly alignment?: {
    readonly reference?: 'full_canvas' | 'safe_zone';
    readonly centerX?: number;
    readonly reserveRightUiRail?: boolean;
  };
  readonly title?: {
    readonly centerX: number;
    readonly anchor?: 'start' | 'middle' | 'end';
    readonly baselines: readonly number[];
    readonly sizes: readonly number[];
  };
  readonly content: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly comparison?: {
    readonly centerX: number;
    readonly columnCenters: readonly number[];
  };
  readonly captions: {
    readonly centerX: number;
    readonly baselines: readonly number[];
    readonly fontSize: number;
  };
  readonly brandMark?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly typography?: {
    readonly questionAndCaptions?: string;
    readonly observationSubhead?: string;
    readonly tabularNumbers?: string;
    readonly technicalAndDoi?: string;
  };
}

export interface FrameTemplateValidationResult {
  readonly ok: boolean;
  readonly issues: string[];
}

/**
 * Validate a series `template_config.json` frame-band contract so top questions, central free-design content,
 * two-column comparisons, and bottom captions never overlap or exceed canvas bounds.
 */
export function validateFrameTemplateConfig(config: FrameTemplateConfig): FrameTemplateValidationResult {
  const issues: string[] = [];
  const { canvas, bands, content, captions } = config;

  if (!canvas || !(canvas.width > 0) || !(canvas.height > 0) || !(canvas.fps > 0)) {
    issues.push('canvas.width, canvas.height, and canvas.fps must be positive numbers.');
    return { ok: false, issues };
  }

  if (bands.topHeight < 0 || bands.bottomStart > canvas.height || bands.topHeight >= bands.bottomStart) {
    issues.push(
      `bands.topHeight (${bands.topHeight}) and bands.bottomStart (${bands.bottomStart}) must satisfy 0 <= topHeight < bottomStart <= ${canvas.height}.`,
    );
  }

  if (
    content.x < 0 ||
    content.width <= 0 ||
    content.x + content.width > canvas.width ||
    content.y < bands.topHeight ||
    content.height <= 0 ||
    content.y + content.height > bands.bottomStart
  ) {
    issues.push(
      `content stage (${content.x},${content.y},${content.width}x${content.height}) must fit strictly within canvas width ${canvas.width} and vertical band [${bands.topHeight}..${bands.bottomStart}].`,
    );
  }

  if (config.title) {
    for (const bl of config.title.baselines) {
      if (bl <= 0 || bl > bands.topHeight) {
        issues.push(`title baseline ${bl} must sit inside top band [1..${bands.topHeight}].`);
      }
    }
  }

  for (const bl of captions.baselines) {
    if (bl < bands.bottomStart || bl > canvas.height) {
      issues.push(`captions baseline ${bl} must sit inside bottom band [${bands.bottomStart}..${canvas.height}].`);
    }
  }

  if (config.comparison) {
    if (config.comparison.columnCenters.length < 2) {
      issues.push('comparison.columnCenters must declare at least 2 column center X positions.');
    }
    for (const cx of config.comparison.columnCenters) {
      if (cx <= content.x || cx >= content.x + content.width) {
        issues.push(`comparison columnCenter ${cx} falls outside content horizontal bounds.`);
      }
    }
  }

  if (config.brandMark) {
    const bm = config.brandMark;
    if (bm.x < 0 || bm.x + bm.width > canvas.width || bm.y < bands.bottomStart || bm.y + bm.height > canvas.height) {
      issues.push('brandMark bounds must sit inside the bottom band and canvas width.');
    }
  }

  return { ok: issues.length === 0, issues };
}

// ---------------------------------------------------------------- Canonical Multi-Track NLE Project Specification

export type NleTextSemanticRole = 'title' | 'subtitle' | 'subhead' | 'metric' | 'doi' | 'label';

export type NleAudioRole = 'voiceover' | 'bgm' | 'sfx';

export interface NleVisualClipSpec {
  readonly id?: string;
  readonly name?: string;
  /** Local source file path (`.mp4`, `.mov`, `.webm`, `.png`, `.jpg`, `.webp`). */
  readonly path: string;
  readonly kind?: 'video' | 'photo' | 'alpha-overlay';
  /** Timeline placement start in seconds (`>= 0`). */
  readonly startSec: number;
  /** Timeline duration in seconds (`> 0`). */
  readonly durationSec: number;
  /** In-point inside the source media file in seconds (`default = 0`). */
  readonly sourceStartSec?: number;
  /** Explicit visual layer index (`0` = base visual track, `1+` = alpha overlays / PIP; `default = 0` or `1` for `'alpha-overlay'`). */
  readonly layer?: number;
  /** Normalized NLE center offset X (`-1..+1`, `0` = centered). */
  readonly transformX?: number;
  /** Normalized NLE center offset Y (`-1..+1`, `0` = centered). */
  readonly transformY?: number;
  /** Uniform or per-axis scale (`1.0` = full fit). */
  readonly scale?: number;
  /** Layer opacity `[0..1]` (`default = 1`). */
  readonly opacity?: number;
}

export interface NleTextClipSpec {
  readonly id?: string;
  /** Editable plain text content (never rasterized into an immutable image). */
  readonly text: string;
  /** Semantic 4-role typography slot (`'title' | 'subtitle' | 'subhead' | 'metric' | 'doi' | 'label'`). */
  readonly role?: NleTextSemanticRole;
  readonly startSec: number;
  readonly durationSec: number;
  /** Font family override (defaults to the role's 4-role typography family). */
  readonly fontFamily?: string;
  /** Font size in canvas pixels (`default` inferred from `role`). */
  readonly fontSize?: number;
  /** CSS hex color (`'#FFFFFF'`, `'#38BDF8'`). */
  readonly color?: string;
  readonly bold?: boolean;
  readonly align?: 'left' | 'center' | 'right';
  /** Normalized NLE horizontal position (`-1..+1`, `0` = horizontal center). */
  readonly transformX?: number;
  /** Normalized NLE vertical position (`-1..+1`, where negative is bottom in Jianying / Y-up conventions, or derived from `pixelY`). */
  readonly transformY?: number;
  /** Optional canvas Y pixel coordinate (`0` = top, `height` = bottom); automatically converted to NLE `transformY`. */
  readonly pixelY?: number;
  /** Optional canvas X pixel coordinate (`0` = left, `width` = right); automatically converted to NLE `transformX`. */
  readonly pixelX?: number;
}

export interface NleAudioClipSpec {
  readonly id?: string;
  readonly name?: string;
  readonly path: string;
  readonly role: NleAudioRole;
  readonly startSec: number;
  readonly durationSec: number;
  readonly sourceStartSec?: number;
  /** Linear gain multiplier (`1.0` = 0 dB, `0.22` ≈ -13.1 dB ducked BGM). */
  readonly volume?: number;
}

export interface NleProjectSpec {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly totalDurationSec?: number;
  readonly templateConfig?: FrameTemplateConfig;
  readonly visualClips: readonly NleVisualClipSpec[];
  readonly textClips: readonly NleTextClipSpec[];
  readonly audioClips: readonly NleAudioClipSpec[];
}

export interface BuildNleFromTimelineOptions {
  readonly projectName?: string;
  /** Per-shot base visual file map (`shotId -> filePath`). */
  readonly shotVisualPaths?: Readonly<Record<string, string>>;
  /** Additional transparent straight-alpha motion overlays (e.g. `overlay.webm`, Manim equation `.webm` / `.png`). */
  readonly overlays?: readonly Omit<NleVisualClipSpec, 'kind'>[];
  /** Additional native editable text callouts (opening title, quantitative comparison metrics, DOIs, subheads). */
  readonly extraTextClips?: readonly NleTextClipSpec[];
  /** Optional background music stem. */
  readonly bgm?: {
    readonly path: string;
    readonly volume?: number;
    readonly startSec?: number;
    readonly durationSec?: number;
  };
  /** Optional sound-effect stems. */
  readonly sfx?: readonly Omit<NleAudioClipSpec, 'role'>[];
  /** Include single-row `timeline.subtitleCues` as native editable text segments (`default = true`). */
  readonly includeSubtitles?: boolean;
  /** Include shot titles or `episodeTitle` header (`default = false`). */
  readonly episodeTitle?: {
    readonly text: string;
    readonly startSec?: number;
    readonly durationSec?: number;
  };
  readonly templateConfig?: FrameTemplateConfig;
}

/**
 * Convert a compiled `@holtjs/video` `VideoTimelineManifest` into a canonical multi-track `NleProjectSpec`
 * ready for `exportJianyingDraft()` and `exportFcpxml()`.
 */
export function buildNleProjectFromTimeline(
  timeline: VideoTimelineManifest,
  options: BuildNleFromTimelineOptions = {},
): NleProjectSpec {
  const visualClips: NleVisualClipSpec[] = [];
  const textClips: NleTextClipSpec[] = [];
  const audioClips: NleAudioClipSpec[] = [];

  for (const shot of timeline.shots) {
    const visualPath = options.shotVisualPaths?.[shot.id];
    if (visualPath) {
      const ext = path.extname(visualPath).toLowerCase();
      const isPhoto = ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp';
      visualClips.push({
        id: `cut-${shot.id}`,
        name: shot.title ?? shot.id,
        path: visualPath,
        kind: isPhoto ? 'photo' : 'video',
        layer: 0,
        startSec: shot.shotStartSec,
        durationSec: shot.shotDurSec,
      });
    }

    if (shot.audioPath && shot.voDurSec > 0) {
      audioClips.push({
        id: `vo-${shot.id}`,
        name: `VO ${shot.id}`,
        path: shot.audioPath,
        role: 'voiceover',
        startSec: shot.voStartSec,
        durationSec: shot.voDurSec,
        volume: 1.0,
      });
    }
  }

  if (options.overlays) {
    for (let i = 0; i < options.overlays.length; i++) {
      const ov = options.overlays[i];
      visualClips.push({
        ...ov,
        kind: 'alpha-overlay',
        layer: ov.layer ?? 1 + i,
      });
    }
  }

  if (options.episodeTitle) {
    const titleY = options.templateConfig?.title?.baselines?.[0];
    textClips.push({
      id: 'episode-title',
      text: options.episodeTitle.text,
      role: 'title',
      startSec: options.episodeTitle.startSec ?? 0,
      durationSec: options.episodeTitle.durationSec ?? Math.min(timeline.totalDurationSec, 4.0),
      pixelY: titleY,
      transformY: titleY === undefined ? 0.72 : undefined,
    });
  }

  if (options.includeSubtitles !== false) {
    const capY = options.templateConfig?.captions?.baselines?.[0];
    const capSize = options.templateConfig?.captions?.fontSize;
    for (let i = 0; i < timeline.subtitleCues.length; i++) {
      const cue = timeline.subtitleCues[i];
      const dur = Math.max(0.05, cue.endSec - cue.startSec);
      textClips.push({
        id: `sub-${i + 1}`,
        text: cue.text,
        role: 'subtitle',
        startSec: cue.startSec,
        durationSec: dur,
        fontSize: capSize,
        pixelY: capY,
        transformY: capY === undefined ? -0.78 : undefined,
      });
    }
  }

  if (options.extraTextClips) {
    textClips.push(...options.extraTextClips);
  }

  if (options.bgm) {
    audioClips.push({
      id: 'bgm-main',
      name: 'BGM',
      path: options.bgm.path,
      role: 'bgm',
      startSec: options.bgm.startSec ?? 0,
      durationSec: options.bgm.durationSec ?? timeline.totalDurationSec,
      volume: options.bgm.volume ?? 0.22,
    });
  }

  if (options.sfx) {
    for (let i = 0; i < options.sfx.length; i++) {
      audioClips.push({
        ...options.sfx[i],
        role: 'sfx',
      });
    }
  }

  return {
    name: options.projectName ?? `${timeline.title} (${timeline.version})`,
    width: timeline.width,
    height: timeline.height,
    fps: timeline.fps,
    totalDurationSec: timeline.totalDurationSec,
    templateConfig: options.templateConfig,
    visualClips,
    textClips,
    audioClips,
  };
}

// ---------------------------------------------------------------- Helpers: Timing, Color, Lane Packing

const US_PER_SEC = 1_000_000;

function secToUs(sec: number): number {
  return Math.max(0, Math.round(sec * US_PER_SEC));
}

function upperUuid(): string {
  return randomUUID().toUpperCase();
}

function parseHexRgb01(hex: string | undefined, fallback: readonly [number, number, number] = [1, 1, 1]): [number, number, number] {
  if (!hex) return [fallback[0], fallback[1], fallback[2]];
  const clean = hex.trim().replace(/^#/, '');
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [+(r / 255).toFixed(4), +(g / 255).toFixed(4), +(b / 255).toFixed(4)];
    }
  } else if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [+(r / 255).toFixed(4), +(g / 255).toFixed(4), +(b / 255).toFixed(4)];
    }
  }
  return [fallback[0], fallback[1], fallback[2]];
}

function defaultRoleTypography(
  role: NleTextSemanticRole | undefined,
  tmpl?: FrameTemplateConfig,
): { fontFamily: string; fontSize: number; bold: boolean; color: string; defaultY: number } {
  const typo = tmpl?.typography;
  switch (role) {
    case 'title':
      return {
        fontFamily: typo?.questionAndCaptions ?? 'Noto Sans',
        fontSize: tmpl?.title?.sizes?.[0] ?? 54,
        bold: true,
        color: '#F8FAFC',
        defaultY: 0.72,
      };
    case 'subhead':
      return {
        fontFamily: typo?.observationSubhead ?? 'Instrument Serif',
        fontSize: 38,
        bold: false,
        color: '#E2E8F0',
        defaultY: 0.42,
      };
    case 'metric':
      return {
        fontFamily: typo?.tabularNumbers ?? 'Barlow Condensed',
        fontSize: 52,
        bold: true,
        color: '#38BDF8',
        defaultY: 0.05,
      };
    case 'doi':
      return {
        fontFamily: typo?.technicalAndDoi ?? 'IBM Plex Mono',
        fontSize: 22,
        bold: false,
        color: '#94A3B8',
        defaultY: -0.58,
      };
    case 'label':
      return {
        fontFamily: typo?.questionAndCaptions ?? 'Noto Sans',
        fontSize: 28,
        bold: true,
        color: '#F8FAFC',
        defaultY: 0.15,
      };
    case 'subtitle':
    default:
      return {
        fontFamily: typo?.questionAndCaptions ?? 'Noto Sans',
        fontSize: tmpl?.captions?.fontSize ?? 36,
        bold: true,
        color: '#FFFFFF',
        defaultY: -0.78,
      };
  }
}

function resolveNormalizedTransform(
  clip: { transformX?: number; transformY?: number; pixelX?: number; pixelY?: number },
  canvasWidth: number,
  canvasHeight: number,
  defaultY: number,
): { x: number; y: number } {
  const x =
    clip.transformX !== undefined
      ? clip.transformX
      : clip.pixelX !== undefined && canvasWidth > 0
        ? +((clip.pixelX / canvasWidth) * 2 - 1).toFixed(4)
        : 0;
  // NLE normalized Y: +1 is top edge, 0 is center, -1 is bottom edge
  const y =
    clip.transformY !== undefined
      ? clip.transformY
      : clip.pixelY !== undefined && canvasHeight > 0
        ? +(1 - (clip.pixelY / canvasHeight) * 2).toFixed(4)
        : defaultY;
  return { x, y };
}

interface TimedItem<T> {
  readonly startUs: number;
  readonly durationUs: number;
  readonly item: T;
}

/** Partition timed clips into the minimum number of non-overlapping NLE tracks/lanes. */
function packNonOverlappingLanes<T>(items: readonly TimedItem<T>[]): Array<Array<TimedItem<T>>> {
  const sorted = [...items].sort((a, b) => a.startUs - b.startUs || a.durationUs - b.durationUs);
  const lanes: Array<Array<TimedItem<T>>> = [];
  const laneEnds: number[] = [];

  for (const entry of sorted) {
    if (entry.durationUs <= 0) continue;
    let placed = false;
    for (let i = 0; i < lanes.length; i++) {
      if (laneEnds[i] <= entry.startUs) {
        lanes[i].push(entry);
        laneEnds[i] = entry.startUs + entry.durationUs;
        placed = true;
        break;
      }
    }
    if (!placed) {
      lanes.push([entry]);
      laneEnds.push(entry.startUs + entry.durationUs);
    }
  }
  return lanes;
}

function computeTotalDurationUs(spec: NleProjectSpec): number {
  let maxUs = spec.totalDurationSec ? secToUs(spec.totalDurationSec) : 0;
  for (const v of spec.visualClips) {
    maxUs = Math.max(maxUs, secToUs(v.startSec) + secToUs(v.durationSec));
  }
  for (const t of spec.textClips) {
    maxUs = Math.max(maxUs, secToUs(t.startSec) + secToUs(t.durationSec));
  }
  for (const a of spec.audioClips) {
    maxUs = Math.max(maxUs, secToUs(a.startSec) + secToUs(a.durationSec));
  }
  return maxUs;
}

// ---------------------------------------------------------------- Mac Jianying Pro 5.x Draft Exporter & Inspector

export const JIANYING_DRAFT_PLACEHOLDER = '__HOLT_DRAFT_ROOT__';

export interface ExportJianyingDraftOptions {
  /** Destination directory for the generated Jianying Pro draft folder. */
  readonly draftDir: string;
  /** Copy referenced local media files into `<draftDir>/Resources/{Video,Motion,Photos,Audio}/` (`default = true`). */
  readonly copyMedia?: boolean;
  /**
   * Path format written into `materials.*.path`:
   * - `'resolved'` (`default`): writes absolute paths to `<draftDir>/Resources/...` so Jianying opens immediately in-place.
   * - `'placeholder'`: writes `__HOLT_DRAFT_ROOT__/Resources/...` for portable zipping (`relocateJianyingDraft` resolves on install).
   */
  readonly pathMode?: 'resolved' | 'placeholder';
  /** Overwrite `draftDir` if it already exists (`default = true`). */
  readonly overwrite?: boolean;
  /** Optional cover image copied to `draft_cover.jpg`. */
  readonly coverImagePath?: string;
}

export interface ExportJianyingDraftResult {
  readonly draftId: string;
  readonly draftName: string;
  readonly draftDir: string;
  readonly draftContentPath: string;
  readonly draftMetaPath: string;
  readonly durationUs: number;
  readonly trackCount: number;
  readonly segmentCount: number;
  readonly editableTextCount: number;
  readonly copiedMediaCount: number;
}

/**
 * Export a structured `NleProjectSpec` into a non-destructive multi-track Mac Jianying Pro draft directory
 * (`draft_content.json`, `draft_info.json`, `draft_meta_info.json`, and `Resources/`).
 */
export function exportJianyingDraft(
  spec: NleProjectSpec,
  options: ExportJianyingDraftOptions,
): ExportJianyingDraftResult {
  if (!spec.name.trim()) {
    throw new Error('exportJianyingDraft: spec.name must be a non-empty string.');
  }
  if (spec.templateConfig) {
    const check = validateFrameTemplateConfig(spec.templateConfig);
    if (!check.ok) {
      throw new Error(`exportJianyingDraft: invalid templateConfig:\n${check.issues.join('\n')}`);
    }
  }

  const draftDir = path.resolve(options.draftDir);
  if (fs.existsSync(draftDir)) {
    if (options.overwrite === false) {
      throw new Error(`exportJianyingDraft: destination already exists: ${draftDir}`);
    }
    fs.rmSync(draftDir, { recursive: true, force: true });
  }
  fs.mkdirSync(draftDir, { recursive: true });

  const copyMedia = options.copyMedia !== false;
  const pathMode = options.pathMode ?? 'resolved';
  const draftId = upperUuid();
  const totalDurationUs = computeTotalDurationUs(spec);
  const nowUs = Date.now() * 1000;

  let copiedMediaCount = 0;
  const stagedMediaMap = new Map<string, string>();

  const resolveMediaMaterialPath = (srcPath: string, subfolder: 'Video' | 'Motion' | 'Photos' | 'Audio', matId: string): string => {
    const absSrc = path.resolve(srcPath);
    const cacheKey = `${subfolder}:${absSrc}`;
    const existing = stagedMediaMap.get(cacheKey);
    if (existing) return existing;

    if (copyMedia && fs.existsSync(absSrc) && fs.statSync(absSrc).isFile()) {
      const ext = path.extname(absSrc) || '.bin';
      const base = path.basename(absSrc, ext).replace(/[^\w.-]+/g, '_').slice(0, 48) || 'asset';
      const fileName = `${base}_${matId.slice(0, 8)}${ext}`;
      const rel = path.posix.join('Resources', subfolder, fileName);
      const destAbs = path.join(draftDir, 'Resources', subfolder, fileName);
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.copyFileSync(absSrc, destAbs);
      copiedMediaCount++;
      const recorded =
        pathMode === 'placeholder'
          ? `${JIANYING_DRAFT_PLACEHOLDER}/${rel}`
          : destAbs;
      stagedMediaMap.set(cacheKey, recorded);
      return recorded;
    }

    const fallbackRecorded = pathMode === 'placeholder' ? srcPath : absSrc;
    stagedMediaMap.set(cacheKey, fallbackRecorded);
    return fallbackRecorded;
  };

  const videos: Array<Record<string, unknown>> = [];
  const audios: Array<Record<string, unknown>> = [];
  const texts: Array<Record<string, unknown>> = [];
  const speeds: Array<Record<string, unknown>> = [];
  const canvases: Array<Record<string, unknown>> = [];
  const soundChannelMappings: Array<Record<string, unknown>> = [];
  const vocalSeparations: Array<Record<string, unknown>> = [];

  const makeExtraRefs = (): string[] => {
    const speedId = upperUuid();
    speeds.push({ curve_speed: null, id: speedId, mode: 0, speed: 1.0, type: 'speed' });
    const canvasId = upperUuid();
    canvases.push({ album_image: '', blur: 0.0, color: '', id: canvasId, image: '', image_id: '', image_name: '', source_platform: 0, team_id: '', type: 'canvas_color' });
    const scmId = upperUuid();
    soundChannelMappings.push({ audio_channel_mapping: 0, id: scmId, is_config_open: false, type: '' });
    const vsId = upperUuid();
    vocalSeparations.push({ choice: 0, id: vsId, production_path: '', time_range: null, type: 'vocal_separation' });
    return [speedId, canvasId, scmId, vsId];
  };

  // 1. Group visual clips by layer (`0` = base cuts, `1..N` = alpha overlays / PIP)
  const visualsByLayer = new Map<number, TimedItem<NleVisualClipSpec>[]>();
  for (const vc of spec.visualClips) {
    const layer = vc.layer ?? (vc.kind === 'alpha-overlay' ? 1 : 0);
    const list = visualsByLayer.get(layer) ?? [];
    list.push({
      startUs: secToUs(vc.startSec),
      durationUs: secToUs(vc.durationSec),
      item: vc,
    });
    visualsByLayer.set(layer, list);
  }

  const tracks: Array<Record<string, unknown>> = [];
  let segmentCount = 0;

  const sortedLayers = [...visualsByLayer.keys()].sort((a, b) => a - b);
  for (const layerIdx of sortedLayers) {
    const packedLanes = packNonOverlappingLanes(visualsByLayer.get(layerIdx) ?? []);
    for (const lane of packedLanes) {
      const segments: Array<Record<string, unknown>> = [];
      for (const entry of lane) {
        const vc = entry.item;
        const matId = upperUuid();
        const ext = path.extname(vc.path).toLowerCase();
        const isPhoto = vc.kind === 'photo' || ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp';
        const isAlpha = vc.kind === 'alpha-overlay';
        const subfolder = isAlpha ? 'Motion' : isPhoto ? 'Photos' : 'Video';
        const matPath = resolveMediaMaterialPath(vc.path, subfolder, matId);
        const srcStartUs = secToUs(vc.sourceStartSec ?? 0);

        videos.push({
          audio_fade: null,
          category_id: '',
          category_name: 'local',
          check_flag: 63487,
          crop: {
            lower_left_x: 0.0,
            lower_left_y: 1.0,
            lower_right_x: 1.0,
            lower_right_y: 1.0,
            upper_left_x: 0.0,
            upper_left_y: 0.0,
            upper_right_x: 1.0,
            upper_right_y: 0.0,
          },
          crop_ratio: 'free',
          crop_scale: 1.0,
          duration: isPhoto ? Math.max(entry.durationUs, 10_800_000_000) : srcStartUs + entry.durationUs,
          has_alpha: isAlpha,
          height: spec.height,
          id: matId,
          local_material_id: '',
          material_id: '',
          material_name: vc.name ?? path.basename(vc.path),
          media_path: '',
          path: matPath,
          type: isPhoto ? 'photo' : 'video',
          width: spec.width,
        });

        const refs = makeExtraRefs();
        const scale = vc.scale ?? 1.0;
        segments.push({
          cartoon: false,
          clip: {
            alpha: Math.max(0, Math.min(1, vc.opacity ?? 1.0)),
            flip: { horizontal: false, vertical: false },
            rotation: 0.0,
            scale: { x: scale, y: scale },
            transform: { x: vc.transformX ?? 0.0, y: vc.transformY ?? 0.0 },
          },
          common_keyframes: [],
          enable_adjust: true,
          enable_color_curves: true,
          enable_color_wheels: true,
          enable_lut: true,
          enable_smart_color_adjust: false,
          extra_material_refs: refs,
          group_id: '',
          hdr_settings: { intensity: 1.0, mode: 1, nits: 1000 },
          id: upperUuid(),
          intensifies_audio: false,
          is_placeholder: false,
          is_tone_modify: false,
          keyframe_refs: [],
          last_nonzero_volume: 1.0,
          material_id: matId,
          render_index: 0,
          responsive_layout: { enable: false, horizontal_pos_layout: 0, size_layout: 0, target_follow: '', vertical_pos_layout: 0 },
          reverse: false,
          source_timerange: {
            duration: entry.durationUs,
            start: isPhoto ? 0 : srcStartUs,
          },
          speed: 1.0,
          target_timerange: {
            duration: entry.durationUs,
            start: entry.startUs,
          },
          template_id: '',
          template_scene: 'default',
          track_attribute: 0,
          track_render_index: layerIdx,
          uniform_scale: { on: true, value: 1.0 },
          visible: true,
          volume: isAlpha || isPhoto ? 0.0 : 1.0,
        });
        segmentCount++;
      }

      tracks.push({
        attribute: 0,
        flag: 0,
        id: upperUuid(),
        is_default_name: true,
        name: '',
        segments,
        type: 'video',
      });
    }
  }

  // 2. Native Editable Text Tracks (Subtitles separated from Titles / Metrics / DOIs, non-overlapping per track)
  const subtitleItems: TimedItem<NleTextClipSpec>[] = [];
  const overlayTextItems: TimedItem<NleTextClipSpec>[] = [];
  for (const tc of spec.textClips) {
    if (!tc.text) continue;
    const item: TimedItem<NleTextClipSpec> = {
      startUs: secToUs(tc.startSec),
      durationUs: secToUs(tc.durationSec),
      item: tc,
    };
    if ((tc.role ?? 'subtitle') === 'subtitle') {
      subtitleItems.push(item);
    } else {
      overlayTextItems.push(item);
    }
  }

  const allTextLanes = [
    ...packNonOverlappingLanes(subtitleItems),
    ...packNonOverlappingLanes(overlayTextItems),
  ];

  for (let tIdx = 0; tIdx < allTextLanes.length; tIdx++) {
    const lane = allTextLanes[tIdx];
    const segments: Array<Record<string, unknown>> = [];
    for (const entry of lane) {
      const tc = entry.item;
      const matId = upperUuid();
      const defaults = defaultRoleTypography(tc.role, spec.templateConfig);
      const fontFamily = tc.fontFamily ?? defaults.fontFamily;
      const fontSize = tc.fontSize ?? defaults.fontSize;
      const bold = tc.bold ?? defaults.bold;
      const rgb01 = parseHexRgb01(tc.color ?? defaults.color);
      const alignCode = tc.align === 'left' ? 0 : tc.align === 'right' ? 2 : 1;
      // Jianying text size scale (~15.0 corresponds to ~44px on 1080p vertical canvas)
      const jySize = +(Math.max(4, (fontSize / 44) * 15)).toFixed(2);

      const contentObj = {
        styles: [
          {
            fill: {
              alpha: 1.0,
              content: {
                render_type: 'solid',
                solid: {
                  alpha: 1.0,
                  color: rgb01,
                },
              },
            },
            font: { id: '', path: '', name: fontFamily },
            bold,
            size: jySize,
            range: [0, tc.text.length],
          },
        ],
        text: tc.text,
      };

      texts.push({
        add_type: 0,
        alignment: alignCode,
        background_alpha: 1.0,
        background_color: '',
        background_fill: '',
        background_height: 0.14,
        background_horizontal_offset: 0.0,
        background_round_radius: 0.0,
        background_style: 0,
        background_vertical_offset: 0.0,
        background_width: 0.14,
        bold_width: bold ? 0.008 : 0.0,
        border_alpha: 1.0,
        border_color: '',
        border_width: 0.08,
        check_flag: 7,
        combo_info: { text_templates: [] },
        content: JSON.stringify(contentObj),
        fixed_height: -1.0,
        fixed_width: -1.0,
        font_category_id: '',
        font_category_name: '',
        font_id: '',
        font_name: fontFamily,
        font_path: '',
        font_resource_id: '',
        font_size: jySize,
        font_source_platform: 0,
        font_team_id: '',
        font_title: fontFamily,
        font_url: '',
        fonts: [],
        force_apply_line_max_width: false,
        global_alpha: 1.0,
        group_id: '',
        has_shadow: tc.role === 'subtitle' || tc.role === undefined,
        id: matId,
        initial_scale: 1.0,
        inner_padding: -1.0,
        is_rich_text: false,
        italic_degree: 0,
        ktv_color: '',
        language: '',
        layer_weight: 1,
        letter_spacing: 0.0,
        line_feed: 1,
        line_max_width: 0.86,
        line_spacing: 0.02,
        multi_language_current: 'none',
        name: tc.role ?? 'subtitle',
        original_size: [],
        preset_category: '',
        preset_category_id: '',
        preset_has_set_alignment: false,
        preset_id: '',
        preset_index: 0,
        preset_name: '',
        recognize_task_id: '',
        recognize_type: 0,
        relevance_segment: [],
        shadow_alpha: 0.75,
        shadow_angle: -45.0,
        shadow_color: '#000000',
        shadow_distance: 4.0,
        shadow_point: { x: 0.6, y: -0.6 },
        shadow_smoothing: 0.45,
        shape_clip_x: false,
        shape_clip_y: false,
        style_name: '',
        sub_type: 0,
        subtitle_keywords: null,
        subtitle_template_original_fontsize: 0.0,
        text_alpha: 1.0,
        text_color: tc.color ?? defaults.color,
        text_curve: null,
        text_preset_resource_id: '',
        text_size: Math.round(fontSize),
        text_to_audio_ids: [],
        tts_auto_update: false,
        type: tc.role === 'subtitle' || tc.role === undefined ? 'subtitle' : 'text',
        typesetting: 0,
        underline: false,
        underline_offset: 0.22,
        underline_width: 0.05,
        use_effect_default_color: true,
        words: { end_time: [], start_time: [], text: [] },
      });

      const pos = resolveNormalizedTransform(tc, spec.width, spec.height, defaults.defaultY);
      const speedId = upperUuid();
      speeds.push({ curve_speed: null, id: speedId, mode: 0, speed: 1.0, type: 'speed' });

      segments.push({
        cartoon: false,
        clip: {
          alpha: 1.0,
          flip: { horizontal: false, vertical: false },
          rotation: 0.0,
          scale: { x: 1.0, y: 1.0 },
          transform: { x: pos.x, y: pos.y },
        },
        common_keyframes: [],
        enable_adjust: false,
        enable_color_curves: true,
        enable_color_wheels: true,
        enable_lut: false,
        enable_smart_color_adjust: false,
        extra_material_refs: [speedId],
        group_id: '',
        hdr_settings: null,
        id: upperUuid(),
        intensifies_audio: false,
        is_placeholder: false,
        is_tone_modify: false,
        keyframe_refs: [],
        last_nonzero_volume: 1.0,
        material_id: matId,
        render_index: 14000 + tIdx,
        responsive_layout: { enable: false, horizontal_pos_layout: 0, size_layout: 0, target_follow: '', vertical_pos_layout: 0 },
        reverse: false,
        source_timerange: null,
        speed: 1.0,
        target_timerange: {
          duration: entry.durationUs,
          start: entry.startUs,
        },
        template_id: '',
        template_scene: 'default',
        track_attribute: 0,
        track_render_index: tIdx,
        uniform_scale: { on: true, value: 1.0 },
        visible: true,
        volume: 1.0,
      });
      segmentCount++;
    }

    tracks.push({
      attribute: 0,
      flag: 0,
      id: upperUuid(),
      is_default_name: true,
      name: '',
      segments,
      type: 'text',
    });
  }

  // 3. Decoupled Audio Stem Tracks (`voiceover`, `bgm`, `sfx` separated cleanly onto dedicated tracks!)
  const audioRoleOrder: readonly NleAudioRole[] = ['voiceover', 'bgm', 'sfx'];
  for (const role of audioRoleOrder) {
    const roleItems: TimedItem<NleAudioClipSpec>[] = spec.audioClips
      .filter((a) => a.role === role)
      .map((a) => ({
        startUs: secToUs(a.startSec),
        durationUs: secToUs(a.durationSec),
        item: a,
      }));
    if (roleItems.length === 0) continue;

    const lanes = packNonOverlappingLanes(roleItems);
    for (const lane of lanes) {
      const segments: Array<Record<string, unknown>> = [];
      for (const entry of lane) {
        const ac = entry.item;
        const matId = upperUuid();
        const matPath = resolveMediaMaterialPath(ac.path, 'Audio', matId);
        const srcStartUs = secToUs(ac.sourceStartSec ?? 0);

        audios.push({
          app_id: 0,
          category_id: '',
          category_name: 'local',
          check_flag: 1,
          copyright_limit_type: 'none',
          duration: srcStartUs + entry.durationUs,
          effect_id: '',
          formula_id: '',
          id: matId,
          intensifies_path: '',
          is_ai_clone_tone: false,
          is_text_edit_overdub: false,
          is_ugc: false,
          local_material_id: matId,
          music_id: '',
          name: ac.name ?? path.basename(ac.path),
          path: matPath,
          query: '',
          request_id: '',
          resource_id: '',
          search_id: '',
          source_from: '',
          source_platform: 0,
          team_id: '',
          text_id: '',
          tone_category_id: '',
          tone_category_name: '',
          tone_effect_id: '',
          tone_effect_name: '',
          tone_platform: '',
          tone_second_category_id: '',
          tone_second_category_name: '',
          tone_speaker: '',
          tone_type: '',
          type: role === 'bgm' ? 'music' : 'extract_music',
          video_id: '',
          wave_points: [],
        });

        const refs = makeExtraRefs();
        const vol = Math.max(0, Math.min(2, ac.volume ?? (role === 'bgm' ? 0.22 : 1.0)));
        segments.push({
          cartoon: false,
          clip: null,
          common_keyframes: [],
          enable_adjust: false,
          enable_color_curves: true,
          enable_color_wheels: true,
          enable_lut: false,
          enable_smart_color_adjust: false,
          extra_material_refs: refs,
          group_id: '',
          hdr_settings: null,
          id: upperUuid(),
          intensifies_audio: false,
          is_placeholder: false,
          is_tone_modify: false,
          keyframe_refs: [],
          last_nonzero_volume: vol > 0 ? vol : 1.0,
          material_id: matId,
          render_index: 0,
          responsive_layout: { enable: false, horizontal_pos_layout: 0, size_layout: 0, target_follow: '', vertical_pos_layout: 0 },
          reverse: false,
          source_timerange: {
            duration: entry.durationUs,
            start: srcStartUs,
          },
          speed: 1.0,
          target_timerange: {
            duration: entry.durationUs,
            start: entry.startUs,
          },
          template_id: '',
          template_scene: 'default',
          track_attribute: 0,
          track_render_index: 0,
          uniform_scale: null,
          visible: true,
          volume: vol,
        });
        segmentCount++;
      }

      tracks.push({
        attribute: 0,
        flag: 0,
        id: upperUuid(),
        is_default_name: false,
        name: role,
        segments,
        type: 'audio',
      });
    }
  }

  const ratio =
    spec.width === 1080 && spec.height === 1920
      ? '9:16'
      : spec.width === 1920 && spec.height === 1080
        ? '16:9'
        : 'original';

  const draftContent = {
    canvas_config: {
      height: spec.height,
      ratio,
      width: spec.width,
    },
    color_space: 0,
    config: {
      adjust_max_index: 1,
      attachment_info: [],
      combination_max_index: 1,
      export_range: null,
      extract_audio_last_index: 1,
      lyrics_recognition_id: '',
      lyrics_sync: true,
      lyrics_taskinfo: [],
      maintrack_adsorb: false,
      material_save_mode: 0,
      multi_language_current: 'none',
      multi_language_list: [],
      multi_language_main: 'none',
      multi_language_mode: 'none',
      original_sound_last_index: 1,
      record_audio_last_index: 1,
      sticker_max_index: 1,
      subtitle_keywords_config: null,
      subtitle_recognition_id: '',
      subtitle_sync: true,
      subtitle_taskinfo: [],
      system_font_list: [],
      video_mute: false,
      zoom_info_params: null,
    },
    cover: null,
    create_time: nowUs,
    duration: totalDurationUs,
    extra_info: null,
    fps: spec.fps,
    free_render_index_mode_on: false,
    group_container: null,
    id: draftId,
    keyframe_graph_list: [],
    keyframes: {
      adjusts: [],
      audios: [],
      effects: [],
      filters: [],
      handwrites: [],
      stickers: [],
      texts: [],
      videos: [],
    },
    last_modified_platform: {
      app_id: 3704,
      app_source: 'lv',
      app_version: '5.9.0',
      os: 'mac',
    },
    materials: {
      ai_translates: [],
      audio_balances: [],
      audio_effects: [],
      audio_fades: [],
      audio_track_indexes: [],
      audios,
      beats: [],
      canvases,
      chromas: [],
      color_curves: [],
      digital_humans: [],
      drafts: [],
      effects: [],
      flowers: [],
      green_screens: [],
      handwrites: [],
      hsl: [],
      images: [],
      log_color_wheels: [],
      loudnesses: [],
      manual_deformations: [],
      masks: [],
      material_animations: [],
      material_colors: [],
      multi_language_refs: [],
      placeholders: [],
      plugin_effects: [],
      primary_color_wheels: [],
      realtime_denoises: [],
      shapes: [],
      smart_crops: [],
      smart_relights: [],
      sound_channel_mappings: soundChannelMappings,
      speeds,
      stickers: [],
      tail_leaders: [],
      text_templates: [],
      texts,
      time_marks: [],
      transitions: [],
      video_effects: [],
      video_trackings: [],
      videos,
      vocal_beautifys: [],
      vocal_separations: vocalSeparations,
    },
    mutable_config: null,
    name: spec.name.trim(),
    new_version: '110.0.0',
    platform: {
      app_id: 3704,
      app_source: 'lv',
      app_version: '5.9.0',
      os: 'mac',
    },
    relationships: [],
    render_index_track_mode_on: true,
    retouch_cover: null,
    source: 'default',
    static_cover_image_path: '',
    time_marks: null,
    tracks,
    update_time: nowUs,
    version: 360000,
  };

  const draftMeta = {
    cloud_package_completed_time: '',
    draft_cloud_capcut_purchase_info: '',
    draft_cloud_last_action_download: false,
    draft_cloud_materials: [],
    draft_cloud_purchase_info: '',
    draft_cloud_template_id: '',
    draft_cloud_tutorial_info: '',
    draft_cloud_videocut_purchase_info: '',
    draft_cover: options.coverImagePath ? 'draft_cover.jpg' : '',
    draft_deeplink_url: '',
    draft_enterprise_info: {
      draft_enterprise_extra: '',
      draft_enterprise_id: '',
      draft_enterprise_name: '',
      enterprise_material: [],
    },
    draft_fold_path: pathMode === 'placeholder' ? JIANYING_DRAFT_PLACEHOLDER : draftDir,
    draft_id: draftId,
    draft_is_ai_packaging_used: false,
    draft_is_ai_shorts: false,
    draft_is_article_video_draft: false,
    draft_is_from_deeplink: 'false',
    draft_is_invisible: false,
    draft_materials: [
      { type: 0, value: [] },
      { type: 1, value: [] },
      { type: 2, value: [] },
      { type: 3, value: [] },
      { type: 6, value: [] },
      { type: 7, value: [] },
      { type: 8, value: [] },
    ],
    draft_materials_copied_info: [],
    draft_name: spec.name.trim(),
    draft_new_version: '',
    draft_removable_storage_device: '',
    draft_root_path: pathMode === 'placeholder' ? JIANYING_DRAFT_PLACEHOLDER : path.dirname(draftDir),
    draft_segment_extra_info: [],
    draft_timeline_materials_size_: 0,
    draft_type: '',
    tm_draft_cloud_completed: '',
    tm_draft_cloud_modified: 0,
    tm_draft_create: nowUs,
    tm_draft_modified: nowUs,
    tm_draft_removed: 0,
    tm_duration: totalDurationUs,
  };

  const draftContentJson = JSON.stringify(draftContent, null, 2);
  const draftContentPath = path.join(draftDir, 'draft_content.json');
  const draftInfoPath = path.join(draftDir, 'draft_info.json');
  const draftMetaPath = path.join(draftDir, 'draft_meta_info.json');

  fs.writeFileSync(draftContentPath, draftContentJson + '\n', 'utf8');
  fs.writeFileSync(draftInfoPath, draftContentJson + '\n', 'utf8');
  fs.writeFileSync(draftMetaPath, JSON.stringify(draftMeta, null, 2) + '\n', 'utf8');

  if (options.coverImagePath) {
    const absCover = path.resolve(options.coverImagePath);
    if (fs.existsSync(absCover)) {
      fs.copyFileSync(absCover, path.join(draftDir, 'draft_cover.jpg'));
    }
  }

  return {
    draftId,
    draftName: spec.name.trim(),
    draftDir,
    draftContentPath,
    draftMetaPath,
    durationUs: totalDurationUs,
    trackCount: tracks.length,
    segmentCount,
    editableTextCount: texts.length,
    copiedMediaCount,
  };
}

export interface JianyingDraftInspectionReport {
  readonly ok: boolean;
  readonly draftId: string;
  readonly draftName: string;
  readonly durationUs: number;
  readonly durationSec: number;
  readonly tracks: number;
  readonly segments: number;
  readonly trackTypes: Readonly<Record<string, number>>;
  readonly editableTextMaterials: number;
  readonly videoMaterials: number;
  readonly audioMaterials: number;
  readonly missingMedia: string[];
  readonly externalMedia: string[];
  readonly overlappingSegments: string[];
}

/**
 * Inspect a generated or adapted Jianying Pro draft directory for broken media paths, missing materials,
 * and intra-track microsecond timeline overlaps.
 */
export function inspectJianyingDraft(draftDirInput: string): JianyingDraftInspectionReport {
  const draftDir = path.resolve(draftDirInput);
  const contentPath = path.join(draftDir, 'draft_content.json');
  const raw = JSON.parse(fs.readFileSync(contentPath, 'utf8'));
  const materials = raw.materials ?? {};
  const tracks: any[] = Array.isArray(raw.tracks) ? raw.tracks : [];
  const trackTypes: Record<string, number> = {};
  const overlappingSegments: string[] = [];
  let segmentTotal = 0;

  for (let t = 0; t < tracks.length; t++) {
    const tr = tracks[t];
    const kind = String(tr.type ?? 'unknown');
    trackTypes[kind] = (trackTypes[kind] ?? 0) + 1;
    const segs: any[] = Array.isArray(tr.segments) ? tr.segments : [];
    segmentTotal += segs.length;

    const sorted = [...segs].sort(
      (a, b) => (a?.target_timerange?.start ?? 0) - (b?.target_timerange?.start ?? 0),
    );
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]?.target_timerange;
      const curr = sorted[i]?.target_timerange;
      if (prev && curr && prev.start + prev.duration > curr.start) {
        overlappingSegments.push(
          `track[${t}](${kind}): segment ${sorted[i - 1].id} (${prev.start}..${prev.start + prev.duration}) overlaps ${sorted[i].id} (${curr.start})`,
        );
      }
    }
  }

  const missingMedia: string[] = [];
  const externalMedia: string[] = [];
  const mediaBuckets = [
    ...(materials.videos ?? []),
    ...(materials.audios ?? []),
    ...(materials.images ?? []),
  ];

  for (const m of mediaBuckets) {
    const rawPath: string | undefined = m?.path;
    if (!rawPath) continue;
    let resolved: string;
    if (rawPath.startsWith(`${JIANYING_DRAFT_PLACEHOLDER}/`)) {
      resolved = path.join(draftDir, rawPath.slice(JIANYING_DRAFT_PLACEHOLDER.length + 1));
    } else if (rawPath.startsWith('__SLOCK_DRAFT__/')) {
      resolved = path.join(draftDir, rawPath.slice('__SLOCK_DRAFT__/'.length));
    } else if (path.isAbsolute(rawPath)) {
      resolved = rawPath;
      const relToDraft = path.relative(draftDir, resolved);
      if (relToDraft.startsWith('..') || path.isAbsolute(relToDraft)) {
        externalMedia.push(rawPath);
      }
    } else {
      resolved = path.join(draftDir, rawPath);
    }

    if (!fs.existsSync(resolved)) {
      missingMedia.push(rawPath);
    }
  }

  const durationUs = Number(raw.duration ?? 0);
  return {
    ok: missingMedia.length === 0 && overlappingSegments.length === 0,
    draftId: String(raw.id ?? ''),
    draftName: String(raw.name ?? ''),
    durationUs,
    durationSec: +(durationUs / US_PER_SEC).toFixed(3),
    tracks: tracks.length,
    segments: segmentTotal,
    trackTypes,
    editableTextMaterials: Array.isArray(materials.texts) ? materials.texts.length : 0,
    videoMaterials: Array.isArray(materials.videos) ? materials.videos.length : 0,
    audioMaterials: Array.isArray(materials.audios) ? materials.audios.length : 0,
    missingMedia,
    externalMedia,
    overlappingSegments,
  };
}

/**
 * Resolve portable `__HOLT_DRAFT_ROOT__` placeholders inside a copied/unzipped Jianying draft directory
 * to its final local installation folder (e.g. `~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft/<slug>`).
 */
export function relocateJianyingDraft(draftDirInput: string, targetRootPath?: string): void {
  const draftDir = path.resolve(draftDirInput);
  const finalRoot = path.resolve(targetRootPath ?? draftDir);
  for (const name of ['draft_content.json', 'draft_info.json', 'draft_meta_info.json']) {
    const file = path.join(draftDir, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const replaced = text.replaceAll(JIANYING_DRAFT_PLACEHOLDER, finalRoot);
    fs.writeFileSync(file, replaced, 'utf8');
  }
}

// ---------------------------------------------------------------- FCPXML v1.10 Exporter (Final Cut Pro / Resolve / Premiere)

function escapeXml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function secToRationalFrames(sec: number, fps: number): string {
  const safeFps = Math.max(1, Math.round(fps));
  const frames = Math.max(0, Math.round(sec * safeFps));
  return `${frames}/${safeFps}s`;
}

function linearGainToDb(gain: number): string {
  if (gain <= 0.0001) return '-96dB';
  const db = 20 * Math.log10(gain);
  return `${db >= 0 ? '+' : ''}${db.toFixed(2)}dB`;
}

export interface ExportFcpxmlOptions {
  /** Optional `.fcpxml` file path to write on disk. */
  readonly outputPath?: string;
  /** Event name inside the FCPXML `<library>` (`default = 'Holt Video Exports'`). */
  readonly eventName?: string;
}

/**
 * Compile a multi-track `NleProjectSpec` into standards-compliant FCPXML v1.10 (`.fcpxml`)
 * with frame-exact rational timestamps, connected alpha motion lanes, native editable `<title>` elements,
 * and role-tagged (`dialogue`, `music`, `effects`) audio stems.
 */
export function exportFcpxml(spec: NleProjectSpec, options: ExportFcpxmlOptions = {}): string {
  const fps = Math.max(1, Math.round(spec.fps));
  const totalSec = computeTotalDurationUs(spec) / US_PER_SEC;
  const totalDurRat = secToRationalFrames(totalSec, fps);
  const frameDurRat = `1/${fps}s`;

  const assetIdByKey = new Map<string, { id: string; name: string; src: string; hasVideo: boolean; hasAudio: boolean; durationRat: string }>();
  let nextAssetSeq = 2;

  const registerAsset = (filePath: string, name: string, hasVideo: boolean, hasAudio: boolean, minDurSec: number): string => {
    const abs = path.resolve(filePath);
    const key = `${hasVideo ? 'V' : ''}${hasAudio ? 'A' : ''}:${abs}`;
    const existing = assetIdByKey.get(key);
    if (existing) return existing.id;
    const id = `r${nextAssetSeq++}`;
    const fileUrl = `file://${encodeURI(abs.replaceAll('\\', '/'))}`;
    assetIdByKey.set(key, {
      id,
      name,
      src: fileUrl,
      hasVideo,
      hasAudio,
      durationRat: secToRationalFrames(Math.max(minDurSec, totalSec, 10), fps),
    });
    return id;
  };

  for (const vc of spec.visualClips) {
    const ext = path.extname(vc.path).toLowerCase();
    const isPhoto = vc.kind === 'photo' || ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp';
    const isAlpha = vc.kind === 'alpha-overlay';
    registerAsset(
      vc.path,
      vc.name ?? path.basename(vc.path),
      true,
      !isPhoto && !isAlpha,
      (vc.sourceStartSec ?? 0) + vc.durationSec,
    );
  }

  for (const ac of spec.audioClips) {
    registerAsset(
      ac.path,
      ac.name ?? path.basename(ac.path),
      false,
      true,
      (ac.sourceStartSec ?? 0) + ac.durationSec,
    );
  }

  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<!DOCTYPE fcpxml>');
  lines.push('<fcpxml version="1.10">');
  lines.push('  <resources>');
  lines.push(
    `    <format id="r1" name="FFVideoFormat${spec.width}x${spec.height}p${fps}" frameDuration="${frameDurRat}" width="${spec.width}" height="${spec.height}" colorSpace="1-1-1 (Rec. 709)"/>`,
  );
  lines.push(
    '    <effect id="r_title" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>',
  );
  for (const asset of assetIdByKey.values()) {
    lines.push(
      `    <asset id="${asset.id}" name="${escapeXml(asset.name)}" start="0s" duration="${asset.durationRat}" hasVideo="${asset.hasVideo ? 1 : 0}" hasAudio="${asset.hasAudio ? 1 : 0}" format="r1">`,
    );
    lines.push(`      <media-rep kind="original-media" src="${escapeXml(asset.src)}"/>`);
    lines.push('    </asset>');
  }
  lines.push('  </resources>');
  lines.push('  <library>');
  lines.push(`    <event name="${escapeXml(options.eventName ?? 'Holt Video Exports')}">`);
  lines.push(`      <project name="${escapeXml(spec.name)}">`);
  lines.push(`        <sequence format="r1" duration="${totalDurRat}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`);
  lines.push('          <spine>');
  lines.push(`            <gap name="Master Spine" offset="0s" start="0s" duration="${totalDurRat}">`);

  // Connected visual lanes (+1 = base cuts, +2.. = alpha overlays)
  for (const vc of spec.visualClips) {
    const ext = path.extname(vc.path).toLowerCase();
    const isPhoto = vc.kind === 'photo' || ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp';
    const isAlpha = vc.kind === 'alpha-overlay';
    const refId = registerAsset(
      vc.path,
      vc.name ?? path.basename(vc.path),
      true,
      !isPhoto && !isAlpha,
      (vc.sourceStartSec ?? 0) + vc.durationSec,
    );
    const lane = 1 + (vc.layer ?? (isAlpha ? 1 : 0));
    const offsetRat = secToRationalFrames(vc.startSec, fps);
    const startRat = secToRationalFrames(isPhoto ? 0 : (vc.sourceStartSec ?? 0), fps);
    const durRat = secToRationalFrames(vc.durationSec, fps);
    const tag = isPhoto ? 'video' : 'asset-clip';
    lines.push(
      `              <${tag} ref="${refId}" lane="${lane}" name="${escapeXml(vc.name ?? path.basename(vc.path))}" offset="${offsetRat}" start="${startRat}" duration="${durRat}"/>`,
    );
  }

  // Connected native editable <title> lanes above video layers
  const maxVisualLayer = spec.visualClips.reduce(
    (acc, v) => Math.max(acc, v.layer ?? (v.kind === 'alpha-overlay' ? 1 : 0)),
    0,
  );
  const baseTextLane = maxVisualLayer + 2;

  for (let i = 0; i < spec.textClips.length; i++) {
    const tc = spec.textClips[i];
    if (!tc.text) continue;
    const defaults = defaultRoleTypography(tc.role, spec.templateConfig);
    const fontFamily = tc.fontFamily ?? defaults.fontFamily;
    const fontSize = Math.round(tc.fontSize ?? defaults.fontSize);
    const bold = tc.bold ?? defaults.bold;
    const [r, g, b] = parseHexRgb01(tc.color ?? defaults.color);
    const align = tc.align ?? 'center';
    const pos = resolveNormalizedTransform(tc, spec.width, spec.height, defaults.defaultY);
    const roleLaneOffset = (tc.role ?? 'subtitle') === 'subtitle' ? 0 : 1;
    const lane = baseTextLane + roleLaneOffset;
    const offsetRat = secToRationalFrames(tc.startSec, fps);
    const durRat = secToRationalFrames(tc.durationSec, fps);
    const styleId = `ts${i + 1}`;
    // FCPXML title position offset in 100-unit screen-height coordinates
    const fcpX = +(pos.x * 50 * (spec.width / Math.max(1, spec.height))).toFixed(2);
    const fcpY = +(pos.y * 50).toFixed(2);

    lines.push(
      `              <title ref="r_title" lane="${lane}" name="${escapeXml(`${tc.role ?? 'subtitle'}: ${tc.text.slice(0, 28)}`)}" offset="${offsetRat}" start="0s" duration="${durRat}">`,
    );
    lines.push(`                <adjust-transform position="${fcpX} ${fcpY}"/>`);
    lines.push('                <text>');
    lines.push(`                  <text-style ref="${styleId}">${escapeXml(tc.text)}</text-style>`);
    lines.push('                </text>');
    lines.push(
      `                <text-style-def id="${styleId}">`,
    );
    lines.push(
      `                  <text-style font="${escapeXml(fontFamily)}" fontSize="${fontSize}" fontFace="${bold ? 'Bold' : 'Regular'}" fontColor="${r} ${g} ${b} 1" alignment="${align}"/>`,
    );
    lines.push('                </text-style-def>');
    lines.push('              </title>');
  }

  // Connected audio stems on negative lanes (-1 = dialogue/VO, -2 = music/BGM, -3 = effects/SFX)
  for (const ac of spec.audioClips) {
    const refId = registerAsset(
      ac.path,
      ac.name ?? path.basename(ac.path),
      false,
      true,
      (ac.sourceStartSec ?? 0) + ac.durationSec,
    );
    const lane = ac.role === 'voiceover' ? -1 : ac.role === 'bgm' ? -2 : -3;
    const fcpRole = ac.role === 'voiceover' ? 'dialogue' : ac.role === 'bgm' ? 'music' : 'effects';
    const offsetRat = secToRationalFrames(ac.startSec, fps);
    const startRat = secToRationalFrames(ac.sourceStartSec ?? 0, fps);
    const durRat = secToRationalFrames(ac.durationSec, fps);
    const vol = ac.volume ?? (ac.role === 'bgm' ? 0.22 : 1.0);
    if (Math.abs(vol - 1.0) > 1e-3) {
      lines.push(
        `              <asset-clip ref="${refId}" lane="${lane}" audioRole="${fcpRole}" name="${escapeXml(ac.name ?? path.basename(ac.path))}" offset="${offsetRat}" start="${startRat}" duration="${durRat}">`,
      );
      lines.push(`                <adjust-volume amount="${linearGainToDb(vol)}"/>`);
      lines.push('              </asset-clip>');
    } else {
      lines.push(
        `              <asset-clip ref="${refId}" lane="${lane}" audioRole="${fcpRole}" name="${escapeXml(ac.name ?? path.basename(ac.path))}" offset="${offsetRat}" start="${startRat}" duration="${durRat}"/>`,
      );
    }
  }

  lines.push('            </gap>');
  lines.push('          </spine>');
  lines.push('        </sequence>');
  lines.push('      </project>');
  lines.push('    </event>');
  lines.push('  </library>');
  lines.push('</fcpxml>');

  const xml = lines.join('\n') + '\n';
  if (options.outputPath) {
    const absOut = path.resolve(options.outputPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, xml, 'utf8');
  }
  return xml;
}
