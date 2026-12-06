import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeShotTimingBudget,
  decodeWavMonoPcm,
  parseAnnotatedScript,
  resolveScriptAnchors,
  validateShotTimings,
  type EvidenceWord,
  type ShotTimingWarning,
  type SubtitleCue,
} from '@holtjs/stage/subtitles';
import type { VideoCutTransition } from '@holtjs/stage/headless';
import {
  compileVideoScript,
  validateStoryboardAttention,
  verifyFactLedger,
  verifyVoiceAudioGate,
  type StoryboardAttentionResult,
  type VoicePitchStats,
} from './gates.ts';
import {
  resolveExpectedPitchHz,
  type VideoProjectManifest,
} from './manifest.ts';
import {
  createPassthroughWordAligner,
  type TtsProviderAdapter,
  type WordAlignerAdapter,
} from './tts.ts';

export type VideoPipelineStageName =
  | 'script_compile'
  | 'fact_check'
  | 'attention_audit'
  | 'audio_synthesis'
  | 'timeline_compile'
  | 'review_workbench';

export type VideoJobEvent =
  | {
      readonly type: 'stage_started';
      readonly stage: VideoPipelineStageName;
      readonly timestamp: string;
    }
  | {
      readonly type: 'gate_passed';
      readonly stage: VideoPipelineStageName;
      readonly summary: string;
      readonly timestamp: string;
    }
  | {
      readonly type: 'gate_failed';
      readonly stage: VideoPipelineStageName;
      readonly reason: string;
      readonly timestamp: string;
    }
  | {
      readonly type: 'shot_audio_ready';
      readonly shotId: string;
      readonly cached: boolean;
      readonly durationSec: number;
      readonly medianPitchHz: number;
      readonly completedShots: number;
      readonly totalShots: number;
      readonly timestamp: string;
    }
  | {
      readonly type: 'review_ready';
      readonly timelinePath: string;
      readonly totalDurationSec: number;
      readonly cueCount: number;
      readonly timestamp: string;
    };

export interface ShotTimelineEntry {
  readonly id: string;
  readonly index: number;
  readonly act: number;
  readonly title?: string;
  readonly visualMode: 'stage' | 'document-highlight' | 'clean-broll';
  readonly kind: string;
  readonly steps: number;
  readonly audioPath: string;
  readonly cached: boolean;
  readonly contentHash: string;
  readonly shotStartSec: number;
  readonly shotEndSec: number;
  readonly shotDurSec: number;
  readonly voStartSec: number;
  readonly voDurSec: number;
  readonly pitchStats: VoicePitchStats;
  readonly anchors: Readonly<Record<string, number>>;
  readonly transition: VideoCutTransition | null;
}

export interface AnchorTimelineEntry {
  readonly id: string;
  readonly shotId: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly frame: number;
}

export interface VideoTimelineManifest {
  readonly slug: string;
  readonly title: string;
  readonly version: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly voiceProfile: {
    readonly id: string;
    readonly label: string;
    readonly providerVoiceId: string;
    readonly expectedPitchHz: readonly [number, number];
    readonly speechRate: number;
  };
  readonly totalDurationSec: number;
  readonly totalFrames: number;
  readonly shots: readonly ShotTimelineEntry[];
  readonly anchors: Readonly<Record<string, AnchorTimelineEntry>>;
  readonly subtitleCues: readonly SubtitleCue[];
  readonly gates: {
    readonly scriptCompiled: boolean;
    readonly factChecked: boolean;
    readonly attentionChecked: boolean;
    readonly acousticPitchVerified: boolean;
    readonly unclosedQuotes: number;
    readonly timingWarnings: readonly ShotTimingWarning[];
  };
}

export interface ComputeShotHashInput {
  readonly ttsProviderId: string;
  readonly alignerId: string;
  readonly providerVoiceId: string;
  readonly speechRate: number;
  readonly speechText: string;
}

