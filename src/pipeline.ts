import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeShotTimingBudget,
  decodeWavMonoPcm,
  measureSubtitleUnits,
  parseAnnotatedScript,
  resolveScriptAnchors,
  validateShotTimings,
  type EvidenceWord,
  type ShotTimingWarning,
  type SubtitleCue,
  type TimedScriptToken,
} from '@holtjs/stage/subtitles';
import type { VideoCutTransition } from '@holtjs/stage/headless';
import {
  compileVideoScript,
  splitIntoRhythmicSubtitleCues,
  validateCharacterConsistency,
  validateStoryboardAttention,
  verifyFactLedger,
  verifyVoiceAudioGate,
  type CompiledClauseInfo,
  type StoryboardAttentionResult,
  type VoicePitchStats,
} from './gates.ts';
import {
  resolveExpectedPitchHz,
  type SubtitleRhythmOptions,
  type VideoProjectManifest,
} from './manifest.ts';
import {
  createPassthroughWordAligner,
  encodeMonoWavPcm16,
  extractAudioWaveformPeaks,
  measureAudioFileDurationSec,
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

export interface VideoSubtitleCue extends SubtitleCue {
  /** Zero-based index of the parent spoken `ShotSpec.clauses` item inside the shot. */
  readonly clauseIndex?: number;
}

export interface ClauseTimelineEntry {
  readonly index: number;
  readonly raw: string;
  readonly displayText: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly pauseAfterSec: number;
  readonly units: number;
  readonly subCueCount?: number;
  readonly maxSubCueUnits?: number;
}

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
  readonly clauses?: readonly ClauseTimelineEntry[];
  readonly waveformPeaks?: readonly number[];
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
  readonly subtitleCues: readonly VideoSubtitleCue[];
  readonly gates: {
    readonly scriptCompiled: boolean;
    readonly factChecked: boolean;
    readonly attentionChecked: boolean;
    readonly acousticPitchVerified: boolean;
    readonly unclosedQuotes: number;
    readonly maxSubtitleUnits: number;
    readonly subtitleOverflowCount: number;
    readonly timingWarnings: readonly ShotTimingWarning[];
  };
}

export interface ComputeShotHashInput {
  readonly ttsProviderId: string;
  readonly alignerId: string;
  readonly providerVoiceId: string;
  readonly speechRate: number;
  readonly speechText: string;
  readonly pauses?: readonly number[];
}

/** Deterministic SHA-256 content address for incremental per-shot TTS & word-alignment caching. */
export function computeShotAudioHash(input: ComputeShotHashInput): string {
  const normalized = input.speechText.replace(/\s+/g, ' ').trim();
  const hasPauses = input.pauses?.some((p) => p >= 0.05) ?? false;
  const payload: Record<string, unknown> = {
    tts: input.ttsProviderId,
    align: input.alignerId,
    voice: input.providerVoiceId,
    rate: input.speechRate,
    text: normalized,
  };
  if (hasPauses && input.pauses) {
    payload.pauses = input.pauses.map((p) => +p.toFixed(3));
  }
  return createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 24);
}

interface ChunkTimingSpan {
  readonly startClauseIndex: number;
  readonly endClauseIndex: number;
  readonly audioStartSec: number;
  readonly audioEndSec: number;
  readonly pauseAfterSec: number;
}

interface CachedShotMeta {
  readonly hash: string;
  readonly audioFile: string;
  readonly durationSec: number;
  readonly pitchStats: VoicePitchStats;
  readonly words: readonly EvidenceWord[];
  readonly waveformPeaks?: readonly number[];
  readonly chunkSpans?: readonly ChunkTimingSpan[];
}

