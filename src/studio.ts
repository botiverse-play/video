import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  normalizeShotClause,
  type ShotClauseInput,
  type ShotSpec,
  type ShotVideoTakeSpec,
  type VideoProjectManifest,
  type VoiceProfileSpec,
} from './manifest.ts';
import {
  runVideoAudioPipeline,
  type VideoTimelineManifest,
} from './pipeline.ts';
import type { TtsProviderAdapter, WordAlignerAdapter } from './tts.ts';
import type { VideoGeneratorAdapter } from './video-gen.ts';

export interface StudioVoiceOption {
  readonly profile: VoiceProfileSpec;
  readonly tts: TtsProviderAdapter;
  readonly aligner?: WordAlignerAdapter;
  readonly audioExtension?: 'mp3' | 'wav';
  readonly badge?: string;
}

export interface StudioVideoGeneratorOption {
  readonly id: string;
  readonly label: string;
  readonly badge?: string;
  readonly defaultDurationSec?: number;
  readonly adapter: VideoGeneratorAdapter;
}

export interface VideoStudioServerOptions {
  readonly workDir: string;
  readonly initialManifest: VideoProjectManifest;
  readonly voices: readonly StudioVoiceOption[];
  readonly videoGenerators?: readonly StudioVideoGeneratorOption[];
  readonly host?: string;
  readonly port?: number;
  /** Secret capability key protecting remote tunnel access (auto-generated 128-bit hex if omitted). */
  readonly accessKey?: string;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  readonly onLock?: (
    manifest: VideoProjectManifest,
    timeline: VideoTimelineManifest,
  ) => void | Promise<void>;
}

export interface VideoStudioServerHandle {
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly accessKey: string;
  readonly localUrl: string;
  getState(): {
    readonly manifest: VideoProjectManifest;
    readonly timeline: VideoTimelineManifest;
    readonly activeVoiceId: string;
    readonly lockedAt: string | null;
  };
  close(): Promise<void>;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 512 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.byteLength;
    if (total > maxBytes) throw new Error('Request payload too large');
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Start a live interactive Web NLE Studio server (`@holtjs/video/studio`) supporting:
 * - 16:9 60fps Program Monitor with `@{anchor}` progressive-disclosure preview & SMPTE timecode
 * - Click-to-edit per-clause script, expressive prosody tags (`[pause]`, `[sighs]`, `[chuckles]`, `[curious]`, `[thoughtful]`, `[excited]`), and post-clause pause faders (`pauseAfterSec`)
 * - Instant incremental per-shot TTS re-synthesis (`POST /api/shot/:id`) with `F0` acoustic verification
 * - Multi-voice engine switching (`POST /api/voice`) and 3-track (`V1` / `T1` / `A1`) waveform timeline scrubbing
 */
export async function createVideoStudioServer(
  options: VideoStudioServerOptions,
): Promise<VideoStudioServerHandle> {
  if (!options.voices || options.voices.length === 0) {
    throw new Error('createVideoStudioServer: at least one voice option is required.');
  }

  fs.mkdirSync(options.workDir, { recursive: true });
  const manifestDiskPath = path.join(options.workDir, 'studio-manifest.json');
  const lockDiskPath = path.join(options.workDir, 'studio-locked.json');

  const accessKey = options.accessKey ?? randomBytes(16).toString('hex');
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;

  let currentManifest: VideoProjectManifest = options.initialManifest;
  if (fs.existsSync(manifestDiskPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(manifestDiskPath, 'utf8')) as VideoProjectManifest;
      if (saved && Array.isArray(saved.shots) && saved.shots.length > 0) {
        const initMap = new Map(options.initialManifest.shots.map((s) => [s.id, s]));
        currentManifest = {
          ...saved,
          shots: saved.shots.map((s) => {
            const initShot = initMap.get(s.id);
            if (!initShot) return s;
            const mergedTakes: ShotVideoTakeSpec[] = [...(s.videoTakes ?? [])];
            for (const it of initShot.videoTakes ?? []) {
              const existingIdx = mergedTakes.findIndex((t) => t.id === it.id);
              if (existingIdx >= 0) mergedTakes[existingIdx] = it;
              else mergedTakes.push(it);
            }
            return {
              ...s,
              videoPrompt: s.videoPrompt ?? initShot.videoPrompt,
              assetPath: s.assetPath ?? initShot.assetPath,
              videoTakes: mergedTakes.length > 0 ? mergedTakes : initShot.videoTakes,
              activeVideoTakeId: s.activeVideoTakeId ?? initShot.activeVideoTakeId,
            };
          }),
        };
      }
    } catch {
      // Ignore corrupt draft; boot from initialManifest
    }
  }

  const findVoice = (profileId: string): StudioVoiceOption =>
    options.voices.find((v) => v.profile.id === profileId) ?? options.voices[0];

  let activeVoice = findVoice(currentManifest.voiceProfile.id);
  currentManifest = {
    ...currentManifest,
    voiceProfile: activeVoice.profile,
  };

  let lockedAt: string | null = null;
  if (fs.existsSync(lockDiskPath)) {
    try {
      const lk = JSON.parse(fs.readFileSync(lockDiskPath, 'utf8'));
      if (typeof lk?.lockedAt === 'string') lockedAt = lk.lockedAt;
    } catch {}
  }

