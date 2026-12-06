import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { decodeWavMonoPcm, type EvidenceWord } from '@holtjs/stage/subtitles';
import type { VoiceProfileSpec } from './manifest.ts';

export interface TtsSynthesizeRequest {
  readonly shotId: string;
  readonly speechText: string;
  readonly profile: VoiceProfileSpec;
  readonly outputPath: string;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
}

export interface TtsSynthesizeResult {
  readonly audioPath: string;
  readonly durationSec: number;
  readonly format: 'wav' | 'mp3';
  readonly nativeWords?: readonly EvidenceWord[];
}

export interface TtsProviderAdapter {
  readonly id: string;
  /** Whether the underlying TTS model natively interprets bracketed expressive tags (`[pause]`, `[sighs]`, `[curious]`). */
  readonly supportsExpressiveTags?: boolean;
  synthesize(request: TtsSynthesizeRequest): Promise<TtsSynthesizeResult>;
}

const BRACKET_EXPRESSIVE_RE =
  /\s*\[(pause|long pause|sighs?|chuckles?|laughs?|giggles?|curious|thoughtful|excited|whispers?|gasps?|happy|sad|serious|surprised|calm|hesitates?|clears throat)\]\s*/gi;

/** Strip bracketed expressive tags when sending text to non-expressive TTS engines so tags are never read literally. */
export function stripExpressiveTags(speechText: string): string {
  return speechText.replace(BRACKET_EXPRESSIVE_RE, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** Decode an audio file (`.wav` or `.mp3`) into `bins` normalized `[0..1]` RMS/peak envelope bars for NLE waveform tracks. */
export function extractAudioWaveformPeaks(
  audioPath: string,
  bins = 160,
  ffmpegPath = 'ffmpeg',
): number[] {
  const safeBins = Math.max(8, Math.min(2048, Math.round(bins)));
  let pcm: Float32Array;
  const raw = fs.readFileSync(audioPath);
  if (detectAudioFormat(raw) === 'wav') {
    pcm = decodeWavMonoPcm(raw).pcm;
  } else {
    const s16 = execFileSync(
      ffmpegPath,
      ['-v', 'error', '-t', '90', '-i', audioPath, '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'],
      { maxBuffer: 32 * 1024 * 1024 },
    );
    const n = Math.floor(s16.byteLength / 2);
    pcm = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      pcm[i] = s16.readInt16LE(i * 2) / 32768;
    }
  }
  if (pcm.length === 0) return new Array(safeBins).fill(0);
  const out = new Array<number>(safeBins);
  let maxVal = 0.001;
  for (let b = 0; b < safeBins; b++) {
    const i0 = Math.floor((b * pcm.length) / safeBins);
    const i1 = Math.max(i0 + 1, Math.floor(((b + 1) * pcm.length) / safeBins));
    let sumSq = 0;
    let peak = 0;
    for (let i = i0; i < i1 && i < pcm.length; i++) {
      const a = Math.abs(pcm[i]);
      sumSq += a * a;
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, i1 - i0));
    const v = 0.65 * rms + 0.35 * peak;
    out[b] = v;
    if (v > maxVal) maxVal = v;
  }
  for (let b = 0; b < safeBins; b++) {
    out[b] = +(out[b] / maxVal).toFixed(3);
  }
  return out;
}

export interface WordAlignerInput {
  readonly shotId: string;
  readonly audioPath: string;
  readonly speechText: string;
  readonly durationSec: number;
  readonly nativeWords?: readonly EvidenceWord[];
}

export interface WordAlignerAdapter {
  readonly id: string;
  align(input: WordAlignerInput): Promise<readonly EvidenceWord[]>;
}

export interface JsonRestTtsParsedResponse {
  readonly audioBytes: Uint8Array;
  readonly sourceFormat?: 'wav' | 'mp3';
  readonly nativeWords?: readonly EvidenceWord[];
}

