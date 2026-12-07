import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  JIANYING_DRAFT_PLACEHOLDER,
  buildNleProjectFromTimeline,
  createDeterministicToneTtsAdapter,
  createPassthroughWordAligner,
  defineVideoProject,
  exportFcpxml,
  exportJianyingDraft,
  inspectJianyingDraft,
  relocateJianyingDraft,
  runVideoAudioPipeline,
  validateFrameTemplateConfig,
  type FrameTemplateConfig,
} from '../src/index.ts';

const VERTICAL_TEMPLATE: FrameTemplateConfig = {
  schemaVersion: 1,
  profile: 'vertical-series-1080x1920',
  canvas: { width: 1080, height: 1920, fps: 60 },
  bands: { topHeight: 420, bottomStart: 1190, fill: '#0B1120' },
  title: { centerX: 540, anchor: 'middle', baselines: [310, 384], sizes: [56, 62] },
  content: { x: 0, y: 420, width: 1080, height: 770 },
  comparison: { centerX: 540, columnCenters: [360, 720] },
  captions: { centerX: 540, baselines: [1260, 1320], fontSize: 44 },
  brandMark: { x: 432, y: 1400, width: 216, height: 50 },
  typography: {
    questionAndCaptions: 'Noto Sans',
    observationSubhead: 'Instrument Serif',
    tabularNumbers: 'Barlow Condensed',
    technicalAndDoi: 'IBM Plex Mono',
  },
};

