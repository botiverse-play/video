import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  VoiceProfileMismatchError,
  compactEvidenceWordsForAlignment,
  compileVideoScript,
  computeCanonicalHash,
  createDeterministicToneTtsAdapter,
  createLocalMediaCas,
  createVideoStudioServer,
  defineVideoProject,
  exportReviewWorkbench,
  mapShotTimeToVideoTime,
  promoteImmutableRelease,
  runPostEncodeVideoQa,
  runVideoAudioPipeline,
  validateCharacterConsistency,
  validateStoryboardAttention,
  verifyFactLedger,
  verifyVoiceAudioGate,
  warpVideoClipToShotDuration,
  type VideoJobEvent,
} from '../src/index.ts';

test('compileVideoScript enforces paired quotes, <Display | spoken>, and unique @{anchors}', () => {
  const okRes = compileVideoScript([
    {
      id: 'shot-01',
      act: 1,
      visualMode: 'document-highlight',
      kind: 'b-roll-callout',
      clauses: [
        '北京时间周六早上九点',
        '推进了 <465 页 | 四百六十五页>数学论文',
        '@{bomb!}“我们证伪了四维光滑庞加莱猜想”',
      ],
    },
  ]);
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.allAnchors, ['bomb']);
  assert.match(okRes.fullSpeechText, /四百六十五页/);
  assert.match(okRes.fullDisplayText, /465 页/);

  const badQuotes = compileVideoScript([
    {
      id: 'shot-bad',
      act: 1,
      visualMode: 'stage',
      kind: 'diagram',
      clauses: ['“这句双引号漏掉了右半边'],
    },
  ]);
  assert.equal(badQuotes.ok, false);
  assert.equal(badQuotes.issues[0]?.code, 'UNBALANCED_QUOTES');

  const dupAnchors = compileVideoScript([
    {
      id: 'shot-a',
      act: 1,
      visualMode: 'stage',
      kind: 'diagram',
      clauses: ['@{same!}第一处'],
    },
    {
      id: 'shot-b',
      act: 1,
      visualMode: 'stage',
      kind: 'diagram',
      clauses: ['@{same!}重复锚点'],
    },
  ]);
  assert.equal(dupAnchors.ok, false);
  assert.equal(dupAnchors.issues[0]?.code, 'DUPLICATE_ANCHOR_ID');
});

test('verifyFactLedger blocks unverified claims, missing sources, and forbidden strawman phrases', () => {
  const compiled = compileVideoScript([
    {
      id: 's1',
      act: 1,
      visualMode: 'document-highlight',
      kind: 'b-roll-callout',
      clauses: ['开源了 2546 个文件与 41.7 万行证明代码'],
    },
  ]);

  const ok = verifyFactLedger(
    {
      reviewerId: 'independent-factcheck-01',
      checkedAt: '2026-12-06T00:00:00Z',
      claims: [
        {
          id: 'c1',
          claim: '2546 .lean files, 417,371 lines',
          status: 'verified',
          primarySource: 'repo commit tree',
        },
      ],
      forbiddenPhrases: ['不少科技媒体都看走眼'],
    },
    compiled,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.verifiedCount, 1);

  const bad = verifyFactLedger(
    {
      reviewerId: 'independent-factcheck-01',
      checkedAt: '2026-12-06T00:00:00Z',
      claims: [
        {
          id: 'c1',
          claim: 'Unchecked rumor',
          status: 'unverified',
          primarySource: '',
        },
      ],
      forbiddenPhrases: ['41.7 万行'],
    },
    compiled,
  );
  assert.equal(bad.ok, false);
  assert.deepEqual(
    bad.issues.map((i) => i.code),
    ['MISSING_PRIMARY_SOURCE', 'UNVERIFIED_FACT_CLAIM', 'FORBIDDEN_PHRASE_PRESENT'],
  );
});

