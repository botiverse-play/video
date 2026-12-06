#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, '.pack', 'dist');
if (!fs.existsSync(distDir)) {
  await import('./pack.mjs');
}

const files = fs
  .readdirSync(distDir)
  .filter((f) => f.endsWith('.js'))
  .sort();

let totalRaw = 0;
let totalGz = 0;
for (const f of files) {
  const buf = fs.readFileSync(path.join(distDir, f));
  const gz = zlib.gzipSync(buf);
  totalRaw += buf.byteLength;
  totalGz += gz.byteLength;
  console.log(
    `  ${f.padEnd(22)} ${(buf.byteLength / 1024).toFixed(2).padStart(7)} kB  (gzip ${(gz.byteLength / 1024).toFixed(2).padStart(6)} kB)`,
  );
}
console.log(
  `  TOTAL                  ${(totalRaw / 1024).toFixed(2).padStart(7)} kB  (gzip ${(totalGz / 1024).toFixed(2).padStart(6)} kB)`,
);