test('v0.6.0: validateFrameTemplateConfig enforces top/content/bottom band boundaries and comparison columns', () => {
  const valid = validateFrameTemplateConfig(VERTICAL_TEMPLATE);
  assert.equal(valid.ok, true, valid.issues.join('; '));

  const invalid = validateFrameTemplateConfig({
    ...VERTICAL_TEMPLATE,
    content: { x: 0, y: 380, width: 1080, height: 860 }, // intrudes into topHeight 420 AND bottomStart 1190!
    comparison: { centerX: 540, columnCenters: [1200] }, // < 2 columns & out of width 1080!
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.issues.length >= 2);
});

test('v0.6.0: buildNleProjectFromTimeline, exportJianyingDraft, inspectJianyingDraft, relocateJianyingDraft & exportFcpxml produce editable multi-track timelines', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-nle-'));
  try {
    // Create dummy local media assets for base cuts, alpha motion overlay, BGM, and SFX
    const assetsDir = path.join(tmpDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const cut1Path = path.join(assetsDir, 'shot01-base.mp4');
    const cut2Path = path.join(assetsDir, 'shot02-chart.png');
    const alphaOverlayPath = path.join(assetsDir, 'stage-motion-overlay.webm');
    const bgmPath = path.join(assetsDir, 'ambient-stem.mp3');
    const sfxPath = path.join(assetsDir, 'highlight-tick.wav');
    for (const p of [cut1Path, cut2Path, alphaOverlayPath, bgmPath, sfxPath]) {
      fs.writeFileSync(p, Buffer.from('mock-media-payload'));
    }

    const project = defineVideoProject({
      slug: 'shared-baseline-study',
      title: 'Does Platform Width Change 5-Year Margin Stability?',
      version: 'v1',
      width: 1080,
      height: 1920,
      fps: 60,
      voiceProfile: {
        id: 'narrator-male',
        label: 'Narrator',
        providerVoiceId: 'male-01',
        gender: 'male',
        speechRate: 1.0,
      },
      factLedger: {
        reviewerId: 'zero-ctx-auditor',
        checkedAt: '2026-12-07T12:00:00Z',
        claims: [
          {
            id: 'c1',
            claim: '5-year mean change -0.04 mm vs +0.19 mm (delta 0.23 mm)',
            status: 'verified',
            primarySource: 'https://doi.org/10.1000/example.2026',
          },
        ],
      },
      shots: [
        {
          id: 'shot-01',
          act: 1,
          title: 'Opening Question',
          visualMode: 'stage',
          kind: 'diagram',
          steps: 2,
          clauses: [
            '窄一圈的连接台面，@{focus!}五年后真能守住边缘高度吗？',
          ],
          elements: [
            { id: 'junction-base', kind: 'shape', revealAt: 'start' },
            { id: 'cyan-focus', kind: 'highlighter', revealAt: 'focus' },
          ],
        },
        {
          id: 'shot-02',
          act: 1,
          title: 'Shared-Baseline 5-Year Outcome',
          visualMode: 'stage',
          kind: 'diagram',
          steps: 2,
          clauses: [
            '同基准五年实测显示，对照组变化负零点零四毫米，@{delta!}窄台面组正零点一九毫米，差值零点二三毫米。',
          ],
          elements: [
            { id: 'card-a', kind: 'stamp', text: '-0.04 mm', revealAt: 'start', dimAt: 'delta' },
            { id: 'card-b', kind: 'stamp', text: '+0.19 mm', revealAt: 'delta' },
          ],
        },
      ],
    });

    const workDir = path.join(tmpDir, 'work');
    const pipelineRes = await runVideoAudioPipeline(project, {
      workDir,
      tts: createDeterministicToneTtsAdapter({ fundamentalHz: 124 }),
      aligner: createPassthroughWordAligner(),
    });

    const t02 = pipelineRes.timeline.shots[1];
    const nleSpec = buildNleProjectFromTimeline(pipelineRes.timeline, {
      shotVisualPaths: {
        'shot-01': cut1Path,
        'shot-02': cut2Path,
      },
      overlays: [
        {
          name: 'Stage 60fps Alpha Motion',
          path: alphaOverlayPath,
          startSec: 0,
          durationSec: pipelineRes.timeline.totalDurationSec,
        },
      ],
      episodeTitle: {
        text: 'Does Platform Width Change 5-Year Stability?',
        startSec: 0,
        durationSec: pipelineRes.timeline.shots[0].shotDurSec,
      },
      extraTextClips: [
        {
          id: 'metric-a',
          text: 'Control: −0.04 mm (5 yr)',
          role: 'metric',
          startSec: t02.shotStartSec,
          durationSec: t02.shotDurSec,
          pixelX: 360,
          pixelY: 760,
        },
        {
          id: 'metric-b',
          text: 'Switched: +0.19 mm (Δ 0.23 mm)',
          role: 'metric',
          startSec: t02.shotStartSec + 0.8,
          durationSec: Math.max(0.5, t02.shotDurSec - 0.8),
          pixelX: 720,
          pixelY: 760,
        },
        {
          id: 'doi-ref',
          text: 'DOI: 10.1000/example.2026',
          role: 'doi',
          startSec: t02.shotStartSec,
          durationSec: t02.shotDurSec,
          pixelY: 1140,
        },
      ],
      bgm: { path: bgmPath, volume: 0.22 },
      sfx: [
        {
          name: 'Cyan Highlight Tick',
          path: sfxPath,
          startSec: 0.5,
          durationSec: 0.35,
          volume: 0.65,
        },
      ],
      templateConfig: VERTICAL_TEMPLATE,
    });

    // 1. Export portable placeholder Mac Jianying Pro draft, inspect, and relocate!
    const draftDir = path.join(tmpDir, 'out', 'jianying-draft');
    const jy = exportJianyingDraft(nleSpec, {
      draftDir,
      copyMedia: true,
      pathMode: 'placeholder',
    });

    assert.ok(jy.trackCount >= 6, `expected decoupled video/alpha/text/audio tracks, got ${jy.trackCount}`);
    assert.equal(jy.editableTextCount, pipelineRes.timeline.subtitleCues.length + 4);
    assert.ok(fs.existsSync(jy.draftContentPath));
    assert.ok(fs.existsSync(jy.draftMetaPath));
    assert.ok(fs.existsSync(path.join(draftDir, 'draft_info.json')));

    const inspection = inspectJianyingDraft(draftDir);
    assert.equal(inspection.ok, true, JSON.stringify(inspection));
    assert.deepEqual(inspection.missingMedia, []);
    assert.deepEqual(inspection.overlappingSegments, []);
    assert.equal(inspection.editableTextMaterials, jy.editableTextCount);
    assert.ok((inspection.trackTypes.video ?? 0) >= 2); // base cuts + alpha motion track
    assert.ok((inspection.trackTypes.text ?? 0) >= 3); // subtitles + overlapping title/metric/doi packed onto non-colliding lanes!
    assert.equal(inspection.trackTypes.audio, 3); // voiceover + bgm + sfx decoupled!

    // Verify native editable text material JSON & alpha overlay flag inside draft_content.json
    const rawDraft = JSON.parse(fs.readFileSync(jy.draftContentPath, 'utf8'));
    const alphaMat = rawDraft.materials.videos.find((v: any) => v.has_alpha === true);
    assert.ok(alphaMat, 'expected straight-alpha overlay material with has_alpha === true');
    assert.ok(String(alphaMat.path).startsWith(`${JIANYING_DRAFT_PLACEHOLDER}/Resources/Motion/`));

    const parsedTexts = rawDraft.materials.texts.map((t: any) => JSON.parse(t.content).text);
    assert.ok(parsedTexts.includes('Does Platform Width Change 5-Year Stability?'));
    assert.ok(parsedTexts.includes('DOI: 10.1000/example.2026'));
    assert.ok(parsedTexts.includes('Switched: +0.19 mm (Δ 0.23 mm)'));

    // Relocate portable placeholder paths to a target Mac Jianying Pro folder
    const installedMacPath = '/Users/editor/Movies/JianyingPro/User Data/Projects/com.lveditor.draft/shared-baseline-study';
    relocateJianyingDraft(draftDir, installedMacPath);
    const relocatedRaw = fs.readFileSync(jy.draftContentPath, 'utf8');
    assert.equal(relocatedRaw.includes(JIANYING_DRAFT_PLACEHOLDER), false);
    assert.equal(relocatedRaw.includes(`${installedMacPath}/Resources/Motion/`), true);

    // 2. Export FCPXML v1.10 and verify frame-aligned resources, editable <title> elements & audio roles
    const fcpxmlPath = path.join(tmpDir, 'out', 'project.fcpxml');
    const xml = exportFcpxml(nleSpec, { outputPath: fcpxmlPath });
    assert.ok(fs.existsSync(fcpxmlPath));
    assert.match(xml, /<fcpxml version="1\.10">/);
    assert.match(xml, /frameDuration="1\/60s" width="1080" height="1920"/);
    assert.match(xml, /audioRole="dialogue"/);
    assert.match(xml, /audioRole="music"/);
    assert.match(xml, /audioRole="effects"/);
    assert.match(xml, /<adjust-volume amount="-13\.15dB"\/>/);
    assert.match(xml, /font="Barlow Condensed"/);
    assert.match(xml, /font="IBM Plex Mono"/);
    assert.match(xml, /DOI: 10\.1000\/example\.2026/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