test('verifyVoiceAudioGate passes matching male F0 (~122 Hz) and catches silent female fallback (~232 Hz)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-pitch-'));
  try {
    const maleProfile = {
      id: 'narrator-01',
      label: 'Male Narrator 01',
      providerVoiceId: 'male-voice',
      gender: 'male' as const,
    };

    const maleTts = createDeterministicToneTtsAdapter({ fundamentalHz: 124 });
    const maleOut = await maleTts.synthesize({
      shotId: 's1',
      speechText: '这是一段沉稳清晰的科普男声测试音频，用来验证基频声学门禁。',
      profile: maleProfile,
      outputPath: path.join(tmpDir, 'male.wav'),
    });

    const passRes = verifyVoiceAudioGate({ audioPath: maleOut.audioPath }, maleProfile);
    assert.equal(passRes.ok, true);
    assert.ok(passRes.stats.medianHz >= 110 && passRes.stats.medianHz <= 140);

    // Simulate silent API fallback returning a 232 Hz female voice for a male profile!
    const fallbackFemaleTts = createDeterministicToneTtsAdapter({ fundamentalHz: 232 });
    const wrongOut = await fallbackFemaleTts.synthesize({
      shotId: 's1',
      speechText: '当服务端因为字段名拼错静默回退成默认女声时，声学门禁必须当场拦截。',
      profile: maleProfile,
      outputPath: path.join(tmpDir, 'wrong-female.wav'),
    });

    assert.throws(
      () => verifyVoiceAudioGate({ audioPath: wrongOut.audioPath }, maleProfile),
      (err: unknown) =>
        err instanceof VoiceProfileMismatchError &&
        err.stats.medianHz > 200 &&
        /Voice pitch mismatch/.test(err.message),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateStoryboardAttention enforces progressive disclosure, zero B-roll boxes, dimAt, and stamp budget', () => {
  const badRes = validateStoryboardAttention([
    {
      id: 'shot-broll-box',
      act: 1,
      visualMode: 'document-highlight',
      kind: 'b-roll-callout',
      clauses: ['翻开论文首页，@{hl!}划亮第一句话'],
      elements: [
        { id: 'hud-box', kind: 'panel', text: '右上角悬浮说明框', revealAt: 'start' },
      ],
    },
    {
      id: 'shot-dump-all',
      act: 2,
      visualMode: 'stage',
      kind: 'diagram',
      clauses: ['先看左球橡皮泥，@{glass!}再看右球光滑玻璃'],
      elements: [
        { id: 'left-panel', kind: 'panel', text: '橡皮泥 ✓', revealAt: 'start' },
        {
          id: 'right-panel',
          kind: 'panel',
          text: '这是一整句塞进卡片里的超长说明文字会导致注意力分裂',
          revealAt: 'start',
        },
      ],
    },
  ]);

  assert.equal(badRes.ok, false);
  const codes = new Set(badRes.issues.map((i) => i.code));
  assert.ok(codes.has('FLOATING_BROLL_BOX'));
  assert.ok(codes.has('PREMATURE_UNANCHORED_REVEAL'));
  assert.ok(codes.has('STAMP_TEXT_TOO_LONG'));
  assert.ok(codes.has('CONCURRENT_FOCAL_PANELS'));

  const cleanRes = validateStoryboardAttention([
    {
      id: 'shot-vox-clean',
      act: 1,
      visualMode: 'document-highlight',
      kind: 'b-roll-callout',
      clauses: ['翻开论文首页，@{hl!}荧光笔划亮第一句话'],
      elements: [
        { id: 'doc-cam', kind: 'shape', revealAt: 'start' },
        { id: 'sweep', kind: 'highlighter', text: '465 页', revealAt: 'hl' },
      ],
    },
    {
      id: 'shot-3b1b-clean',
      act: 2,
      visualMode: 'stage',
      kind: 'diagram',
      clauses: ['先看左球橡皮泥，@{glass!}再看右球光滑玻璃'],
      elements: [
        { id: 'left-panel', kind: 'panel', text: '橡皮泥 ✓', revealAt: 'start', dimAt: 'glass' },
        { id: 'right-panel', kind: 'panel', text: '禁死折痕 ✕', revealAt: 'glass' },
      ],
    },
  ]);
  assert.equal(cleanRes.ok, true);
});

