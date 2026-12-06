import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type MediaCasKind = 'audio' | 'align' | 'video' | 'image' | 'render';

export interface MediaCasEntry {
  readonly kind: MediaCasKind;
  readonly hash: string;
  readonly extension: string;
  readonly filePath: string;
  readonly byteSize: number;
  readonly cached: boolean;
  readonly label?: string;
}

export interface MediaCasIndexRecord {
  readonly kind: MediaCasKind;
  readonly hash: string;
  readonly extension: string;
  readonly byteSize: number;
  readonly createdAt: string;
  readonly label?: string;
}

export interface ResolveOrBuildCasOptions {
  readonly kind: MediaCasKind;
  /** Deterministic JSON-serializable recipe descriptor (shader hash, shot params, voice profile, etc.). */
  readonly recipe: unknown;
  /** File extension without leading dot (`'mp4'`, `'mp3'`, `'wav'`, `'png'`, `'json'`). */
  readonly extension: string;
  readonly label?: string;
  readonly minValidBytes?: number;
  /** Invoked ONLY on cache miss; write the artifact to `stagingPath`. */
  readonly build: (stagingPath: string, hash: string) => Promise<void> | void;
}

export interface LocalMediaCas {
  readonly rootDir: string;
  computeRecipeHash(kind: MediaCasKind, recipe: unknown): string;
  lookup(kind: MediaCasKind, hash: string, extension: string): MediaCasEntry | null;
  resolveOrBuild(options: ResolveOrBuildCasOptions): Promise<MediaCasEntry>;
  importFile(
    kind: MediaCasKind,
    sourcePath: string,
    options?: { readonly label?: string; readonly extension?: string },
  ): MediaCasEntry;
  readIndex(): Readonly<Record<string, MediaCasIndexRecord>>;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** Compute a canonical 64-hex SHA-256 digest over arbitrary nested recipe objects (key-order independent). */
export function computeCanonicalHash(namespace: string, recipe: unknown): string {
  return createHash('sha256')
    .update(`${namespace}:${stableStringify(recipe)}`)
    .digest('hex');
}

function cleanExt(ext: string): string {
  return ext.replace(/^\.+/, '').toLowerCase() || 'bin';
}

/**
 * Create a deterministic local Content-Addressed Media Pool (`cas/{audio,align,video,image,render}/<sha256>.<ext>`)
 * designed with the exact key/blob semantics of an S3 / Cloudflare R2 object store so local SOP workflows
 * reproduce identically and lift 1:1 into cloud object storage without duplicating media across `v1/v2/v3` releases.
 */
export function createLocalMediaCas(rootDir: string): LocalMediaCas {
  const absRoot = path.resolve(rootDir);
  fs.mkdirSync(absRoot, { recursive: true });
  const indexPath = path.join(absRoot, 'cas-index.json');

  function loadIndexMap(): Record<string, MediaCasIndexRecord> {
    if (!fs.existsSync(indexPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(indexPath, 'utf8')) as Record<
        string,
        MediaCasIndexRecord
      >;
    } catch {
      return {};
    }
  }

  function recordInIndex(rec: MediaCasIndexRecord): void {
    const idx = loadIndexMap();
    idx[`${rec.kind}/${rec.hash}.${rec.extension}`] = rec;
    const tmpIdx = `${indexPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpIdx, JSON.stringify(idx, null, 2) + '\n');
    fs.renameSync(tmpIdx, indexPath);
  }

  function computeRecipeHash(kind: MediaCasKind, recipe: unknown): string {
    return computeCanonicalHash(`holt-cas-v1:${kind}`, recipe);
  }

  function blobPath(kind: MediaCasKind, hash: string, ext: string): string {
    const dir = path.join(absRoot, kind);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${hash}.${cleanExt(ext)}`);
  }

  function lookup(
    kind: MediaCasKind,
    hash: string,
    extension: string,
    minValidBytes = 16,
  ): MediaCasEntry | null {
    const ext = cleanExt(extension);
    const target = blobPath(kind, hash, ext);
    if (!fs.existsSync(target)) return null;
    const st = fs.statSync(target);
    if (!st.isFile() || st.size < minValidBytes) return null;
    return {
      kind,
      hash,
      extension: ext,
      filePath: target,
      byteSize: st.size,
      cached: true,
    };
  }

  async function resolveOrBuild(
    options: ResolveOrBuildCasOptions,
  ): Promise<MediaCasEntry> {
    const ext = cleanExt(options.extension);
    const minBytes = options.minValidBytes ?? 32;
    const hash = computeRecipeHash(options.kind, options.recipe);
    const hit = lookup(options.kind, hash, ext, minBytes);
    if (hit) {
      return { ...hit, label: options.label };
    }

    const finalPath = blobPath(options.kind, hash, ext);
    const stagingPath = path.join(
      path.dirname(finalPath),
      `.staging-${hash.slice(0, 12)}-${process.pid}-${Date.now()}.${ext}`,
    );
    try {
      await options.build(stagingPath, hash);
      if (!fs.existsSync(stagingPath)) {
        throw new Error(
          `MediaCas(${options.kind}): builder did not emit staging file ${stagingPath}`,
        );
      }
      const st = fs.statSync(stagingPath);
      if (st.size < minBytes) {
        throw new Error(
          `MediaCas(${options.kind}): staging file too small (${st.size}B < ${minBytes}B)`,
        );
      }
      fs.renameSync(stagingPath, finalPath);
      recordInIndex({
        kind: options.kind,
        hash,
        extension: ext,
        byteSize: st.size,
        createdAt: new Date().toISOString(),
        label: options.label,
      });
      return {
        kind: options.kind,
        hash,
        extension: ext,
        filePath: finalPath,
        byteSize: st.size,
        cached: false,
        label: options.label,
      };
    } finally {
      if (fs.existsSync(stagingPath)) {
        try {
          fs.unlinkSync(stagingPath);
        } catch {}
      }
    }
  }

  function importFile(
    kind: MediaCasKind,
    sourcePath: string,
    opts?: { readonly label?: string; readonly extension?: string },
  ): MediaCasEntry {
    const srcAbs = path.resolve(sourcePath);
    const bytes = fs.readFileSync(srcAbs);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const ext = cleanExt(
      opts?.extension ?? (path.extname(srcAbs).slice(1) || 'bin'),
    );
    const finalPath = blobPath(kind, hash, ext);
    let cached = true;
    if (!fs.existsSync(finalPath) || fs.statSync(finalPath).size !== bytes.byteLength) {
      const tmp = `${finalPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, finalPath);
      cached = false;
      recordInIndex({
        kind,
        hash,
        extension: ext,
        byteSize: bytes.byteLength,
        createdAt: new Date().toISOString(),
        label: opts?.label ?? path.basename(srcAbs),
      });
    }
    return {
      kind,
      hash,
      extension: ext,
      filePath: finalPath,
      byteSize: bytes.byteLength,
      cached,
      label: opts?.label ?? path.basename(srcAbs),
    };
  }

  return {
    rootDir: absRoot,
    computeRecipeHash,
    lookup: (k, h, e) => lookup(k, h, e),
    resolveOrBuild,
    importFile,
    readIndex: () => loadIndexMap(),
  };
}
