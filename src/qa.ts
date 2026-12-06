import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auditVideoCuts,
  detectVideoCutBoundaries,
  type CompositeVideoCut,
  type VideoCutAuditIssue,
  type VideoCutBoundaryReport,
} from '@holtjs/stage/headless';
import type { VideoTimelineManifest } from './pipeline.ts';

export interface MediaStreamProbeStats {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly videoDurationSec: number;
  readonly audioDurationSec: number;
  readonly containerDurationSec: number;
  readonly hasAudio: boolean;
}

export interface AudioLoudnessStats {
  readonly meanVolumeDb: number;
  readonly maxVolumeDb: number;
}

export interface PostEncodeVideoQaOptions {
  readonly videoPath: string;
  readonly timeline: VideoTimelineManifest;
  /** Optional base-cut list audited via `auditVideoCuts` for hidden jump cuts or rapid flash montages. */
  readonly cuts?: ReadonlyArray<CompositeVideoCut>;
  readonly outReportPath?: string;
  readonly outContactSheetPath?: string;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  readonly maxDurationDriftSec?: number;
  readonly minMeanVolumeDb?: number;
  readonly maxMeanVolumeDb?: number;
  readonly maxPeakVolumeDb?: number;
  readonly tileColumns?: number;
}

export interface PostEncodeVideoQaReport {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly videoPath: string;
  readonly stream: MediaStreamProbeStats;
  readonly expectedDurationSec: number;
  readonly durationDriftSec: number;
  readonly loudness: AudioLoudnessStats;
  readonly masterBoundaries: VideoCutBoundaryReport;
  readonly unexpectedFlashCount: number;
  readonly cutAuditIssues: readonly VideoCutAuditIssue[];
  readonly contactSheetPath?: string;
  readonly failures: readonly string[];
}

function resolveMediaBin(explicit: string | undefined, name: 'ffmpeg' | 'ffprobe'): string {
  if (explicit) return explicit;
  const localCandidate = path.join(os.homedir(), '.local', 'bin', name);
  if (fs.existsSync(localCandidate)) return localCandidate;
  return name;
}

function parseFraction(rateStr: string | undefined): number {
  if (!rateStr) return 0;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 ? num / den : 0;
  }
  return Number(rateStr) || 0;
}

/** Probe container, video stream, and audio stream dimensions, FPS, and durations via `ffprobe`. */
export function probeMediaStreamStats(
  videoPath: string,
  ffprobePath?: string,
): MediaStreamProbeStats {
  const ffprobeBin = resolveMediaBin(ffprobePath, 'ffprobe');
  const out = execFileSync(
    ffprobeBin,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,width,height,r_frame_rate,duration',
      '-of',
      'json',
      path.resolve(videoPath),
    ],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(out) as {
    streams?: Array<Record<string, unknown>>;
    format?: { duration?: string };
  };
  const containerDur = Number(parsed.format?.duration ?? 0) || 0;
  const vStream = (parsed.streams ?? []).find((s) => s.codec_type === 'video');
  const aStream = (parsed.streams ?? []).find((s) => s.codec_type === 'audio');

  return {
    width: Number(vStream?.width ?? 0),
    height: Number(vStream?.height ?? 0),
    fps: +parseFraction(typeof vStream?.r_frame_rate === 'string' ? vStream.r_frame_rate : undefined).toFixed(3),
    videoDurationSec: Number(vStream?.duration ?? containerDur) || containerDur,
    audioDurationSec: aStream ? Number(aStream.duration ?? containerDur) || containerDur : 0,
    containerDurationSec: containerDur,
    hasAudio: Boolean(aStream),
  };
}

