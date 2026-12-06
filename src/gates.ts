import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import {
  computeShotTimingBudget,
  decodeWavMonoPcm,
  measureSubtitleUnits,
  parseAnnotatedScript,
  type ParsedAnnotatedScript,
  type ShotTimingBudget,
} from '@holtjs/stage/subtitles';
import {
  normalizeShotClause,
  resolveExpectedPitchHz,
  type CharacterSpec,
  type CognitiveBudgetOptions,
  type FactCheckLedger,
  type ShotSpec,
  type SubtitleRhythmOptions,
  type VideoProjectManifest,
  type VoiceProfileSpec,
} from './manifest.ts';

export type VideoGateIssueCode =
  | 'EMPTY_SHOT_SCRIPT'
  | 'UNBALANCED_QUOTES'
  | 'DUPLICATE_ANCHOR_ID'
  | 'UNVERIFIED_FACT_CLAIM'
  | 'MISSING_PRIMARY_SOURCE'
  | 'EMPTY_FACT_LEDGER'
  | 'FORBIDDEN_PHRASE_PRESENT'
  | 'VOICE_SILENT_OR_UNVOICED'
  | 'VOICE_PITCH_MISMATCH'
  | 'FLOATING_BROLL_BOX'
  | 'PREMATURE_UNANCHORED_REVEAL'
  | 'UNKNOWN_REVEAL_ANCHOR'
  | 'UNKNOWN_DIM_ANCHOR'
  | 'STAMP_TEXT_TOO_LONG'
  | 'CONCURRENT_FOCAL_PANELS'
  | 'SCREEN_TEXT_OVERLOAD'
  | 'UNKNOWN_CHARACTER_REF'
  | 'UNANCHORED_CHARACTER_T2V'
  | 'EXACT_GEOMETRY_REQUIRES_STAGE';

export interface VideoGateIssue {
  readonly code: VideoGateIssueCode;
  readonly shotId?: string;
  readonly elementId?: string;
  readonly message: string;
}

export interface CompiledClauseInfo {
  readonly index: number;
  readonly raw: string;
  readonly annotated: string;
  readonly pauseAfterSec: number;
  readonly parsed: ParsedAnnotatedScript;
  readonly displayClean: string;
  readonly units: number;
}

const EXPRESSIVE_TAG_RE =
  /\[(pause|long pause|sighs?|chuckles?|laughs?|giggles?|curious|thoughtful|excited|whispers?|gasps?|happy|sad|serious|surprised|calm|hesitates?|clears throat)\]/gi;

/**
 * Convert bare inline expressive/prosody tags (such as `[pause]`, `[sighs]`, `[chuckles]`, `[curious]`)
 * outside existing `<Display | spoken>` spans into spoken-only `<|[tag]>` annotations so TTS receives
 * the expressive cue while on-screen subtitles remain clean.
 */
export function normalizeExpressiveAnnotations(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      out += text.slice(i).replace(EXPRESSIVE_TAG_RE, '<|[$1]>');
      break;
    }
    const gt = text.indexOf('>', lt + 1);
    const hasPipe = gt > lt && text.slice(lt + 1, gt).includes('|');
    if (gt > lt && hasPipe) {
      out += text.slice(i, lt).replace(EXPRESSIVE_TAG_RE, '<|[$1]>');
      out += text.slice(lt, gt + 1);
      i = gt + 1;
    } else {
      out += text.slice(i, lt + 1).replace(EXPRESSIVE_TAG_RE, '<|[$1]>');
      i = lt + 1;
    }
  }
  return out;
}

const ATOMIC_SUBTITLE_SPAN_RE =
  /“[^”]{1,22}”|‘[^’]{1,22}’|「[^」]{1,22}」|《[^》]{1,22}》|\d+(?:\.\d+)?\s*(?:万行|亿|万|页|行|年前|年|秒|个|次|维)|[A-Za-z]+(?:\s*\d+)?/g;

function tokenizeSubtitleAtoms(str: string): string[] {
  const atoms: string[] = [];
  let last = 0;
  for (const m of str.matchAll(ATOMIC_SUBTITLE_SPAN_RE)) {
    const idx = m.index ?? 0;
    for (const ch of str.slice(last, idx)) atoms.push(ch);
    atoms.push(m[0]);
    last = idx + m[0].length;
  }
  for (const ch of str.slice(last)) atoms.push(ch);
  return atoms;
}