export interface JsonRestTtsAdapterConfig {
  /** Stable adapter identifier included in content-addressed cache keys (e.g. `'rest-tts-v1'`). */
  readonly id: string;
  /** HTTPS endpoint URL. */
  readonly endpoint: string;
  /** Bearer token or dynamic token resolver (never logged or persisted to disk). */
  readonly token: string | (() => string | Promise<string>);
  /** Exact JSON body key for input text (`default = 'text'`). */
  readonly textField?: string;
  /**
   * Exact JSON body key for voice selection (REQUIRED — prevents silent fallback bugs
   * caused by guessing `'voice'` vs `'voice_id'`).
   */
  readonly voiceField: string;
  /** Optional JSON body key for speech rate multiplier (e.g. `'speed'`). */
  readonly speedField?: string;
  /** Additional static JSON fields merged into each request payload. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /** Additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Convert output to MP3 (`libmp3lame`) when the endpoint returns uncompressed WAV (`default = false`). */
  readonly transcodeWavToMp3?: boolean;
  /** Maximum retry attempts on transient 5xx / network errors (`default = 3`). */
  readonly maxRetries?: number;
  /** Whether the endpoint natively interprets `[pause]`, `[sighs]`, `[curious]` tags (`default = false`). */
  readonly supportsExpressiveTags?: boolean;
  /** Custom response parser for endpoints returning JSON envelopes (hex/base64 audio + word timestamps). */
  readonly parseResponse?: (response: Response) => Promise<JsonRestTtsParsedResponse>;
}

function detectAudioFormat(bytes: Uint8Array): 'wav' | 'mp3' | null {
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  ) {
    return 'wav';
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || // 'ID3'
      (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) // MPEG frame sync
  ) {
    return 'mp3';
  }
  return null;
}

export function measureAudioFileDurationSec(
  audioPath: string,
  ffprobePath = 'ffprobe',
): number {
  const bytes = fs.readFileSync(audioPath);
  if (detectAudioFormat(bytes) === 'wav') {
    const { pcm, sampleRate } = decodeWavMonoPcm(bytes);
    return +(pcm.length / sampleRate).toFixed(4);
  }
  const out = execFileSync(ffprobePath, [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=nw=1:nk=1',
    audioPath,
  ])
    .toString()
    .trim();
  const dur = Number(out);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`Invalid audio duration "${out}" measured on ${audioPath}`);
  }
  return +dur.toFixed(4);
}

/**
 * Create a schema-locked JSON REST TTS adapter with mandatory `voiceField` declaration,
 * binary/JSON audio validation, transient retry, and optional WAV->MP3 transcoding.
 */
export function createJsonRestTtsAdapter(
  config: JsonRestTtsAdapterConfig,
): TtsProviderAdapter {
  if (!config.voiceField || !config.voiceField.trim()) {
    throw new Error('createJsonRestTtsAdapter: non-empty `voiceField` is required.');
  }
  const textField = config.textField ?? 'text';
  const maxRetries = Math.max(1, config.maxRetries ?? 3);
  const supportsExpressiveTags = config.supportsExpressiveTags ?? false;

  return {
    id: config.id,
    supportsExpressiveTags,
    async synthesize(req: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
      const token =
        typeof config.token === 'function' ? await config.token() : config.token;
      if (!token) {
        throw new Error(`[${config.id}] Missing authentication token for TTS synthesis.`);
      }

      const effectiveText = supportsExpressiveTags
        ? req.speechText
        : stripExpressiveTags(req.speechText);
      const payload: Record<string, unknown> = {
        ...(config.extraBody ?? {}),
        [textField]: effectiveText,
        [config.voiceField]: req.profile.providerVoiceId,
      };
      if (config.speedField) {
        payload[config.speedField] = req.profile.speechRate ?? 1.0;
      }

      let lastErr: unknown = null;
      for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
          const res = await fetch(config.endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              ...(config.headers ?? {}),
            },
            body: JSON.stringify(payload),
          });
          if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            throw new Error(
              `[${config.id}] HTTP ${res.status} on ${req.shotId}: ${errBody.slice(0, 200)}`,
            );
          }

          let parsed: JsonRestTtsParsedResponse;
          if (config.parseResponse) {
            parsed = await config.parseResponse(res);
          } else {
            const raw = new Uint8Array(await res.arrayBuffer());
            const detected = detectAudioFormat(raw);
            if (!detected) {
              const preview = new TextDecoder().decode(raw.subarray(0, 180));
              throw new Error(
                `[${config.id}] Expected WAV/MP3 binary audio on ${req.shotId}, got unrecognized payload: ${preview}`,
              );
            }
            parsed = { audioBytes: raw, sourceFormat: detected };
          }

          fs.mkdirSync(path.dirname(req.outputPath), { recursive: true });
          const srcFmt =
            parsed.sourceFormat ?? detectAudioFormat(parsed.audioBytes) ?? 'wav';
          const wantsMp3 =
            req.outputPath.toLowerCase().endsWith('.mp3') || config.transcodeWavToMp3;

          if (srcFmt === 'wav' && wantsMp3) {
            const tmpWav = `${req.outputPath}.raw.wav`;
            fs.writeFileSync(tmpWav, parsed.audioBytes);
            try {
              execFileSync(req.ffmpegPath ?? 'ffmpeg', [
                '-y',
                '-v',
                'error',
                '-i',
                tmpWav,
                '-ar',
                '44100',
                '-ac',
                '1',
                '-c:a',
                'libmp3lame',
                '-b:a',
                '160k',
                req.outputPath,
              ]);
            } finally {
              fs.rmSync(tmpWav, { force: true });
            }
            const durationSec = measureAudioFileDurationSec(
              req.outputPath,
              req.ffprobePath ?? 'ffprobe',
            );
            return {
              audioPath: req.outputPath,
              durationSec,
              format: 'mp3',
              nativeWords: parsed.nativeWords,
            };
          }

          fs.writeFileSync(req.outputPath, parsed.audioBytes);
          const durationSec = measureAudioFileDurationSec(
            req.outputPath,
            req.ffprobePath ?? 'ffprobe',
          );
          return {
            audioPath: req.outputPath,
            durationSec,
            format: srcFmt,
            nativeWords: parsed.nativeWords,
          };
        } catch (err) {
          lastErr = err;
          if (attempt + 1 < maxRetries) {
            await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
          }
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    },
  };
}