/** Deterministic SHA-256 content address for incremental per-shot TTS & word-alignment caching. */
export function computeShotAudioHash(input: ComputeShotHashInput): string {
  const normalized = input.speechText.replace(/\s+/g, ' ').trim();
  return createHash('sha256')
    .update(
      JSON.stringify({
        tts: input.ttsProviderId,
        align: input.alignerId,
        voice: input.providerVoiceId,
        rate: input.speechRate,
        text: normalized,
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

interface CachedShotMeta {
  readonly hash: string;
  readonly audioFile: string;
  readonly durationSec: number;
  readonly pitchStats: VoicePitchStats;
  readonly words: readonly EvidenceWord[];
}

export interface RunVideoAudioPipelineOptions {
  /** Working directory where `cache/`, `audio/`, and `timeline.json` are stored. */
  readonly workDir: string;
  readonly tts: TtsProviderAdapter;
  readonly aligner?: WordAlignerAdapter;
  /** Audio file extension requested from the TTS adapter (`default = 'mp3'`). */
  readonly audioExtension?: 'mp3' | 'wav';
  readonly concurrency?: number;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  /** Require `manifest.factLedger` to be present (`default = false`; always validated if present). */
  readonly requireFactLedger?: boolean;
  /** Event hook for live progress reporting (e.g. Raft App status cards / CLI telemetry). */
  readonly onEvent?: (event: VideoJobEvent) => void | Promise<void>;
}

export interface RunVideoAudioPipelineResult {
  readonly timeline: VideoTimelineManifest;
  readonly timelinePath: string;
  readonly attentionReport: StoryboardAttentionResult;
  readonly synthesizedCount: number;
  readonly cacheHitCount: number;
}

/**
 * Execute Stages 1–4 of the deterministic `@holtjs/video` pipeline:
 * 1. `compileVideoScript` (paired quotes, `<Display | spoken>`, `@{anchor}` static check)
 * 2. `verifyFactLedger` (independent primary-source ledger check)
 * 3. `validateStoryboardAttention` (3Blue1Brown × Vox progressive-disclosure & cognitive-load check)
 * 4. Content-addressed incremental TTS synthesis + mandatory `verifyVoiceAudioGate` (`F0` Hz check) + `10ms` word alignment
 * 5. Frame-quantized `VideoTimelineManifest` emission ready for human review (`exportReviewWorkbench`) & 60fps Stage rendering.
 */
export async function runVideoAudioPipeline(
  manifest: VideoProjectManifest,
  options: RunVideoAudioPipelineOptions,
): Promise<RunVideoAudioPipelineResult> {
  const emit = async (ev: VideoJobEvent): Promise<void> => {
    if (options.onEvent) await options.onEvent(ev);
  };
  const nowIso = () => new Date().toISOString();

  const fps = manifest.fps ?? 60;
  const width = manifest.width ?? 1280;
  const height = manifest.height ?? 720;
  const speechRate = manifest.voiceProfile.speechRate ?? 1.0;
  const aligner = options.aligner ?? createPassthroughWordAligner();

  // --- Stage 1: Static Script Compilation ---
  await emit({ type: 'stage_started', stage: 'script_compile', timestamp: nowIso() });
  const compiled = compileVideoScript(manifest.shots, { speechRate });
  if (!compiled.ok) {
    const reason = compiled.issues.map((i) => i.message).join('; ');
    await emit({ type: 'gate_failed', stage: 'script_compile', reason, timestamp: nowIso() });
    throw new Error(`Script compilation gate failed:\n${compiled.issues.map((i) => `  - ${i.message}`).join('\n')}`);
  }
  await emit({
    type: 'gate_passed',
    stage: 'script_compile',
    summary: `${compiled.shots.length} shots compiled (${compiled.allAnchors.length} anchors, ~${compiled.estimatedTotalSec}s)`,
    timestamp: nowIso(),
  });

  // --- Stage 1.5: Primary-Source Fact-Check Gate ---
  let factChecked = false;
  if (manifest.factLedger || options.requireFactLedger) {
    await emit({ type: 'stage_started', stage: 'fact_check', timestamp: nowIso() });
    if (!manifest.factLedger) {
      const reason = 'Missing required `factLedger` on VideoProjectManifest.';
      await emit({ type: 'gate_failed', stage: 'fact_check', reason, timestamp: nowIso() });
      throw new Error(reason);
    }
    const factRes = verifyFactLedger(manifest.factLedger, compiled);
    if (!factRes.ok) {
      const reason = factRes.issues.map((i) => i.message).join('; ');
      await emit({ type: 'gate_failed', stage: 'fact_check', reason, timestamp: nowIso() });
      throw new Error(`Fact-check gate failed:\n${factRes.issues.map((i) => `  - ${i.message}`).join('\n')}`);
    }
    factChecked = true;
    await emit({
      type: 'gate_passed',
      stage: 'fact_check',
      summary: `${factRes.verifiedCount} primary-source claims verified (${manifest.factLedger.reviewerId})`,
      timestamp: nowIso(),
    });
  }

  // --- Stage 2: 3Blue1Brown × Vox Progressive-Disclosure & Attention Audit ---
  await emit({ type: 'stage_started', stage: 'attention_audit', timestamp: nowIso() });
  const attentionReport = validateStoryboardAttention(manifest.shots, manifest.cognitiveBudget);
  if (!attentionReport.ok) {
    const reason = attentionReport.issues.map((i) => i.message).join('; ');
    await emit({ type: 'gate_failed', stage: 'attention_audit', reason, timestamp: nowIso() });
    throw new Error(
      `Storyboard cognitive-load gate failed:\n${attentionReport.issues.map((i) => `  - ${i.message}`).join('\n')}`,
    );
  }
  await emit({
    type: 'gate_passed',
    stage: 'attention_audit',
    summary: `${attentionReport.checkedShots} shots passed progressive-disclosure & cognitive budget`,
    timestamp: nowIso(),
  });

  // --- Stage 3: Content-Addressed Incremental TTS + Acoustic Pitch Gate + Word Alignment ---
  await emit({ type: 'stage_started', stage: 'audio_synthesis', timestamp: nowIso() });
  const cacheDir = path.join(options.workDir, 'cache');
  const audioDir = path.join(options.workDir, 'audio');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });

  const ext = options.audioExtension ?? 'mp3';
  const concurrency = Math.max(1, options.concurrency ?? 4);
  let completedCount = 0;
  let synthesizedCount = 0;
  let cacheHitCount = 0;

  interface ShotTrackArtifact {
    readonly index: number;
    readonly audioPath: string;
    readonly durationSec: number;
    readonly cached: boolean;
    readonly contentHash: string;
    readonly pitchStats: VoicePitchStats;
    readonly words: readonly EvidenceWord[];
  }

  const trackResults: ShotTrackArtifact[] = new Array(compiled.shots.length);

  for (let b = 0; b < compiled.shots.length; b += concurrency) {
    const slice = compiled.shots.slice(b, b + concurrency);
    await Promise.all(
      slice.map(async (cs, localIdx) => {
        const shotIdx = b + localIdx;
        const shotId = cs.shot.id;
        const hash = computeShotAudioHash({
          ttsProviderId: options.tts.id,
          alignerId: aligner.id,
          providerVoiceId: manifest.voiceProfile.providerVoiceId,
          speechRate,
          speechText: cs.parsed.speechText,
        });

        const metaPath = path.join(cacheDir, `${shotId}.${hash}.json`);
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as CachedShotMeta;
            const cachedAudioPath = path.join(audioDir, meta.audioFile);
            if (meta.hash === hash && fs.existsSync(cachedAudioPath)) {
              // Still enforce acoustic gate against current profile bounds even on cache hit!
              verifyVoiceAudioGate(meta.pitchStats, manifest.voiceProfile, {
                shotId,
                throwOnError: true,
              });
              cacheHitCount++;
              completedCount++;
              trackResults[shotIdx] = {
                index: shotIdx,
                audioPath: cachedAudioPath,
                durationSec: meta.durationSec,
                cached: true,
                contentHash: hash,
                pitchStats: meta.pitchStats,
                words: meta.words,
              };
              await emit({
                type: 'shot_audio_ready',
                shotId,
                cached: true,
                durationSec: meta.durationSec,
                medianPitchHz: meta.pitchStats.medianHz,
                completedShots: completedCount,
                totalShots: compiled.shots.length,
                timestamp: nowIso(),
              });
              return;
            }
          } catch (err) {
            if (err instanceof Error && err.name === 'VoiceProfileMismatchError') {
              throw err;
            }
          }
        }

        const requestedOut = path.join(audioDir, `${shotId}.${ext}`);
        const ttsRes = await options.tts.synthesize({
          shotId,
          speechText: cs.parsed.speechText,
          profile: manifest.voiceProfile,
          outputPath: requestedOut,
          ffmpegPath: options.ffmpegPath,
          ffprobePath: options.ffprobePath,
        });

        // Mandatory Acoustic Pitch (`F0`) Gate right after synthesis!
        const pitchGate = verifyVoiceAudioGate(
          { audioPath: ttsRes.audioPath, ffmpegPath: options.ffmpegPath },
          manifest.voiceProfile,
          { shotId, throwOnError: true },
        );

        const words = await aligner.align({
          shotId,
          audioPath: ttsRes.audioPath,
          speechText: cs.parsed.speechText,
          durationSec: ttsRes.durationSec,
          nativeWords: ttsRes.nativeWords,
        });

        const meta: CachedShotMeta = {
          hash,
          audioFile: path.basename(ttsRes.audioPath),
          durationSec: ttsRes.durationSec,
          pitchStats: pitchGate.stats,
          words,
        };
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

        synthesizedCount++;
        completedCount++;
        trackResults[shotIdx] = {
          index: shotIdx,
          audioPath: ttsRes.audioPath,
          durationSec: ttsRes.durationSec,
          cached: false,
          contentHash: hash,
          pitchStats: pitchGate.stats,
          words,
        };
        await emit({
          type: 'shot_audio_ready',
          shotId,
          cached: false,
          durationSec: ttsRes.durationSec,
          medianPitchHz: pitchGate.stats.medianHz,
          completedShots: completedCount,
          totalShots: compiled.shots.length,
          timestamp: nowIso(),
        });
      }),
    );
  }

  await emit({
    type: 'gate_passed',
    stage: 'audio_synthesis',
    summary: `All ${compiled.shots.length} shots verified (${synthesizedCount} synthesized, ${cacheHitCount} cached)`,
    timestamp: nowIso(),
  });

  // --- Stage 4: Frame-Exact Timeline, Word Anchors & Single-Row Subtitle Cues ---
  await emit({ type: 'stage_started', stage: 'timeline_compile', timestamp: nowIso() });
  let cursorSec = 0;
  const timelineShots: ShotTimelineEntry[] = [];
  const globalAnchors: Record<string, AnchorTimelineEntry> = {};
  const allSubtitleCues: SubtitleCue[] = [];

  for (let i = 0; i < compiled.shots.length; i++) {
    const cs = compiled.shots[i];
    const tr = trackResults[i];
    const leadInSec = cs.shot.leadInSec ?? 0.24;
    const postHoldSec = cs.shot.postHoldSec ?? 0.95;
    const steps = cs.shot.steps ?? Math.max(1, cs.anchorOrder.length);

    const budget = computeShotTimingBudget({
      kind: cs.shot.kind,
      steps,
      audioDurationSec: tr.durationSec,
      leadInSec,
      postHoldSec,
      speechRate,
    });

    const shotDurSec = +(
      Math.ceil(
        Math.max(budget.recommendedSec, leadInSec + tr.durationSec + postHoldSec) * fps,
      ) / fps
    ).toFixed(4);
    const shotStartSec = +cursorSec.toFixed(4);
    const shotEndSec = +(cursorSec + shotDurSec).toFixed(4);
    const voStartSec = +(shotStartSec + leadInSec).toFixed(4);

    const wrapped = cs.shot.clauses
      .map((cl, idx) => `@{__c${idx}}${cl}@{/__c${idx}}`)
      .join('，');
    const wrappedParsed = parseAnnotatedScript(wrapped);

    let wavFallback: { pcm: Float32Array; sampleRate: number } | undefined;
    if (tr.words.length === 0 && tr.audioPath.toLowerCase().endsWith('.wav')) {
      try {
        wavFallback = decodeWavMonoPcm(fs.readFileSync(tr.audioPath));
      } catch {
        // Fallback to duration-weighted cumulative resolution
      }
    }

    const resolved = resolveScriptAnchors(wrappedParsed, {
      startSec: voStartSec,
      durationSec: tr.durationSec,
      evidenceWords: tr.words.length > 0 ? tr.words : undefined,
      evidenceIsGlobal: false,
      pcm: wavFallback?.pcm,
      sampleRate: wavFallback?.sampleRate,
    });

    const shotAnchors: Record<string, number> = {};
    for (const a of Object.values(resolved.anchors)) {
      if (a.id.startsWith('__c')) continue;
      const s = +a.startSec.toFixed(3);
      shotAnchors[a.id] = s;
      globalAnchors[a.id] = {
        id: a.id,
        shotId: cs.shot.id,
        startSec: s,
        endSec: +a.endSec.toFixed(3),
        frame: Math.round(s * fps),
      };
    }

    for (let idx = 0; idx < cs.clauses.length; idx++) {
      const clauseInfo = cs.clauses[idx];
      const win = resolved.window(`__c${idx}`);
      const prevEnd =
        allSubtitleCues.length > 0
          ? allSubtitleCues[allSubtitleCues.length - 1].endSec
          : 0;
      const s0 = Math.max(voStartSec, prevEnd + 0.02, win.startSec);
      const maxEnd = Math.min(shotEndSec - 0.08, voStartSec + tr.durationSec + 0.2);
      const e0 = Math.min(maxEnd, Math.max(s0 + 0.35, win.endSec));
      allSubtitleCues.push({
        index: allSubtitleCues.length,
        segmentIndex: i,
        text: clauseInfo.displayClean,
        startSec: +s0.toFixed(3),
        endSec: +Math.max(s0 + 0.25, e0).toFixed(3),
        units: clauseInfo.units,
      });
    }

    timelineShots.push({
      id: cs.shot.id,
      index: i,
      act: cs.shot.act,
      title: cs.shot.title,
      visualMode: cs.shot.visualMode,
      kind: cs.shot.kind,
      steps,
      audioPath: tr.audioPath,
      cached: tr.cached,
      contentHash: tr.contentHash,
      shotStartSec,
      shotEndSec,
      shotDurSec,
      voStartSec,
      voDurSec: +tr.durationSec.toFixed(3),
      pitchStats: tr.pitchStats,
      anchors: shotAnchors,
      transition: cs.shot.transition ?? null,
    });

    cursorSec = shotEndSec;
  }

  const timingWarnings = validateShotTimings(
    timelineShots.map((s) => ({
      id: s.id,
      kind: s.kind as any,
      steps: s.steps,
      durationSec: s.shotDurSec,
      audioDurationSec: s.voDurSec,
    })),
  );

  let unclosedQuotes = 0;
  for (const cue of allSubtitleCues) {
    const openQ = (cue.text.match(/“/g) ?? []).length;
    const closeQ = (cue.text.match(/”/g) ?? []).length;
    if (openQ !== closeQ) unclosedQuotes++;
  }

  const totalFrames = Math.round(cursorSec * fps);
  const totalDurationSec = +(totalFrames / fps).toFixed(4);
  const expectedPitchHz = resolveExpectedPitchHz(manifest.voiceProfile);

  const timeline: VideoTimelineManifest = {
    slug: manifest.slug,
    title: manifest.title,
    version: manifest.version,
    width,
    height,
    fps,
    voiceProfile: {
      id: manifest.voiceProfile.id,
      label: manifest.voiceProfile.label,
      providerVoiceId: manifest.voiceProfile.providerVoiceId,
      expectedPitchHz,
      speechRate,
    },
    totalDurationSec,
    totalFrames,
    shots: timelineShots,
    anchors: globalAnchors,
    subtitleCues: allSubtitleCues,
    gates: {
      scriptCompiled: true,
      factChecked,
      attentionChecked: true,
      acousticPitchVerified: true,
      unclosedQuotes,
      timingWarnings,
    },
  };

  const timelinePath = path.join(options.workDir, 'timeline.json');
  fs.writeFileSync(timelinePath, JSON.stringify(timeline, null, 2) + '\n');

  await emit({
    type: 'review_ready',
    timelinePath,
    totalDurationSec,
    cueCount: allSubtitleCues.length,
    timestamp: nowIso(),
  });

  return {
    timeline,
    timelinePath,
    attentionReport,
    synthesizedCount,
    cacheHitCount,
  };
}

/**
 * Promote rendered output files into an immutable version directory (`<projectRoot>/<versionTag>`),
 * refusing to overwrite any previously finalized version (`v1/`, `v2/`, `v3/`).
 */
export function promoteImmutableRelease(
  projectRoot: string,
  versionTag: string,
  filesToCopy: ReadonlyArray<{ readonly from: string; readonly toRelative: string }>,
): string {
  if (!/^v[0-9]+([._-][0-9A-Za-z]+)*$/.test(versionTag)) {
    throw new Error(
      `Invalid versionTag "${versionTag}": expected "v1", "v2", "v2.1", etc.`,
    );
  }
  const destDir = path.join(projectRoot, versionTag);
  if (fs.existsSync(destDir) && fs.readdirSync(destDir).length > 0) {
    throw new Error(
      `Immutable release directory "${destDir}" already exists and is non-empty; bump versionTag instead of overwriting.`,
    );
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of filesToCopy) {
    const dst = path.join(destDir, item.toRelative);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(item.from, dst);
  }
  return destDir;
}
