#!/usr/bin/env node
// Builds a publish-ready pure-ESM copy of @holtjs/video into ./.pack/ (gitignored) using tsdown.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.pack');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const tsdownEntry = createRequire(path.join(root, 'package.json')).resolve('tsdown');
const { build } = await import(pathToFileURL(tsdownEntry).href);

const entries = {};
const exportsOut = {};
for (const [key, src] of Object.entries(pkg.exports ?? {})) {
  if (typeof src !== 'string') throw new Error(`pack: export ${key} must be a string path`);
  const m = /^\.\/src\/(.+)\.ts$/.exec(src);
  if (!m) throw new Error(`pack: export ${src} is not a ./src/*.ts file`);
  const rel = m[1];
  entries[rel] = path.join(root, src);
  exportsOut[key] = { types: `./dist/${rel}.d.ts`, default: `./dist/${rel}.js` };
}

fs.rmSync(out, { recursive: true, force: true });

await build({
  cwd: root,
  config: false,
  entry: entries,
  outDir: path.join(out, 'dist'),
  format: 'esm',
  target: 'es2022',
  platform: 'node',
  external: ['@holtjs/stage', /^@holtjs\/stage\//],
  fixedExtension: false,
  clean: true,
  treeshake: true,
  tsconfig: path.join(root, 'tsconfig.json'),
  dts: true,
  logLevel: 'warn',
});

for (const entry of Object.values(exportsOut)) {
  for (const file of Object.values(entry)) {
    if (!fs.existsSync(path.join(out, file))) {
      throw new Error(`pack: export ${file} was not emitted`);
    }
  }
}

for (const f of fs.readdirSync(path.join(out, 'dist'))) {
  if (!f.endsWith('.d.ts')) continue;
  const dts = fs.readFileSync(path.join(out, 'dist', f), 'utf8');
  const selfAlias = /\btype\s+([A-Za-z_$][\w$]*)\s*=\s*\1\s*;/.exec(dts);
  if (selfAlias) {
    throw new Error(`pack: circular self-referencing type alias \`type ${selfAlias[1]} = ${selfAlias[1]}\` in dist/${f}`);
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-dts-check-'));
try {
  const distFile = (name) => path.join(out, 'dist', name).replaceAll('\\', '/');
  const stageDir = path.join(root, 'node_modules');
  fs.symlinkSync(stageDir, path.join(tmpDir, 'node_modules'), 'dir');
  const consumerFile = path.join(tmpDir, 'consumer.ts');
  fs.writeFileSync(
    consumerFile,
    [
      `import { defineVideoProject, runVideoAudioPipeline, exportReviewWorkbench } from ${JSON.stringify(distFile('index.js'))};`,
      `import { VOICE_PITCH_RANGES } from ${JSON.stringify(distFile('manifest.js'))};`,
      `import { compileVideoScript, verifyFactLedger, verifyVoiceAudioGate, validateStoryboardAttention } from ${JSON.stringify(distFile('gates.js'))};`,
      `import { createJsonRestTtsAdapter, createDeterministicToneTtsAdapter } from ${JSON.stringify(distFile('tts.js'))};`,
      `import { computeShotAudioHash, promoteImmutableRelease } from ${JSON.stringify(distFile('pipeline.js'))};`,
      `import { exportReviewWorkbench as exportWb } from ${JSON.stringify(distFile('workbench.js'))};`,
      `import { createVideoStudioServer } from ${JSON.stringify(distFile('studio.js'))};`,
      `import { createAsyncTaskVideoAdapter, mapShotTimeToVideoTime, warpVideoClipToShotDuration } from ${JSON.stringify(distFile('video-gen.js'))};`,
      `import { createLocalMediaCas } from ${JSON.stringify(distFile('cas.js'))};`,
      `import { runPostEncodeVideoQa } from ${JSON.stringify(distFile('qa.js'))};`,
      `import { validateFrameTemplateConfig, buildNleProjectFromTimeline, exportJianyingDraft, inspectJianyingDraft, relocateJianyingDraft, exportFcpxml } from ${JSON.stringify(distFile('nle.js'))};`,
      'type NotAny<T> = 0 extends (1 & T) ? never : true;',
      'const _ok: [',
      '  NotAny<typeof VOICE_PITCH_RANGES>,',
      '  NotAny<ReturnType<typeof compileVideoScript>>,',
      '  NotAny<ReturnType<typeof createDeterministicToneTtsAdapter>>,',
      '  NotAny<ReturnType<typeof computeShotAudioHash>>,',
      '  NotAny<typeof createVideoStudioServer>,',
      '  NotAny<typeof mapShotTimeToVideoTime>,',
      '  NotAny<typeof warpVideoClipToShotDuration>,',
      '  NotAny<ReturnType<typeof createLocalMediaCas>>,',
      '  NotAny<typeof runPostEncodeVideoQa>,',
      '  NotAny<typeof exportJianyingDraft>,',
      '  NotAny<typeof exportFcpxml>,',
      '] = [true, true, true, true, true, true, true, true, true, true, true];',
      'export function verify(): typeof _ok {',
      '  void defineVideoProject; void runVideoAudioPipeline; void exportReviewWorkbench; void verifyFactLedger; void verifyVoiceAudioGate; void validateStoryboardAttention; void createJsonRestTtsAdapter; void promoteImmutableRelease; void exportWb; void createVideoStudioServer; void createAsyncTaskVideoAdapter; void mapShotTimeToVideoTime; void warpVideoClipToShotDuration; void createLocalMediaCas; void runPostEncodeVideoQa; void validateFrameTemplateConfig; void buildNleProjectFromTimeline; void exportJianyingDraft; void inspectJianyingDraft; void relocateJianyingDraft; void exportFcpxml;',
      '  return _ok;',
      '}',
    ].join('\n') + '\n',
  );
  const tsPkgDir = path.dirname(createRequire(path.join(root, 'package.json')).resolve('typescript'));
  const tscBin = path.join(tsPkgDir, '../bin/tsc');
  execFileSync(
    process.execPath,
    [
      tscBin,
      '--noEmit',
      '--strict',
      '--module',
      'ESNext',
      '--moduleResolution',
      'bundler',
      '--target',
      'ES2022',
      '--lib',
      'ES2022,DOM',
      '--skipLibCheck',
      consumerFile,
    ],
    { cwd: tmpDir, stdio: 'inherit' },
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const copied = [];
for (const f of pkg.files ?? []) {
  if (f === 'src') continue;
  const from = path.join(root, f);
  if (!fs.existsSync(from)) throw new Error(`pack: lists ${f} in "files" but it does not exist`);
  fs.cpSync(from, path.join(out, f), { recursive: true });
  copied.push(f);
}

const {
  scripts: _scripts,
  devDependencies: _dev,
  packageManager: _pm,
  exports: _src,
  files: _files,
  ...rest
} = pkg;

const outPkg = {
  ...rest,
  private: true,
  exports: exportsOut,
  files: ['dist', ...copied],
};

fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(outPkg, null, 2) + '\n');
console.log(`pack: wrote .pack/ (${pkg.name}@${pkg.version}, pure ESM + .d.ts via tsdown)`);