const STRIP_PUNCT_RE = /[\s，。！？：；、“”‘’（）《》【】「」『』—…·.,!?;:'"()-]/g;

/**
 * Compact character-level streaming TTS / ASR word tokens before DP anchor alignment:
 * - Drops pure punctuation tokens (`，`, `。`, etc.) whose empty normalized form would otherwise break multi-word DP groups.
 * - Merges consecutive CJK numeral characters (`四,百,六,十,五` -> `四百六十五`) and consecutive ASCII word characters
 *   (`O,p,e,n,A,I` -> `OpenAI`) while preserving the exact `startSec` of the first spoken phoneme and `endSec` of the last.
 */
export function compactEvidenceWordsForAlignment(
  words: readonly EvidenceWord[],
): EvidenceWord[] {
  const out: EvidenceWord[] = [];
  const isCjkNum = (s: string) => /^[零〇一二两三四五六七八九十百千万亿点]+$/.test(s);
  const isAsciiToken = (s: string) => /^[A-Za-z0-9]+$/.test(s);

  for (const w of words) {
    const t = w.text.trim();
    if (!t || !t.replace(STRIP_PUNCT_RE, '')) continue;
    const prev = out.length > 0 ? out[out.length - 1] : undefined;
    if (
      prev &&
      w.startSec - prev.endSec <= 0.35 &&
      ((isCjkNum(prev.text) && isCjkNum(t)) || (isAsciiToken(prev.text) && isAsciiToken(t)))
    ) {
      out[out.length - 1] = {
        text: prev.text + t,
        startSec: prev.startSec,
        endSec: Math.max(prev.endSec, w.endSec),
        confidence: prev.confidence,
      };
    } else {
      out.push({
        text: t,
        startSec: w.startSec,
        endSec: Math.max(w.startSec, w.endSec),
        confidence: w.confidence,
      });
    }
  }
  return out;
}

function appendRhythmicSubCues(params: {
  readonly displayClean: string;
  readonly clauseStartSec: number;
  readonly clauseEndSec: number;
  readonly shotIndex: number;
  readonly clauseIndex: number;
  readonly voStartSec: number;
  readonly shotWords: readonly EvidenceWord[];
  readonly clauseTokens?: readonly TimedScriptToken[];
  readonly subtitleStyle?: SubtitleRhythmOptions;
  readonly outCues: VideoSubtitleCue[];
}): { readonly subCueCount: number; readonly maxSubCueUnits: number } {
  const parts = splitIntoRhythmicSubtitleCues(
    params.displayClean,
    params.subtitleStyle,
  );
  if (parts.length === 0) return { subCueCount: 0, maxSubCueUnits: 0 };

  // Expand `clauseTokens` (which ALREADY map `<Display | spoken>` tokens such as `<465 页 | 四百六十五页>`
  // to their exact spoken `[startSec, endSec]` window!) into per-display-character global timestamps.
  const displayCharTimings: Array<{ ch: string; startSec: number; endSec: number }> = [];
  if (params.clauseTokens && params.clauseTokens.length > 0) {
    for (const tok of params.clauseTokens) {
      if (tok.spokenWeight <= 0) continue;
      const cleanDisp = Array.from(tok.display.replace(STRIP_PUNCT_RE, ''));
      if (cleanDisp.length === 0) continue;
      const t0 = tok.startSec;
      const span = Math.max(0, tok.endSec - tok.startSec);
      for (let i = 0; i < cleanDisp.length; i++) {
        displayCharTimings.push({
          ch: cleanDisp[i].toLowerCase(),
          startSec: t0 + (span * i) / cleanDisp.length,
          endSec: t0 + (span * (i + 1)) / cleanDisp.length,
        });
      }
    }
  }

  if (parts.length === 1) {
    const u = +measureSubtitleUnits(parts[0]).toFixed(2);
    const prevEnd =
      params.outCues.length > 0 ? params.outCues[params.outCues.length - 1].endSec : 0;
    const tokStart =
      displayCharTimings.length > 0 ? displayCharTimings[0].startSec : params.clauseStartSec;
    const tokEnd =
      displayCharTimings.length > 0
        ? displayCharTimings[displayCharTimings.length - 1].endSec
        : params.clauseEndSec;
    const sRounded = +Math.max(params.clauseStartSec, prevEnd + 0.02, tokStart).toFixed(3);
    const eRounded = +Math.max(sRounded + 0.22, Math.min(params.clauseEndSec + 0.05, tokEnd)).toFixed(3);
    params.outCues.push({
      index: params.outCues.length,
      segmentIndex: params.shotIndex,
      clauseIndex: params.clauseIndex,
      text: parts[0],
      startSec: sRounded,
      endSec: eRounded,
      units: u,
    });
    return { subCueCount: 1, maxSubCueUnits: u };
  }

  const weights = parts.map((p) => Math.max(1, measureSubtitleUnits(p)));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const totalSpan = Math.max(0.25 * parts.length, params.clauseEndSec - params.clauseStartSec);

  let charCursor = 0;
  let maxSubCueUnits = 0;
  let propCursor = params.clauseStartSec;

  for (let pIdx = 0; pIdx < parts.length; pIdx++) {
    const text = parts[pIdx];
    const u = +measureSubtitleUnits(text).toFixed(2);
    if (u > maxSubCueUnits) maxSubCueUnits = u;

    const propDur = (totalSpan * weights[pIdx]) / totalWeight;
    let subStart = propCursor;
    let subEnd =
      pIdx === parts.length - 1
        ? params.clauseEndSec
        : propCursor + Math.max(0.22, propDur - 0.02);

    const cueChars = Array.from(text.replace(STRIP_PUNCT_RE, '')).map((c) => c.toLowerCase());
    if (displayCharTimings.length > 0 && cueChars.length > 0 && charCursor < displayCharTimings.length) {
      let firstMatch = -1;
      let lastMatch = -1;
      let scan = charCursor;
      for (const ch of cueChars) {
        for (let look = scan; look < Math.min(displayCharTimings.length, scan + 8); look++) {
          if (displayCharTimings[look].ch === ch) {
            if (firstMatch < 0) firstMatch = look;
            lastMatch = look;
            scan = look + 1;
            break;
          }
        }
      }
      if (firstMatch >= 0 && lastMatch >= firstMatch) {
        const prevCueEnd =
          params.outCues.length > 0
            ? params.outCues[params.outCues.length - 1].endSec
            : 0;
        const wStart = displayCharTimings[firstMatch].startSec;
        const wEnd = displayCharTimings[lastMatch].endSec;
        subStart = Math.max(params.clauseStartSec, prevCueEnd + 0.02, wStart);
        subEnd =
          pIdx === parts.length - 1
            ? Math.max(subStart + 0.22, Math.min(params.clauseEndSec + 0.04, Math.max(wEnd, params.clauseEndSec)))
            : Math.min(params.clauseEndSec - 0.02, Math.max(subStart + 0.22, wEnd));
        charCursor = lastMatch + 1;
      }
    }

    const prevEnd =
      params.outCues.length > 0 ? params.outCues[params.outCues.length - 1].endSec : 0;
    const sRounded = +Math.max(params.clauseStartSec, prevEnd + 0.02, subStart).toFixed(3);
    const eRounded = +Math.max(sRounded + 0.2, subEnd).toFixed(3);

    params.outCues.push({
      index: params.outCues.length,
      segmentIndex: params.shotIndex,
      clauseIndex: params.clauseIndex,
      text,
      startSec: sRounded,
      endSec: eRounded,
      units: u,
    });
    propCursor = propCursor + propDur;
  }

  return { subCueCount: parts.length, maxSubCueUnits };
}

function resolveEffectiveClausePause(
  clause: CompiledClauseInfo,
  supportsExpressiveTags: boolean,
): number {
  if (clause.pauseAfterSec >= 0.05) return +clause.pauseAfterSec.toFixed(3);
  if (!supportsExpressiveTags) {
    if (/\[long pause\]\s*$/i.test(clause.parsed.speechText)) return 0.75;
    if (/\[pause\]\s*$/i.test(clause.parsed.speechText)) return 0.45;
  }
  return 0;
}

function spliceMultiChunkAudio(
  parts: ReadonlyArray<{ readonly audioPath: string; readonly pauseAfterSec: number }>,
  outputPath: string,
  ffmpegPath = 'ffmpeg',
  ffprobePath = 'ffprobe',
): { readonly audioPath: string; readonly durationSec: number } {
  const allWav = parts.every((p) => p.audioPath.toLowerCase().endsWith('.wav'));
  if (allWav) {
    const decoded = parts.map((p) => ({
      ...decodeWavMonoPcm(fs.readFileSync(p.audioPath)),
      pauseAfterSec: p.pauseAfterSec,
    }));
    const sr = decoded[0]?.sampleRate ?? 24000;
    let totalSamples = 0;
    for (const d of decoded) {
      totalSamples += d.pcm.length + Math.round(d.pauseAfterSec * sr);
    }
    const merged = new Float32Array(Math.max(1, totalSamples));
    let off = 0;
    for (const d of decoded) {
      merged.set(d.pcm, off);
      off += d.pcm.length + Math.round(d.pauseAfterSec * sr);
    }
    const wavOut = outputPath.replace(/\.mp3$/i, '.wav');
    fs.mkdirSync(path.dirname(wavOut), { recursive: true });
    fs.writeFileSync(wavOut, encodeMonoWavPcm16(merged, sr));
    return {
      audioPath: wavOut,
      durationSec: +(merged.length / sr).toFixed(4),
    };
  }

  const args: string[] = ['-y', '-v', 'error'];
  let inputCount = 0;
  for (const p of parts) {
    args.push('-i', p.audioPath);
    inputCount++;
    if (p.pauseAfterSec >= 0.05) {
      args.push(
        '-f',
        'lavfi',
        '-t',
        p.pauseAfterSec.toFixed(3),
        '-i',
        'anullsrc=r=44100:cl=mono',
      );
      inputCount++;
    }
  }
  const streamRefs = Array.from({ length: inputCount }, (_, idx) => `[${idx}:a]`).join('');
  args.push(
    '-filter_complex',
    `${streamRefs}concat=n=${inputCount}:v=0:a=1[aout]`,
    '-map',
    '[aout]',
    '-ar',
    '44100',
    '-ac',
    '1',
  );
  if (outputPath.toLowerCase().endsWith('.mp3')) {
    args.push('-c:a', 'libmp3lame', '-b:a', '160k');
  }
  args.push(outputPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  execFileSync(ffmpegPath, args, { maxBuffer: 32 * 1024 * 1024 });
  return {
    audioPath: outputPath,
    durationSec: measureAudioFileDurationSec(outputPath, ffprobePath),
  };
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
 * 1. `compileVideoScript` (paired quotes, `<Display | spoken>`, expressive `[tags]`, `@{anchor}` static check)
 * 2. `verifyFactLedger` (independent primary-source ledger check)
 * 3. `validateStoryboardAttention` (3Blue1Brown × Vox progressive-disclosure & cognitive-load check)
 * 4. Content-addressed incremental TTS synthesis + deterministic `pauseAfterSec` silence splicing + `verifyVoiceAudioGate` (`F0` Hz) + `10ms` word alignment
 * 5. Frame-quantized `VideoTimelineManifest` emission ready for NLE Studio (`createVideoStudioServer`) & 60fps Stage rendering.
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
  const supportsExpressive = Boolean(options.tts.supportsExpressiveTags);
  const ffmpegBin = options.ffmpegPath ?? 'ffmpeg';
  const ffprobeBin = options.ffprobePath ?? 'ffprobe';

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
  const characterReport = validateCharacterConsistency(manifest);
  if (!characterReport.ok) {
    const reason = characterReport.issues.map((i) => i.message).join('; ');
    await emit({ type: 'gate_failed', stage: 'attention_audit', reason, timestamp: nowIso() });
    throw new Error(
      `Character & modality workflow gate failed:\n${characterReport.issues.map((i) => `  - ${i.message}`).join('\n')}`,
    );
  }
  await emit({
    type: 'gate_passed',
    stage: 'attention_audit',
    summary: `${attentionReport.checkedShots} shots passed progressive-disclosure & cognitive budget`,
    timestamp: nowIso(),
  });

  // --- Stage 3: Content-Addressed Incremental TTS + Pause Splicing + F0 Gate + Word Alignment ---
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
    readonly waveformPeaks: readonly number[];
    readonly chunkSpans?: readonly ChunkTimingSpan[];
    readonly effectivePauses: readonly number[];
  }

  const trackResults: ShotTrackArtifact[] = new Array(compiled.shots.length);

  for (let b = 0; b < compiled.shots.length; b += concurrency) {
    const slice = compiled.shots.slice(b, b + concurrency);
    await Promise.all(
      slice.map(async (cs, localIdx) => {
        const shotIdx = b + localIdx;
        const shotId = cs.shot.id;
        const effectivePauses = cs.clauses.map((cl) =>
          resolveEffectiveClausePause(cl, supportsExpressive),
        );
        const hash = computeShotAudioHash({
          ttsProviderId: options.tts.id,
          alignerId: aligner.id,
          providerVoiceId: manifest.voiceProfile.providerVoiceId,
          speechRate,
          speechText: cs.parsed.speechText,
          pauses: effectivePauses,
        });

        const metaPath = path.join(cacheDir, `${shotId}.${hash}.json`);
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as CachedShotMeta;
            const cachedAudioPath = path.join(audioDir, meta.audioFile);
            if (meta.hash === hash && fs.existsSync(cachedAudioPath)) {
              verifyVoiceAudioGate(meta.pitchStats, manifest.voiceProfile, {
                shotId,
                throwOnError: true,
              });
              const activePath = path.join(audioDir, `${shotId}${path.extname(cachedAudioPath)}`);
              if (path.resolve(cachedAudioPath) !== path.resolve(activePath)) {
                fs.copyFileSync(cachedAudioPath, activePath);
              }
              const peaks =
                meta.waveformPeaks ??
                extractAudioWaveformPeaks(activePath, 160, ffmpegBin);
              cacheHitCount++;
              completedCount++;
              trackResults[shotIdx] = {
                index: shotIdx,
                audioPath: activePath,
                durationSec: meta.durationSec,
                cached: true,
                contentHash: hash,
                pitchStats: meta.pitchStats,
                words: meta.words,
                waveformPeaks: peaks,
                chunkSpans: meta.chunkSpans,
                effectivePauses,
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

        // Partition clauses into contiguous spoken chunks separated by `effectivePauses[i] >= 0.05`
        const groups: Array<{
          startIdx: number;
          endIdx: number;
          speechText: string;
          pauseAfterSec: number;
        }> = [];
        let curStart = 0;
        for (let i = 0; i < cs.clauses.length; i++) {
          const p = effectivePauses[i];
          const isLast = i === cs.clauses.length - 1;
          if (p >= 0.05 || isLast) {
            const subSpeech = cs.clauses
              .slice(curStart, i + 1)
              .map((c) => c.parsed.speechText)
              .join('，');
            groups.push({
              startIdx: curStart,
              endIdx: i,
              speechText: subSpeech,
              pauseAfterSec: p,
            });
            curStart = i + 1;
          }
        }

        const requestedOut = path.join(audioDir, `${shotId}.${ext}`);
        let finalAudioPath: string;
        let finalDurSec: number;
        let finalWords: EvidenceWord[];
        let chunkSpans: ChunkTimingSpan[] | undefined;

        const needsSplice =
          groups.length > 1 || (groups.length === 1 && groups[0].pauseAfterSec >= 0.05);

        if (!needsSplice) {
          const ttsRes = await options.tts.synthesize({
            shotId,
            speechText: cs.parsed.speechText,
            profile: manifest.voiceProfile,
            outputPath: requestedOut,
            ffmpegPath: ffmpegBin,
            ffprobePath: ffprobeBin,
          });
          finalAudioPath = ttsRes.audioPath;
          finalDurSec = ttsRes.durationSec;
          const aligned = await aligner.align({
            shotId,
            audioPath: ttsRes.audioPath,
            speechText: cs.parsed.speechText,
            durationSec: ttsRes.durationSec,
            nativeWords: ttsRes.nativeWords,
          });
          finalWords = [...aligned];
        } else {
          const tempFiles: string[] = [];
          const partSpecs: Array<{ audioPath: string; pauseAfterSec: number }> = [];
          const mergedWords: EvidenceWord[] = [];
          const spans: ChunkTimingSpan[] = [];
          let offsetSec = 0;

          try {
            for (let gIdx = 0; gIdx < groups.length; gIdx++) {
              const g = groups[gIdx];
              const tmpOut = path.join(audioDir, `${shotId}.__part${gIdx}.${ext}`);
              const partRes = await options.tts.synthesize({
                shotId: `${shotId}-p${gIdx}`,
                speechText: g.speechText,
                profile: manifest.voiceProfile,
                outputPath: tmpOut,
                ffmpegPath: ffmpegBin,
                ffprobePath: ffprobeBin,
              });
              tempFiles.push(partRes.audioPath);
              const partWords = await aligner.align({
                shotId: `${shotId}-p${gIdx}`,
                audioPath: partRes.audioPath,
                speechText: g.speechText,
                durationSec: partRes.durationSec,
                nativeWords: partRes.nativeWords,
              });
              for (const w of partWords) {
                mergedWords.push({
                  text: w.text,
                  startSec: +(w.startSec + offsetSec).toFixed(3),
                  endSec: +(w.endSec + offsetSec).toFixed(3),
                });
              }
              spans.push({
                startClauseIndex: g.startIdx,
                endClauseIndex: g.endIdx,
                audioStartSec: +offsetSec.toFixed(4),
                audioEndSec: +(offsetSec + partRes.durationSec).toFixed(4),
                pauseAfterSec: g.pauseAfterSec,
              });
              partSpecs.push({
                audioPath: partRes.audioPath,
                pauseAfterSec: g.pauseAfterSec,
              });
              offsetSec += partRes.durationSec + g.pauseAfterSec;
            }

            const spliced = spliceMultiChunkAudio(
              partSpecs,
              requestedOut,
              ffmpegBin,
              ffprobeBin,
            );
            finalAudioPath = spliced.audioPath;
            finalDurSec = spliced.durationSec;
            finalWords = mergedWords;
            chunkSpans = spans;
          } finally {
            for (const tf of tempFiles) {
              fs.rmSync(tf, { force: true });
            }
          }
        }

        const pitchGate = verifyVoiceAudioGate(
          { audioPath: finalAudioPath, ffmpegPath: ffmpegBin },
          manifest.voiceProfile,
          { shotId, throwOnError: true },
        );

        const actualExt = path.extname(finalAudioPath);
        const hashedAudioFile = `${shotId}.${hash}${actualExt}`;
        const hashedAudioPath = path.join(audioDir, hashedAudioFile);
        if (path.resolve(finalAudioPath) !== path.resolve(hashedAudioPath)) {
          fs.copyFileSync(finalAudioPath, hashedAudioPath);
        }

        const waveformPeaks = extractAudioWaveformPeaks(finalAudioPath, 160, ffmpegBin);

        const meta: CachedShotMeta = {
          hash,
          audioFile: hashedAudioFile,
          durationSec: finalDurSec,
          pitchStats: pitchGate.stats,
          words: finalWords,
          waveformPeaks,
          chunkSpans,
        };
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

        synthesizedCount++;
        completedCount++;
        trackResults[shotIdx] = {
          index: shotIdx,
          audioPath: finalAudioPath,
          durationSec: finalDurSec,
          cached: false,
          contentHash: hash,
          pitchStats: pitchGate.stats,
          words: finalWords,
          waveformPeaks,
          chunkSpans,
          effectivePauses,
        };
        await emit({
          type: 'shot_audio_ready',
          shotId,
          cached: false,
          durationSec: finalDurSec,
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

  // --- Stage 4: Frame-Exact Timeline, Word Anchors, Pause Windows & Single-Row Subtitle Cues ---
  await emit({ type: 'stage_started', stage: 'timeline_compile', timestamp: nowIso() });
  let cursorSec = 0;
  const timelineShots: ShotTimelineEntry[] = [];
  const globalAnchors: Record<string, AnchorTimelineEntry> = {};
  const allSubtitleCues: VideoSubtitleCue[] = [];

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

    const shotAnchors: Record<string, number> = {};
    const clauseEntries: ClauseTimelineEntry[] = [];

    if (tr.chunkSpans && tr.chunkSpans.length > 0) {
      // Resolve each speech chunk independently within its exact spliced audio window `[audioStartSec, audioEndSec]`
      // so inter-clause silence holds (`pauseAfterSec`) never distort word or subtitle timestamps!
      for (const span of tr.chunkSpans) {
        const subClauses = cs.clauses.slice(span.startClauseIndex, span.endClauseIndex + 1);
        const wrappedChunk = subClauses
          .map((cl) => `@{__c${cl.index}}${cl.annotated}@{/__c${cl.index}}`)
          .join('，');
        const chunkParsed = parseAnnotatedScript(wrappedChunk);
        const chunkWords = compactEvidenceWordsForAlignment(
          tr.words
            .filter(
              (w) =>
                w.startSec >= span.audioStartSec - 0.05 &&
                w.startSec <= span.audioEndSec + 0.08,
            )
            .map((w) => ({
              text: w.text,
              startSec: Math.max(0, +(w.startSec - span.audioStartSec).toFixed(3)),
              endSec: Math.max(0, +(w.endSec - span.audioStartSec).toFixed(3)),
            })),
        );
        const chunkDur = Math.max(0.15, span.audioEndSec - span.audioStartSec);
        const chunkGlobalStart = voStartSec + span.audioStartSec;
        const resolved = resolveScriptAnchors(chunkParsed, {
          startSec: chunkGlobalStart,
          durationSec: chunkDur,
          evidenceWords: chunkWords.length > 0 ? chunkWords : undefined,
          evidenceIsGlobal: false,
        });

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

        for (const cl of subClauses) {
          const cAnchor = resolved.anchors[`__c${cl.index}`];
          const cTokens = cAnchor
            ? resolved.tokens.slice(cAnchor.startTokenIndex, cAnchor.endTokenIndex)
            : undefined;
          const win = resolved.window(`__c${cl.index}`);
          const prevEnd =
            allSubtitleCues.length > 0
              ? allSubtitleCues[allSubtitleCues.length - 1].endSec
              : 0;
          const s0 = Math.max(chunkGlobalStart, prevEnd + 0.02, win.startSec);
          const chunkGlobalEnd = voStartSec + span.audioEndSec;
          const e0 = Math.min(chunkGlobalEnd + 0.04, Math.max(s0 + 0.28, win.endSec));
          const startRounded = +s0.toFixed(3);
          const endRounded = +Math.max(s0 + 0.22, e0).toFixed(3);
          const pauseAfter = tr.effectivePauses[cl.index] ?? 0;

          const subStats = appendRhythmicSubCues({
            displayClean: cl.displayClean,
            clauseStartSec: startRounded,
            clauseEndSec: endRounded,
            shotIndex: i,
            clauseIndex: cl.index,
            voStartSec,
            shotWords: tr.words,
            clauseTokens: cTokens,
            subtitleStyle: manifest.subtitleStyle,
            outCues: allSubtitleCues,
          });
          clauseEntries.push({
            index: cl.index,
            raw: cl.raw,
            displayText: cl.displayClean,
            startSec: startRounded,
            endSec: endRounded,
            pauseAfterSec: pauseAfter,
            units: cl.units,
            subCueCount: subStats.subCueCount,
            maxSubCueUnits: subStats.maxSubCueUnits,
          });
        }
      }
    } else {
      const wrapped = cs.clauses
        .map((cl, idx) => `@{__c${idx}}${cl.annotated}@{/__c${idx}}`)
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

      const compactedShotWords = compactEvidenceWordsForAlignment(tr.words);
      const resolved = resolveScriptAnchors(wrappedParsed, {
        startSec: voStartSec,
        durationSec: tr.durationSec,
        evidenceWords: compactedShotWords.length > 0 ? compactedShotWords : undefined,
        evidenceIsGlobal: false,
        pcm: wavFallback?.pcm,
        sampleRate: wavFallback?.sampleRate,
      });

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
        const cAnchor = resolved.anchors[`__c${idx}`];
        const cTokens = cAnchor
          ? resolved.tokens.slice(cAnchor.startTokenIndex, cAnchor.endTokenIndex)
          : undefined;
        const win = resolved.window(`__c${idx}`);
        const prevEnd =
          allSubtitleCues.length > 0
            ? allSubtitleCues[allSubtitleCues.length - 1].endSec
            : 0;
        const s0 = Math.max(voStartSec, prevEnd + 0.02, win.startSec);
        const maxEnd = Math.min(shotEndSec - 0.08, voStartSec + tr.durationSec + 0.2);
        const e0 = Math.min(maxEnd, Math.max(s0 + 0.35, win.endSec));
        const startRounded = +s0.toFixed(3);
        const endRounded = +Math.max(s0 + 0.25, e0).toFixed(3);
        const subStats = appendRhythmicSubCues({
          displayClean: clauseInfo.displayClean,
          clauseStartSec: startRounded,
          clauseEndSec: endRounded,
          shotIndex: i,
          clauseIndex: idx,
          voStartSec,
          shotWords: tr.words,
          clauseTokens: cTokens,
          subtitleStyle: manifest.subtitleStyle,
          outCues: allSubtitleCues,
        });
        clauseEntries.push({
          index: idx,
          raw: clauseInfo.raw,
          displayText: clauseInfo.displayClean,
          startSec: startRounded,
          endSec: endRounded,
          pauseAfterSec: tr.effectivePauses[idx] ?? 0,
          units: clauseInfo.units,
          subCueCount: subStats.subCueCount,
          maxSubCueUnits: subStats.maxSubCueUnits,
        });
      }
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
      clauses: clauseEntries,
      waveformPeaks: tr.waveformPeaks,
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

  const maxAllowedCueUnits = manifest.subtitleStyle?.maxCueUnits ?? 19;
  let unclosedQuotes = 0;
  let maxSubtitleUnits = 0;
  let subtitleOverflowCount = 0;
  for (const cue of allSubtitleCues) {
    const openQ = (cue.text.match(/“/g) ?? []).length;
    const closeQ = (cue.text.match(/”/g) ?? []).length;
    if (openQ !== closeQ) unclosedQuotes++;
    if (cue.units > maxSubtitleUnits) maxSubtitleUnits = cue.units;
    if (cue.units > maxAllowedCueUnits + 1.5) subtitleOverflowCount++;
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
      maxSubtitleUnits: +maxSubtitleUnits.toFixed(1),
      subtitleOverflowCount,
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
