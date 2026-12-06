import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ShotVideoTimeAnchor } from './manifest.ts';

export interface VideoGenerateRequest {
  readonly shotId: string;
  readonly prompt: string;
  readonly outDir: string;
  readonly aspectRatio?: '16:9' | '9:16' | '1:1';
  readonly durationSec?: number;
  readonly generateAudio?: boolean;
}

export interface VideoGenerateResult {
  readonly fileName: string;
  readonly videoPath: string;
  readonly contentHash: string;
  readonly cached: boolean;
  readonly taskId?: string;
}

export interface VideoGeneratorAdapter {
  readonly id: string;
  generate(request: VideoGenerateRequest): Promise<VideoGenerateResult>;
}

export interface ComputeShotVideoHashInput {
  readonly providerId: string;
  readonly model: string;
  readonly prompt: string;
  readonly aspectRatio?: string;
  readonly durationSec?: number;
}

/** Compute a deterministic 24-hex SHA-256 cache key for generated B-roll video assets. */
export function computeShotVideoHash(input: ComputeShotVideoHashInput): string {
  const canonical = JSON.stringify({
    v: 1,
    providerId: input.providerId,
    model: input.model,
    prompt: input.prompt.trim(),
    aspectRatio: input.aspectRatio ?? '16:9',
    durationSec: input.durationSec ?? 10,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

export interface VideoTimeKnot {
  readonly shotSec: number;
  readonly videoSec: number;
}

export interface VideoTimeMappingResult {
  readonly videoTimeSec: number;
  readonly playbackRate: number;
}

/**
 * Resolve monotonic `(shotSec, videoSec)` piecewise-linear synchronization knots shared identically
 * between live Studio `<video>` playback (`mapShotTimeToVideoTime`) and offline FFmpeg time-warping (`warpVideoClipToShotDuration`).
 */
export function resolveVideoTimeKnots(
  shotDurSec: number,
  videoDurSec: number,
  anchorLocalSecMap: Readonly<Record<string, number>> = {},
  timeAnchors?: readonly ShotVideoTimeAnchor[],
): VideoTimeKnot[] {
  const safeShotDur = Math.max(0.1, shotDurSec);
  const safeVideoDur = Math.max(0.1, videoDurSec);
  const knots: VideoTimeKnot[] = [{ shotSec: 0, videoSec: 0 }];

  if (timeAnchors && timeAnchors.length > 0) {
    for (const ta of timeAnchors) {
      const prog = Math.max(0, Math.min(1, ta.videoProgress));
      let sSec: number | undefined;
      if (ta.anchor === 'start') sSec = 0;
      else if (ta.anchor === 'end') sSec = safeShotDur;
      else if (typeof anchorLocalSecMap[ta.anchor] === 'number') {
        sSec = anchorLocalSecMap[ta.anchor];
      }
      if (typeof sSec === 'number' && sSec > 0.02 && sSec < safeShotDur - 0.02) {
        knots.push({ shotSec: sSec, videoSec: prog * safeVideoDur });
      }
    }
  }

  knots.push({ shotSec: safeShotDur, videoSec: safeVideoDur });
  knots.sort((a, b) => a.shotSec - b.shotSec);

  const clean: VideoTimeKnot[] = [knots[0]];
  for (let i = 1; i < knots.length; i++) {
    const prev = clean[clean.length - 1];
    const cur = knots[i];
    if (cur.shotSec > prev.shotSec + 0.02 && cur.videoSec >= prev.videoSec) {
      clean.push(cur);
    }
  }
  if (clean[clean.length - 1].shotSec < safeShotDur) {
    clean.push({ shotSec: safeShotDur, videoSec: safeVideoDur });
  }
  return clean;
}

/**
 * Piecewise-linear monotonic time remapping locking normalized `[0..1]` beats of a generated video clip
 * to resolved spoken `@{anchor}` timestamps (relative to `shotStartSec`).
 */
export function mapShotTimeToVideoTime(
  localShotSec: number,
  shotDurSec: number,
  videoDurSec: number,
  anchorLocalSecMap: Readonly<Record<string, number>> = {},
  timeAnchors?: readonly ShotVideoTimeAnchor[],
): VideoTimeMappingResult {
  const safeShotDur = Math.max(0.1, shotDurSec);
  const safeVideoDur = Math.max(0.1, videoDurSec);
  const t = Math.max(0, Math.min(safeShotDur, localShotSec));
  const clean = resolveVideoTimeKnots(safeShotDur, safeVideoDur, anchorLocalSecMap, timeAnchors);

  for (let i = 0; i < clean.length - 1; i++) {
    const a = clean[i];
    const b = clean[i + 1];
    if (t <= b.shotSec || i === clean.length - 2) {
      const spanShot = Math.max(0.02, b.shotSec - a.shotSec);
      const spanVid = Math.max(0, b.videoSec - a.videoSec);
      const u = Math.max(0, Math.min(1, (t - a.shotSec) / spanShot));
      const videoTimeSec = Math.max(0, Math.min(safeVideoDur, a.videoSec + u * spanVid));
      const rawRate = spanVid / spanShot;
      const playbackRate = Math.max(0.25, Math.min(2.5, Number.isFinite(rawRate) ? rawRate : 1));
      return { videoTimeSec, playbackRate };
    }
  }

  return {
    videoTimeSec: Math.min(safeVideoDur, (t / safeShotDur) * safeVideoDur),
    playbackRate: Math.max(0.25, Math.min(2.5, safeVideoDur / safeShotDur)),
  };
}

export interface WarpVideoClipOptions {
  readonly inputVideoPath: string;
  readonly outputVideoPath: string;
  readonly shotDurSec: number;
  /** Optional explicit source clip duration in seconds (probed automatically via `ffprobe` when omitted). */
  readonly videoDurSec?: number;
  readonly anchorLocalSecMap?: Readonly<Record<string, number>>;
  readonly timeAnchors?: readonly ShotVideoTimeAnchor[];
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly crf?: number;
  readonly preset?: string;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  /** Maximum allowed slow-motion stretch ratio (`segShot / segVid`) before throwing to prevent choppy low-FPS slideshows (`default = 2.5`; pass `Infinity` to override). */
  readonly maxStretchRatio?: number;
}

export interface WarpVideoClipResult {
  readonly outputVideoPath: string;
  readonly shotDurSec: number;
  readonly sourceVideoDurSec: number;
  readonly knots: readonly VideoTimeKnot[];
}

function resolveBin(explicit: string | undefined, name: 'ffmpeg' | 'ffprobe'): string {
  if (explicit) return explicit;
  const localCandidate = path.join(os.homedir(), '.local', 'bin', name);
  if (fs.existsSync(localCandidate)) return localCandidate;
  return name;
}

function probeClipDurationSec(videoPath: string, ffprobePath?: string): number {
  const ffprobeBin = resolveBin(ffprobePath, 'ffprobe');
  const out = execFileSync(
    ffprobeBin,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      path.resolve(videoPath),
    ],
    { encoding: 'utf8' },
  ).trim();
  const dur = Number(out);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`warpVideoClipToShotDuration: failed to probe duration of ${videoPath}`);
  }
  return dur;
}