/** Measure integrated mean & peak dBFS loudness via `ffmpeg -af volumedetect`. */
export function measureAudioLoudnessDb(
  videoPath: string,
  ffmpegPath?: string,
): AudioLoudnessStats {
  const ffmpegBin = resolveMediaBin(ffmpegPath, 'ffmpeg');
  const res = spawnSync(
    ffmpegBin,
    ['-i', path.resolve(videoPath), '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const stderr = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const meanMatch = /mean_volume:\s*([-\d.]+)\s*dB/.exec(stderr);
  const maxMatch = /max_volume:\s*([-\d.]+)\s*dB/.exec(stderr);
  return {
    meanVolumeDb: meanMatch ? Number(meanMatch[1]) : -99,
    maxVolumeDb: maxMatch ? Number(maxMatch[1]) : -99,
  };
}

/** Render a 1-frame-per-shot visual QA contact sheet sampling the midpoint of every shot in `timeline`. */
export function renderTimelineContactSheet(
  videoPath: string,
  timeline: VideoTimelineManifest,
  outPngPath: string,
  options?: { readonly ffmpegPath?: string; readonly columns?: number },
): string {
  const ffmpegBin = resolveMediaBin(options?.ffmpegPath, 'ffmpeg');
  const shots = timeline.shots;
  if (shots.length === 0) {
    throw new Error('renderTimelineContactSheet: timeline contains 0 shots.');
  }
  const cols = Math.max(1, options?.columns ?? Math.min(4, shots.length));
  const rows = Math.ceil(shots.length / cols);
  const outAbs = path.resolve(outPngPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(path.dirname(outAbs), '.qa-tiles-'));
  try {
    const tilePaths: string[] = [];
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i];
      const sampleSec = Math.max(0.05, sh.shotStartSec + sh.shotDurSec * 0.52);
      const tileP = path.join(tmpDir, `tile-${String(i).padStart(3, '0')}.png`);
      execFileSync(
        ffmpegBin,
        [
          '-y',
          '-ss',
          sampleSec.toFixed(3),
          '-i',
          path.resolve(videoPath),
          '-vf',
          'scale=480:270',
          '-frames:v',
          '1',
          '-update',
          '1',
          tileP,
        ],
        { stdio: 'ignore' },
      );
      tilePaths.push(tileP);
    }

    const totalCells = cols * rows;
    while (tilePaths.length < totalCells) {
      tilePaths.push(tilePaths[tilePaths.length - 1]);
    }

    const args: string[] = ['-y'];
    for (const tp of tilePaths) {
      args.push('-i', tp);
    }
    const rowLabels: string[] = [];
    const filterParts: string[] = [];
    for (let r = 0; r < rows; r++) {
      const inputs = Array.from({ length: cols }, (_, c) => `[${r * cols + c}:v]`).join('');
      const rLab = `r${r}`;
      rowLabels.push(`[${rLab}]`);
      filterParts.push(
        cols > 1 ? `${inputs}hstack=inputs=${cols}[${rLab}]` : `[${r * cols}:v]null[${rLab}]`,
      );
    }
    filterParts.push(
      rows > 1
        ? `${rowLabels.join('')}vstack=inputs=${rows}[outv]`
        : `${rowLabels[0]}null[outv]`,
    );

    args.push(
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      '[outv]',
      '-frames:v',
      '1',
      '-update',
      '1',
      outAbs,
    );
    execFileSync(ffmpegBin, args, { stdio: 'ignore' });
    return outAbs;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Execute all deterministic post-encode broadcast QA gates (`ffprobe` A/V sync, `detectVideoCutBoundaries`
 * & `auditVideoCuts` flash-frame detection, `volumedetect` loudness & anti-clipping, and 1-tile-per-shot `contact-sheet.png`).
 */
export async function runPostEncodeVideoQa(
  options: PostEncodeVideoQaOptions,
): Promise<PostEncodeVideoQaReport> {
  const ffmpegBin = resolveMediaBin(options.ffmpegPath, 'ffmpeg');
  const ffprobeBin = resolveMediaBin(options.ffprobePath, 'ffprobe');
  const maxDrift = options.maxDurationDriftSec ?? 0.25;
  const minMeanDb = options.minMeanVolumeDb ?? -30.0;
  const maxMeanDb = options.maxMeanVolumeDb ?? -11.0;
  const maxPeakDb = options.maxPeakVolumeDb ?? -0.4;

  const videoAbs = path.resolve(options.videoPath);
  const stream = probeMediaStreamStats(videoAbs, ffprobeBin);
  const loudness = measureAudioLoudnessDb(videoAbs, ffmpegBin);
  const masterBoundaries = await detectVideoCutBoundaries(videoAbs, { ffmpegPath: ffmpegBin });
  const cutAuditIssues = options.cuts
    ? await auditVideoCuts(options.cuts, { ffmpegPath: ffmpegBin })
    : [];

  const expectedDur = options.timeline.totalDurationSec;
  const drift = Math.abs(stream.containerDurationSec - expectedDur);

  const expectedCutSecs = [
    0,
    expectedDur,
    ...options.timeline.shots.map((s) => s.shotStartSec),
  ];
  const unexpectedFlashes = masterBoundaries.boundaries.filter(
    (b) =>
      b.kind === 'flash' &&
      !expectedCutSecs.some((cutSec) => Math.abs(b.timeSec - cutSec) <= 0.75),
  );

  const failures: string[] = [];
  if (stream.width <= 0 || stream.height <= 0) {
    failures.push(`INVALID_DIMENSIONS: ${stream.width}x${stream.height}`);
  }
  if (!stream.hasAudio) {
    failures.push('MISSING_AUDIO_STREAM');
  }
  if (drift > maxDrift) {
    failures.push(
      `DURATION_DRIFT_EXCEEDED: actual=${stream.containerDurationSec.toFixed(3)}s expected=${expectedDur.toFixed(3)}s drift=${drift.toFixed(3)}s > ${maxDrift}s`,
    );
  }
  if (loudness.meanVolumeDb < minMeanDb || loudness.meanVolumeDb > maxMeanDb) {
    failures.push(
      `LOUDNESS_OUT_OF_RANGE: mean=${loudness.meanVolumeDb}dB expected=[${minMeanDb}, ${maxMeanDb}]dB`,
    );
  }
  if (loudness.maxVolumeDb > maxPeakDb) {
    failures.push(
      `AUDIO_CLIPPING_RISK: max=${loudness.maxVolumeDb}dB > ${maxPeakDb}dB`,
    );
  }
  if (unexpectedFlashes.length > 0) {
    failures.push(
      `UNEXPECTED_FLASH_FRAMES: count=${unexpectedFlashes.length} at [${unexpectedFlashes.map((f) => `${f.timeSec.toFixed(2)}s`).join(', ')}]`,
    );
  }
  if (cutAuditIssues.length > 0) {
    failures.push(`CUT_AUDIT_ISSUES: count=${cutAuditIssues.length}`);
  }

  let contactSheetPath: string | undefined;
  if (options.outContactSheetPath) {
    contactSheetPath = renderTimelineContactSheet(
      videoAbs,
      options.timeline,
      options.outContactSheetPath,
      { ffmpegPath: ffmpegBin, columns: options.tileColumns },
    );
  }

  const report: PostEncodeVideoQaReport = {
    ok: failures.length === 0,
    checkedAt: new Date().toISOString(),
    videoPath: videoAbs,
    stream,
    expectedDurationSec: expectedDur,
    durationDriftSec: +drift.toFixed(4),
    loudness,
    masterBoundaries,
    unexpectedFlashCount: unexpectedFlashes.length,
    cutAuditIssues,
    contactSheetPath,
    failures,
  };

  if (options.outReportPath) {
    const repAbs = path.resolve(options.outReportPath);
    fs.mkdirSync(path.dirname(repAbs), { recursive: true });
    fs.writeFileSync(repAbs, JSON.stringify(report, null, 2) + '\n');
  }

  return report;
}