const PROSODIC_BREAK_BEFORE = new Set([
  '但',
  '而',
  '在',
  '与',
  '和',
  '把',
  '将',
  '向',
  '往',
  '给',
  '让',
  '能',
  '早',
  '却',
  '便',
  '就',
]);
const PROSODIC_BREAK_AFTER = new Set(['的', '了', '着', '过']);

/**
 * Decouple long natural TTS breath clauses from single-row on-screen cinema captions:
 * splits long clauses into rhythmic `<= maxCueUnits` (`default = 19u`) single-row cues while
 * preserving paired quotes (`“...”`, `《...》`), numeric-unit compounds (`41.7 万行`), and Chinese word boundaries.
 */
export function splitIntoRhythmicSubtitleCues(
  displayClean: string,
  options: SubtitleRhythmOptions = {},
): string[] {
  const maxUnits = options.maxCueUnits ?? 19;
  const targetUnits = options.targetCueUnits ?? 13.5;
  const minUnits = options.minCueUnits ?? 5.5;

  const cleaned = displayClean
    .replace(/^[，。：；、！？\s]+|[，。！？；、\s]+$/g, '')
    .trim();
  if (!cleaned) return [];

  if (measureSubtitleUnits(cleaned) <= maxUnits) {
    const parts = cleaned
      .split(/(?:——|，|；|：(?=.{6,}))/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (
      parts.length > 1 &&
      parts.every((p) => measureSubtitleUnits(p) >= 6 && measureSubtitleUnits(p) <= maxUnits)
    ) {
      return parts;
    }
    return [cleaned];
  }

  const atoms = tokenizeSubtitleAtoms(cleaned);
  const clauses: Array<{ text: string; sep: string }> = [];
  let buf = '';
  for (const a of atoms) {
    if (/^[，、；：？！】]$/.test(a) || a === '—') {
      if (buf.trim()) clauses.push({ text: buf.trim(), sep: a });
      buf = '';
    } else {
      buf += a;
    }
  }
  if (buf.trim()) clauses.push({ text: buf.trim(), sep: '' });

  const merged: Array<{ text: string; sep: string }> = [];
  for (const c of clauses) {
    if (merged.length > 0) {
      const prev = merged[merged.length - 1];
      const joiner = prev.sep === '、' ? '、' : prev.sep === '：' ? '：' : ' ';
      const cand = `${prev.text}${joiner}${c.text}`;
      if (
        (measureSubtitleUnits(prev.text) < minUnits || prev.sep === '、') &&
        measureSubtitleUnits(cand) <= maxUnits - 0.8
      ) {
        merged[merged.length - 1] = { text: cand, sep: c.sep };
        continue;
      }
    }
    merged.push(c);
  }

  const finalCues: string[] = [];
  for (const m of merged) {
    let rem = m.text.trim();
    while (measureSubtitleUnits(rem) > maxUnits) {
      const subAtoms = tokenizeSubtitleAtoms(rem);
      let bestIdx = -1;
      let bestScore = -1e9;
      let acc = '';
      for (let i = 0; i < subAtoms.length - 1; i++) {
        acc += subAtoms[i];
        const uLeft = measureSubtitleUnits(acc);
        const rightStr = subAtoms.slice(i + 1).join('').trim();
        const uRight = measureSubtitleUnits(rightStr);
        if (uLeft < minUnits || uLeft > maxUnits) continue;
        let score = -Math.abs(uLeft - targetUnits) * 2;
        if (uRight < minUnits) score -= 12;
        const curTok = subAtoms[i];
        const nextTok = subAtoms[i + 1];
        if (curTok === ' ') score += 10;
        if (PROSODIC_BREAK_AFTER.has(curTok)) score += 9;
        if (PROSODIC_BREAK_BEFORE.has(nextTok)) score += 8;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      finalCues.push(subAtoms.slice(0, bestIdx + 1).join('').trim());
      rem = subAtoms.slice(bestIdx + 1).join('').trim();
    }
    if (rem) finalCues.push(rem);
  }
  return finalCues;
}

export interface CompiledShotScript {
  readonly shot: ShotSpec;
  readonly parsed: ParsedAnnotatedScript;
  readonly clauses: readonly CompiledClauseInfo[];
  readonly anchorOrder: readonly string[];
  readonly estimatedBudget: ShotTimingBudget;
}

export interface CompileVideoScriptResult {
  readonly ok: boolean;
  readonly shots: readonly CompiledShotScript[];
  readonly fullDisplayText: string;
  readonly fullSpeechText: string;
  readonly allAnchors: readonly string[];
  readonly estimatedTotalSec: number;
  readonly issues: readonly VideoGateIssue[];
}

const PAIRED_DELIMITERS: ReadonlyArray<readonly [string, string, string]> = [
  ['“', '”', 'Chinese double quotes (“…”)'],
  ['‘', '’', 'Chinese single quotes (‘…’)'],
  ['「', '」', 'corner brackets (「…」)'],
  ['『', '』', 'white corner brackets (『…』)'],
  ['《', '》', 'book-title marks (《…》)'],
  ['（', '）', 'fullwidth parentheses （…）'],
];

function checkPairedDelimiters(text: string): string | null {
  for (const [openCh, closeCh, label] of PAIRED_DELIMITERS) {
    let depth = 0;
    for (const ch of text) {
      if (ch === openCh) depth++;
      else if (ch === closeCh) {
        depth--;
        if (depth < 0) return `Unmatched closing ${label} in "${text}"`;
      }
    }
    if (depth !== 0) return `Unclosed ${label} in "${text}"`;
  }
  return null;
}

export interface CompileVideoScriptOptions {
  readonly speechRate?: number;
  readonly throwOnError?: boolean;
}

/**
 * Gate 1 — Statically compile annotated shot clauses (`<Display | spoken>`, `@{anchor}`),
 * verify balanced paired quotes/brackets, check duplicate anchors, and compute shot duration floors.
 */
export function compileVideoScript(
  shots: ReadonlyArray<ShotSpec>,
  options: CompileVideoScriptOptions = {},
): CompileVideoScriptResult {
  const issues: VideoGateIssue[] = [];
  const compiledShots: CompiledShotScript[] = [];
  const globalAnchorOwners = new Map<string, string>();
  const speechRate = options.speechRate ?? 1.0;

  for (const shot of shots) {
    const normClauses = shot.clauses.map(normalizeShotClause);
    const annotatedList = normClauses.map((c) => normalizeExpressiveAnnotations(c.text));
    const joinedAnnotated = annotatedList.join('，');
    const parsed = parseAnnotatedScript(joinedAnnotated);
    if (!parsed.speechText.trim()) {
      issues.push({
        code: 'EMPTY_SHOT_SCRIPT',
        shotId: shot.id,
        message: `[${shot.id}] Shot has empty spoken narration text.`,
      });
    }

    const shotDelimErr = checkPairedDelimiters(parsed.displayText);
    if (shotDelimErr) {
      issues.push({
        code: 'UNBALANCED_QUOTES',
        shotId: shot.id,
        message: `[${shot.id}] ${shotDelimErr}`,
      });
    }

    const clauses: CompiledClauseInfo[] = [];
    let totalExplicitPauseSec = 0;
    for (let i = 0; i < normClauses.length; i++) {
      const nc = normClauses[i];
      const annotated = annotatedList[i];
      const cp = parseAnnotatedScript(annotated);
      const displayClean = cp.subtitleInputText
        .replace(/^[，。：；、！？\s]+|[，。：；、\s]+$/g, '')
        .trim();
      const clauseDelimErr = checkPairedDelimiters(displayClean);
      if (clauseDelimErr) {
        issues.push({
          code: 'UNBALANCED_QUOTES',
          shotId: shot.id,
          message: `[${shot.id} clause #${i + 1}] ${clauseDelimErr}`,
        });
      }
      const pauseAfterSec = Math.max(0, nc.pauseAfterSec ?? 0);
      totalExplicitPauseSec += pauseAfterSec;
      clauses.push({
        index: i,
        raw: nc.text,
        annotated,
        pauseAfterSec,
        parsed: cp,
        displayClean,
        units: measureSubtitleUnits(displayClean),
      });
    }

    const anchorOrder: string[] = [];
    const seenInShot = new Set<string>();
    for (const a of parsed.anchors) {
      if (seenInShot.has(a.id) || globalAnchorOwners.has(a.id)) {
        const prevOwner = globalAnchorOwners.get(a.id) ?? shot.id;
        issues.push({
          code: 'DUPLICATE_ANCHOR_ID',
          shotId: shot.id,
          message: `[${shot.id}] Duplicate @{${a.id}} anchor (already defined in ${prevOwner}).`,
        });
      } else {
        seenInShot.add(a.id);
        globalAnchorOwners.set(a.id, shot.id);
        anchorOrder.push(a.id);
      }
    }

    const estimatedBudget = computeShotTimingBudget({
      text: parsed.speechText,
      kind: shot.kind,
      steps: shot.steps ?? Math.max(1, anchorOrder.length),
      speechRate,
      leadInSec: shot.leadInSec ?? 0.24,
      postHoldSec: (shot.postHoldSec ?? 0.95) + totalExplicitPauseSec,
    });

    compiledShots.push({
      shot,
      parsed,
      clauses,
      anchorOrder,
      estimatedBudget,
    });
  }

  if (options.throwOnError && issues.length > 0) {
    throw new Error(
      `compileVideoScript failed with ${issues.length} issue(s):\n` +
        issues.map((x) => `  - ${x.message}`).join('\n'),
    );
  }

  return {
    ok: issues.length === 0,
    shots: compiledShots,
    fullDisplayText: compiledShots.map((s) => s.parsed.displayText).join('\n\n'),
    fullSpeechText: compiledShots.map((s) => s.parsed.speechText).join('\n\n'),
    allAnchors: Array.from(globalAnchorOwners.keys()),
    estimatedTotalSec: +compiledShots
      .reduce((acc, s) => acc + s.estimatedBudget.recommendedSec, 0)
      .toFixed(2),
    issues,
  };
}

export interface FactLedgerVerificationResult {
  readonly ok: boolean;
  readonly verifiedCount: number;
  readonly issues: readonly VideoGateIssue[];
}

/**
 * Gate 1.5 — Enforce the Independent Primary-Source Fact-Check Ledger before TTS synthesis:
 * zero `'unverified'` claims, mandatory primary-source citations, and zero forbidden/strawman phrases.
 */
export function verifyFactLedger(
  ledger: FactCheckLedger,
  scriptOrCompiled: string | CompileVideoScriptResult,
  options: { readonly throwOnError?: boolean } = {},
): FactLedgerVerificationResult {
  const issues: VideoGateIssue[] = [];
  const haystack =
    typeof scriptOrCompiled === 'string'
      ? scriptOrCompiled
      : `${scriptOrCompiled.fullDisplayText}\n${scriptOrCompiled.fullSpeechText}`;

  if (ledger.claims.length === 0) {
    issues.push({
      code: 'EMPTY_FACT_LEDGER',
      message: 'Fact-check ledger contains 0 claims; primary-source verification is required.',
    });
  }

  let verifiedCount = 0;
  for (const c of ledger.claims) {
    if (!c.primarySource || !c.primarySource.trim()) {
      issues.push({
        code: 'MISSING_PRIMARY_SOURCE',
        message: `[fact:${c.id}] Missing authoritative primarySource for claim "${c.claim}".`,
      });
    }
    if (c.status === 'unverified') {
      issues.push({
        code: 'UNVERIFIED_FACT_CLAIM',
        message: `[fact:${c.id}] Claim remains unverified: "${c.claim}".`,
      });
    } else {
      verifiedCount++;
    }
  }

  for (const bad of ledger.forbiddenPhrases ?? []) {
    const trimmed = bad.trim();
    if (trimmed && haystack.includes(trimmed)) {
      issues.push({
        code: 'FORBIDDEN_PHRASE_PRESENT',
        message: `Compiled script contains forbidden/retracted phrase: "${trimmed}".`,
      });
    }
  }

  if (options.throwOnError && issues.length > 0) {
    throw new Error(
      `verifyFactLedger failed with ${issues.length} issue(s):\n` +
        issues.map((x) => `  - ${x.message}`).join('\n'),
    );
  }

  return {
    ok: issues.length === 0,
    verifiedCount,
    issues,
  };
}

export interface VoicePitchStats {
  readonly medianHz: number;
  readonly p25Hz: number;
  readonly p75Hz: number;
  readonly voicedFrameCount: number;
  readonly rmsDb: number;
  readonly durationSec: number;
}

export interface AnalyzePitchOptions {
  readonly minHz?: number;
  readonly maxHz?: number;
  readonly minFrameRms?: number;
  readonly minHarmonicClarity?: number;
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (hi - pos) + sorted[hi] * (pos - lo);
}

/**
 * Pure-TypeScript zero-dependency autocorrelation voiced fundamental-frequency (`F0`) analyzer.
 * Distinguishes male (`~85–165 Hz`) vs female (`~180–300 Hz`) speaker registers deterministically.
 */
export function analyzePcmPitchHz(
  pcm: Float32Array | Int16Array,
  sampleRate: number,
  options: AnalyzePitchOptions = {},
): VoicePitchStats {
  const n = pcm.length;
  if (n === 0 || sampleRate <= 0) {
    return { medianHz: 0, p25Hz: 0, p75Hz: 0, voicedFrameCount: 0, rmsDb: -100, durationSec: 0 };
  }

  // Downsample to ~16 kHz if higher so O(W * L) autocorrelation stays sub-millisecond per second of audio.
  const decim = Math.max(1, Math.floor(sampleRate / 16000));
  const effRate = sampleRate / decim;
  const m = Math.floor(n / decim);
  const x = new Float32Array(m);
  const isInt16 = pcm instanceof Int16Array;
  let totalSq = 0;
  for (let i = 0; i < m; i++) {
    const raw = pcm[i * decim];
    const v = isInt16 ? raw / 32768 : raw;
    x[i] = v;
    totalSq += v * v;
  }

  const rms = Math.sqrt(totalSq / Math.max(1, m));
  const rmsDb = rms > 1e-9 ? +(20 * Math.log10(rms)).toFixed(2) : -100;

  const minHz = options.minHz ?? 70;
  const maxHz = options.maxHz ?? 350;
  const minLag = Math.max(2, Math.floor(effRate / maxHz));
  const maxLag = Math.max(minLag + 2, Math.ceil(effRate / minHz));
  const win = Math.max(maxLag * 2 + 8, Math.round(effRate * 0.04)); // ~40 ms analysis window
  const hop = Math.max(1, Math.round(effRate * 0.02)); // ~20 ms hop
  const minRms = options.minFrameRms ?? 0.025;
  const minClarity = options.minHarmonicClarity ?? 0.42;

  const f0s: number[] = [];
  for (let start = 0; start + win <= m; start += hop) {
    let mean = 0;
    for (let i = 0; i < win; i++) mean += x[start + i];
    mean /= win;

    let energy = 0;
    for (let i = 0; i < win; i++) {
      const d = x[start + i] - mean;
      energy += d * d;
    }
    const frameRms = Math.sqrt(energy / win);
    if (frameRms < minRms || energy <= 1e-12) continue;

    // Zero-crossing check to reject unvoiced fricatives ('s', 'sh')
    let zc = 0;
    for (let i = 1; i < win; i++) {
      const a = x[start + i - 1] - mean;
      const b = x[start + i] - mean;
      if ((a >= 0 && b < 0) || (a < 0 && b >= 0)) zc++;
    }
    const zcrHz = (zc * 0.5 * effRate) / win;
    if (zcrHz > 1800) continue;

    let bestLag = minLag;
    let bestNorm = -1;
    const upperLag = Math.min(maxLag, win - 2);
    for (let lag = minLag; lag <= upperLag; lag++) {
      let sum = 0;
      let eA = 0;
      let eB = 0;
      const len = win - lag;
      for (let i = 0; i < len; i++) {
        const a = x[start + i] - mean;
        const b = x[start + i + lag] - mean;
        sum += a * b;
        eA += a * a;
        eB += b * b;
      }
      const denom = Math.sqrt(eA * eB);
      if (denom <= 1e-12) continue;
      const norm = sum / denom;
      if (norm > bestNorm) {
        bestNorm = norm;
        bestLag = lag;
      }
    }

    if (bestNorm >= minClarity) {
      f0s.push(effRate / bestLag);
    }
  }

  f0s.sort((a, b) => a - b);
  return {
    medianHz: +percentile(f0s, 0.5).toFixed(1),
    p25Hz: +percentile(f0s, 0.25).toFixed(1),
    p75Hz: +percentile(f0s, 0.75).toFixed(1),
    voicedFrameCount: f0s.length,
    rmsDb,
    durationSec: +(n / sampleRate).toFixed(3),
  };
}

/**
 * Decode an audio file (`.wav` natively in pure TS, or `.mp3`/`.m4a`/`.ogg` via `ffmpeg`)
 * and measure its voiced fundamental frequency (`F0`) statistics.
 */
export function analyzeAudioFilePitchHz(
  audioPath: string,
  options: AnalyzePitchOptions & { readonly ffmpegPath?: string } = {},
): VoicePitchStats {
  const bytes = fs.readFileSync(audioPath);
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // 'R'
    bytes[1] === 0x49 && // 'I'
    bytes[2] === 0x46 && // 'F'
    bytes[3] === 0x46 // 'F'
  ) {
    const { pcm, sampleRate } = decodeWavMonoPcm(bytes);
    return analyzePcmPitchHz(pcm, sampleRate, options);
  }

  const ffmpegBin = options.ffmpegPath ?? 'ffmpeg';
  const rawBuf = execFileSync(
    ffmpegBin,
    [
      '-v',
      'error',
      '-t',
      '30',
      '-i',
      audioPath,
      '-f',
      's16le',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-',
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const i16 = new Int16Array(
    rawBuf.buffer,
    rawBuf.byteOffset,
    Math.floor(rawBuf.byteLength / 2),
  );
  return analyzePcmPitchHz(i16, 16000, options);
}

export class VoiceProfileMismatchError extends Error {
  readonly stats: VoicePitchStats;
  readonly expectedPitchHz: readonly [number, number];
  readonly profile: VoiceProfileSpec;

  constructor(
    message: string,
    profile: VoiceProfileSpec,
    stats: VoicePitchStats,
    expectedPitchHz: readonly [number, number],
  ) {
    super(message);
    this.name = 'VoiceProfileMismatchError';
    this.profile = profile;
    this.stats = stats;
    this.expectedPitchHz = expectedPitchHz;
  }
}

export interface VoiceAudioGateResult {
  readonly ok: boolean;
  readonly stats: VoicePitchStats;
  readonly expectedPitchHz: readonly [number, number];
  readonly issues: readonly VideoGateIssue[];
}

/**
 * Gate 2 (Acoustic) — Verify that synthesized speech audio matches `profile`'s expected voiced `F0` range,
 * catching silent server fallbacks (e.g. male profile silently returning a default female voice).
 */
export function verifyVoiceAudioGate(
  input:
    | { readonly pcm: Float32Array | Int16Array; readonly sampleRate: number }
    | { readonly audioPath: string; readonly ffmpegPath?: string }
    | VoicePitchStats,
  profile: VoiceProfileSpec,
  options: { readonly shotId?: string; readonly throwOnError?: boolean } = {},
): VoiceAudioGateResult {
  const stats: VoicePitchStats =
    'medianHz' in input
      ? input
      : 'pcm' in input
        ? analyzePcmPitchHz(input.pcm, input.sampleRate)
        : analyzeAudioFilePitchHz(input.audioPath, { ffmpegPath: input.ffmpegPath });

  const expected = resolveExpectedPitchHz(profile);
  const [minHz, maxHz] = expected;
  const issues: VideoGateIssue[] = [];
  const prefix = options.shotId ? `[${options.shotId}] ` : '';

  if (stats.voicedFrameCount < 3 || stats.rmsDb <= -65) {
    const msg = `${prefix}Audio for voice profile "${profile.id}" is silent or unvoiced (rms=${stats.rmsDb} dBFS, voicedFrames=${stats.voicedFrameCount}).`;
    issues.push({ code: 'VOICE_SILENT_OR_UNVOICED', shotId: options.shotId, message: msg });
    if (options.throwOnError !== false) {
      throw new VoiceProfileMismatchError(msg, profile, stats, expected);
    }
  } else if (stats.medianHz < minHz || stats.medianHz > maxHz) {
    const msg =
      `${prefix}Voice pitch mismatch for profile "${profile.id}" (${profile.label}): ` +
      `measured median F0 = ${stats.medianHz} Hz (IQR [${stats.p25Hz}, ${stats.p75Hz}] Hz), ` +
      `expected [${minHz}, ${maxHz}] Hz. Check TTS request schema for silent default-voice fallback.`;
    issues.push({ code: 'VOICE_PITCH_MISMATCH', shotId: options.shotId, message: msg });
    if (options.throwOnError !== false) {
      throw new VoiceProfileMismatchError(msg, profile, stats, expected);
    }
  }

  return {
    ok: issues.length === 0,
    stats,
    expectedPitchHz: expected,
    issues,
  };
}

export interface StoryboardAttentionResult {
  readonly ok: boolean;
  readonly checkedShots: number;
  readonly issues: readonly VideoGateIssue[];
}

/**
 * Gate 3 (Cognitive Load & Progressive Disclosure) — Static enforcement of 3Blue1Brown & Vox motion rules:
 * 1. Zero multi-line floating boxes over B-roll / archival documents (`FLOATING_BROLL_BOX`).
 * 2. Secondary elements must bind spoken `@{anchor}` IDs rather than dumping everything at `0.0s` (`PREMATURE_UNANCHORED_REVEAL`).
 * 3. Concise `<= maxStampUnits` on-screen stamps instead of full-sentence bullet points (`STAMP_TEXT_TOO_LONG`).
 * 4. Single active focal panel (`<= maxConcurrentPanels`, prior panels dimmed via `dimAt`) & total visible text cap (`SCREEN_TEXT_OVERLOAD`).
 */
export function validateStoryboardAttention(
  shots: ReadonlyArray<ShotSpec>,
  options: CognitiveBudgetOptions & { readonly throwOnError?: boolean } = {},
): StoryboardAttentionResult {
  const maxStampUnits = options.maxStampUnits ?? 8;
  const maxVisibleUnits = options.maxVisibleUnits ?? 18;
  const maxConcurrentPanels = options.maxConcurrentPanels ?? 1;
  const forbidFloatingBrollBoxes = options.forbidFloatingBrollBoxes ?? true;
  const requireJustInTimeAnchors = options.requireJustInTimeAnchors ?? true;

  const issues: VideoGateIssue[] = [];

  for (const shot of shots) {
    const elements = shot.elements ?? [];
    if (elements.length === 0) continue;

    const parsed = parseAnnotatedScript(
      shot.clauses.map((c) => normalizeShotClause(c).text).join('，'),
    );
    const anchorIndex = new Map<string, number>();
    anchorIndex.set('start', 0);
    parsed.anchors.forEach((a, idx) => {
      if (!anchorIndex.has(a.id)) anchorIndex.set(a.id, idx + 1);
    });

    const isBrollLike =
      shot.visualMode === 'clean-broll' || shot.visualMode === 'document-highlight';

    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];

      if (forbidFloatingBrollBoxes && isBrollLike && (el.floatingOverlay || el.kind === 'panel')) {
        issues.push({
          code: 'FLOATING_BROLL_BOX',
          shotId: shot.id,
          elementId: el.id,
          message:
            `[${shot.id}/${el.id}] Floating text panel is forbidden on '${shot.visualMode}' shots; ` +
            `use camera zoom + 'highlighter' sweep or a concise 'stamp' instead.`,
        });
      }

      const revealKey = el.revealAt ?? 'start';
      if (revealKey !== 'start' && !anchorIndex.has(revealKey)) {
        issues.push({
          code: 'UNKNOWN_REVEAL_ANCHOR',
          shotId: shot.id,
          elementId: el.id,
          message: `[${shot.id}/${el.id}] revealAt="@{${revealKey}}" does not exist in shot clauses.`,
        });
      }

      if (el.dimAt && !anchorIndex.has(el.dimAt)) {
        issues.push({
          code: 'UNKNOWN_DIM_ANCHOR',
          shotId: shot.id,
          elementId: el.id,
          message: `[${shot.id}/${el.id}] dimAt="@{${el.dimAt}}" does not exist in shot clauses.`,
        });
      }

      if (requireJustInTimeAnchors && i > 0 && revealKey === 'start') {
        issues.push({
          code: 'PREMATURE_UNANCHORED_REVEAL',
          shotId: shot.id,
          elementId: el.id,
          message:
            `[${shot.id}/${el.id}] Secondary element #${i + 1} reveals at 'start' (0.0s) before being spoken; ` +
            `bind revealAt to a spoken @{anchor!} so unread elements stay at alpha = 0.`,
        });
      }

      if (el.text) {
        const u = measureSubtitleUnits(el.text);
        if (u > maxStampUnits) {
          issues.push({
            code: 'STAMP_TEXT_TOO_LONG',
            shotId: shot.id,
            elementId: el.id,
            message:
              `[${shot.id}/${el.id}] On-screen text "${el.text}" is ${u.toFixed(1)} units ` +
              `(exceeds maxStampUnits=${maxStampUnits}); keep sentences in voiceover/subtitles and show <= ${maxStampUnits} units on canvas.`,
          });
        }
      }
    }

    // Simulate visibility across beat steps `0 .. parsed.anchors.length`
    const maxBeat = parsed.anchors.length;
    for (let beat = 0; beat <= maxBeat; beat++) {
      let activePanels = 0;
      let activeUnits = 0;
      for (const el of elements) {
        const rBeat = anchorIndex.get(el.revealAt ?? 'start');
        if (rBeat === undefined || beat < rBeat) continue;
        const dBeat = el.dimAt ? anchorIndex.get(el.dimAt) : undefined;
        if (dBeat !== undefined && beat >= dBeat) continue; // dimmed (`<= 0.4` opacity) — yielded focus

        if (el.kind === 'panel') activePanels++;
        if (el.text) activeUnits += measureSubtitleUnits(el.text);
      }

      const beatName = beat === 0 ? 'start (0.0s)' : `@{${parsed.anchors[beat - 1].id}}`;
      if (activePanels > maxConcurrentPanels) {
        issues.push({
          code: 'CONCURRENT_FOCAL_PANELS',
          shotId: shot.id,
          message:
            `[${shot.id} @ ${beatName}] ${activePanels} undimmed focal panels compete simultaneously ` +
            `(maxConcurrentPanels=${maxConcurrentPanels}); set dimAt on earlier panels when new panels enter.`,
        });
        break;
      }
      if (activeUnits > maxVisibleUnits) {
        issues.push({
          code: 'SCREEN_TEXT_OVERLOAD',
          shotId: shot.id,
          message:
            `[${shot.id} @ ${beatName}] ${activeUnits.toFixed(1)} active non-subtitle text units on screen ` +
            `(exceeds maxVisibleUnits=${maxVisibleUnits}); dim prior labels or split into separate beats.`,
        });
        break;
      }
    }
  }

  if (options.throwOnError && issues.length > 0) {
    throw new Error(
      `validateStoryboardAttention found ${issues.length} cognitive-load violation(s):\n` +
        issues.map((x) => `  - ${x.message}`).join('\n'),
    );
  }

  return {
    ok: issues.length === 0,
    checkedShots: shots.length,
    issues,
  };
}

export interface CharacterConsistencyResult {
  readonly ok: boolean;
  readonly checkedShots: number;
  readonly issues: readonly VideoGateIssue[];
}

/**
 * Gate 4 (Character Identity Lock & Visual Modality Routing):
 * 1. Every `characterId` referenced by a shot must exist in `manifest.characters` (`UNKNOWN_CHARACTER_REF`).
 * 2. Any `'clean-broll'` AI shot featuring a recurring character (`characterIds`) must reference a `CharacterSpec`
 *    with locked `referenceImages` (`R2V`) rather than unanchored text-only `T2V` (`UNANCHORED_CHARACTER_T2V`).
 * 3. Any shot marked `requiresExactGeometry: true` (topological homotopy, non-clipping curves, exact math proofs)
 *    must use `visualMode: 'stage'` (`@holtjs/video/sdf3d` / `@holtjs/stage`) rather than AI diffusion (`EXACT_GEOMETRY_REQUIRES_STAGE`).
 */
export function validateCharacterConsistency(
  manifest: Pick<VideoProjectManifest, 'characters' | 'shots'>,
  options: { readonly throwOnError?: boolean } = {},
): CharacterConsistencyResult {
  const charMap = new Map<string, CharacterSpec>();
  for (const ch of manifest.characters ?? []) {
    charMap.set(ch.id, ch);
  }

  const issues: VideoGateIssue[] = [];
  for (const shot of manifest.shots) {
    if (shot.requiresExactGeometry && shot.visualMode !== 'stage') {
      issues.push({
        code: 'EXACT_GEOMETRY_REQUIRES_STAGE',
        shotId: shot.id,
        message:
          `[${shot.id}] Shot requires exact non-clipping geometry (requiresExactGeometry=true) ` +
          `but visualMode="${shot.visualMode}"; route strict math/topology proofs to visualMode="stage" (@holtjs/video/sdf3d).`,
      });
    }

    for (const cid of shot.characterIds ?? []) {
      const spec = charMap.get(cid);
      if (!spec) {
        issues.push({
          code: 'UNKNOWN_CHARACTER_REF',
          shotId: shot.id,
          message: `[${shot.id}] Shot references undeclared characterId "${cid}"; declare it in manifest.characters first.`,
        });
        continue;
      }

      if (shot.visualMode === 'clean-broll') {
        const hasRefSheet = Boolean(spec.referenceImages && spec.referenceImages.length > 0);
        if (!hasRefSheet) {
          issues.push({
            code: 'UNANCHORED_CHARACTER_T2V',
            shotId: shot.id,
            message:
              `[${shot.id}] AI B-roll shot uses character "${cid}" (${spec.name}) without locked referenceImages; ` +
              `lock a canonical character turnaround image for R2V or render via visualMode="stage" (@holtjs/video/sdf3d) so characters never change across shots.`,
          });
        }
      }
    }
  }

  if (options.throwOnError && issues.length > 0) {
    throw new Error(
      `validateCharacterConsistency found ${issues.length} workflow violation(s):\n` +
        issues.map((x) => `  - ${x.message}`).join('\n'),
    );
  }

  return {
    ok: issues.length === 0,
    checkedShots: manifest.shots.length,
    issues,
  };
}