  // Serialize synthesis mutations so concurrent clicks never race on `timeline.json`
  let mutationChain: Promise<any> = Promise.resolve();
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = mutationChain.then(fn, fn);
    mutationChain = next.catch(() => {});
    return next;
  };

  const rebuildTimeline = async (
    nextManifest: VideoProjectManifest,
    voiceOpt: StudioVoiceOption,
  ): Promise<VideoTimelineManifest> => {
    const res = await runVideoAudioPipeline(nextManifest, {
      workDir: options.workDir,
      tts: voiceOpt.tts,
      aligner: voiceOpt.aligner,
      audioExtension: voiceOpt.audioExtension ?? 'mp3',
      ffmpegPath: options.ffmpegPath,
      ffprobePath: options.ffprobePath,
    });
    fs.writeFileSync(manifestDiskPath, JSON.stringify(nextManifest, null, 2) + '\n');
    return res.timeline;
  };

  let currentTimeline = await rebuildTimeline(currentManifest, activeVoice);

  const buildPublicState = () => ({
    manifest: currentManifest,
    timeline: currentTimeline,
    activeVoiceId: activeVoice.profile.id,
    lockedAt,
    voices: options.voices.map((v) => ({
      id: v.profile.id,
      label: v.profile.label,
      providerVoiceId: v.profile.providerVoiceId,
      supportsExpressiveTags: Boolean(v.tts.supportsExpressiveTags),
      badge:
        v.badge ??
        (v.tts.supportsExpressiveTags ? '支持语气词' : '标准稳态'),
    })),
    videoGenerators: (options.videoGenerators ?? []).map((g) => ({
      id: g.id,
      label: g.label,
      badge: g.badge ?? 'AI 视频',
      defaultDurationSec: g.defaultDurationSec ?? 12,
    })),
  });

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = parsedUrl.pathname;
      const queryKey = parsedUrl.searchParams.get('k');
      const headerKey = req.headers['x-studio-key'];
      const cookies = parseCookies(req.headers.cookie);

      if (queryKey === accessKey) {
        const cleanUrl = new URL(parsedUrl.toString());
        cleanUrl.searchParams.delete('k');
        const setCookie = `holt_studio_k=${encodeURIComponent(accessKey)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`;
        if (pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
          res.writeHead(302, {
            'Set-Cookie': setCookie,
            Location: cleanUrl.pathname + cleanUrl.search,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        res.setHeader('Set-Cookie', setCookie);
      } else if (cookies.holt_studio_k !== accessKey && headerKey !== accessKey) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden — open via the authorized Studio capability URL (?k=...).');
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/') {
        const html = renderStudioHtml(buildPublicState());
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, { ok: true, ...buildPublicState() });
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/audio/')) {
        const rawName = decodeURIComponent(pathname.slice('/audio/'.length));
        const safeBase = path.basename(rawName);
        const audioFile = path.join(options.workDir, 'audio', safeBase);
        if (!fs.existsSync(audioFile) || !fs.statSync(audioFile).isFile()) {
          res.writeHead(404);
          res.end('Audio not found');
          return;
        }
        const stat = fs.statSync(audioFile);
        const mime = safeBase.toLowerCase().endsWith('.wav') ? 'audio/wav' : 'audio/mpeg';
        const range = req.headers.range;
        if (range && range.startsWith('bytes=')) {
          const [sStr, eStr] = range.slice(6).split('-');
          const start = Math.max(0, Number.parseInt(sStr, 10) || 0);
          const end = eStr
            ? Math.min(stat.size - 1, Number.parseInt(eStr, 10))
            : stat.size - 1;
          if (start >= stat.size || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            'Content-Type': mime,
            'Content-Length': end - start + 1,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'public, max-age=31536000, immutable',
          });
          fs.createReadStream(audioFile, { start, end }).pipe(res);
          return;
        }
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-cache',
        });
        fs.createReadStream(audioFile).pipe(res);
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/video/')) {
        const rawName = decodeURIComponent(pathname.slice('/video/'.length));
        const safeBase = path.basename(rawName);
        const videoFile = path.join(options.workDir, 'video', safeBase);
        if (!fs.existsSync(videoFile) || !fs.statSync(videoFile).isFile()) {
          res.writeHead(404);
          res.end('Video not found');
          return;
        }
        const stat = fs.statSync(videoFile);
        const mime = safeBase.toLowerCase().endsWith('.webm') ? 'video/webm' : 'video/mp4';
        const range = req.headers.range;
        if (range && range.startsWith('bytes=')) {
          const [sStr, eStr] = range.slice(6).split('-');
          const start = Math.max(0, Number.parseInt(sStr, 10) || 0);
          const end = eStr
            ? Math.min(stat.size - 1, Number.parseInt(eStr, 10))
            : stat.size - 1;
          if (start >= stat.size || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            'Content-Type': mime,
            'Content-Length': end - start + 1,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'public, max-age=3600',
          });
          fs.createReadStream(videoFile, { start, end }).pipe(res);
          return;
        }
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600',
        });
        fs.createReadStream(videoFile).pipe(res);
        return;
      }

      if (req.method === 'POST' && /^\/api\/shot\/[^/]+\/select-take$/.test(pathname)) {
        const shotId = decodeURIComponent(pathname.split('/')[3] ?? '');
        const body = await readJsonBody(req);
        const takeId = String(body.takeId ?? '').trim();
        if (!takeId) {
          sendJson(res, 400, { ok: false, error: 'Missing takeId' });
          return;
        }
        await runSerialized(async () => {
          const found = currentManifest.shots.some((s) => s.id === shotId);
          if (!found) throw new Error(`Unknown shotId "${shotId}"`);
          currentManifest = {
            ...currentManifest,
            shots: currentManifest.shots.map((s) =>
              s.id === shotId ? { ...s, activeVideoTakeId: takeId } : s,
            ),
          };
          fs.writeFileSync(manifestDiskPath, JSON.stringify(currentManifest, null, 2) + '\n');
          lockedAt = null;
        });
        sendJson(res, 200, { ok: true, ...buildPublicState() });
        return;
      }

      if (req.method === 'POST' && /^\/api\/shot\/[^/]+\/generate-video$/.test(pathname)) {
        const shotId = decodeURIComponent(pathname.split('/')[3] ?? '');
        const body = await readJsonBody(req);
        const genId = String(body.generatorId ?? '');
        const chosenGen = (options.videoGenerators ?? []).find((g) => g.id === genId);
        if (!chosenGen) {
          sendJson(res, 400, { ok: false, error: `Unknown generatorId "${genId}"` });
          return;
        }
        const shotObj = currentManifest.shots.find((s) => s.id === shotId);
        if (!shotObj) {
          sendJson(res, 404, { ok: false, error: `Unknown shotId "${shotId}"` });
          return;
        }
        const prompt = String(body.prompt ?? shotObj.videoPrompt ?? '').trim();
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: 'Video prompt must not be empty.' });
          return;
        }
        const durationSec =
          typeof body.durationSec === 'number'
            ? body.durationSec
            : (chosenGen.defaultDurationSec ?? 12);
        const t0 = Date.now();
        const genRes = await chosenGen.adapter.generate({
          shotId,
          prompt,
          outDir: path.join(options.workDir, 'video'),
          durationSec,
        });
        const newTakeId = chosenGen.id;
        await runSerialized(async () => {
          currentManifest = {
            ...currentManifest,
            shots: currentManifest.shots.map((s) => {
              if (s.id !== shotId) return s;
              const existing = [...(s.videoTakes ?? [])];
              const newTake: ShotVideoTakeSpec = {
                id: newTakeId,
                label: chosenGen.label,
                file: genRes.fileName,
                badge: chosenGen.badge ?? `${durationSec}s`,
              };
              const idx = existing.findIndex((t) => t.id === newTakeId);
              if (idx >= 0) existing[idx] = { ...existing[idx], ...newTake };
              else existing.unshift(newTake);
              return {
                ...s,
                videoPrompt: prompt,
                videoTakes: existing,
                activeVideoTakeId: newTakeId,
              };
            }),
          };
          fs.writeFileSync(manifestDiskPath, JSON.stringify(currentManifest, null, 2) + '\n');
          lockedAt = null;
        });
        sendJson(res, 200, {
          ok: true,
          elapsedMs: Date.now() - t0,
          generatedFile: genRes.fileName,
          cached: genRes.cached,
          ...buildPublicState(),
        });
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/shot/')) {
        const shotId = decodeURIComponent(pathname.slice('/api/shot/'.length));
        const body = await readJsonBody(req);
        const rawClauses = Array.isArray(body.clauses) ? body.clauses : null;
        if (!rawClauses || rawClauses.length === 0) {
          sendJson(res, 400, { ok: false, error: 'Shot clauses must be a non-empty array.' });
          return;
        }

        const sanitizedClauses: ShotClauseInput[] = rawClauses
          .map((item: any) => normalizeShotClause(item))
          .filter((c: { text: string }) => c.text.trim().length > 0)
          .map((c: { text: string; pauseAfterSec?: number }) =>
            c.pauseAfterSec && c.pauseAfterSec >= 0.05
              ? { text: c.text.trim(), pauseAfterSec: +Math.min(5, c.pauseAfterSec).toFixed(2) }
              : c.text.trim(),
          );

        if (sanitizedClauses.length === 0) {
          sendJson(res, 400, { ok: false, error: '至少保留一句非空台词。' });
          return;
        }

        const t0 = Date.now();
        await runSerialized(async () => {
          const found = currentManifest.shots.some((s) => s.id === shotId);
          if (!found) throw new Error(`Unknown shotId "${shotId}"`);
          const nextShots: ShotSpec[] = currentManifest.shots.map((s) => {
            if (s.id !== shotId) return s;
            return {
              ...s,
              leadInSec:
                typeof body.leadInSec === 'number'
                  ? Math.max(0, Math.min(3, body.leadInSec))
                  : s.leadInSec,
              postHoldSec:
                typeof body.postHoldSec === 'number'
                  ? Math.max(0.2, Math.min(5, body.postHoldSec))
                  : s.postHoldSec,
              clauses: sanitizedClauses,
            };
          });
          const candidateManifest: VideoProjectManifest = {
            ...currentManifest,
            shots: nextShots,
          };
          const nextTimeline = await rebuildTimeline(candidateManifest, activeVoice);
          currentManifest = candidateManifest;
          currentTimeline = nextTimeline;
          lockedAt = null;
        });

        sendJson(res, 200, {
          ok: true,
          elapsedMs: Date.now() - t0,
          resynthesizedShotId: shotId,
          ...buildPublicState(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/voice') {
        const body = await readJsonBody(req);
        const voiceId = String(body.voiceId ?? '');
        const chosen = options.voices.find((v) => v.profile.id === voiceId);
        if (!chosen) {
          sendJson(res, 400, { ok: false, error: `Unknown voiceId "${voiceId}"` });
          return;
        }
        const t0 = Date.now();
        await runSerialized(async () => {
          const candidateManifest: VideoProjectManifest = {
            ...currentManifest,
            voiceProfile: chosen.profile,
          };
          const nextTimeline = await rebuildTimeline(candidateManifest, chosen);
          activeVoice = chosen;
          currentManifest = candidateManifest;
          currentTimeline = nextTimeline;
        });
        sendJson(res, 200, {
          ok: true,
          elapsedMs: Date.now() - t0,
          ...buildPublicState(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/reset') {
        const t0 = Date.now();
        await runSerialized(async () => {
          const candidateManifest: VideoProjectManifest = {
            ...options.initialManifest,
            voiceProfile: activeVoice.profile,
          };
          const nextTimeline = await rebuildTimeline(candidateManifest, activeVoice);
          currentManifest = candidateManifest;
          currentTimeline = nextTimeline;
          lockedAt = null;
        });
        sendJson(res, 200, {
          ok: true,
          elapsedMs: Date.now() - t0,
          ...buildPublicState(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/lock') {
        const now = new Date().toISOString();
        lockedAt = now;
        fs.writeFileSync(
          lockDiskPath,
          JSON.stringify(
            {
              lockedAt: now,
              manifest: currentManifest,
              timeline: currentTimeline,
            },
            null,
            2,
          ) + '\n',
        );
        if (options.onLock) {
          await options.onLock(currentManifest, currentTimeline);
        }
        sendJson(res, 200, { ok: true, ...buildPublicState() });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 422, { ok: false, error: msg });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const localUrl = `http://${host}:${actualPort}/?k=${accessKey}`;

  return {
    server,
    host,
    port: actualPort,
    accessKey,
    localUrl,
    getState() {
      return {
        manifest: currentManifest,
        timeline: currentTimeline,
        activeVoiceId: activeVoice.profile.id,
        lockedAt,
      };
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function renderStudioHtml(initialState: unknown): string {
  const bootJson = escapeJsonForScript(initialState);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Holt Video NLE Studio · 非线性配音与分镜剪辑台</title>
<style>
  :root {
    --bg-app: #090c12;
    --bg-panel: #101520;
    --bg-elev: #161d2b;
    --bg-card: #1b2334;
    --bg-hover: #222d42;
    --border: #253047;
    --border-bright: #364768;
    --text: #e6edf7;
    --text-dim: #94a3b8;
    --text-muted: #64748b;
    --cyan: #38bdf8;
    --cyan-soft: rgba(56, 189, 248, 0.15);
    --amber: #f59e0b;
    --amber-soft: rgba(245, 158, 11, 0.16);
    --emerald: #34d399;
    --emerald-soft: rgba(52, 211, 153, 0.14);
    --purple: #818cf8;
    --purple-soft: rgba(129, 140, 248, 0.22);
    --crimson: #f43f5e;
    --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
    --font-mono: "JetBrains Mono", "SFMono-Regular", Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%;
    background: var(--bg-app);
    color: var(--text);
    font-family: var(--font-sans);
    font-size: 13px;
    overflow: hidden;
    user-select: none;
  }
  button, input, textarea, select { font-family: inherit; color: inherit; }
  textarea, input[type="text"] { user-select: text; }

  .nle-shell {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: 48px minmax(0, 1fr) 264px;
    height: 100vh;
    width: 100vw;
    overflow: hidden;
  }

  /* Top Header */
  .nle-topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 0 12px;
    background: var(--bg-panel);
    border-bottom: 1px solid var(--border);
    min-width: 0;
  }
  .brand-cluster {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 180px;
    min-width: 0;
  }
  .brand-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 9px;
    border-radius: 6px;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.35);
    color: var(--cyan);
    font-weight: 700;
    font-size: 11.5px;
    letter-spacing: 0.03em;
    white-space: nowrap;
  }
  .proj-title {
    font-weight: 600;
    font-size: 13.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .voice-cluster {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: nowrap;
    min-width: 0;
    overflow-x: auto;
  }
  .voice-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 8px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--text-dim);
    font-size: 11.5px;
    cursor: pointer;
    transition: border-color 0.15s, background 0.15s, color 0.15s;
    white-space: nowrap;
  }
  .voice-btn:hover { background: var(--bg-hover); color: var(--text); }
  .voice-btn.active {
    background: var(--cyan-soft);
    border-color: var(--cyan);
    color: #fff;
    font-weight: 600;
  }
  .voice-tag {
    font-size: 10px;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(52, 211, 153, 0.18);
    color: var(--emerald);
  }
  .gate-cluster {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .gate-pill {
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-family: var(--font-mono);
    background: var(--emerald-soft);
    border: 1px solid rgba(52, 211, 153, 0.3);
    color: var(--emerald);
    white-space: nowrap;
  }
  .lock-btn {
    padding: 6px 13px;
    border-radius: 7px;
    border: 1px solid rgba(52, 211, 153, 0.45);
    background: linear-gradient(180deg, #10b981, #059669);
    color: #04130d;
    font-weight: 700;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .lock-btn.locked {
    background: var(--emerald-soft);
    color: var(--emerald);
  }

  /* Upper Workspace: Left Program Monitor + Right Script/Prosody Inspector */
  .nle-upper {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 456px;
    min-height: 0;
    border-bottom: 1px solid var(--border);
  }

  .monitor-pane {
    display: flex;
    flex-direction: column;
    background: #06080d;
    min-height: 0;
    border-right: 1px solid var(--border);
  }
  .take-switch-bar {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 14px;
    background: #0b101b;
    border-bottom: 1px solid var(--border);
    min-height: 36px;
    flex-wrap: wrap;
  }
  .take-switch-bar.visible { display: flex; }
  .take-pills {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .take-lbl {
    font-size: 11px;
    font-weight: 600;
    color: var(--text-dim);
    margin-right: 2px;
  }
  .take-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--text-dim);
    font-size: 11.5px;
    cursor: pointer;
    white-space: nowrap;
  }
  .take-btn:hover { background: var(--bg-hover); color: var(--text); }
  .take-btn.active {
    background: var(--purple-soft);
    border-color: var(--purple);
    color: #fff;
    font-weight: 600;
  }
  .take-badge {
    font-size: 10px;
    font-family: var(--font-mono);
    padding: 0 4px;
    border-radius: 3px;
    background: rgba(129, 140, 248, 0.2);
    color: #c7d2fe;
  }
  .speed-mode-btn {
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--cyan);
    font-size: 11px;
    font-family: var(--font-mono);
    cursor: pointer;
    white-space: nowrap;
  }
  .speed-mode-btn.raw-speed {
    border-color: var(--amber);
    color: #fcd34d;
    background: var(--amber-soft);
  }
  .monitor-stage-wrap {
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px 18px 8px;
    position: relative;
  }
  #programCanvas {
    max-width: 100%;
    max-height: 100%;
    aspect-ratio: 16 / 9;
    border-radius: 8px;
    border: 1px solid #1e293b;
    background: #090d16;
    display: block;
  }
  .monitor-transport {
    height: 44px;
    padding: 0 14px;
    background: var(--bg-panel);
    border-top: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .smpte-readout {
    font-family: var(--font-mono);
    font-size: 13px;
    font-weight: 600;
    color: var(--cyan);
    letter-spacing: 0.04em;
    min-width: 195px;
  }
  .smpte-readout span { color: var(--text-muted); font-weight: 400; }
  .transport-btns {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .t-btn {
    padding: 5px 10px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--text);
    font-size: 12px;
    cursor: pointer;
  }
  .t-btn:hover { background: var(--bg-hover); border-color: var(--border-bright); }
  .t-btn.play-primary {
    padding: 5px 16px;
    background: var(--cyan);
    border-color: var(--cyan);
    color: #04111d;
    font-weight: 700;
  }
  .t-btn.active-toggle {
    border-color: var(--amber);
    color: var(--amber);
    background: var(--amber-soft);
  }

  /* Right Inspector */
  .inspector-pane {
    display: flex;
    flex-direction: column;
    background: var(--bg-panel);
    min-height: 0;
  }
  .insp-header {
    padding: 10px 12px 8px;
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .shot-tabs {
    display: flex;
    gap: 5px;
    overflow-x: auto;
  }
  .shot-tab {
    padding: 4px 9px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--text-dim);
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .shot-tab.active {
    background: var(--cyan-soft);
    border-color: var(--cyan);
    color: #fff;
  }
  .shot-meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11.5px;
    color: var(--text-dim);
  }
  .shot-meta-badges {
    display: flex;
    gap: 6px;
    font-family: var(--font-mono);
    font-size: 11px;
  }
  .mini-badge {
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--bg-card);
    border: 1px solid var(--border);
  }

  /* Expressive Tag Palette */
  .prosody-bar {
    padding: 8px 12px;
    background: #0d121c;
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .prosody-hint {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--text-dim);
  }
  .prosody-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .tag-chip {
    padding: 3px 8px;
    border-radius: 5px;
    border: 1px solid rgba(245, 158, 11, 0.35);
    background: rgba(245, 158, 11, 0.1);
    color: #fcd34d;
    font-size: 11.5px;
    cursor: pointer;
  }
  .tag-chip:hover {
    background: rgba(245, 158, 11, 0.22);
    border-color: var(--amber);
  }

  /* Clause List */
  .clause-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .clause-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    transition: border-color 0.12s;
  }
  .clause-card.focused {
    border-color: var(--cyan);
    background: #1d273b;
  }
  .clause-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--text-dim);
  }
  .clause-time {
    font-family: var(--font-mono);
    color: var(--cyan);
    cursor: pointer;
  }
  .clause-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .unit-pill {
    font-family: var(--font-mono);
    font-size: 10.5px;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(52, 211, 153, 0.14);
    color: var(--emerald);
  }
  .unit-pill.warn {
    background: var(--amber-soft);
    color: var(--amber);
  }
  .icon-link {
    background: transparent;
    border: none;
    color: var(--text-muted);
    cursor: pointer;
    font-size: 11px;
  }
  .icon-link:hover { color: var(--text); }
  .clause-input {
    width: 100%;
    min-height: 44px;
    resize: vertical;
    background: #0e131d;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 8px;
    color: #fff;
    font-size: 12.5px;
    line-height: 1.45;
  }
  .clause-input:focus {
    outline: none;
    border-color: var(--cyan);
  }
  .pause-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11px;
    color: var(--text-dim);
  }
  .pause-slider {
    flex: 1;
    accent-color: var(--amber);
    cursor: pointer;
  }
  .pause-presets {
    display: flex;
    gap: 3px;
  }
  .p-chip {
    padding: 1px 5px;
    font-size: 10.5px;
    font-family: var(--font-mono);
    border-radius: 4px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--text-dim);
    cursor: pointer;
  }
  .p-chip.active {
    border-color: var(--amber);
    background: var(--amber-soft);
    color: #fcd34d;
  }

  /* Inspector Footer */
  .insp-footer {
    padding: 9px 12px;
    border-top: 1px solid var(--border);
    background: #0d121c;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .resynth-btn {
    flex: 1;
    padding: 8px 12px;
    border-radius: 7px;
    border: 1px solid var(--cyan);
    background: linear-gradient(180deg, #38bdf8, #0284c7);
    color: #03111c;
    font-weight: 700;
    font-size: 12.5px;
    cursor: pointer;
  }
  .resynth-btn:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .resynth-btn.dirty {
    background: linear-gradient(180deg, #fbbf24, #d97706);
    border-color: #fbbf24;
    color: #1c1002;
  }
  .secondary-btn {
    padding: 8px 10px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--text-dim);
    font-size: 12px;
    cursor: pointer;
  }
  .secondary-btn:hover { color: var(--text); background: var(--bg-hover); }

  /* Bottom Multi-Track Timeline */
  .timeline-pane {
    display: flex;
    flex-direction: column;
    background: #0a0d14;
    min-height: 0;
  }
  .tl-toolbar {
    height: 34px;
    padding: 0 12px;
    background: var(--bg-panel);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 11.5px;
    color: var(--text-dim);
  }
  .tl-zoom-group {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .tl-body {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 108px minmax(0, 1fr);
  }
  .tl-headers {
    background: #0d121b;
    border-right: 1px solid var(--border);
    display: grid;
    grid-template-rows: 26px 56px 58px 72px;
  }
  .tl-hdr {
    display: flex;
    align-items: center;
    padding: 0 10px;
    border-bottom: 1px solid var(--border);
    font-size: 11px;
    font-weight: 600;
    color: var(--text-dim);
    gap: 6px;
  }
  .tl-scroll {
    overflow-x: auto;
    overflow-y: hidden;
    position: relative;
    background: #080b11;
  }
  .tl-stage {
    position: relative;
    height: 212px;
  }
  .tl-ruler {
    height: 26px;
    border-bottom: 1px solid var(--border);
    background: #0d111a;
    position: relative;
    cursor: ew-resize;
  }
  .tl-tick {
    position: absolute;
    top: 0;
    bottom: 0;
    border-left: 1px solid #222c40;
    padding-left: 4px;
    padding-top: 4px;
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-muted);
    pointer-events: none;
  }
  .tl-track {
    position: relative;
    border-bottom: 1px solid #182030;
  }
  .tl-track.v1 { height: 56px; background: rgba(30, 41, 59, 0.22); }
  .tl-track.t1 { height: 58px; background: rgba(15, 23, 42, 0.35); }
  .tl-track.a1 { height: 72px; background: rgba(6, 78, 59, 0.08); }

  .v1-clip {
    position: absolute;
    top: 6px;
    height: 44px;
    border-radius: 6px;
    background: linear-gradient(180deg, #1e293b, #151e2e);
    border: 1px solid #334155;
    padding: 4px 8px;
    overflow: hidden;
    cursor: pointer;
  }
  .v1-clip.selected {
    border-color: var(--cyan);
    background: linear-gradient(180deg, #16304a, #112236);
  }
  .v1-clip-title {
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .anchor-diamond {
    position: absolute;
    bottom: 5px;
    transform: translateX(-50%);
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(245, 158, 11, 0.2);
    border: 1px solid var(--amber);
    color: #fde68a;
    font-family: var(--font-mono);
    font-size: 9.5px;
    cursor: pointer;
    white-space: nowrap;
  }

  .t1-clip {
    position: absolute;
    top: 8px;
    height: 42px;
    border-radius: 6px;
    background: var(--purple-soft);
    border: 1px solid rgba(129, 140, 248, 0.48);
    padding: 4px 7px;
    font-size: 11px;
    line-height: 1.3;
    color: #e0e7ff;
    overflow: hidden;
    cursor: pointer;
  }
  .t1-clip.focused {
    border-color: #fff;
    background: rgba(99, 102, 241, 0.42);
  }
  .t1-pause {
    position: absolute;
    top: 12px;
    height: 34px;
    border-radius: 5px;
    background: repeating-linear-gradient(-45deg, rgba(245, 158, 11, 0.22), rgba(245, 158, 11, 0.22) 5px, rgba(245, 158, 11, 0.08) 5px, rgba(245, 158, 11, 0.08) 10px);
    border: 1px dashed var(--amber);
    color: #fcd34d;
    font-family: var(--font-mono);
    font-size: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    white-space: nowrap;
    overflow: hidden;
  }

  .a1-clip {
    position: absolute;
    top: 6px;
    height: 60px;
    border-radius: 6px;
    background: rgba(16, 185, 129, 0.09);
    border: 1px solid rgba(52, 211, 153, 0.32);
    overflow: hidden;
  }
  .a1-clip canvas {
    width: 100%;
    height: 100%;
    display: block;
  }

  .playhead-line {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--crimson);
    pointer-events: none;
    z-index: 30;
  }
  .playhead-cap {
    position: absolute;
    top: 0;
    left: -6px;
    width: 14px;
    height: 14px;
    background: var(--crimson);
    clip-path: polygon(0 0, 100% 0, 100% 60%, 50% 100%, 0 60%);
  }

  .toast-banner {
    position: fixed;
    bottom: 276px;
    left: 50%;
    transform: translateX(-50%);
    padding: 8px 16px;
    border-radius: 8px;
    background: #131c2e;
    border: 1px solid var(--cyan);
    color: #fff;
    font-size: 12.5px;
    z-index: 100;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s;
  }
  .toast-banner.show { opacity: 1; }
  .toast-banner.err { border-color: var(--crimson); color: #fecdd3; }

  @media (max-width: 960px) {
    html, body { overflow: auto; height: auto; }
    .nle-shell {
      display: flex;
      flex-direction: column;
      height: auto;
      min-height: 100vh;
    }
    .nle-topbar {
      height: auto;
      padding: 10px 12px;
      flex-wrap: wrap;
    }
    .voice-cluster { overflow-x: auto; max-width: 100%; padding-bottom: 2px; }
    .nle-upper {
      display: flex;
      flex-direction: column;
    }
    .monitor-pane { border-right: none; border-bottom: 1px solid var(--border); }
    .monitor-stage-wrap { padding: 8px; }
    .monitor-transport { flex-wrap: wrap; height: auto; padding: 8px 10px; }
    .inspector-pane { max-height: none; }
    .clause-list { max-height: 360px; }
    .timeline-pane { height: 264px; }
  }
</style>
</head>
<body>
<div class="nle-shell">
  <header class="nle-topbar">
    <div class="brand-cluster">
      <span class="brand-pill">🎬 HOLT NLE STUDIO</span>
      <span class="proj-title" id="projTitle"></span>
    </div>
    <div class="voice-cluster" id="voiceBar"></div>
    <div class="gate-cluster">
      <span class="gate-pill" id="f0Badge">F0 -- Hz ✓</span>
      <span class="gate-pill" id="quoteBadge">引号闭合 ✓</span>
      <button class="lock-btn" id="lockBtn">🔒 锁定定稿</button>
    </div>
  </header>

  <section class="nle-upper">
    <div class="monitor-pane">
      <div class="take-switch-bar" id="takeSwitchBar">
        <div class="take-pills" id="takePills"></div>
        <button class="speed-mode-btn" id="speedModeBtn" title="切换口播锚点变速对齐与 1.0x 原片直看">🔗 口播锚点对齐</button>
      </div>
      <div class="monitor-stage-wrap">
        <canvas id="programCanvas" width="1280" height="720"></canvas>
      </div>
      <div class="monitor-transport">
        <div class="smpte-readout" id="smpteReadout">00:00:00:00 <span>/ 00:00:00:00</span></div>
        <div class="transport-btns">
          <button class="t-btn" id="prevShotBtn" title="上一镜">⏮</button>
          <button class="t-btn" id="stepBackBtn" title="后退 1 秒">-1s</button>
          <button class="t-btn play-primary" id="playBtn">▶ 播放 (Space)</button>
          <button class="t-btn" id="stepFwdBtn" title="前进 1 秒">+1s</button>
          <button class="t-btn" id="nextShotBtn" title="下一镜">⏭</button>
          <button class="t-btn" id="loopShotBtn" title="单镜循环审听">🔁 单镜循环</button>
        </div>
        <div style="font-size:11.5px;color:var(--text-muted);" id="activeAnchorHud">锚点就绪</div>
      </div>
    </div>

    <aside class="inspector-pane">
      <div class="insp-header">
        <div class="shot-tabs" id="shotTabs"></div>
        <div class="shot-meta-row">
          <span id="shotTitleLabel" style="font-weight:600;color:var(--text);"></span>
          <div class="shot-meta-badges" id="shotMetaBadges"></div>
        </div>
      </div>

      <div class="prosody-bar">
        <div class="prosody-hint">
          <span>点选台词框后一键插入语气/气口标签（字幕自动隐藏标签）：</span>
          <span id="expressiveSupportHint"></span>
        </div>
        <div class="prosody-chips" id="prosodyChips">
          <button class="tag-chip" data-tag="[pause]">⏸ [pause] 气口</button>
          <button class="tag-chip" data-tag="[sighs]">😮‍💨 [sighs] 轻叹</button>
          <button class="tag-chip" data-tag="[chuckles]">😏 [chuckles] 轻笑</button>
          <button class="tag-chip" data-tag="[curious]">🧐 [curious] 好奇</button>
          <button class="tag-chip" data-tag="[thoughtful]">🤔 [thoughtful] 沉思</button>
          <button class="tag-chip" data-tag="[excited]">🔥 [excited] 振奋</button>
        </div>
      </div>

      <div class="clause-list" id="clauseList"></div>

      <div class="insp-footer">
        <button class="secondary-btn" id="addClauseBtn" title="在本镜末尾新增一句">+ 分句</button>
        <button class="resynth-btn" id="resynthBtn">⚡ 当场重录本镜</button>
      </div>
    </aside>
  </section>

  <section class="timeline-pane">
    <div class="tl-toolbar">
      <div>
        <strong style="color:var(--text);">多轨非线性时间轴</strong>
        <span style="margin-left:10px;">点任意字幕块直接改词 · 拖拽红针逐帧对齐画面锚点与波形气口</span>
      </div>
      <div class="tl-zoom-group">
        <span>缩放</span>
        <input type="range" id="zoomSlider" min="24" max="150" value="56" />
        <span id="zoomLabel" style="font-family:var(--font-mono);width:46px;">56 px/s</span>
      </div>
    </div>
    <div class="tl-body">
      <div class="tl-headers">
        <div class="tl-hdr">⏱ 时间码</div>
        <div class="tl-hdr">🎬 V1 画面/锚点</div>
        <div class="tl-hdr">💬 T1 字幕/气口</div>
        <div class="tl-hdr">🎙 A1 配音波形</div>
      </div>
      <div class="tl-scroll" id="tlScroll">
        <div class="tl-stage" id="tlStage">
          <div class="tl-ruler" id="tlRuler"></div>
          <div class="tl-track v1" id="trackV1"></div>
          <div class="tl-track t1" id="trackT1"></div>
          <div class="tl-track a1" id="trackA1"></div>
          <div class="playhead-line" id="playheadLine"><div class="playhead-cap"></div></div>
        </div>
      </div>
    </div>
  </section>
</div>

<div class="toast-banner" id="toastBanner"></div>
<audio id="voAudio" preload="auto"></audio>
<video id="brollVideo" muted playsinline preload="auto" style="display:none;"></video>

<script>
(() => {
  let state = ${bootJson};
  let selectedShotIdx = 0;
  let focusedClauseIdx = 0;
  let lastFocusedTextarea = null;
  let pxPerSec = 56;
  let playheadSec = 0;
  let isPlaying = false;
  let loopSingleShot = false;
  let isDirty = false;
  let isScrubbing = false;
  let activeAudioShotId = null;
  let activeVideoSrc = '';
  let rawVideoSpeedMode = false;
  let lastRafTs = performance.now();

  // Editable draft copy of clauses per shotId
  const drafts = new Map();

  const audioEl = document.getElementById('voAudio');
  const videoEl = document.getElementById('brollVideo');
  const canvas = document.getElementById('programCanvas');
  const ctx = canvas.getContext('2d');

  function getActiveVideoTake(mShot) {
    if (!mShot) return null;
    const takes = Array.isArray(mShot.videoTakes) ? mShot.videoTakes : [];
    if (takes.length > 0) {
      if (mShot.activeVideoTakeId) {
        const hit = takes.find((tk) => tk.id === mShot.activeVideoTakeId);
        if (hit) return hit;
      }
      return takes[0];
    }
    if (mShot.assetPath) {
      const parts = String(mShot.assetPath).split('/');
      return { id: 'asset', label: 'AI 视频镜头', file: parts[parts.length - 1] };
    }
    return null;
  }

  function mapShotToVideoSec(localShotSec, shotDurSec, videoDurSec, anchorsAbs, shotStartSec, timeAnchors) {
    const safeShot = Math.max(0.1, shotDurSec || 1);
    const safeVid = Math.max(0.1, videoDurSec || 10);
    const t = Math.max(0, Math.min(safeShot, localShotSec));
    if (rawVideoSpeedMode) {
      return { videoTimeSec: t % safeVid, playbackRate: 1.0 };
    }
    const knots = [{ s: 0, v: 0 }];
    if (Array.isArray(timeAnchors)) {
      for (const ta of timeAnchors) {
        const p = Math.max(0, Math.min(1, Number(ta.videoProgress || 0)));
        let sVal;
        if (ta.anchor === 'start') sVal = 0;
        else if (ta.anchor === 'end') sVal = safeShot;
        else if (anchorsAbs && typeof anchorsAbs[ta.anchor] === 'number') {
          sVal = anchorsAbs[ta.anchor] - shotStartSec;
        }
        if (typeof sVal === 'number' && sVal > 0.05 && sVal < safeShot - 0.05) {
          knots.push({ s: sVal, v: p * safeVid });
        }
      }
    }
    knots.push({ s: safeShot, v: safeVid });
    knots.sort((a, b) => a.s - b.s);
    const clean = [knots[0]];
    for (let i = 1; i < knots.length; i++) {
      const prev = clean[clean.length - 1];
      if (knots[i].s > prev.s + 0.04 && knots[i].v >= prev.v) clean.push(knots[i]);
    }
    if (clean[clean.length - 1].s < safeShot) clean.push({ s: safeShot, v: safeVid });
    for (let i = 0; i < clean.length - 1; i++) {
      const a = clean[i], b = clean[i + 1];
      if (t <= b.s || i === clean.length - 2) {
        const ds = Math.max(0.04, b.s - a.s);
        const dv = Math.max(0, b.v - a.v);
        const u = Math.max(0, Math.min(1, (t - a.s) / ds));
        const vSec = Math.max(0, Math.min(safeVid - 0.02, a.v + u * dv));
        const rate = Math.max(0.25, Math.min(2.5, dv / ds || 1));
        return { videoTimeSec: vSec, playbackRate: rate };
      }
    }
    return { videoTimeSec: (t / safeShot) * safeVid, playbackRate: Math.max(0.25, Math.min(2.5, safeVid / safeShot)) };
  }

  function syncVideoToPlayhead(forceSeek = false) {
    const shot = getShotAtTime(playheadSec);
    if (!shot) return;
    const mShot = state.manifest.shots[shot.index];
    const take = getActiveVideoTake(mShot);
    if (!take || !take.file) {
      if (!videoEl.paused) videoEl.pause();
      return;
    }
    const wantSrc = '/video/' + encodeURIComponent(take.file);
    const localSec = Math.max(0, playheadSec - shot.shotStartSec);
    if (activeVideoSrc !== wantSrc) {
      activeVideoSrc = wantSrc;
      videoEl.src = wantSrc;
      videoEl.load();
    }
    const vidDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0.2 ? videoEl.duration : 12;
    const mapped = mapShotToVideoSec(
      localSec,
      shot.shotDurSec,
      vidDur,
      shot.anchors,
      shot.shotStartSec,
      take.timeAnchors,
    );
    if (Math.abs((videoEl.playbackRate || 1) - mapped.playbackRate) > 0.04) {
      try { videoEl.playbackRate = mapped.playbackRate; } catch {}
    }
    const driftLimit = isPlaying ? 0.28 : 0.04;
    if (
      !videoEl.seeking &&
      videoEl.readyState >= 1 &&
      (forceSeek || Math.abs(videoEl.currentTime - mapped.videoTimeSec) > driftLimit)
    ) {
      try { videoEl.currentTime = mapped.videoTimeSec; } catch {}
    }
    if (isPlaying && !isScrubbing) {
      if (videoEl.paused && videoEl.readyState >= 2) {
        videoEl.play().catch(() => {});
      }
    } else if (!videoEl.paused) {
      videoEl.pause();
    }
  }

  function syncDraftsFromManifest(forceShotId) {
    for (const s of state.manifest.shots) {
      if (!forceShotId || s.id === forceShotId || !drafts.has(s.id)) {
        drafts.set(
          s.id,
          s.clauses.map((c) =>
            typeof c === 'string'
              ? { text: c, pauseAfterSec: 0 }
              : { text: c.text, pauseAfterSec: Number(c.pauseAfterSec || 0) },
          ),
        );
      }
    }
    isDirty = false;
    updateResynthButton();
  }

  function showToast(msg, isErr = false) {
    const el = document.getElementById('toastBanner');
    el.textContent = msg;
    el.className = 'toast-banner show' + (isErr ? ' err' : '');
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.className = 'toast-banner'; }, isErr ? 5200 : 3200);
  }

  function formatSmpte(sec, fps = 60) {
    const clamped = Math.max(0, sec);
    const totalFrames = Math.floor(clamped * fps + 1e-4);
    const ff = totalFrames % fps;
    const totalSec = Math.floor(totalFrames / fps);
    const ss = totalSec % 60;
    const mm = Math.floor(totalSec / 60) % 60;
    const hh = Math.floor(totalSec / 3600);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(hh) + ':' + pad(mm) + ':' + pad(ss) + ':' + pad(ff);
  }

  function measureUnits(str) {
    const clean = str
      .replace(/<([^|>]+)\\|[^>]*>/g, '$1')
      .replace(/<\\|[^>]*>/g, '')
      .replace(/@\\{\\/?[a-zA-Z0-9_-]+!?\\}/g, '')
      .replace(/\\[[a-zA-Z\\s]+\\]/g, '')
      .trim();
    let u = 0;
    for (const ch of clean) {
      u += ch.charCodeAt(0) > 255 ? 1 : 0.55;
    }
    return +u.toFixed(1);
  }

  function getShotAtTime(t) {
    const shots = state.timeline.shots;
    for (let i = 0; i < shots.length; i++) {
      if (t >= shots[i].shotStartSec && t < shots[i].shotEndSec) return shots[i];
    }
    return shots[shots.length - 1] || null;
  }

  function audioUrlForShot(shot) {
    const parts = String(shot.audioPath).split('/');
    const file = parts[parts.length - 1];
    return '/audio/' + encodeURIComponent(file) + '?v=' + encodeURIComponent(shot.contentHash);
  }

  function syncAudioToPlayhead(forceSeek = false) {
    const shot = getShotAtTime(playheadSec);
    if (!shot) return;
    const inVoWindow =
      playheadSec >= shot.voStartSec &&
      playheadSec < shot.voStartSec + shot.voDurSec - 0.02;

    if (!inVoWindow) {
      if (!audioEl.paused) audioEl.pause();
      return;
    }

    const targetLocal = Math.max(0, playheadSec - shot.voStartSec);
    const wantSrc = audioUrlForShot(shot);
    if (activeAudioShotId !== shot.id + ':' + shot.contentHash) {
      activeAudioShotId = shot.id + ':' + shot.contentHash;
      audioEl.src = wantSrc;
      audioEl.currentTime = targetLocal;
    } else if (forceSeek || Math.abs(audioEl.currentTime - targetLocal) > 0.18) {
      try { audioEl.currentTime = targetLocal; } catch {}
    }

    if (isPlaying && audioEl.paused) {
      audioEl.play().catch(() => {});
    } else if (!isPlaying && !audioEl.paused) {
      audioEl.pause();
    }
  }

  function setPlayhead(sec, opts = {}) {
    const total = state.timeline.totalDurationSec || 1;
    playheadSec = Math.max(0, Math.min(total, sec));
    const curShot = getShotAtTime(playheadSec);
    if (curShot && opts.autoSelectShot && curShot.index !== selectedShotIdx) {
      selectedShotIdx = curShot.index;
      renderInspector();
      highlightSelectedTimelineClips();
    }
    if (opts.seekAudio !== false) {
      syncAudioToPlayhead(true);
    }
    syncVideoToPlayhead(true);
    updatePlayheadDom();
  }

  function updatePlayheadDom() {
    const x = playheadSec * pxPerSec;
    const line = document.getElementById('playheadLine');
    line.style.transform = 'translateX(' + x.toFixed(1) + 'px)';
    const fps = state.timeline.fps || 60;
    document.getElementById('smpteReadout').innerHTML =
      formatSmpte(playheadSec, fps) + ' <span>/ ' + formatSmpte(state.timeline.totalDurationSec, fps) + '</span>';

    if (isPlaying || playheadSec > 0) {
      const sc = document.getElementById('tlScroll');
      const viewLeft = sc.scrollLeft;
      const viewRight = viewLeft + sc.clientWidth;
      if (x > viewRight - 80 || x < viewLeft) {
        sc.scrollLeft = Math.max(0, x - 120);
      }
    }
  }

  function renderTopBar() {
    document.getElementById('projTitle').textContent =
      state.manifest.title + ' · ' + state.manifest.version;

    const vb = document.getElementById('voiceBar');
    vb.innerHTML = '';
    for (const v of state.voices) {
      const btn = document.createElement('button');
      btn.className = 'voice-btn' + (v.id === state.activeVoiceId ? ' active' : '');
      btn.innerHTML =
        '<span>🎙 ' + v.label + '</span>' +
        '<span class="voice-tag">' + v.badge + '</span>';
      btn.onclick = () => switchVoice(v.id);
      vb.appendChild(btn);
    }

    const shots = state.timeline.shots;
    const avgF0 = shots.length
      ? (shots.reduce((acc, s) => acc + (s.pitchStats?.medianHz || 0), 0) / shots.length).toFixed(1)
      : '--';
    document.getElementById('f0Badge').textContent = 'F0 ' + avgF0 + ' Hz ✓';
    const uq = state.timeline.gates?.unclosedQuotes || 0;
    const maxU = state.timeline.gates?.maxSubtitleUnits || 0;
    document.getElementById('quoteBadge').textContent =
      uq === 0
        ? '单排<=' + maxU.toFixed(1) + '字 · 引号✓'
        : '未闭合引号 ' + uq;

    const lockBtn = document.getElementById('lockBtn');
    if (state.lockedAt) {
      lockBtn.className = 'lock-btn locked';
      lockBtn.textContent = '✓ 已锁定定稿';
    } else {
      lockBtn.className = 'lock-btn';
      lockBtn.textContent = '🔒 锁定定稿';
    }

    const activeVoiceObj = state.voices.find((v) => v.id === state.activeVoiceId);
    const hint = document.getElementById('expressiveSupportHint');
    if (activeVoiceObj?.supportsExpressiveTags) {
      hint.style.color = 'var(--emerald)';
      hint.textContent = '✓ 当前声线原生支持全部语气词';
    } else {
      hint.style.color = 'var(--amber)';
      hint.textContent = '[pause] 自动切真静音 · 切换表现力声线可听轻叹/轻笑';
    }
  }

  function updateResynthButton() {
    const btn = document.getElementById('resynthBtn');
    const shot = state.manifest.shots[selectedShotIdx];
    if (!shot) return;
    btn.className = 'resynth-btn' + (isDirty ? ' dirty' : '');
    btn.textContent = isDirty
      ? '⚡ 当场重录 ' + shot.id + '（已改词/停顿）'
      : '⚡ 当场重录 ' + shot.id;
  }

  async function selectVideoTake(shotId, takeId) {
    const mShot = state.manifest.shots.find((s) => s.id === shotId);
    if (mShot) mShot.activeVideoTakeId = takeId;
    renderTakeSwitchBar();
    syncVideoToPlayhead(true);
    try {
      const res = await fetch('/api/shot/' + encodeURIComponent(shotId) + '/select-take', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ takeId }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        state = data;
        renderTopBar();
        renderTakeSwitchBar();
        syncVideoToPlayhead(true);
      }
    } catch {}
  }

  function renderTakeSwitchBar() {
    const bar = document.getElementById('takeSwitchBar');
    const pills = document.getElementById('takePills');
    const speedBtn = document.getElementById('speedModeBtn');
    const mShot = state.manifest.shots[selectedShotIdx];
    const takes = Array.isArray(mShot?.videoTakes) ? mShot.videoTakes : [];
    if (!mShot || takes.length === 0) {
      bar.classList.remove('visible');
      return;
    }
    bar.classList.add('visible');
    pills.innerHTML = '<span class="take-lbl">🎬 本镜画面源 A/B 对比:</span>';
    const activeTake = getActiveVideoTake(mShot);
    for (const tk of takes) {
      const b = document.createElement('button');
      b.className = 'take-btn' + (activeTake && activeTake.id === tk.id ? ' active' : '');
      b.innerHTML =
        '<span>' + (tk.file ? '🎞 ' : '📐 ') + tk.label + '</span>' +
        (tk.badge ? '<span class="take-badge">' + tk.badge + '</span>' : '');
      b.onclick = () => selectVideoTake(mShot.id, tk.id);
      pills.appendChild(b);
    }
    speedBtn.style.display = activeTake && activeTake.file ? 'inline-block' : 'none';
    speedBtn.className = 'speed-mode-btn' + (rawVideoSpeedMode ? ' raw-speed' : '');
    speedBtn.textContent = rawVideoSpeedMode ? '🎞 1.0x 原片直看' : '🔗 口播锚点对齐';
  }

  function renderInspector() {
    renderTakeSwitchBar();
    const tabs = document.getElementById('shotTabs');
    tabs.innerHTML = '';
    state.manifest.shots.forEach((s, idx) => {
      const b = document.createElement('button');
      b.className = 'shot-tab' + (idx === selectedShotIdx ? ' active' : '');
      b.textContent = s.id.replace('shot-', 'S');
      b.onclick = () => {
        selectedShotIdx = idx;
        focusedClauseIdx = 0;
        const ts = state.timeline.shots[idx];
        if (ts) setPlayhead(ts.shotStartSec, { autoSelectShot: false });
        renderInspector();
        highlightSelectedTimelineClips();
      };
      tabs.appendChild(b);
    });

    const mShot = state.manifest.shots[selectedShotIdx];
    const tShot = state.timeline.shots[selectedShotIdx];
    if (!mShot || !tShot) return;

    document.getElementById('shotTitleLabel').textContent =
      (mShot.title || mShot.id) + ' (' + mShot.visualMode + ')';
    document.getElementById('shotMetaBadges').innerHTML =
      '<span class="mini-badge">' + tShot.shotDurSec.toFixed(2) + 's</span>' +
      '<span class="mini-badge">F0 ' + (tShot.pitchStats?.medianHz || 0).toFixed(1) + 'Hz</span>';

    const list = document.getElementById('clauseList');
    list.innerHTML = '';
    const shotDraft = drafts.get(mShot.id) || [];

    shotDraft.forEach((cl, cIdx) => {
      const card = document.createElement('div');
      card.className = 'clause-card' + (cIdx === focusedClauseIdx ? ' focused' : '');
      const tClause = tShot.clauses?.[cIdx];
      const timeStr = tClause
        ? tClause.startSec.toFixed(2) + 's → ' + tClause.endSec.toFixed(2) + 's'
        : '新分句';
      const units = measureUnits(cl.text);

      const subCnt = tClause?.subCueCount || Math.max(1, Math.ceil(units / 14));
      const maxSubU = tClause?.maxSubCueUnits ?? Math.min(18, units);
      const pillLabel =
        subCnt > 1
          ? subCnt + '屏 · 最长' + maxSubU.toFixed(1) + '字'
          : maxSubU.toFixed(1) + '字';

      const top = document.createElement('div');
      top.className = 'clause-top';
      top.innerHTML =
        '<span class="clause-time" title="点击跳转到该句起点">#' + (cIdx + 1) + ' · ' + timeStr + '</span>' +
        '<div class="clause-actions">' +
          '<span class="unit-pill' + (maxSubU > 19.5 ? ' warn' : '') + '">' + pillLabel + '</span>' +
          (shotDraft.length > 1 ? '<button class="icon-link del-btn" title="删除此分句">✕</button>' : '') +
        '</div>';

      top.querySelector('.clause-time').onclick = () => {
        focusedClauseIdx = cIdx;
        if (tClause) setPlayhead(tClause.startSec, { autoSelectShot: false });
        renderInspector();
        highlightSelectedTimelineClips();
      };
      const delBtn = top.querySelector('.del-btn');
      if (delBtn) {
        delBtn.onclick = () => {
          shotDraft.splice(cIdx, 1);
          focusedClauseIdx = Math.max(0, cIdx - 1);
          isDirty = true;
          renderInspector();
        };
      }

      const ta = document.createElement('textarea');
      ta.className = 'clause-input';
      ta.rows = 2;
      ta.value = cl.text;
      ta.onfocus = () => {
        focusedClauseIdx = cIdx;
        lastFocusedTextarea = ta;
        document.querySelectorAll('.clause-card').forEach((el, i) => {
          el.classList.toggle('focused', i === cIdx);
        });
        highlightSelectedTimelineClips();
      };
      ta.oninput = () => {
        cl.text = ta.value;
        isDirty = true;
        const u = measureUnits(cl.text);
        const estScreens = Math.max(1, Math.ceil(u / 14));
        const pill = top.querySelector('.unit-pill');
        pill.textContent = estScreens > 1 ? '自动拆 ' + estScreens + ' 屏短字幕' : u + '字';
        pill.className = 'unit-pill';
        updateResynthButton();
      };

      const pauseRow = document.createElement('div');
      pauseRow.className = 'pause-row';
      const pVal = Number(cl.pauseAfterSec || 0);
      pauseRow.innerHTML =
        '<span class="p-lbl">⏸ 句后留白: <strong style="color:var(--amber);">+' + pVal.toFixed(2) + 's</strong></span>' +
        '<input type="range" class="pause-slider" min="0" max="1.5" step="0.05" value="' + pVal + '" />' +
        '<div class="pause-presets">' +
          '<button class="p-chip' + (pVal === 0 ? ' active' : '') + '" data-p="0">0s</button>' +
          '<button class="p-chip' + (Math.abs(pVal - 0.55) < 0.03 ? ' active' : '') + '" data-p="0.55">+0.55s</button>' +
          '<button class="p-chip' + (Math.abs(pVal - 0.85) < 0.03 ? ' active' : '') + '" data-p="0.85">+0.85s</button>' +
        '</div>';

      const slider = pauseRow.querySelector('.pause-slider');
      const lbl = pauseRow.querySelector('.p-lbl strong');
      const syncPauseVal = (nextP) => {
        cl.pauseAfterSec = nextP;
        slider.value = String(nextP);
        lbl.textContent = '+' + nextP.toFixed(2) + 's';
        pauseRow.querySelectorAll('.p-chip').forEach((ch) => {
          ch.classList.toggle('active', Math.abs(Number(ch.dataset.p) - nextP) < 0.03);
        });
        isDirty = true;
        updateResynthButton();
      };
      slider.oninput = () => syncPauseVal(Number(slider.value));
      pauseRow.querySelectorAll('.p-chip').forEach((ch) => {
        ch.onclick = () => syncPauseVal(Number(ch.dataset.p));
      });

      card.appendChild(top);
      card.appendChild(ta);
      card.appendChild(pauseRow);
      list.appendChild(card);
      if (cIdx === focusedClauseIdx) lastFocusedTextarea = ta;
    });

    updateResynthButton();
  }

  function highlightSelectedTimelineClips() {
    document.querySelectorAll('.v1-clip').forEach((el) => {
      el.classList.toggle('selected', Number(el.dataset.shotIdx) === selectedShotIdx);
    });
    document.querySelectorAll('.t1-clip').forEach((el) => {
      el.classList.toggle(
        'focused',
        Number(el.dataset.shotIdx) === selectedShotIdx &&
          Number(el.dataset.clauseIdx) === focusedClauseIdx,
      );
    });
  }

  function renderTimeline() {
    const totalSec = Math.max(5, state.timeline.totalDurationSec + 2);
    const totalW = Math.ceil(totalSec * pxPerSec);
    const stage = document.getElementById('tlStage');
    stage.style.width = totalW + 'px';

    // Ruler
    const ruler = document.getElementById('tlRuler');
    ruler.innerHTML = '';
    const stepSec = pxPerSec >= 90 ? 1 : pxPerSec >= 45 ? 2 : 5;
    for (let s = 0; s <= totalSec; s += stepSec) {
      const tick = document.createElement('div');
      tick.className = 'tl-tick';
      tick.style.left = (s * pxPerSec).toFixed(1) + 'px';
      tick.textContent = s + 's';
      ruler.appendChild(tick);
    }

    // V1, T1, A1
    const v1 = document.getElementById('trackV1');
    const t1 = document.getElementById('trackT1');
    const a1 = document.getElementById('trackA1');
    v1.innerHTML = '';
    t1.innerHTML = '';
    a1.innerHTML = '';

    state.timeline.shots.forEach((shot, sIdx) => {
      const vClip = document.createElement('div');
      vClip.className = 'v1-clip' + (sIdx === selectedShotIdx ? ' selected' : '');
      vClip.dataset.shotIdx = String(sIdx);
      vClip.style.left = (shot.shotStartSec * pxPerSec).toFixed(1) + 'px';
      vClip.style.width = Math.max(12, shot.shotDurSec * pxPerSec - 2).toFixed(1) + 'px';
      vClip.innerHTML = '<div class="v1-clip-title">' + (shot.title || shot.id) + '</div>';
      vClip.onclick = () => {
        selectedShotIdx = sIdx;
        focusedClauseIdx = 0;
        setPlayhead(shot.shotStartSec, { autoSelectShot: false });
        renderInspector();
        highlightSelectedTimelineClips();
      };

      for (const [aid, aSec] of Object.entries(shot.anchors || {})) {
        const d = document.createElement('div');
        d.className = 'anchor-diamond';
        d.style.left = ((aSec - shot.shotStartSec) * pxPerSec).toFixed(1) + 'px';
        d.textContent = '◆ ' + aid;
        d.title = '@{' + aid + '} @ ' + aSec.toFixed(2) + 's';
        d.onclick = (ev) => {
          ev.stopPropagation();
          selectedShotIdx = sIdx;
          setPlayhead(aSec, { autoSelectShot: false });
          renderInspector();
          highlightSelectedTimelineClips();
        };
        vClip.appendChild(d);
      }
      v1.appendChild(vClip);

      // T1 auto-segmented <=19u single-row subtitle cues + inter-clause pause chips
      const shotCues = (state.timeline.subtitleCues || []).filter(
        (cue) => cue.segmentIndex === sIdx,
      );
      shotCues.forEach((cue) => {
        const cIdx = typeof cue.clauseIndex === 'number' ? cue.clauseIndex : 0;
        const tc = document.createElement('div');
        tc.className =
          't1-clip' +
          (sIdx === selectedShotIdx && cIdx === focusedClauseIdx ? ' focused' : '');
        tc.dataset.shotIdx = String(sIdx);
        tc.dataset.clauseIdx = String(cIdx);
        const w = Math.max(14, (cue.endSec - cue.startSec) * pxPerSec - 2);
        tc.style.left = (cue.startSec * pxPerSec).toFixed(1) + 'px';
        tc.style.width = w.toFixed(1) + 'px';
        tc.textContent = cue.text;
        tc.title =
          cue.text +
          ' · ' +
          cue.units.toFixed(1) +
          '字 (' +
          cue.startSec.toFixed(2) +
          's - ' +
          cue.endSec.toFixed(2) +
          's)';
        tc.onclick = () => {
          selectedShotIdx = sIdx;
          focusedClauseIdx = cIdx;
          setPlayhead(cue.startSec, { autoSelectShot: false });
          renderInspector();
          highlightSelectedTimelineClips();
          const inputs = document.querySelectorAll('.clause-input');
          if (inputs[cIdx]) inputs[cIdx].focus();
        };
        t1.appendChild(tc);
      });

      (shot.clauses || []).forEach((cl) => {
        if (cl.pauseAfterSec >= 0.05) {
          const pc = document.createElement('div');
          pc.className = 't1-pause';
          pc.style.left = (cl.endSec * pxPerSec).toFixed(1) + 'px';
          pc.style.width = Math.max(24, cl.pauseAfterSec * pxPerSec - 2).toFixed(1) + 'px';
          pc.textContent = '⏸ +' + cl.pauseAfterSec.toFixed(2) + 's';
          pc.title = '句后呼吸停顿 +' + cl.pauseAfterSec.toFixed(2) + 's';
          t1.appendChild(pc);
        }
      });

      // A1 waveform clip
      const ac = document.createElement('div');
      ac.className = 'a1-clip';
      ac.style.left = (shot.voStartSec * pxPerSec).toFixed(1) + 'px';
      const aw = Math.max(20, Math.round(shot.voDurSec * pxPerSec));
      ac.style.width = aw + 'px';
      const wc = document.createElement('canvas');
      wc.width = aw * 2;
      wc.height = 120;
      const wctx = wc.getContext('2d');
      const peaks = shot.waveformPeaks || [];
      if (wctx && peaks.length > 0) {
        const mid = 60;
        wctx.fillStyle = '#34d399';
        const barCount = Math.max(12, Math.min(peaks.length, Math.floor(aw / 3)));
        const step = (aw * 2) / barCount;
        for (let b = 0; b < barCount; b++) {
          const pIdx = Math.min(peaks.length - 1, Math.floor((b * peaks.length) / barCount));
          const amp = peaks[pIdx] || 0.02;
          const bh = Math.max(3, amp * 50);
          wctx.fillRect(b * step + 1, mid - bh, Math.max(2, step - 2), bh * 2);
        }
      }
      ac.appendChild(wc);
      a1.appendChild(ac);
    });

    updatePlayheadDom();
  }

  // 16:9 60fps Program Monitor Renderer (3B1B × Vox Progressive Disclosure)
  function drawProgramMonitor(t) {
    const W = 1280, H = 720;
    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, W, H);

    // Subtle cinema vignette grid
    ctx.strokeStyle = 'rgba(51, 65, 85, 0.22)';
    ctx.lineWidth = 1;
    for (let x = 80; x < W; x += 80) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    }
    for (let y = 80; y < H; y += 80) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }

    const shot = getShotAtTime(t);
    if (!shot) return;
    const mShot = state.manifest.shots[shot.index] || {};
    const anchors = shot.anchors || {};
    const revealAlpha = (anchorName) => {
      if (!anchorName || anchorName === 'start') return 1;
      const aSec = anchors[anchorName];
      if (typeof aSec !== 'number') return 0;
      if (t < aSec) return 0; // Strict 3B1B alpha = 0 before spoken!
      return Math.min(1, (t - aSec) / 0.28);
    };

    // Active anchor HUD indicator
    let latestAnchor = 'start';
    for (const [aid, aSec] of Object.entries(anchors)) {
      if (t >= aSec) latestAnchor = '@{' + aid + '} (' + aSec.toFixed(2) + 's)';
    }
    document.getElementById('activeAnchorHud').textContent =
      shot.id + ' · 当前触发锚点: ' + latestAnchor;

    ctx.save();
    const activeTake = getActiveVideoTake(mShot);
    const hasReadyVideo = Boolean(
      activeTake &&
      activeTake.file &&
      videoEl.readyState >= 2 &&
      videoEl.videoWidth > 0,
    );
    if (hasReadyVideo) {
      ctx.drawImage(videoEl, 0, 0, W, H);
      const btmGrad = ctx.createLinearGradient(0, H - 140, 0, H);
      btmGrad.addColorStop(0, 'rgba(4, 7, 13, 0)');
      btmGrad.addColorStop(1, 'rgba(4, 7, 13, 0.76)');
      ctx.fillStyle = btmGrad;
      ctx.fillRect(0, H - 140, W, 140);

      if (shot.id === 'shot-03') {
        const pStart = anchors.pull ?? (shot.shotEndSec - 2.0);
        const pullProg = t < pStart ? 0 : Math.min(1, (t - pStart) / 1.1);
        if (pullProg > 0.25) {
          ctx.globalAlpha = Math.min(1, (pullProg - 0.25) / 0.4);
          ctx.fillStyle = 'rgba(6, 78, 59, 0.86)';
          ctx.beginPath(); ctx.roundRect(W - 352, 24, 324, 42, 8); ctx.fill();
          ctx.strokeStyle = '#34d399';
          ctx.lineWidth = 1.8;
          ctx.stroke();
          ctx.fillStyle = '#6ee7b7';
          ctx.font = '700 17px ' + getComputedStyle(document.body).fontFamily;
          ctx.textAlign = 'center';
          ctx.fillText('✓ 零阻碍缩回一点 · 三维球面', W - 190, 51);
        }
      } else if (shot.id === 'shot-04') {
        const cAlpha = revealAlpha('collar');
        if (cAlpha > 0.1) {
          ctx.globalAlpha = cAlpha;
          ctx.fillStyle = 'rgba(76, 5, 25, 0.86)';
          ctx.beginPath(); ctx.roundRect(W - 352, 24, 324, 42, 8); ctx.fill();
          ctx.strokeStyle = '#f43f5e';
          ctx.lineWidth = 1.8;
          ctx.stroke();
          ctx.fillStyle = '#fda4af';
          ctx.font = '700 17px ' + getComputedStyle(document.body).fontFamily;
          ctx.textAlign = 'center';
          ctx.fillText('✕ 卡死在实心环壁 · 拓扑不同', W - 190, 51);
        }
      }
    } else if (shot.visualMode === 'document-highlight' || shot.id === 'shot-01') {
      // Vox-style arXiv paper zoom + amber highlighter sweeps gated by @{author}, @{pages}, @{lean}
      const pushZoom = 1 + 0.035 * Math.min(1, Math.max(0, (t - shot.shotStartSec) / shot.shotDurSec));
      ctx.translate(W / 2, H / 2 - 20);
      ctx.scale(pushZoom, pushZoom);
      ctx.translate(-390, -225);

      ctx.fillStyle = '#f8fafc';
      ctx.beginPath();
      ctx.roundRect(0, 0, 780, 450, 10);
      ctx.fill();

      ctx.fillStyle = '#475569';
      ctx.font = '600 15px ' + getComputedStyle(document.body).fontFamily;
      ctx.fillText('arXiv Preprint · Mathematics — Geometric Topology (math.GT)', 48, 48);
      ctx.strokeStyle = '#cbd5e1';
      ctx.beginPath(); ctx.moveTo(48, 64); ctx.lineTo(732, 64); ctx.stroke();

      ctx.fillStyle = '#0f172a';
      ctx.font = '800 29px ' + getComputedStyle(document.body).fontFamily;
      ctx.fillText('Disproving the Smooth 4D Poincaré Conjecture', 48, 122);

      // Author highlight gated by @{author}
      const aAuthor = revealAlpha('author');
      if (aAuthor > 0) {
        ctx.fillStyle = 'rgba(251, 191, 36, 0.55)';
        ctx.fillRect(44, 152, 210 * aAuthor, 36);
      }
      ctx.fillStyle = '#1e293b';
      ctx.font = '700 22px ' + getComputedStyle(document.body).fontFamily;
      ctx.fillText('Author: OpenAI', 50, 178);

      // Abstract skeleton lines
      ctx.fillStyle = '#cbd5e1';
      for (let r = 0; r < 4; r++) {
        ctx.fillRect(48, 216 + r * 22, r === 3 ? 460 : 660, 10);
      }

      // @{pages} stamp
      const aPages = revealAlpha('pages');
      if (aPages > 0) {
        ctx.globalAlpha = aPages;
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(48, 338, 250, 56);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.5;
        ctx.strokeRect(48, 338, 250, 56);
        ctx.fillStyle = '#38bdf8';
        ctx.font = '700 22px monospace';
        ctx.fillText('465 PAGES PDF', 72, 374);
      }

      // @{lean} stamp
      const aLean = revealAlpha('lean');
      if (aLean > 0) {
        ctx.globalAlpha = aLean;
        ctx.fillStyle = '#064e3b';
        ctx.fillRect(322, 338, 390, 56);
        ctx.strokeStyle = '#34d399';
        ctx.lineWidth = 2.5;
        ctx.strokeRect(322, 338, 390, 56);
        ctx.fillStyle = '#6ee7b7';
        ctx.font = '700 21px monospace';
        ctx.fillText('✓ 417,371 LINES · LEAN 4', 346, 374);
      }
    } else if (shot.id === 'shot-03') {
      // 3D Shaded Sphere: peg (start) -> walk (0..100%) -> pull (cinch to point)
      const cx = W / 2, cy = H / 2 - 22, R = 195;
      const grad = ctx.createRadialGradient(cx - 65, cy - 70, 24, cx, cy, R);
      grad.addColorStop(0, '#3b82f6');
      grad.addColorStop(0.65, '#1d4ed8');
      grad.addColorStop(1, '#0f172a');
      ctx.fillStyle = grad;
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();

      ctx.strokeStyle = 'rgba(147, 197, 253, 0.28)';
      ctx.lineWidth = 1.5;
      for (const lat of [-0.55, 0, 0.55]) {
        const ry = R * Math.cos(Math.asin(lat));
        ctx.beginPath();
        ctx.ellipse(cx, cy + lat * R, ry, ry * 0.26, 0, 0, Math.PI * 2);
        ctx.stroke();
      }

      // North pole peg
      const pegY = cy - R + 16;
      ctx.fillStyle = '#fbbf24';
      ctx.beginPath(); ctx.arc(cx, pegY, 9, 0, Math.PI * 2); ctx.fill();

      const wStart = anchors.walk ?? (shot.shotStartSec + 1.5);
      const pStart = anchors.pull ?? (shot.shotEndSec - 2.0);
      const walkProg = t < wStart ? 0 : Math.min(1, (t - wStart) / Math.max(0.8, pStart - wStart - 0.3));
      const pullProg = t < pStart ? 0 : Math.min(1, (t - pStart) / 1.1);

      if (walkProg > 0) {
        const cinch = 1 - pullProg;
        const latAngle = -Math.PI / 2 + walkProg * Math.PI * 0.85 * cinch;
        const loopR = Math.max(4, Math.cos(latAngle) * R * cinch);
        const loopY = pegY + (cy + Math.sin(latAngle) * R - pegY) * cinch;
        ctx.strokeStyle = '#fde047';
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.ellipse(cx, loopY, loopR, Math.max(3, loopR * 0.3), 0, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (pullProg > 0.2) {
        ctx.globalAlpha = Math.min(1, (pullProg - 0.2) / 0.4);
        ctx.fillStyle = '#34d399';
        ctx.font = '700 24px ' + getComputedStyle(document.body).fontFamily;
        ctx.textAlign = 'center';
        ctx.fillText('✓ 零阻碍缩回一点 → 标准三维球面', cx, cy + R + 52);
      }
    } else if (shot.id === 'shot-04') {
      // Solid 3D Shaded Donut (Torus) + Choked Collar at @{collar}
      const cx = W / 2, cy = H / 2 - 22;
      const outerRx = 270, outerRy = 148, holeRx = 92, holeRy = 46;
      const grad = ctx.createRadialGradient(cx - 70, cy - 55, 30, cx, cy, outerRx);
      grad.addColorStop(0, '#f472b6');
      grad.addColorStop(0.58, '#be185d');
      grad.addColorStop(1, '#3b0764');

      ctx.save();
      ctx.beginPath();
      ctx.ellipse(cx, cy, outerRx, outerRy, 0, 0, Math.PI * 2);
      ctx.ellipse(cx, cy, holeRx, holeRy, 0, 0, Math.PI * 2, true);
      ctx.fillStyle = grad;
      ctx.fill('evenodd');
      ctx.strokeStyle = 'rgba(251, 207, 232, 0.35)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();

      // Golden lasso threading through central hole around torus collar
      const cAlpha = revealAlpha('collar');
      const tighten = 1 - 0.32 * cAlpha;
      const collarX = cx + 150 * tighten;
      ctx.strokeStyle = cAlpha > 0 ? '#f43f5e' : '#fde047';
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.ellipse(collarX, cy + 8, 52 * tighten, 92 * tighten, 0.18, 0, Math.PI * 2);
      ctx.stroke();

      if (cAlpha > 0) {
        ctx.globalAlpha = cAlpha;
        ctx.fillStyle = '#fda4af';
        ctx.font = '700 24px ' + getComputedStyle(document.body).fontFamily;
        ctx.textAlign = 'center';
        ctx.fillText('✕ 卡死在实心环壁 · 拓扑结构截然不同', cx, cy + outerRy + 56);
      }
    } else {
      // Shot 08 / Generic 3B1B Comparison Stage (dimAt dims left panel when right panel reveals!)
      const sliceA = revealAlpha('slice');
      const ledgerA = revealAlpha('ledger');
      const leftAlpha = sliceA > 0 ? Math.max(0.32, 1 - 0.68 * sliceA) : 1;

      // Left Panel: Continuous Smooth Field
      ctx.save();
      ctx.globalAlpha = leftAlpha;
      ctx.fillStyle = '#131c2e';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.roundRect(120, 130, 460, 380, 14); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#bae6fd';
      ctx.font = '700 22px ' + getComputedStyle(document.body).fontFamily;
      ctx.fillText('连续光滑力场 · 无限可微', 156, 178);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 3;
      for (let k = 0; k < 5; k++) {
        ctx.beginPath();
        for (let x = 0; x <= 380; x += 8) {
          const y = 320 + Math.sin(x * 0.02 + t * 2 + k * 0.7) * (36 - k * 4);
          if (x === 0) ctx.moveTo(160 + x, y); else ctx.lineTo(160 + x, y);
        }
        ctx.stroke();
      }
      ctx.restore();

      // Right Panel: Discrete CT Slices & Algebraic Ledger (alpha = 0 until @{slice}!)
      if (sliceA > 0) {
        ctx.save();
        ctx.globalAlpha = sliceA;
        ctx.fillStyle = '#17253b';
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.roundRect(660, 130, 500, 380, 14); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#fde68a';
        ctx.font = '700 22px ' + getComputedStyle(document.body).fontFamily;
        ctx.fillText('离散 CT 切片 · 扭结拓扑账本', 696, 178);
        for (let s = 0; s < 4; s++) {
          const sx = 710 + s * 108;
          ctx.strokeStyle = 'rgba(251, 191, 36, 0.65)';
          ctx.strokeRect(sx, 215, 84, 170);
          ctx.beginPath();
          ctx.arc(sx + 42, 300, 24, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (ledgerA > 0) {
          ctx.globalAlpha = ledgerA;
          ctx.fillStyle = '#34d399';
          ctx.font = '700 20px monospace';
          ctx.fillText('✓ 有限离散符号 · AI 逐步精确代数验算', 696, 456);
        }
        ctx.restore();
      }
    }
    ctx.restore();

    // Top-left Studio Monitor Safe-Zone Pill
    const takeTag = activeTake && activeTake.file ? ' · ' + activeTake.label : '';
    const pillText = (isPlaying ? 'PLAY · ' : 'PREVIEW · ') + shot.id.toUpperCase() + takeTag + ' · 60FPS';
    ctx.font = '600 15px monospace';
    const pillW = Math.max(300, Math.ceil(ctx.measureText(pillText).width + 54));
    ctx.fillStyle = 'rgba(9, 13, 22, 0.78)';
    ctx.beginPath(); ctx.roundRect(28, 24, pillW, 38, 8); ctx.fill();
    ctx.fillStyle = isPlaying ? '#f43f5e' : '#38bdf8';
    ctx.beginPath(); ctx.arc(48, 43, 6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#e2e8f0';
    ctx.textAlign = 'left';
    ctx.fillText(pillText, 64, 48);

    // Single-Row Cinema Subtitle with 86% broadcast safe-zone brackets & auto-fit clamp
    const safeMarginX = 90; // 86% safe width = 1100px out of 1280px
    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.22)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(safeMarginX, H - 76); ctx.lineTo(safeMarginX, H - 38);
    ctx.moveTo(W - safeMarginX, H - 76); ctx.lineTo(W - safeMarginX, H - 38);
    ctx.stroke();

    const cue = state.timeline.subtitleCues.find((c) => t >= c.startSec && t <= c.endSec);
    if (cue) {
      const fam = getComputedStyle(document.body).fontFamily;
      let fontPx = 32;
      ctx.font = '700 ' + fontPx + 'px ' + fam;
      const maxSafeWidth = W - safeMarginX * 2;
      const measured = ctx.measureText(cue.text).width;
      if (measured > maxSafeWidth && measured > 0) {
        fontPx = Math.max(20, Math.floor((fontPx * maxSafeWidth) / measured));
        ctx.font = '700 ' + fontPx + 'px ' + fam;
      }
      ctx.textAlign = 'center';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 7;
      ctx.strokeStyle = 'rgba(4, 7, 13, 0.92)';
      ctx.strokeText(cue.text, W / 2, H - 50);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(cue.text, W / 2, H - 50);
    }
    ctx.restore();
  }

  function tick(now) {
    const dt = Math.min(0.1, Math.max(0, (now - lastRafTs) / 1000));
    lastRafTs = now;

    if (isPlaying && !isScrubbing) {
      const shot = getShotAtTime(playheadSec);
      if (
        shot &&
        !audioEl.paused &&
        activeAudioShotId === shot.id + ':' + shot.contentHash &&
        playheadSec >= shot.voStartSec &&
        playheadSec < shot.voStartSec + shot.voDurSec - 0.04
      ) {
        playheadSec = shot.voStartSec + audioEl.currentTime;
      } else {
        playheadSec += dt;
        syncAudioToPlayhead(false);
      }

      if (loopSingleShot) {
        const selShot = state.timeline.shots[selectedShotIdx];
        if (selShot && playheadSec >= selShot.shotEndSec) {
          setPlayhead(selShot.shotStartSec, { autoSelectShot: false });
        }
      } else if (playheadSec >= state.timeline.totalDurationSec) {
        playheadSec = state.timeline.totalDurationSec;
        setPlaying(false);
      }

      const cur = getShotAtTime(playheadSec);
      if (cur && cur.index !== selectedShotIdx && !isDirty) {
        selectedShotIdx = cur.index;
        renderInspector();
        highlightSelectedTimelineClips();
      }
      updatePlayheadDom();
    }

    syncVideoToPlayhead(false);
    drawProgramMonitor(playheadSec);
    requestAnimationFrame(tick);
  }

  function setPlaying(next) {
    isPlaying = next;
    const btn = document.getElementById('playBtn');
    btn.textContent = isPlaying ? '⏸ 暂停 (Space)' : '▶ 播放 (Space)';
    if (!isPlaying) {
      audioEl.pause();
      videoEl.pause();
    } else {
      if (playheadSec >= state.timeline.totalDurationSec - 0.05) {
        playheadSec = 0;
      }
      syncAudioToPlayhead(true);
      syncVideoToPlayhead(true);
    }
  }

  async function resynthesizeCurrentShot() {
    const shot = state.manifest.shots[selectedShotIdx];
    if (!shot) return;
    const clauses = drafts.get(shot.id) || [];
    const btn = document.getElementById('resynthBtn');
    btn.disabled = true;
    setPlaying(false);
    const t0 = performance.now();
    const timer = setInterval(() => {
      const sec = ((performance.now() - t0) / 1000).toFixed(1);
      btn.textContent = '⚡ 正在重录并校验 F0... ' + sec + 's';
    }, 100);

    try {
      const res = await fetch('/api/shot/' + encodeURIComponent(shot.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clauses }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || ('HTTP ' + res.status));
      }
      state = data;
      activeAudioShotId = null;
      syncDraftsFromManifest(shot.id);
      renderTopBar();
      renderInspector();
      renderTimeline();
      const updatedShot = state.timeline.shots[selectedShotIdx];
      if (updatedShot) {
        setPlayhead(updatedShot.voStartSec, { autoSelectShot: false });
        setPlaying(true);
      }
      showToast(
        '✓ ' + shot.id + ' 重录完成（' + (data.elapsedMs / 1000).toFixed(1) + 's，F0 ' +
        (updatedShot?.pitchStats?.medianHz || 0).toFixed(1) + ' Hz），正在试听新录音',
      );
    } catch (err) {
      showToast('重录拦截：' + (err.message || String(err)), true);
    } finally {
      clearInterval(timer);
      btn.disabled = false;
      updateResynthButton();
    }
  }

  async function switchVoice(voiceId) {
    if (voiceId === state.activeVoiceId) return;
    setPlaying(false);
    showToast('正在切换声线并校验全片时间轴...');
    try {
      const res = await fetch('/api/voice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voiceId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Voice switch failed');
      state = data;
      activeAudioShotId = null;
      syncDraftsFromManifest();
      renderTopBar();
      renderInspector();
      renderTimeline();
      const curShot = state.timeline.shots[selectedShotIdx];
      if (curShot) {
        setPlayhead(curShot.voStartSec, { autoSelectShot: false });
        setPlaying(true);
      }
      showToast('✓ 已切换声线（' + (data.elapsedMs / 1000).toFixed(1) + 's），正在播放对比');
    } catch (err) {
      showToast('声线切换失败：' + (err.message || String(err)), true);
    }
  }

  // Wire controls
  document.getElementById('playBtn').onclick = () => setPlaying(!isPlaying);
  document.getElementById('prevShotBtn').onclick = () => {
    selectedShotIdx = Math.max(0, selectedShotIdx - 1);
    const s = state.timeline.shots[selectedShotIdx];
    if (s) setPlayhead(s.shotStartSec, { autoSelectShot: false });
    renderInspector();
    highlightSelectedTimelineClips();
  };
  document.getElementById('nextShotBtn').onclick = () => {
    selectedShotIdx = Math.min(state.timeline.shots.length - 1, selectedShotIdx + 1);
    const s = state.timeline.shots[selectedShotIdx];
    if (s) setPlayhead(s.shotStartSec, { autoSelectShot: false });
    renderInspector();
    highlightSelectedTimelineClips();
  };
  document.getElementById('stepBackBtn').onclick = () => setPlayhead(playheadSec - 1, { autoSelectShot: true });
  document.getElementById('stepFwdBtn').onclick = () => setPlayhead(playheadSec + 1, { autoSelectShot: true });
  document.getElementById('loopShotBtn').onclick = (ev) => {
    loopSingleShot = !loopSingleShot;
    ev.currentTarget.classList.toggle('active-toggle', loopSingleShot);
  };
  document.getElementById('speedModeBtn').onclick = () => {
    rawVideoSpeedMode = !rawVideoSpeedMode;
    renderTakeSwitchBar();
    syncVideoToPlayhead(true);
    showToast(rawVideoSpeedMode ? '已切至 1.0x 原片直看模式' : '已切至口播锚点对齐模式');
  };
  document.getElementById('resynthBtn').onclick = resynthesizeCurrentShot;
  document.getElementById('addClauseBtn').onclick = () => {
    const shot = state.manifest.shots[selectedShotIdx];
    if (!shot) return;
    const arr = drafts.get(shot.id) || [];
    arr.push({ text: '新台词分句', pauseAfterSec: 0 });
    focusedClauseIdx = arr.length - 1;
    isDirty = true;
    renderInspector();
  };
  document.getElementById('lockBtn').onclick = async () => {
    try {
      const res = await fetch('/api/lock', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Lock failed');
      state = data;
      renderTopBar();
      showToast('✓ 已锁定当前配音与时间轴定稿，可直接进入 60fps 终混渲染！');
    } catch (err) {
      showToast('锁定失败：' + (err.message || String(err)), true);
    }
  };

  // Expressive tag insertion at cursor
  document.querySelectorAll('#prosodyChips .tag-chip').forEach((chip) => {
    chip.onclick = () => {
      const tag = chip.dataset.tag;
      const shot = state.manifest.shots[selectedShotIdx];
      if (!shot) return;
      const arr = drafts.get(shot.id) || [];
      const target = arr[focusedClauseIdx];
      if (!target) return;
      const inputs = document.querySelectorAll('.clause-input');
      const ta = inputs[focusedClauseIdx] || lastFocusedTextarea;
      if (ta) {
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? ta.value.length;
        const before = ta.value.slice(0, start);
        const after = ta.value.slice(end);
        const spacer = before.length > 0 && !before.endsWith(' ') ? ' ' : '';
        ta.value = before + spacer + tag + ' ' + after;
        target.text = ta.value;
        isDirty = true;
        updateResynthButton();
        ta.focus();
        const nextPos = (before + spacer + tag + ' ').length;
        ta.setSelectionRange(nextPos, nextPos);
      }
    };
  });

  // Timeline zoom & scrubbing
  const zoomSlider = document.getElementById('zoomSlider');
  zoomSlider.oninput = () => {
    pxPerSec = Number(zoomSlider.value);
    document.getElementById('zoomLabel').textContent = pxPerSec + ' px/s';
    renderTimeline();
  };

  const tlStage = document.getElementById('tlStage');
  const tlRuler = document.getElementById('tlRuler');
  const scrubFromEvent = (ev) => {
    const rect = tlStage.getBoundingClientRect();
    const x = Math.max(0, ev.clientX - rect.left);
    setPlayhead(x / pxPerSec, { autoSelectShot: !isDirty });
  };
  tlRuler.addEventListener('pointerdown', (ev) => {
    isScrubbing = true;
    tlRuler.setPointerCapture(ev.pointerId);
    scrubFromEvent(ev);
  });
  tlRuler.addEventListener('pointermove', (ev) => {
    if (isScrubbing) scrubFromEvent(ev);
  });
  tlRuler.addEventListener('pointerup', () => {
    isScrubbing = false;
    syncAudioToPlayhead(true);
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (ev) => {
    const tag = (ev.target && ev.target.tagName) || '';
    const inEditor = tag === 'TEXTAREA' || tag === 'INPUT';
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      resynthesizeCurrentShot();
      return;
    }
    if (inEditor) return;
    if (ev.code === 'Space') {
      ev.preventDefault();
      setPlaying(!isPlaying);
    } else if (ev.code === 'ArrowLeft') {
      ev.preventDefault();
      setPlayhead(playheadSec - 0.5, { autoSelectShot: true });
    } else if (ev.code === 'ArrowRight') {
      ev.preventDefault();
      setPlayhead(playheadSec + 0.5, { autoSelectShot: true });
    }
  });

  // Boot
  syncDraftsFromManifest();
  renderTopBar();
  renderInspector();
  renderTimeline();
  requestAnimationFrame(tick);
})();
</script>
</body>
</html>`;
}