/** Encode mono `Float32Array` (`[-1, 1]`) into a standard 16-bit PCM RIFF/WAVE buffer. */
export function encodeMonoWavPcm16(pcm: Float32Array, sampleRate = 24000): Uint8Array {
  const numSamples = pcm.length;
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);

  u8.set([0x52, 0x49, 0x46, 0x46], 0); // 'RIFF'
  dv.setUint32(4, 36 + dataBytes, true);
  u8.set([0x57, 0x41, 0x56, 0x45], 8); // 'WAVE'
  u8.set([0x66, 0x6d, 0x74, 0x20], 12); // 'fmt '
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  u8.set([0x64, 0x61, 0x74, 0x61], 36); // 'data'
  dv.setUint32(40, dataBytes, true);

  let off = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, pcm[i]));
    dv.setInt16(off, Math.round(clamped * 32767), true);
    off += 2;
  }
  return u8;
}

export interface DeterministicToneTtsOptions {
  readonly id?: string;
  /** Override fundamental frequency in Hz (defaults to `122 Hz` for male, `232 Hz` for female). */
  readonly fundamentalHz?: number | ((profile: VoiceProfileSpec) => number);
  readonly sampleRate?: number;
  /** Seconds per spoken character at `1.0x` (`default = 0.21`). */
  readonly secPerChar?: number;
}

/**
 * Zero-network deterministic harmonic speech-cadence synthesizer for offline CI tests,
 * pipeline dry-runs, and acoustic `F0` gate verification.
 */
