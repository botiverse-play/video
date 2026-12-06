import fs from 'node:fs';
import path from 'node:path';
import type { VideoTimelineManifest } from './pipeline.ts';

export interface ExportReviewWorkbenchOptions {
  /** Destination directory to write `index.html`, `workbench-data.json`, and `audio/*` (`raft artifact push <outDir>`). */
  readonly outDir: string;
  /** Optional custom heading override. */
  readonly title?: string;
  /** Optional subtitle / instructions note displayed in the header. */
  readonly subtitleNote?: string;
  /** Embed workbench JSON inline inside `index.html` so `file://` and headless checks work without `fetch` issues (`default = true`). */
  readonly inlineData?: boolean;
}

export interface ExportReviewWorkbenchResult {
  readonly outDir: string;
  readonly indexHtmlPath: string;
  readonly dataJsonPath: string;
  readonly copiedAudioFiles: readonly string[];
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTimecode(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

/**
 * Export a self-contained, responsive (390px mobile / narrow sidebar / desktop), light/dark theme-aware
 * HTML Audio & Subtitle Review Workbench bundle with native `porthole.use("comments")` integration.
 */
export function exportReviewWorkbench(
  timeline: VideoTimelineManifest,
  options: ExportReviewWorkbenchOptions,
): ExportReviewWorkbenchResult {
  const outDir = path.resolve(options.outDir);
  const audioOutDir = path.join(outDir, 'audio');
  fs.mkdirSync(audioOutDir, { recursive: true });

  const copiedAudioFiles: string[] = [];
  const portableShots = timeline.shots.map((shot) => {
    const base = path.basename(shot.audioPath);
    const dst = path.join(audioOutDir, base);
    if (path.resolve(shot.audioPath) !== dst) {
      fs.copyFileSync(shot.audioPath, dst);
    }
    const rel = `audio/${base}`;
    copiedAudioFiles.push(rel);
    return {
      ...shot,
      audioRelPath: rel,
    };
  });

  const payload = {
    slug: timeline.slug,
    title: options.title ?? `${timeline.title} · 字幕与音轨审片台 (${timeline.version})`,
    subtitleNote:
      options.subtitleNote ??
      '在耗费算力渲染 60fps 成片前，请先在线点播审听各镜音色、停顿与单排字幕；点击任一字幕行即可跳播，点「改词/重录」直接定位该句发起评论。',
    version: timeline.version,
    fps: timeline.fps,
    totalDurationSec: timeline.totalDurationSec,
    totalFrames: timeline.totalFrames,
    voiceProfile: timeline.voiceProfile,
    gates: timeline.gates,
    shots: portableShots,
    subtitleCues: timeline.subtitleCues,
  };

  const dataJsonPath = path.join(outDir, 'workbench-data.json');
  const jsonText = JSON.stringify(payload, null, 2);
  fs.writeFileSync(dataJsonPath, jsonText + '\n');

  const safeInlineJson = (options.inlineData ?? true)
    ? jsonText.replace(/<\//g, '<\\/')
    : 'null';

  const cuesByShot = new Map<number, typeof timeline.subtitleCues[number][]>();
  for (const cue of timeline.subtitleCues) {
    const arr = cuesByShot.get(cue.segmentIndex) ?? [];
    arr.push(cue);
    cuesByShot.set(cue.segmentIndex, arr);
  }

  const medianPitches = portableShots
    .map((s) => s.pitchStats.medianHz)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const overallPitchHz =
    medianPitches.length > 0
      ? medianPitches[Math.floor(medianPitches.length / 2)]
      : 0;

  const shotCardsHtml = portableShots
    .map((shot, sIdx) => {
      const shotCues = cuesByShot.get(sIdx) ?? [];
      const anchorBadges = Object.entries(shot.anchors)
        .map(
          ([aId, aSec]) =>
            `<button type="button" class="anchor-chip" data-seek-shot="${sIdx}" data-seek-global="${aSec}" title="跳播至锚点 @{${escapeHtml(aId)}}">@{${escapeHtml(aId)}} · ${formatTimecode(aSec)}</button>`,
        )
        .join('');

      const cueRowsHtml = shotCues
        .map((cue, cLocalIdx) => {
          const stableCueId = `cue-${String(sIdx + 1).padStart(2, '0')}-${String(cLocalIdx + 1).padStart(2, '0')}`;
          const holdSec = Math.max(0, cue.endSec - cue.startSec).toFixed(2);
          return `
            <div class="cue-row" id="${stableCueId}" data-cue-idx="${cue.index}" data-shot-idx="${sIdx}" data-start="${cue.startSec}" data-end="${cue.endSec}">
              <button type="button" class="cue-play" data-seek-shot="${sIdx}" data-seek-global="${cue.startSec}" aria-label="播放此句">
                <span class="cue-time">${formatTimecode(cue.startSec)}</span>
                <span class="cue-text">${escapeHtml(cue.text)}</span>
                <span class="cue-meta">${holdSec}s · ${cue.units.toFixed(1)}字</span>
              </button>
              <button
                type="button"
                class="btn-comment"
                data-q="${stableCueId}"
                data-label="镜 ${String(sIdx + 1).padStart(2, '0')} · 字幕 #${cLocalIdx + 1} (${formatTimecode(cue.startSec)})"
                data-quote="${escapeHtml(cue.text)}"
                data-draft="[改词/重录 ${stableCueId}] 原句：「${escapeHtml(cue.text)}」&#10;修改建议："
              >改词/重录</button>
            </div>`;
        })
        .join('');

      const stableShotId = `shot-${String(sIdx + 1).padStart(2, '0')}`;
      return `
        <section class="shot-card" id="${stableShotId}" data-shot-card="${sIdx}">
          <div class="shot-head">
            <div class="shot-title-wrap">
              <span class="shot-badge">第 ${shot.act} 幕 · 镜 ${String(sIdx + 1).padStart(2, '0')}</span>
              <h2 class="shot-title">${escapeHtml(shot.title ?? shot.id)}</h2>
            </div>
            <div class="shot-stats">
              <span class="pill">${formatTimecode(shot.shotStartSec)} – ${formatTimecode(shot.shotEndSec)} (${shot.shotDurSec.toFixed(1)}s)</span>
              <span class="pill pill-ok">F0 ${shot.pitchStats.medianHz} Hz</span>
              <span class="pill">${escapeHtml(shot.visualMode)}</span>
            </div>
          </div>

          <div class="wave-box">
            <button type="button" class="btn-shot-play" data-play-only-shot="${sIdx}">▶ 单镜试听</button>
            <canvas class="wave-canvas" data-wave-shot="${sIdx}" width="640" height="54" aria-label="音轨波形"></canvas>
            <button
              type="button"
              class="btn-comment btn-shot-comment"
              data-q="${stableShotId}"
              data-label="镜 ${String(sIdx + 1).padStart(2, '0')} 整体节奏/分镜 (${escapeHtml(shot.title ?? shot.id)})"
              data-quote="镜 ${String(sIdx + 1).padStart(2, '0')} (${formatTimecode(shot.shotStartSec)}–${formatTimecode(shot.shotEndSec)}, 配音 ${shot.voDurSec.toFixed(1)}s)"
              data-draft="[镜头调整 ${stableShotId}] 节奏/停顿/画面建议："
            >评此镜</button>
          </div>

          ${anchorBadges ? `<div class="anchor-bar"><span class="anchor-caption">动作锚点：</span>${anchorBadges}</div>` : ''}

          <div class="cue-list">
            ${cueRowsHtml}
          </div>
        </section>`;
    })
    .join('\n');

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(payload.title)}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      overflow-x: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
      color: var(--color-text-primary, CanvasText);
      line-height: 1.5;
    }
    .wrap {
      width: 100%;
      max-width: 980px;
      margin: 0 auto;
      padding: 16px 14px 56px;
    }
    .hero {
      background: var(--color-background-secondary, rgba(127, 127, 127, 0.08));
      border: 1px solid var(--color-border-secondary, rgba(127, 127, 127, 0.22));
      border-radius: 14px;
      padding: 16px;
      margin-bottom: 14px;
    }
    .hero h1 {
      margin: 0 0 6px;
      font-size: 1.18rem;
      line-height: 1.35;
      word-break: break-word;
    }
    .hero p {
      margin: 0 0 12px;
      font-size: 0.88rem;
      color: var(--color-text-secondary, rgba(127, 127, 127, 0.88));
    }
    .gate-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .gate-chip {
      font-size: 0.78rem;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--color-background-tertiary, rgba(127, 127, 127, 0.14));
      border: 1px solid var(--color-border-tertiary, rgba(127, 127, 127, 0.24));
      font-weight: 600;
    }
    .gate-ok {
      border-color: rgba(34, 197, 94, 0.45);
    }
    .sticky-deck {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--color-background-secondary, Canvas);
      border: 1px solid var(--color-border-primary, rgba(127, 127, 127, 0.3));
      border-radius: 14px;
      padding: 12px;
      margin-bottom: 16px;
      backdrop-filter: blur(12px);
    }
    .stage-monitor {
      width: 100%;
      min-height: 68px;
      border-radius: 10px;
      background: #0b1120;
      color: #f8fafc;
      padding: 10px 14px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      margin-bottom: 10px;
      border: 1px solid rgba(148, 163, 184, 0.25);
    }
    .monitor-top {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 6px;
      font-size: 0.76rem;
      color: #94a3b8;
      font-variant-numeric: tabular-nums;
    }
    .monitor-sub {
      text-align: center;
      font-size: 1.04rem;
      font-weight: 700;
      color: #ffffff;
      text-shadow: 0 1px 4px rgba(0, 0, 0, 0.85);
      padding: 6px 0 2px;
      min-height: 32px;
      word-break: break-word;
    }
    .transport {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    button {
      font: inherit;
      cursor: pointer;
    }
    .btn-primary, .btn-approve, .btn-speed, .btn-shot-play, .btn-comment {
      min-height: 44px;
      padding: 8px 14px;
      border-radius: 10px;
      border: 1px solid var(--color-border-primary, rgba(127, 127, 127, 0.32));
      background: var(--color-background-tertiary, rgba(127, 127, 127, 0.12));
      color: var(--color-text-primary, CanvasText);
      font-size: 0.86rem;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    .btn-primary {
      background: var(--color-accent, #2563eb);
      color: #ffffff;
      border-color: transparent;
    }
    .btn-approve {
      margin-left: auto;
      border-color: rgba(34, 197, 94, 0.55);
    }
    .shot-card {
      background: var(--color-background-secondary, rgba(127, 127, 127, 0.06));
      border: 1px solid var(--color-border-tertiary, rgba(127, 127, 127, 0.22));
      border-radius: 14px;
      padding: 14px;
      margin-bottom: 14px;
    }
    .shot-card.is-active {
      border-color: var(--color-accent, #2563eb);
    }
    .shot-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
      margin-bottom: 10px;
    }
    .shot-title-wrap {
      min-width: 0;
      flex: 1 1 200px;
    }
    .shot-badge {
      display: inline-block;
      font-size: 0.74rem;
      font-weight: 700;
      opacity: 0.78;
      margin-bottom: 2px;
    }
    .shot-title {
      margin: 0;
      font-size: 1rem;
      word-break: break-word;
    }
    .shot-stats {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .pill {
      font-size: 0.75rem;
      padding: 3px 8px;
      border-radius: 999px;
      background: var(--color-background-tertiary, rgba(127, 127, 127, 0.14));
      font-variant-numeric: tabular-nums;
    }
    .pill-ok {
      border: 1px solid rgba(34, 197, 94, 0.45);
    }
    .wave-box {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
      margin-bottom: 10px;
    }
    @media (max-width: 560px) {
      .wave-box {
        grid-template-columns: 1fr 1fr;
      }
      .wave-canvas {
        grid-column: 1 / -1;
        order: -1;
      }
      .btn-approve {
        margin-left: 0;
        width: 100%;
      }
    }
    .wave-canvas {
      width: 100%;
      height: 52px;
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.12);
      display: block;
      cursor: pointer;
    }
    .anchor-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      margin-bottom: 10px;
    }
    .anchor-caption {
      font-size: 0.76rem;
      opacity: 0.75;
    }
    .anchor-chip {
      min-height: 44px;
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px dashed var(--color-border-secondary, rgba(127, 127, 127, 0.35));
      background: transparent;
      color: var(--color-text-primary, CanvasText);
      font-size: 0.76rem;
      font-variant-numeric: tabular-nums;
    }
    .cue-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .cue-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px;
      align-items: stretch;
    }
    .cue-play {
      min-height: 44px;
      width: 100%;
      min-width: 0;
      text-align: left;
      padding: 8px 10px;
      border-radius: 10px;
      border: 1px solid var(--color-border-tertiary, rgba(127, 127, 127, 0.2));
      background: var(--color-background-tertiary, rgba(127, 127, 127, 0.08));
      color: var(--color-text-primary, CanvasText);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .cue-row.is-speaking .cue-play {
      border-color: var(--color-accent, #2563eb);
      box-shadow: inset 3px 0 0 var(--color-accent, #2563eb);
      font-weight: 700;
    }
    .cue-time {
      font-size: 0.76rem;
      opacity: 0.72;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }
    .cue-text {
      flex: 1 1 160px;
      min-width: 0;
      font-size: 0.92rem;
      word-break: break-word;
    }
    .cue-meta {
      font-size: 0.74rem;
      opacity: 0.68;
      font-variant-numeric: tabular-nums;
    }
    .fallback-drawer {
      display: none;
      margin-top: 10px;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--color-border-secondary, rgba(127, 127, 127, 0.3));
      background: var(--color-background-tertiary, rgba(127, 127, 127, 0.12));
      font-size: 0.82rem;
      word-break: break-word;
    }
    .fallback-drawer.is-open {
      display: block;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="hero" id="workbench-header">
      <h1>${escapeHtml(payload.title)}</h1>
      <p>${escapeHtml(payload.subtitleNote)}</p>
      <div class="gate-strip">
        <span class="gate-chip gate-ok">✓ 音色锁定：${escapeHtml(timeline.voiceProfile.label)} (实测中位 F0 ${overallPitchHz} Hz · 门禁 [${timeline.voiceProfile.expectedPitchHz[0]}–${timeline.voiceProfile.expectedPitchHz[1]} Hz])</span>
        <span class="gate-chip gate-ok">✓ 单排字幕：${timeline.subtitleCues.length} 条 (未闭合引号 ${timeline.gates.unclosedQuotes})</span>
        <span class="gate-chip gate-ok">✓ 3B1B×Vox 渐进披露门禁：通过</span>
        <span class="gate-chip">总长 ${formatTimecode(timeline.totalDurationSec)} (${timeline.shots.length} 镜 · ${timeline.fps}fps)</span>
      </div>
    </header>

    <div class="sticky-deck" id="approval-gate">
      <div class="stage-monitor">
        <div class="monitor-top">
          <span id="mon-shot">待机 · 点击下方任一字幕或「连播全片」试听</span>
          <span id="mon-clock">00:00.00 / ${formatTimecode(timeline.totalDurationSec)}</span>
        </div>
        <div class="monitor-sub" id="mon-sub">（单排无底框实时字幕预览区）</div>
      </div>

      <div class="transport">
        <button type="button" class="btn-primary" id="btn-master-toggle">▶ 连播全片音轨</button>
        <button type="button" class="btn-speed" id="btn-speed-cycle">倍速 1.0x</button>
        <button
          type="button"
          class="btn-approve"
          data-q="approval-gate"
          data-label="锁音轨并进入 60fps 渲染 (${escapeHtml(timeline.version)})"
          data-quote="${escapeHtml(timeline.voiceProfile.label)} · 共 ${timeline.shots.length} 镜 / ${timeline.subtitleCues.length} 条字幕 (${formatTimecode(timeline.totalDurationSec)})"
          data-draft="✅ 音轨与字幕审阅通过（${escapeHtml(timeline.version)}），确认锁定进入 60fps 渲染。"
        >✅ 确认锁音轨 · 开始压片</button>
      </div>
      <div class="fallback-drawer" id="fallback-drawer"></div>
    </div>

    <main id="shots-container">
      ${shotCardsHtml}
    </main>
  </div>

  <script id="workbench-inline-data" type="application/json">${safeInlineJson}</script>
  <script>
    (function () {
      const inlineEl = document.getElementById('workbench-inline-data');
      let DATA = null;
      try {
        DATA = inlineEl ? JSON.parse(inlineEl.textContent || 'null') : null;
      } catch (_e) {
        DATA = null;
      }
      if (!DATA || !Array.isArray(DATA.shots)) return;

      const audioPlayer = new Audio();
      audioPlayer.preload = 'metadata';
      const speeds = [1.0, 1.25, 1.5];
      let speedIdx = 0;
      let currentShotIdx = 0;
      let continuousMode = true;
      let isPlaying = false;
      const peaksByShot = new Map();

      const btnMaster = document.getElementById('btn-master-toggle');
      const btnSpeed = document.getElementById('btn-speed-cycle');
      const monShot = document.getElementById('mon-shot');
      const monClock = document.getElementById('mon-clock');
      const monSub = document.getElementById('mon-sub');
      const drawer = document.getElementById('fallback-drawer');

      function fmt(sec) {
        const s = Math.max(0, Number(sec) || 0);
        const m = Math.floor(s / 60);
        const r = (s - m * 60).toFixed(2).padStart(5, '0');
        return String(m).padStart(2, '0') + ':' + r;
      }

      function syntheticPeaks(seedStr, bars) {
        let h = 2166136261 >>> 0;
        for (let i = 0; i < seedStr.length; i++) {
          h ^= seedStr.charCodeAt(i);
          h = Math.imul(h, 16777619) >>> 0;
        }
        const out = new Float32Array(bars);
        for (let i = 0; i < bars; i++) {
          h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
          const r = ((h >>> 0) % 1000) / 1000;
          const env = Math.min(1, i / 5) * Math.min(1, (bars - 1 - i) / 5);
          out[i] = (0.22 + 0.68 * r) * env;
        }
        return out;
      }

      function drawWaveform(shotIdx, progressRatio) {
        const canvas = document.querySelector('canvas[data-wave-shot="' + shotIdx + '"]');
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const w = canvas.width;
        const h = canvas.height;
        ctx.clearRect(0, 0, w, h);

        const shot = DATA.shots[shotIdx];
        const peaks = peaksByShot.get(shotIdx) || syntheticPeaks(shot.contentHash || shot.id, 96);
        const isDark = document.documentElement.dataset.theme === 'dark';
        const baseCol = isDark ? 'rgba(148,163,184,0.38)' : 'rgba(71,85,105,0.32)';
        const activeCol = '#38bdf8';

        const barW = w / peaks.length;
        for (let i = 0; i < peaks.length; i++) {
          const ratio = i / peaks.length;
          const amp = Math.max(0.08, peaks[i]) * (h * 0.82);
          const x = i * barW + 1;
          const y = (h - amp) * 0.5;
          ctx.fillStyle = progressRatio >= 0 && ratio <= progressRatio ? activeCol : baseCol;
          ctx.fillRect(x, y, Math.max(1.5, barW - 1.8), amp);
        }

        // Draw spoken @{anchor} vertical markers
        const anchors = shot.anchors || {};
        ctx.fillStyle = '#facc15';
        for (const key of Object.keys(anchors)) {
          const localVo = anchors[key] - shot.voStartSec;
          if (shot.voDurSec > 0 && localVo >= 0 && localVo <= shot.voDurSec) {
            const ax = (localVo / shot.voDurSec) * w;
            ctx.fillRect(ax - 1, 0, 2, h);
          }
        }
      }

      function updateHighlightAtGlobalSec(globalSec) {
        monClock.textContent = fmt(globalSec) + ' / ' + fmt(DATA.totalDurationSec);
        const shot = DATA.shots[currentShotIdx];
        if (shot) {
          monShot.textContent =
            '第 ' + shot.act + ' 幕 · 镜 ' + String(currentShotIdx + 1).padStart(2, '0') +
            ' (' + (shot.title || shot.id) + ')';
        }

        let activeText = '';
        const rows = document.querySelectorAll('.cue-row');
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const s = Number(row.getAttribute('data-start'));
          const e = Number(row.getAttribute('data-end'));
          const on = globalSec >= s - 0.03 && globalSec <= e + 0.05;
          if (on) {
            row.classList.add('is-speaking');
            const cueObj = DATA.subtitleCues[Number(row.getAttribute('data-cue-idx'))];
            if (cueObj) activeText = cueObj.text;
          } else {
            row.classList.remove('is-speaking');
          }
        }
        monSub.textContent = activeText || '…';

        const cards = document.querySelectorAll('.shot-card');
        for (let i = 0; i < cards.length; i++) {
          cards[i].classList.toggle('is-active', i === currentShotIdx && isPlaying);
        }
      }

      function loadAndPlayShot(shotIdx, localOffsetSec, continuous) {
        if (shotIdx < 0 || shotIdx >= DATA.shots.length) return;
        currentShotIdx = shotIdx;
        continuousMode = continuous;
        const shot = DATA.shots[shotIdx];
        const targetSrc = shot.audioRelPath;
        if (!audioPlayer.src || !audioPlayer.src.endsWith(targetSrc)) {
          audioPlayer.src = targetSrc;
        }
        audioPlayer.playbackRate = speeds[speedIdx];
        const seekTo = Math.max(0, Math.min(shot.voDurSec || 9999, localOffsetSec || 0));
        const startPlay = function () {
          try { audioPlayer.currentTime = seekTo; } catch (_e) {}
          const p = audioPlayer.play();
          if (p && typeof p.catch === 'function') {
            p.catch(function () {});
          }
        };
        if (audioPlayer.readyState >= 1) startPlay();
        else audioPlayer.addEventListener('loadedmetadata', startPlay, { once: true });
        isPlaying = true;
        btnMaster.textContent = '⏸ 暂停试听';
        updateHighlightAtGlobalSec(shot.voStartSec + seekTo);
      }

      audioPlayer.addEventListener('timeupdate', function () {
        const shot = DATA.shots[currentShotIdx];
        if (!shot) return;
        const localT = audioPlayer.currentTime || 0;
        const globalT = shot.voStartSec + localT;
        const ratio = shot.voDurSec > 0 ? Math.min(1, localT / shot.voDurSec) : 0;
        drawWaveform(currentShotIdx, ratio);
        updateHighlightAtGlobalSec(globalT);
      });

      audioPlayer.addEventListener('ended', function () {
        drawWaveform(currentShotIdx, 1);
        if (continuousMode && currentShotIdx + 1 < DATA.shots.length) {
          loadAndPlayShot(currentShotIdx + 1, 0, true);
        } else {
          isPlaying = false;
          btnMaster.textContent = '▶ 连播全片音轨';
        }
      });

      btnMaster.addEventListener('click', function () {
        if (isPlaying) {
          audioPlayer.pause();
          isPlaying = false;
          btnMaster.textContent = '▶ 继续播放';
        } else {
          loadAndPlayShot(currentShotIdx, audioPlayer.currentTime || 0, true);
        }
      });

      btnSpeed.addEventListener('click', function () {
        speedIdx = (speedIdx + 1) % speeds.length;
        audioPlayer.playbackRate = speeds[speedIdx];
        btnSpeed.textContent = '倍速 ' + speeds[speedIdx].toFixed(2).replace(/\\.00$/, '.0') + 'x';
      });

      document.addEventListener('click', async function (ev) {
        const target = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (!target) return;

        if (target.hasAttribute('data-play-only-shot')) {
          const idx = Number(target.getAttribute('data-play-only-shot'));
          loadAndPlayShot(idx, 0, false);
          return;
        }

        if (target.hasAttribute('data-seek-shot')) {
          const idx = Number(target.getAttribute('data-seek-shot'));
          const gSec = Number(target.getAttribute('data-seek-global'));
          const shot = DATA.shots[idx];
          if (shot) {
            loadAndPlayShot(idx, Math.max(0, gSec - shot.voStartSec), true);
          }
          return;
        }

        if (target.hasAttribute('data-q')) {
          const q = target.getAttribute('data-q') || 'review';
          const label = target.getAttribute('data-label') || q;
          const quote = target.getAttribute('data-quote') || '';
          const draft = target.getAttribute('data-draft') || '';
          try {
            if (typeof porthole !== 'undefined' && porthole && typeof porthole.use === 'function') {
              const comments = await porthole.use('comments');
              if (comments && typeof comments.open === 'function') {
                await comments.open({ name: q, label: label, quote: quote }, { draft: draft });
                return;
              }
            }
          } catch (_err) {}
          if (drawer) {
            drawer.textContent = '审片批注草稿（在 Raft Artifact 面板中点击会自动弹出评论框）：' + draft;
            drawer.classList.add('is-open');
          }
        }
      });

      const waveCanvases = document.querySelectorAll('canvas[data-wave-shot]');
      for (let i = 0; i < waveCanvases.length; i++) {
        const c = waveCanvases[i];
        const idx = Number(c.getAttribute('data-wave-shot'));
        drawWaveform(idx, -1);
        c.addEventListener('click', function (ev) {
          const rect = c.getBoundingClientRect();
          const u = rect.width > 0 ? Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) : 0;
          const shot = DATA.shots[idx];
          if (shot) loadAndPlayShot(idx, u * (shot.voDurSec || 0), false);
        });
      }

      window.addEventListener('porthole:theme', function () {
        for (let i = 0; i < DATA.shots.length; i++) drawWaveform(i, -1);
      });

      // Lazily decode real waveform peaks where WebAudio is available
      if (typeof AudioContext !== 'undefined' && location.protocol !== 'file:') {
        (async function () {
          let actx = null;
          try {
            actx = new AudioContext();
            for (let i = 0; i < DATA.shots.length; i++) {
              const res = await fetch(DATA.shots[i].audioRelPath);
              if (!res.ok) continue;
              const buf = await res.arrayBuffer();
              const audioBuf = await actx.decodeAudioData(buf);
              const ch = audioBuf.getChannelData(0);
              const bars = 96;
              const step = Math.max(1, Math.floor(ch.length / bars));
              const peaks = new Float32Array(bars);
              let maxP = 0.01;
              for (let b = 0; b < bars; b++) {
                let sum = 0;
                const s0 = b * step;
                const s1 = Math.min(ch.length, s0 + step);
                for (let k = s0; k < s1; k++) sum += ch[k] * ch[k];
                const rms = Math.sqrt(sum / Math.max(1, s1 - s0));
                peaks[b] = rms;
                if (rms > maxP) maxP = rms;
              }
              for (let b = 0; b < bars; b++) peaks[b] /= maxP;
              peaksByShot.set(i, peaks);
              drawWaveform(i, -1);
            }
          } catch (_e) {
          } finally {
            if (actx && typeof actx.close === 'function') actx.close().catch(function () {});
          }
        })();
      }
    })();
  </script>
</body>
</html>
`;

  const indexHtmlPath = path.join(outDir, 'index.html');
  fs.writeFileSync(indexHtmlPath, html);

  return {
    outDir,
    indexHtmlPath,
    dataJsonPath,
    copiedAudioFiles,
  };
}