/**
 * Offline deterministic FFmpeg piecewise time-warper (`trim` + `setpts` + `concat`) that remaps a 3D SDF
 * or B-roll clip onto `shotDurSec` using the exact same `resolveVideoTimeKnots` anchor schedule as the live Web NLE Studio.
 */
export function warpVideoClipToShotDuration(options: WarpVideoClipOptions): WarpVideoClipResult {
  const ffmpegBin = resolveBin(options.ffmpegPath, 'ffmpeg');
  const inAbs = path.resolve(options.inputVideoPath);
  const outAbs = path.resolve(options.outputVideoPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const sourceVideoDurSec =
    options.videoDurSec ?? probeClipDurationSec(inAbs, options.ffprobePath);
  const safeShotDur = Math.max(0.1, options.shotDurSec);
  const w = Math.max(2, Math.round((options.width ?? 1280) / 2) * 2);
  const h = Math.max(2, Math.round((options.height ?? 720) / 2) * 2);
  const fps = Math.max(1, Math.round(options.fps ?? 60));
  const crf = options.crf ?? 18;
  const preset = options.preset ?? 'veryfast';

  const knots = resolveVideoTimeKnots(
    safeShotDur,
    sourceVideoDurSec,
    options.anchorLocalSecMap,
    options.timeAnchors,
  );

  const segCount = Math.max(1, knots.length - 1);
  const filters: string[] = [];
  const segLabels: string[] = [];
  const scaleChain = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;

  const maxStretch = options.maxStretchRatio ?? 2.5;
  for (let i = 0; i < segCount; i++) {
    const a = knots[i];
    const b = knots[i + 1];
    const segShot = Math.max(0.02, b.shotSec - a.shotSec);
    const segVid = Math.max(0, b.videoSec - a.videoSec);
    const lab = `seg${i}`;
    segLabels.push(`[${lab}]`);

    if (segVid > 0.015) {
      const stretch = segShot / segVid;
      if (stretch > maxStretch && segShot > 1.0) {
        throw new Error(
          `warpVideoClipToShotDuration: segment #${i} stretches ${segVid.toFixed(2)}s source video across ${segShot.toFixed(2)}s (${stretch.toFixed(1)}x > maxStretchRatio=${maxStretch}x), which causes choppy low-FPS playback. Render the procedural scene natively at shotDurSec instead.`,
        );
      }
      filters.push(
        `[0:v]trim=start=${a.videoSec.toFixed(4)}:end=${b.videoSec.toFixed(4)},setpts=(PTS-STARTPTS)*${stretch.toFixed(6)},fps=${fps},${scaleChain},format=yuv420p[${lab}]`,
      );
    } else {
      const holdStart = Math.max(0, Math.min(sourceVideoDurSec - 0.02, a.videoSec));
      filters.push(
        `[0:v]trim=start=${holdStart.toFixed(4)}:duration=${(2 / fps).toFixed(4)},setpts=PTS-STARTPTS,fps=${fps},${scaleChain},tpad=stop_mode=clone:stop_duration=${(segShot + 0.1).toFixed(4)},trim=duration=${segShot.toFixed(4)},setpts=PTS-STARTPTS,format=yuv420p[${lab}]`,
      );
    }
  }

  const concatPart =
    segCount > 1
      ? `${segLabels.join('')}concat=n=${segCount}:v=1:a=0[catv]`
      : `${segLabels[0]}null[catv]`;
  filters.push(
    concatPart,
    `[catv]tpad=stop_mode=clone:stop_duration=0.5,trim=duration=${safeShotDur.toFixed(4)},setpts=PTS-STARTPTS[outv]`,
  );

  const tmpOut = `${outAbs}.tmp-${process.pid}.mp4`;
  try {
    execFileSync(
      ffmpegBin,
      [
        '-y',
        '-i',
        inAbs,
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[outv]',
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        preset,
        '-crf',
        String(crf),
        '-pix_fmt',
        'yuv420p',
        '-r',
        String(fps),
        '-movflags',
        '+faststart',
        tmpOut,
      ],
      { stdio: 'ignore' },
    );
    fs.renameSync(tmpOut, outAbs);
  } finally {
    if (fs.existsSync(tmpOut)) {
      try {
        fs.unlinkSync(tmpOut);
      } catch {}
    }
  }

  return {
    outputVideoPath: outAbs,
    shotDurSec: safeShotDur,
    sourceVideoDurSec,
    knots,
  };
}

export type AsyncVideoPollState = 'pending' | 'running' | 'succeeded' | 'failed';

export interface AsyncVideoPollStatus {
  readonly state: AsyncVideoPollState;
  readonly videoUrl?: string;
  readonly errorMessage?: string;
}

export interface AsyncTaskVideoAdapterConfig {
  readonly id: string;
  readonly model: string;
  readonly submitEndpoint: string;
  readonly token: string | (() => string | Promise<string>);
  readonly submitHeaders?: Readonly<Record<string, string>>;
  readonly buildSubmitBody: (req: VideoGenerateRequest, model: string) => Record<string, unknown>;
  readonly parseSubmitTaskId: (json: unknown) => string;
  readonly buildPollUrl: (taskId: string) => string;
  readonly parsePollStatus: (json: unknown) => AsyncVideoPollStatus;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
}

/**
 * Generic vendor-neutral async video task adapter (`submit -> poll -> atomic MP4 download`)
 * with content-addressed disk caching.
 */
export function createAsyncTaskVideoAdapter(
  config: AsyncTaskVideoAdapterConfig,
): VideoGeneratorAdapter {
  const pollIntervalMs = config.pollIntervalMs ?? 4500;
  const timeoutMs = config.timeoutMs ?? 600_000;

  return {
    id: config.id,
    async generate(request: VideoGenerateRequest): Promise<VideoGenerateResult> {
      fs.mkdirSync(request.outDir, { recursive: true });
      const contentHash = computeShotVideoHash({
        providerId: config.id,
        model: config.model,
        prompt: request.prompt,
        aspectRatio: request.aspectRatio,
        durationSec: request.durationSec,
      });
      const safeShot = request.shotId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeId = config.id.replace(/[^a-zA-Z0-9_-]/g, '_');
      const fileName = `${safeShot}-${safeId}-${contentHash.slice(0, 10)}.mp4`;
      const videoPath = path.join(request.outDir, fileName);

      if (fs.existsSync(videoPath) && fs.statSync(videoPath).size > 1024) {
        return {
          fileName,
          videoPath,
          contentHash,
          cached: true,
        };
      }

      const authToken =
        typeof config.token === 'function' ? await config.token() : config.token;
      if (!authToken) {
        throw new Error(`VideoGeneratorAdapter(${config.id}): missing auth token.`);
      }

      const submitRes = await fetch(config.submitEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
          ...(config.submitHeaders ?? {}),
        },
        body: JSON.stringify(config.buildSubmitBody(request, config.model)),
      });
      if (!submitRes.ok) {
        const errTxt = (await submitRes.text()).slice(0, 320);
        throw new Error(
          `VideoGeneratorAdapter(${config.id}) submit HTTP ${submitRes.status}: ${errTxt}`,
        );
      }

      const submitJson = await submitRes.json();
      const taskId = config.parseSubmitTaskId(submitJson);
      if (!taskId) {
        throw new Error(`VideoGeneratorAdapter(${config.id}): empty taskId in submit response.`);
      }

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        const pollRes = await fetch(config.buildPollUrl(taskId), {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        if (!pollRes.ok) {
          const errTxt = (await pollRes.text()).slice(0, 240);
          throw new Error(
            `VideoGeneratorAdapter(${config.id}) poll HTTP ${pollRes.status}: ${errTxt}`,
          );
        }
        const pollJson = await pollRes.json();
        const st = config.parsePollStatus(pollJson);
        if (st.state === 'succeeded') {
          if (!st.videoUrl) {
            throw new Error(
              `VideoGeneratorAdapter(${config.id}): task ${taskId} succeeded without videoUrl.`,
            );
          }
          const dlRes = await fetch(st.videoUrl);
          if (!dlRes.ok) {
            throw new Error(
              `VideoGeneratorAdapter(${config.id}): download HTTP ${dlRes.status}`,
            );
          }
          const buf = Buffer.from(await dlRes.arrayBuffer());
          const tmpPath = `${videoPath}.tmp-${process.pid}`;
          fs.writeFileSync(tmpPath, buf);
          fs.renameSync(tmpPath, videoPath);
          return {
            fileName,
            videoPath,
            contentHash,
            cached: false,
            taskId,
          };
        }
        if (st.state === 'failed') {
          throw new Error(
            `VideoGeneratorAdapter(${config.id}) task ${taskId} failed: ${st.errorMessage ?? 'unknown error'}`,
          );
        }
      }

      throw new Error(
        `VideoGeneratorAdapter(${config.id}): task ${taskId} timed out after ${Math.round(timeoutMs / 1000)}s.`,
      );
    },
  };
}