test('runVideoAudioPipeline caches unchanged shots via SHA-256, exports HTML review workbench, and guards immutable releases', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-pipe-'));
  try {
    let synthCalls = 0;
    const baseTts = createDeterministicToneTtsAdapter({ fundamentalHz: 125 });
    const countingTts = {
      id: 'counting-tone-tts',
      async synthesize(req: Parameters<typeof baseTts.synthesize>[0]) {
        synthCalls++;
        return baseTts.synthesize(req);
      },
    };

    const makeProject = (shot2Clause: string) =>
      defineVideoProject({
        slug: 'demo-poincare',
        title: '四维光滑庞加莱猜想演示',
        version: 'v1',
        fps: 60,
        voiceProfile: {
          id: 'male-01',
          label: '01 科普男声',
          providerVoiceId: 'male-01',
          gender: 'male',
        },
        factLedger: {
          reviewerId: 'subagent-01',
          checkedAt: '2026-12-06T01:00:00Z',
          claims: [
            {
              id: 'f1',
              claim: 'Lasso shrinks to a point on S2',
              status: 'verified',
              primarySource: 'Poincare 1904',
            },
          ],
        },
        shots: [
          {
            id: 'shot-01',
            act: 1,
            title: '圆球放绳收圈',
            visualMode: 'stage',
            kind: 'diagram',
            clauses: [
              '@{peg!}小蚂蚁在脚边拴住绳头',
              '@{walk!}拖着发光长绳贴地走完一圈',
              '@{pull!}再往回抽紧缩成“一个点”',
            ],
            elements: [
              { id: 'sphere', kind: 'shape', revealAt: 'start' },
              { id: 'lasso', kind: 'shape', revealAt: 'walk' },
              { id: 'done', kind: 'stamp', text: '缩成一点 ✓', revealAt: 'pull' },
            ],
          },
          {
            id: 'shot-02',
            act: 1,
            title: '实心甜甜圈穿洞箍管',
            visualMode: 'stage',
            kind: 'diagram',
            clauses: [
              '@{dwalk!}拖着红绳钻进中心大洞绕回起点',
              shot2Clause,
            ],
            elements: [
              { id: 'donut', kind: 'shape', revealAt: 'start' },
              { id: 'collar', kind: 'stamp', text: '卡死在管壁 ✕', revealAt: 'dstuck' },
            ],
          },
        ],
      });

    const events: VideoJobEvent[] = [];
    const workDir = path.join(tmpDir, 'work');
    const run1 = await runVideoAudioPipeline(
      makeProject('@{dstuck!}像铁箍一样死死勒在管身上'),
      {
        workDir,
        tts: countingTts,
        audioExtension: 'wav',
        onEvent: (ev) => {
          events.push(ev);
        },
      },
    );

    assert.equal(synthCalls, 2);
    assert.equal(run1.synthesizedCount, 2);
    assert.equal(run1.cacheHitCount, 0);
    assert.equal(run1.timeline.gates.unclosedQuotes, 0);
    assert.equal(run1.timeline.gates.acousticPitchVerified, true);
    assert.ok(run1.timeline.anchors.pull.startSec > run1.timeline.anchors.walk.startSec);
    assert.ok(events.some((e) => e.type === 'review_ready'));

    // Run 2: edit ONLY shot-02 -> shot-01 hits SHA-256 cache, ONLY shot-02 re-synthesizes!
    const run2 = await runVideoAudioPipeline(
      makeProject('@{dstuck!}除非把甜甜圈勒断否则缩不回一点'),
      {
        workDir,
        tts: countingTts,
        audioExtension: 'wav',
      },
    );
    assert.equal(synthCalls, 3);
    assert.equal(run2.cacheHitCount, 1);
    assert.equal(run2.synthesizedCount, 1);

    // Export interactive HTML review workbench
    const wbDir = path.join(tmpDir, 'workbench');
    const wb = exportReviewWorkbench(run2.timeline, { outDir: wbDir });
    assert.ok(fs.existsSync(wb.indexHtmlPath));
    assert.equal(wb.copiedAudioFiles.length, 2);
    const html = fs.readFileSync(wb.indexHtmlPath, 'utf8');
    assert.match(html, /porthole\.use\('comments'\)/);
    assert.match(html, /id="cue-01-03"/);
    assert.match(html, /确认锁音轨 · 开始压片/);

    // Immutable release guard
    const projRoot = path.join(tmpDir, 'releases');
    const v1Dir = promoteImmutableRelease(projRoot, 'v1', [
      { from: run2.timelinePath, toRelative: 'timeline.json' },
    ]);
    assert.ok(fs.existsSync(path.join(v1Dir, 'timeline.json')));
    assert.throws(
      () =>
        promoteImmutableRelease(projRoot, 'v1', [
          { from: run2.timelinePath, toRelative: 'timeline.json' },
        ]),
      /already exists and is non-empty/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mapShotTimeToVideoTime locks normalized video beats to spoken anchors and Studio serves HTTP 206 video + A/B take selection', async () => {
  const mappedStart = mapShotTimeToVideoTime(
    0,
    28,
    12,
    { walk: 16, pull: 21 },
    [
      { anchor: 'walk', videoProgress: 0.35 },
      { anchor: 'pull', videoProgress: 0.7 },
    ],
  );
  assert.equal(mappedStart.videoTimeSec, 0);

  const mappedWalk = mapShotTimeToVideoTime(
    16,
    28,
    12,
    { walk: 16, pull: 21 },
    [
      { anchor: 'walk', videoProgress: 0.35 },
      { anchor: 'pull', videoProgress: 0.7 },
    ],
  );
  assert.ok(Math.abs(mappedWalk.videoTimeSec - 4.2) < 1e-6);

  const mappedPull = mapShotTimeToVideoTime(
    21,
    28,
    12,
    { walk: 16, pull: 21 },
    [
      { anchor: 'walk', videoProgress: 0.35 },
      { anchor: 'pull', videoProgress: 0.7 },
    ],
  );
  assert.ok(Math.abs(mappedPull.videoTimeSec - 8.4) < 1e-6);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-studio-ab-'));
  const vidDir = path.join(tmpDir, 'video');
  fs.mkdirSync(vidDir, { recursive: true });
  fs.writeFileSync(path.join(vidDir, 'take-a.mp4'), Buffer.alloc(4096, 0x42));
  fs.writeFileSync(path.join(vidDir, 'take-b.mp4'), Buffer.alloc(4096, 0x24));

  const studio = await createVideoStudioServer({
    workDir: tmpDir,
    accessKey: 'testkey1234567890',
    voices: [
      {
        profile: { id: 'v1', label: 'Voice 1', providerVoiceId: 'v1', gender: 'male' },
        tts: createDeterministicToneTtsAdapter({ fundamentalHz: 120 }),
        audioExtension: 'wav',
      },
    ],
    initialManifest: defineVideoProject({
      slug: 'ab-test',
      title: 'A/B Take Studio Test',
      version: 'v1',
      voiceProfile: { id: 'v1', label: 'Voice 1', providerVoiceId: 'v1', gender: 'male' },
      shots: [
        {
          id: 'shot-03',
          act: 1,
          visualMode: 'clean-broll',
          kind: 'b-roll-callout',
          clauses: ['小蚂蚁在脚边钉桩，@{walk!}拖着长绳走圈，@{pull!}抽紧缩回一点'],
          videoTakes: [
            { id: 'take-a', label: 'Model A', file: 'take-a.mp4' },
            { id: 'take-b', label: 'Model B', file: 'take-b.mp4' },
            { id: 'diagram', label: '3D Diagram' },
          ],
          activeVideoTakeId: 'take-a',
        },
      ],
    }),
  });

  try {
    const base = `http://${studio.host}:${studio.port}`;
    const headers = { 'x-studio-key': studio.accessKey, 'Content-Type': 'application/json' };

    const rangeRes = await fetch(`${base}/video/take-a.mp4`, {
      headers: { 'x-studio-key': studio.accessKey, Range: 'bytes=0-127' },
    });
    assert.equal(rangeRes.status, 206);
    const chunk = await rangeRes.arrayBuffer();
    assert.equal(chunk.byteLength, 128);

    const selRes = await fetch(`${base}/api/shot/shot-03/select-take`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ takeId: 'take-b' }),
    });
    assert.equal(selRes.status, 200);
    const selData = (await selRes.json()) as any;
    assert.equal(selData.manifest.shots[0].activeVideoTakeId, 'take-b');
  } finally {
    await studio.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.4.0: validateCharacterConsistency blocks unanchored T2V character drift and AI diffusion on exact-geometry shots', () => {
  const badReport = validateCharacterConsistency({
    characters: [
      { id: 'astro-sprout', name: 'Astro-Sprout', kind: 'sdf3d-rig', sdfRigId: 'astro-sprout' },
    ],
    shots: [
      {
        id: 'shot-drift',
        act: 1,
        visualMode: 'clean-broll',
        kind: 'b-roll-callout',
        characterIds: ['astro-sprout', 'ghost-char'],
        clauses: ['小宇航员出场'],
      },
      {
        id: 'shot-topology',
        act: 2,
        visualMode: 'clean-broll',
        kind: 'b-roll-callout',
        requiresExactGeometry: true,
        clauses: ['拉紧绳圈测试曲面拓扑'],
      },
    ],
  });

  assert.equal(badReport.ok, false);
  const codes = new Set(badReport.issues.map((i) => i.code));
  assert.ok(codes.has('UNANCHORED_CHARACTER_T2V'));
  assert.ok(codes.has('UNKNOWN_CHARACTER_REF'));
  assert.ok(codes.has('EXACT_GEOMETRY_REQUIRES_STAGE'));

  const goodReport = validateCharacterConsistency({
    characters: [
      {
        id: 'astro-sprout',
        name: 'Astro-Sprout',
        kind: 'hybrid',
        sdfRigId: 'astro-sprout',
        referenceImages: ['assets/astro-sprout-turnaround.png'],
      },
    ],
    shots: [
      {
        id: 'shot-intro',
        act: 1,
        visualMode: 'clean-broll',
        kind: 'b-roll-callout',
        characterIds: ['astro-sprout'],
        clauses: ['小宇航员在太空望远镜旁'],
      },
      {
        id: 'shot-03',
        act: 2,
        visualMode: 'stage',
        kind: 'diagram',
        requiresExactGeometry: true,
        characterIds: ['astro-sprout'],
        clauses: ['绕过赤道滑过球顶缩成一点'],
      },
    ],
  });
  assert.equal(goodReport.ok, true);
});

