import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  VoiceProfileMismatchError,
  WGSL_SDF3D_STDLIB,
  compileVideoScript,
  createDeterministicToneTtsAdapter,
  createVideoStudioServer,
  defineVideoProject,
  exportReviewWorkbench,
  mapShotTimeToVideoTime,
  promoteImmutableRelease,
  runVideoAudioPipeline,
  validateCharacterConsistency,
  validateStoryboardAttention,
  verifyFactLedger,
  verifyVoiceAudioGate,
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
  assert.match(WGSL_SDF3D_STDLIB, /fn sdSphericalArcLoop/);
  assert.match(WGSL_SDF3D_STDLIB, /fn evalAstroSprout/);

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