export function createDeterministicToneTtsAdapter(
  options: DeterministicToneTtsOptions = {},
): TtsProviderAdapter {
  const sampleRate = options.sampleRate ?? 24000;
  const secPerChar = options.secPerChar ?? 0.21;

  return {
    id: options.id ?? 'deterministic-tone-tts',
    supportsExpressiveTags: false,
    async synthesize(req: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
      const f0 =
        typeof options.fundamentalHz === 'function'
          ? options.fundamentalHz(req.profile)
          : (options.fundamentalHz ??
            (req.profile.gender === 'female' ? 232 : 122));

      const rate = req.profile.speechRate ?? 1.0;
      const cleanText = stripExpressiveTags(req.speechText);
      const chunks = cleanText
        .split(/[，。！？；：、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const words: EvidenceWord[] = [];
      let cursorSec = 0.08;
      const segments: Array<{ startSec: number; endSec: number }> = [];

      for (const ch of chunks) {
        const chars = Array.from(ch);
        const dur = Math.max(0.28, (chars.length * secPerChar) / rate);
        const charDur = dur / Math.max(1, chars.length);
        for (let i = 0; i < chars.length; i++) {
          words.push({
            text: chars[i],
            startSec: +(cursorSec + i * charDur).toFixed(3),
            endSec: +(cursorSec + (i + 1) * charDur).toFixed(3),
          });
        }
        segments.push({ startSec: cursorSec, endSec: cursorSec + dur });
        cursorSec += dur + 0.16; // natural breath pause valley
      }

      const totalSec = Math.max(0.6, cursorSec + 0.08);
      const totalSamples = Math.round(totalSec * sampleRate);
      const pcm = new Float32Array(totalSamples);

      let phase = 0;
      for (const seg of segments) {
        const i0 = Math.max(0, Math.floor(seg.startSec * sampleRate));
        const i1 = Math.min(totalSamples, Math.ceil(seg.endSec * sampleRate));
        const len = Math.max(1, i1 - i0);
        for (let i = i0; i < i1; i++) {
          const u = (i - i0) / len;
          const env = Math.min(1, u * 14) * Math.min(1, (1 - u) * 14);
          const vibrato = 1 + 0.015 * Math.sin(2 * Math.PI * 5.2 * (i / sampleRate));
          phase += (2 * Math.PI * f0 * vibrato) / sampleRate;
          const sample =
            0.52 * Math.sin(phase) +
            0.24 * Math.sin(2 * phase) +
            0.11 * Math.sin(3 * phase);
          pcm[i] = sample * env * 0.65;
        }
      }

      const wavBytes = encodeMonoWavPcm16(pcm, sampleRate);
      const wavPath = req.outputPath.replace(/\.mp3$/i, '.wav');
      fs.mkdirSync(path.dirname(wavPath), { recursive: true });
      fs.writeFileSync(wavPath, wavBytes);

      return {
        audioPath: wavPath,
        durationSec: +(totalSamples / sampleRate).toFixed(4),
        format: 'wav',
        nativeWords: words,
      };
    },
  };
}

/**
 * Default word aligner that passes through native TTS word timestamps when present,
 * or returns an empty array so `@holtjs/stage/subtitles` uses cumulative acoustic/weight alignment.
 */
export function createPassthroughWordAligner(): WordAlignerAdapter {
  return {
    id: 'passthrough-or-acoustic',
    async align(input: WordAlignerInput): Promise<readonly EvidenceWord[]> {
      return input.nativeWords ?? [];
    },
  };
}

export interface StreamingWsTtsAdapterConfig {
  /** Stable adapter identifier included in SHA-256 cache keys. */
  readonly id: string;
  /** Regional `wss://` endpoint URL (must match the region where the credential was issued). */
  readonly endpoint: string;
  /** Authentication token or resolver. */
  readonly token: string | (() => string | Promise<string>);
  /** Subprotocol prefix when authenticating via WebSocket subprotocol tuple `[subprotocolPrefix, token]`. */
  readonly subprotocolPrefix?: string;
  /** Stream initialization fields (e.g. `{ model, language, audio_format: 'mp3', return_timestamps: true }`). */
  readonly streamConfig: Readonly<Record<string, unknown>>;
  /** JSON key inside `streamConfig` carrying the voice identifier (`default = 'voice'`). */
  readonly voiceField?: string;
  /** Output format produced by the stream (`default = 'mp3'`). */
  readonly format?: 'mp3' | 'wav';
  /** Whether the streaming model natively interprets `[pause]`, `[sighs]`, `[curious]` tags (`default = true`). */
  readonly supportsExpressiveTags?: boolean;
  /** Timeout per shot in milliseconds (`default = 45000`). */
  readonly timeoutMs?: number;
}

/**
 * Generic multiplexed WebSocket streaming TTS adapter that collects base64 audio frames
 * and extracts native character/word alignment timestamps (`characters` + `character_start_times_seconds`)
 * in a single round-trip without requiring a separate ASR pass.
 */
export function createStreamingWsTtsAdapter(
  config: StreamingWsTtsAdapterConfig,
): TtsProviderAdapter {
  const voiceField = config.voiceField ?? 'voice';
  const outFormat = config.format ?? 'mp3';
  const timeoutMs = config.timeoutMs ?? 45000;
  const supportsExpressiveTags = config.supportsExpressiveTags ?? true;

  return {
    id: config.id,
    supportsExpressiveTags,
    async synthesize(req: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
      const token =
        typeof config.token === 'function' ? await config.token() : config.token;
      if (!token) {
        throw new Error(`[${config.id}] Missing authentication token for WebSocket TTS.`);
      }
      if (typeof WebSocket === 'undefined') {
        throw new Error(`[${config.id}] Global WebSocket is unavailable in this runtime.`);
      }

      const streamId = `s_${req.shotId}_${Date.now()}`;
      const protocols = config.subprotocolPrefix
        ? [config.subprotocolPrefix, token]
        : undefined;

      const { audioBytes, nativeWords } = await new Promise<{
        audioBytes: Uint8Array;
        nativeWords: EvidenceWord[];
      }>((resolve, reject) => {
        const chunks: Uint8Array[] = [];
        const words: EvidenceWord[] = [];
        let settled = false;

        const ws = protocols
          ? new WebSocket(config.endpoint, protocols)
          : new WebSocket(config.endpoint);

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            ws.close();
          } catch {}
          reject(new Error(`[${config.id}] WebSocket TTS timed out after ${timeoutMs}ms on ${req.shotId}`));
        }, timeoutMs);

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              ...config.streamConfig,
              [voiceField]: req.profile.providerVoiceId,
              stream_id: streamId,
            }),
          );
          ws.send(
            JSON.stringify({
              stream_id: streamId,
              text: req.speechText,
              text_end: true,
            }),
          );
        };

        ws.onmessage = (ev) => {
          if (settled) return;
          try {
            const msg = JSON.parse(String(ev.data)) as Record<string, any>;
            if (msg.error_code || msg.error_message) {
              settled = true;
              clearTimeout(timer);
              try {
                ws.close();
              } catch {}
              reject(
                new Error(
                  `[${config.id}] WebSocket TTS error (${msg.error_code ?? 'ERR'}): ${msg.error_message ?? JSON.stringify(msg)}`,
                ),
              );
              return;
            }
            if (typeof msg.audio === 'string' && msg.audio.length > 0) {
              chunks.push(new Uint8Array(Buffer.from(msg.audio, 'base64')));
            }
            const ts = msg.timestamps;
            if (
              ts &&
              Array.isArray(ts.characters) &&
              Array.isArray(ts.character_start_times_seconds) &&
              Array.isArray(ts.character_end_times_seconds)
            ) {
              const len = Math.min(
                ts.characters.length,
                ts.character_start_times_seconds.length,
                ts.character_end_times_seconds.length,
              );
              for (let i = 0; i < len; i++) {
                const ch = String(ts.characters[i] ?? '').trim();
                if (!ch) continue;
                words.push({
                  text: ch,
                  startSec: +Number(ts.character_start_times_seconds[i]).toFixed(3),
                  endSec: +Number(ts.character_end_times_seconds[i]).toFixed(3),
                });
              }
            }
            if (msg.audio_end) {
              settled = true;
              clearTimeout(timer);
              try {
                ws.close();
              } catch {}
              let totalLen = 0;
              for (const c of chunks) totalLen += c.byteLength;
              const merged = new Uint8Array(totalLen);
              let off = 0;
              for (const c of chunks) {
                merged.set(c, off);
                off += c.byteLength;
              }
              resolve({ audioBytes: merged, nativeWords: words });
            }
          } catch (err) {
            settled = true;
            clearTimeout(timer);
            try {
              ws.close();
            } catch {}
            reject(err);
          }
        };

        ws.onerror = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(
            new Error(
              `[${config.id}] WebSocket handshake failed on ${config.endpoint} (verify regional endpoint matches credential region).`,
            ),
          );
        };
      });

      fs.mkdirSync(path.dirname(req.outputPath), { recursive: true });
      fs.writeFileSync(req.outputPath, audioBytes);
      const durationSec = measureAudioFileDurationSec(
        req.outputPath,
        req.ffprobePath ?? 'ffprobe',
      );
      return {
        audioPath: req.outputPath,
        durationSec,
        format: outFormat,
        nativeWords,
      };
    },
  };
}