test('v0.5.0: createLocalMediaCas deduplicates recipes (key-order independent) and imported blobs via SHA-256', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-cas-'));
  try {
    const h1 = computeCanonicalHash('ns', { b: 2, a: [1, { y: 'z', x: true }] });
    const h2 = computeCanonicalHash('ns', { a: [1, { x: true, y: 'z' }], b: 2 });
    assert.equal(h1, h2);

    const cas = createLocalMediaCas(path.join(tmpDir, 'cas'));
    let builds = 0;

    const r1 = await cas.resolveOrBuild({
      kind: 'video',
      recipe: { shader: 'sdf-sphere-v1', fps: 60, params: { r: 1.0, segs: 48 } },
      extension: 'mp4',
      label: 'shot-03-sdf',
      build: (stagingPath) => {
        builds++;
        fs.writeFileSync(stagingPath, Buffer.alloc(256, 0x5a));
      },
    });
    assert.equal(r1.cached, false);
    assert.equal(builds, 1);

    // Reversed key order -> identical SHA-256 recipe hash -> 0ms cache hit!
    const r2 = await cas.resolveOrBuild({
      kind: 'video',
      recipe: { params: { segs: 48, r: 1.0 }, fps: 60, shader: 'sdf-sphere-v1' },
      extension: 'mp4',
      label: 'shot-03-sdf',
      build: (stagingPath) => {
        builds++;
        fs.writeFileSync(stagingPath, Buffer.alloc(256, 0x5a));
      },
    });
    assert.equal(r2.cached, true);
    assert.equal(r2.hash, r1.hash);
    assert.equal(builds, 1);

    const extSrc = path.join(tmpDir, 'raw-clip.mp4');
    fs.writeFileSync(extSrc, Buffer.alloc(512, 0x33));
    const imp1 = cas.importFile('video', extSrc, { label: 'raw-clip' });
    const imp2 = cas.importFile('video', extSrc, { label: 'raw-clip' });
    assert.equal(imp1.cached, false);
    assert.equal(imp2.cached, true);
    assert.equal(imp1.hash, imp2.hash);
    assert.equal(Object.keys(cas.readIndex()).length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.5.0: warpVideoClipToShotDuration and runPostEncodeVideoQa verify exact A/V sync, loudness, and contact sheet', async (t) => {
  const localFfmpeg = path.join(os.homedir(), '.local', 'bin', 'ffmpeg');
  const ffmpegBin = fs.existsSync(localFfmpeg) ? localFfmpeg : 'ffmpeg';
  const probe = spawnSync(ffmpegBin, ['-version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip('ffmpeg not installed in test environment');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-qa-'));
  try {
    const rawClip = path.join(tmpDir, 'src-1.2s.mp4');
    execFileSync(
      ffmpegBin,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=0x162032:s=320x180:r=30:d=1.2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        rawClip,
      ],
      { stdio: 'ignore' },
    );

    const warpedClip = path.join(tmpDir, 'warped-2.0s.mp4');
    const warpRes = warpVideoClipToShotDuration({
      inputVideoPath: rawClip,
      outputVideoPath: warpedClip,
      shotDurSec: 2.0,
      anchorLocalSecMap: { mid: 1.2 },
      timeAnchors: [{ anchor: 'mid', videoProgress: 0.5 }],
      width: 320,
      height: 180,
      fps: 30,
    });
    assert.equal(warpRes.knots.length, 3);
    assert.ok(fs.existsSync(warpedClip));

    const masterMp4 = path.join(tmpDir, 'master.mp4');
    execFileSync(
      ffmpegBin,
      [
        '-y',
        '-i',
        warpedClip,
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=220:duration=2.0',
        '-filter_complex',
        '[1:a]volume=0.8[aout]',
        '-map',
        '0:v',
        '-map',
        '[aout]',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-shortest',
        masterMp4,
      ],
      { stdio: 'ignore' },
    );

    const contactPng = path.join(tmpDir, 'contact-sheet.png');
    const qaJson = path.join(tmpDir, 'qa-report.json');
    const qa = await runPostEncodeVideoQa({
      videoPath: masterMp4,
      outContactSheetPath: contactPng,
      outReportPath: qaJson,
      timeline: {
        slug: 'qa-test',
        title: 'QA Test',
        version: 'v1',
        fps: 30,
        totalDurationSec: 2.0,
        voiceProfile: { id: 'm', label: 'M', providerVoiceId: 'm', gender: 'male' },
        shots: [
          {
            id: 'shot-01',
            act: 1,
            visualMode: 'stage',
            kind: 'diagram',
            shotStartSec: 0,
            shotDurSec: 2.0,
            audioFile: 'a.wav',
            contentHash: 'abc',
            cached: false,
            pitchMedianHz: 120,
            clauses: [],
            elements: [],
          },
        ],
        anchors: {},
        subtitles: [],
        gates: {
          factClaimsVerified: 0,
          acousticPitchVerified: true,
          cognitiveLoadPassed: true,
          characterConsistencyPassed: true,
          unclosedQuotes: 0,
          maxSubtitleUnits: 0,
          subtitleOverflowCount: 0,
        },
      },
    });

    assert.equal(qa.ok, true, `QA failed: ${qa.failures.join('; ')}`);
    assert.equal(qa.unexpectedFlashCount, 0);
    assert.ok(qa.durationDriftSec <= 0.25);
    assert.ok(fs.existsSync(contactPng));
    assert.ok(fs.existsSync(qaJson));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.5.1: character-level TTS timestamps align <465 页 | 四百六十五页> right at onset of "四" without skipping digits', async () => {
  const compacted = compactEvidenceWordsForAlignment([
    { text: 'O', startSec: 0.1, endSec: 0.15 },
    { text: 'p', startSec: 0.15, endSec: 0.2 },
    { text: 'e', startSec: 0.2, endSec: 0.25 },
    { text: 'n', startSec: 0.25, endSec: 0.3 },
    { text: 'A', startSec: 0.3, endSec: 0.35 },
    { text: 'I', startSec: 0.35, endSec: 0.4 },
    { text: '，', startSec: 0.42, endSec: 0.45 },
    { text: '四', startSec: 5.74, endSec: 5.82 },
    { text: '百', startSec: 5.85, endSec: 5.95 },
    { text: '六', startSec: 6.0, endSec: 6.1 },
    { text: '十', startSec: 6.15, endSec: 6.25 },
    { text: '五', startSec: 6.3, endSec: 6.5 },
    { text: '页', startSec: 6.6, endSec: 6.8 },
  ]);
  assert.deepEqual(
    compacted.map((w) => w.text),
    ['OpenAI', '四百六十五', '页'],
  );
  assert.equal(compacted[1].startSec, 5.74);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-num-align-'));
  try {
    const toneTts = createDeterministicToneTtsAdapter({ fundamentalHz: 120 });
    const customTts = {
      id: 'char-stream-tts',
      async synthesize(req: Parameters<typeof toneTts.synthesize>[0]) {
        const r = await toneTts.synthesize(req);
        return {
          ...r,
          nativeWords: [
            { text: 'O', startSec: 0.2, endSec: 0.25 },
            { text: 'p', startSec: 0.25, endSec: 0.3 },
            { text: 'e', startSec: 0.3, endSec: 0.35 },
            { text: 'n', startSec: 0.35, endSec: 0.4 },
            { text: 'A', startSec: 0.4, endSec: 0.45 },
            { text: 'I', startSec: 0.45, endSec: 0.5 },
            { text: '悄', startSec: 0.6, endSec: 0.7 },
            { text: '悄', startSec: 0.7, endSec: 0.8 },
            { text: '往', startSec: 0.8, endSec: 0.9 },
            { text: '公', startSec: 0.9, endSec: 1.0 },
            { text: '开', startSec: 1.0, endSec: 1.1 },
            { text: '仓', startSec: 1.1, endSec: 1.2 },
            { text: '库', startSec: 1.2, endSec: 1.3 },
            { text: '推', startSec: 1.3, endSec: 1.4 },
            { text: '进', startSec: 1.4, endSec: 1.5 },
            { text: '了', startSec: 1.5, endSec: 1.6 },
            { text: '四', startSec: 1.9, endSec: 2.0 },
            { text: '百', startSec: 2.0, endSec: 2.1 },
            { text: '六', startSec: 2.1, endSec: 2.2 },
            { text: '十', startSec: 2.2, endSec: 2.3 },
            { text: '五', startSec: 2.3, endSec: 2.45 },
            { text: '页', startSec: 2.55, endSec: 2.7 },
            { text: '数', startSec: 2.75, endSec: 2.85 },
            { text: '学', startSec: 2.85, endSec: 2.95 },
            { text: '论', startSec: 2.95, endSec: 3.05 },
            { text: '文', startSec: 3.05, endSec: 3.2 },
          ],
        };
      },
    };

    const res = await runVideoAudioPipeline(
      defineVideoProject({
        slug: 'num-align',
        title: 'Num Align',
        version: 'v1',
        voiceProfile: { id: 'm', label: 'M', providerVoiceId: 'm', gender: 'male' },
        shots: [
          {
            id: 's1',
            act: 1,
            visualMode: 'document-highlight',
            kind: 'b-roll-callout',
            clauses: ['OpenAI 悄悄往公开仓库推进了 @{pages!}<465 页 | 四百六十五页>数学论文'],
          },
        ],
      }),
      { workDir: tmpDir, tts: customTts, audioExtension: 'wav' },
    );

    const cue465 = res.timeline.subtitleCues.find((c) => c.text.includes('465'));
    assert.ok(cue465, 'expected 465 subtitle cue');
    const voStart = res.timeline.shots[0].voStartSec;
    // Must start right at `voStart + 1.90s` ("四"), NOT at `voStart + 2.55s` ("页")!
    assert.ok(
      Math.abs(cue465!.startSec - (voStart + 1.9)) < 0.08,
      `cue465.startSec=${cue465!.startSec} expected ~${(voStart + 1.9).toFixed(2)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
