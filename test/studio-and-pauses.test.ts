import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  compileVideoScript,
  createDeterministicToneTtsAdapter,
  createVideoStudioServer,
  defineVideoProject,
  runVideoAudioPipeline,
} from '../src/index.ts';

test('v0.2.0: normalizeExpressiveAnnotations strips [curious]/[sighs]/[pause] from subtitles while preserving spoken cues & splicing pauseAfterSec', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-pause-'));
  try {
    const baseManifest = defineVideoProject({
      slug: 'pause-demo',
      title: 'Pause & Expressive Tag Demo',
      version: 'v1',
      voiceProfile: {
        id: 'male-tone-01',
        label: 'Male Tone 01',
        providerVoiceId: 'male-a',
        gender: 'male',
      },
      shots: [
        {
          id: 'shot-01',
          act: 1,
          title: 'arXiv Preprint',
          visualMode: 'document-highlight',
          kind: 'callout',
          clauses: [
            '[curious] 作者栏只署着六个字母：@{author}OpenAI@{/author}',
            '标题宣称“证伪四维光滑庞加莱猜想”',
          ],
          elements: [{ id: 'hl-author', kind: 'highlighter', revealAt: 'author' }],
        },
      ],
    });

    const compiled = compileVideoScript(baseManifest.shots);
    assert.equal(compiled.ok, true);
    assert.equal(compiled.shots[0].clauses[0].displayClean, '作者栏只署着六个字母：OpenAI');
    assert.match(compiled.shots[0].clauses[0].parsed.speechText, /\[curious\]/);

    const tts = createDeterministicToneTtsAdapter();
    const noPauseRes = await runVideoAudioPipeline(baseManifest, {
      workDir: path.join(tmpDir, 'no-pause'),
      tts,
      audioExtension: 'wav',
    });

    const withPauseManifest = {
      ...baseManifest,
      shots: [
        {
          ...baseManifest.shots[0],
          clauses: [
            {
              text: '[curious] 作者栏只署着六个字母：@{author}OpenAI@{/author}',
              pauseAfterSec: 0.55,
            },
            '标题宣称“证伪四维光滑庞加莱猜想”',
          ],
        },
      ],
    };

    const withPauseRes = await runVideoAudioPipeline(withPauseManifest, {
      workDir: path.join(tmpDir, 'with-pause'),
      tts,
      audioExtension: 'wav',
    });

    const diffSec =
      withPauseRes.timeline.shots[0].voDurSec - noPauseRes.timeline.shots[0].voDurSec;
    assert.ok(
      diffSec >= 0.45 && diffSec <= 0.75,
      `Expected spliced pause to add ~0.55s, got +${diffSec.toFixed(3)}s`,
    );
    assert.equal(withPauseRes.timeline.shots[0].clauses?.[0]?.pauseAfterSec, 0.55);
    assert.equal(withPauseRes.timeline.shots[0].waveformPeaks?.length, 160);
    assert.equal(
      withPauseRes.timeline.subtitleCues[0].text,
      '作者栏只署着六个字母：OpenAI',
    );

    // Long 47.8u continuous TTS sentence splits into <= 19u single-row cues with zero unclosed quotes
    const longSentenceRes = await runVideoAudioPipeline(
      {
        ...baseManifest,
        shots: [
          {
            id: 'shot-08',
            act: 3,
            visualMode: 'stage',
            kind: 'diagram',
            clauses: [
              '而莫里森、沃克、马诺莱斯库、任秋宇等学者接力打磨的“绞缠千层面模”，就像给四维空间做医学 CT 切片！',
            ],
          },
        ],
      },
      {
        workDir: path.join(tmpDir, 'long-cue'),
        tts,
        audioExtension: 'wav',
      },
    );
    assert.ok(longSentenceRes.timeline.subtitleCues.length >= 3);
    assert.ok(longSentenceRes.timeline.gates.maxSubtitleUnits <= 19);
    assert.equal(longSentenceRes.timeline.gates.subtitleOverflowCount, 0);
    assert.equal(longSentenceRes.timeline.gates.unclosedQuotes, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.2.0: createVideoStudioServer enforces capability auth, serves Range 206 audio, and re-synthesizes edited shots live', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holt-video-studio-'));
  const manifest = defineVideoProject({
    slug: 'studio-test',
    title: 'Studio Live Test',
    version: 'v1',
    voiceProfile: {
      id: 'voice-male-a',
      label: 'Male A',
      providerVoiceId: 'male-a',
      gender: 'male',
    },
    shots: [
      {
        id: 'shot-01',
        act: 1,
        title: 'Opening',
        visualMode: 'document-highlight',
        kind: 'callout',
        clauses: [
          { text: '只署着六个字母：@{author}OpenAI@{/author}', pauseAfterSec: 0.55 },
          '全文四百六十五页',
        ],
        elements: [{ id: 'hl', kind: 'highlighter', revealAt: 'author' }],
      },
    ],
  });

  const studio = await createVideoStudioServer({
    workDir: tmpDir,
    initialManifest: manifest,
    voices: [
      {
        profile: manifest.voiceProfile,
        tts: createDeterministicToneTtsAdapter({ id: 'tone-a', fundamentalHz: 115 }),
        audioExtension: 'wav',
      },
      {
        profile: {
          id: 'voice-male-b',
          label: 'Male B Expressive',
          providerVoiceId: 'male-b',
          gender: 'male',
        },
        tts: createDeterministicToneTtsAdapter({ id: 'tone-b', fundamentalHz: 132 }),
        audioExtension: 'wav',
      },
    ],
  });

  try {
    const baseUrl = `http://${studio.host}:${studio.port}`;

    // 1. Unauthenticated request is rejected with 403
    const unauth = await fetch(`${baseUrl}/api/state`);
    assert.equal(unauth.status, 403);

    // 2. Capability link sets HttpOnly cookie and redirects cleanly
    const authRes = await fetch(`${baseUrl}/?k=${studio.accessKey}`, {
      redirect: 'manual',
    });
    assert.equal(authRes.status, 302);
    const setCookie = authRes.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /holt_studio_k=/);
    const cookieHeader = setCookie.split(';')[0];

    // 3. Authenticated HTML & state work
    const pageRes = await fetch(`${baseUrl}/`, { headers: { Cookie: cookieHeader } });
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /HOLT NLE STUDIO/);

    // 4. Range 206 audio scrubbing works
    const st = studio.getState();
    const audioFile = path.basename(st.timeline.shots[0].audioPath);
    const rangeRes = await fetch(`${baseUrl}/audio/${audioFile}`, {
      headers: { Cookie: cookieHeader, Range: 'bytes=0-127' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 128);

    // 5. Live per-shot re-synthesis updates text & pauseAfterSec
    const editRes = await fetch(`${baseUrl}/api/shot/shot-01`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        clauses: [
          { text: '[thoughtful] 作者栏只署着六个字母：@{author}OpenAI@{/author}', pauseAfterSec: 0.7 },
          '修订后的第二句台词',
        ],
      }),
    });
    assert.equal(editRes.status, 200);
    const editJson = (await editRes.json()) as any;
    assert.equal(editJson.ok, true);
    assert.equal(editJson.timeline.subtitleCues[1].text, '修订后的第二句台词');
    assert.equal(editJson.timeline.shots[0].clauses[0].pauseAfterSec, 0.7);

    // 6. Voice switch works
    const voiceRes = await fetch(`${baseUrl}/api/voice`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ voiceId: 'voice-male-b' }),
    });
    assert.equal(voiceRes.status, 200);
    const voiceJson = (await voiceRes.json()) as any;
    assert.equal(voiceJson.activeVoiceId, 'voice-male-b');
    assert.ok(voiceJson.timeline.shots[0].pitchStats.medianHz > 122);

    // 7. Lock saves finalized state
    const lockRes = await fetch(`${baseUrl}/api/lock`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(lockRes.status, 200);
    const lockJson = (await lockRes.json()) as any;
    assert.equal(typeof lockJson.lockedAt, 'string');
  } finally {
    await studio.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
