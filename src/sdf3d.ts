import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  requestHeadlessWebGpu,
  type HeadlessWebGpuOptions,
} from '@holtjs/stage/headless';
import type { WebGpuDeviceLike } from '@holtjs/stage/webgpu';

const GPUBufferUsage_COPY_DST = 0x0008;
const GPUBufferUsage_INDEX = 0x0010;
const GPUBufferUsage_MAP_READ = 0x0001;
const GPUBufferUsage_UNIFORM = 0x0040;
const GPUTextureUsage_COPY_SRC = 0x0001;
const GPUTextureUsage_RENDER_ATTACHMENT = 0x0010;
const GPUShaderStage_FRAGMENT = 0x0002;
const GPUMapMode_READ = 0x0001;

/**
 * Built-in WGSL 3D Signed Distance Field (SDF) & Frosted-Crystal Optical Ray-Marching Prelude:
 * - Infinite-resolution analytic primitives (`sdSphere`, `sdTorusXZ`, `sdDeformedTorusXZ`, `sdCapsule`, `sdSphericalArcLoop`)
 * - Polynomial smooth-minimum (`smin`) & canonical toy character rig (`evalAstroSprout`)
 * - ACES filmic tone mapping & analytic 3D geodesic grid helpers
 */
export const WGSL_SDF3D_STDLIB = /* wgsl */ `
const PI: f32 = 3.14159265359;
const TAU: f32 = 6.28318530718;

struct SdfHit {
  d: f32,
  matId: u32,
};

fn smin(a: f32, b: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (b - a) / max(k, 1e-5), 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

fn sdSphere(p: vec3<f32>, r: f32) -> f32 {
  return length(p) - r;
}

fn sdCapsule(p: vec3<f32>, a: vec3<f32>, b: vec3<f32>, r: f32) -> f32 {
  let pa = p - a;
  let ba = b - a;
  let h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

fn sdRoundBox(p: vec3<f32>, b: vec3<f32>, r: f32) -> f32 {
  let q = abs(p) - b;
  return length(max(q, vec3<f32>(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

fn sdTorusXZ(p: vec3<f32>, majorR: f32, tubeR: f32) -> f32 {
  let q = vec2<f32>(length(p.xz) - majorR, p.y);
  return length(q) - tubeR;
}

fn wrapAngleDiff(a: f32, b: f32) -> f32 {
  var d = (a - b + PI) % TAU;
  if (d < 0.0) { d = d + TAU; }
  return d - PI;
}

// Analytic deformable torus in XZ plane with smooth Gaussian indentation when pinched at collarPhi
fn sdDeformedTorusXZ(
  p: vec3<f32>,
  majorR: f32,
  tubeR: f32,
  collarPhi: f32,
  indentDepth: f32,
  indentWidth: f32,
) -> f32 {
  let phi = atan2(p.z, p.x);
  let dPhi = wrapAngleDiff(phi, collarPhi);
  let groove = indentDepth * exp(-(dPhi * dPhi) / max(indentWidth * indentWidth, 1e-4));
  let q = vec2<f32>(length(p.xz) - majorR, p.y);
  return length(q) - (tubeR - groove);
}

// Exact closed-form Lipschitz-1 3D Euclidean distance to a spherical circle/arc of angular half-span 'halfSpan'
// centered around 'cDir' with orthonormal basis (u1, u2, cDir), where psi = 0 is the anchor point!
fn sdSphericalArcLoop(
  p: vec3<f32>,
  orbitR: f32,
  ropeR: f32,
  cDir: vec3<f32>,
  u1: vec3<f32>,
  u2: vec3<f32>,
  halfSpan: f32,
  maxPsi: f32,
) -> f32 {
  if (halfSpan < 0.004 || maxPsi < 0.004) {
    return 1e5;
  }
  let cosH = cos(halfSpan);
  let sinH = sin(halfSpan);
  let a = dot(p, u1);
  let b = dot(p, u2);
  var psiStar = atan2(b, a);
  if (psiStar < 0.0) { psiStar = psiStar + TAU; }

  var qBest: vec3<f32>;
  if (psiStar <= maxPsi) {
    let dirBest = cDir * cosH + (u1 * cos(psiStar) + u2 * sin(psiStar)) * sinH;
    qBest = dirBest * orbitR;
  } else {
    let q0 = (cDir * cosH + u1 * sinH) * orbitR;
    let qEnd = (cDir * cosH + (u1 * cos(maxPsi) + u2 * sin(maxPsi)) * sinH) * orbitR;
    let d0 = length(p - q0);
    let d1 = length(p - qEnd);
    qBest = select(qEnd, q0, d0 < d1);
  }
  return length(p - qBest) - ropeR;
}

// Material IDs:
// 1 = Character Orange Suit
// 2 = Character White Porcelain Helmet / Boots / Pack
// 3 = Character Dark Visor
// 4 = Character Glowing Eyes / Sprout Leaf
// 5 = Cyan Beacon Stake
// 6 = Golden / Crimson Emissive Rope
// 7 = Studio Floor

// Canonical locked 3D toy mascot ("Astro-Sprout") evaluated in world space given surface frame (origin, right, up, fwd)
fn evalAstroSprout(
  pWorld: vec3<f32>,
  origin: vec3<f32>,
  right: vec3<f32>,
  up: vec3<f32>,
  fwd: vec3<f32>,
  scaleVal: f32,
  walkPhase: f32,
  pulling: f32,
  hop: f32,
) -> SdfHit {
  let rel = (pWorld - origin) / scaleVal;
  let lp = vec3<f32>(dot(rel, right), dot(rel, up), dot(rel, fwd));

  // Bounding sphere early-out for fast ray-marching
  let bound = length(lp - vec3<f32>(0.0, 0.32, 0.0)) - 0.58;
  if (bound > 0.15) {
    return SdfHit(bound * scaleVal, 0u);
  }

  let leanZ = -0.10 * pulling;
  let bobY = abs(sin(walkPhase)) * 0.022 * (1.0 - pulling) + hop * 0.12;
  let q = lp - vec3<f32>(0.0, bobY, leanZ);

  let swing = sin(walkPhase) * 0.055 * (1.0 - pulling);

  // Suit torso + arms (mat 1)
  let dTorso = sdCapsule(q, vec3<f32>(0.0, 0.13, 0.0), vec3<f32>(0.0, 0.25, 0.0), 0.135);
  let armZ = select(swing, 0.11, pulling > 0.2);
  let dArmL = sdCapsule(q, vec3<f32>(-0.14, 0.24, 0.0), vec3<f32>(-0.18, 0.18, armZ), 0.038);
  let dArmR = sdCapsule(q, vec3<f32>(0.14, 0.24, 0.0), vec3<f32>(0.18, 0.18, select(-swing, 0.11, pulling > 0.2)), 0.038);
  let dSuit = smin(dTorso, min(dArmL, dArmR), 0.025);

  // Porcelain white helmet + backpack + boots (mat 2)
  let dHelmet = sdSphere((q - vec3<f32>(0.0, 0.42, 0.0)) * vec3<f32>(0.94, 1.02, 0.98), 0.178);
  let dPack = sdRoundBox(q - vec3<f32>(0.0, 0.22, -0.125), vec3<f32>(0.075, 0.075, 0.042), 0.024);
  let dBootL = sdCapsule(q, vec3<f32>(-0.07, 0.04, -swing), vec3<f32>(-0.07, 0.10, -swing * 0.5), 0.046);
  let dBootR = sdCapsule(q, vec3<f32>(0.07, 0.04, swing), vec3<f32>(0.07, 0.10, swing * 0.5), 0.046);
  let dWhite = min(min(dHelmet, dPack), min(dBootL, dBootR));

  // Glossy dark visor (mat 3)
  let dVisor = sdSphere((q - vec3<f32>(0.0, 0.415, 0.115)) * vec3<f32>(0.95, 1.32, 1.65), 0.132);

  // Glowing eyes + top sprout bulb (mat 4)
  let dEyeL = sdSphere(q - vec3<f32>(-0.052, 0.415, 0.192), 0.021);
  let dEyeR = sdSphere(q - vec3<f32>(0.052, 0.415, 0.192), 0.021);
  let dStem = sdCapsule(q, vec3<f32>(0.0, 0.58, 0.0), vec3<f32>(0.0, 0.65, 0.0), 0.013);
  let dBulb = sdSphere(q - vec3<f32>(0.0, 0.67, 0.0), 0.035);
  let dGlow = min(min(dEyeL, dEyeR), smin(dStem, dBulb, 0.015));

  var best = SdfHit(dSuit, 1u);
  if (dWhite < best.d) { best = SdfHit(dWhite, 2u); }
  if (dVisor < best.d) { best = SdfHit(dVisor, 3u); }
  if (dGlow < best.d) { best = SdfHit(dGlow, 4u); }
  best.d = best.d * scaleVal;
  return best;
}

fn evalBeaconStake(pWorld: vec3<f32>, basePos: vec3<f32>, upDir: vec3<f32>, scaleVal: f32) -> SdfHit {
  let topPos = basePos + upDir * (0.30 * scaleVal);
  let dPost = sdCapsule(pWorld, basePos, topPos, 0.034 * scaleVal);
  let dOrb = sdSphere(pWorld - (basePos + upDir * (0.33 * scaleVal)), 0.058 * scaleVal);
  return SdfHit(smin(dPost, dOrb, 0.02 * scaleVal), 5u);
}

fn acesFilm(x: vec3<f32>) -> vec3<f32> {
  let a = 2.51;
  let b = 0.03;
  let c = 2.43;
  let d = 0.59;
  let e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), vec3<f32>(0.0), vec3<f32>(1.0));
}
`;

export interface WebGpuSdfUniformState {
  readonly timeSec: number;
  readonly durationSec: number;
  /** Up to 12 custom float parameters passed into `u.p0` / `u.p1` / `u.p2` (`vec4<f32>` each). */
  readonly params?: readonly number[];
}

export interface CreateWebGpuSdfRendererOptions {
  readonly width?: number;
  readonly height?: number;
  /** Scene-specific WGSL fragment shader body appended after `WGSL_SDF3D_STDLIB` + `Uniforms` binding `@group(0) @binding(0) var<uniform> u: Uniforms;`. Must define `fn renderPixel(fragCoord: vec2<f32>) -> vec4<f32>`. */
  readonly fragmentBodyWgsl: string;
  readonly gpu?: HeadlessWebGpuOptions;
  readonly device?: WebGpuDeviceLike;
  readonly format?: 'rgba8unorm' | 'bgra8unorm';
}

export interface WebGpuSdfRendererHandle {
  readonly width: number;
  readonly height: number;
  readonly backend: string;
  renderFrameAsync(state: WebGpuSdfUniformState, out?: Uint8Array): Promise<Uint8Array>;
  destroy(): void;
}

/**
 * Compile a zero-browser native WebGPU (`wgpu-native` / Dawn / Browser `navigator.gpu`)
 * 3D Signed Distance Field ray-marching renderer with 16-float uniform block (`64` bytes).
 */
export async function createWebGpuSdfRenderer(
  options: CreateWebGpuSdfRendererOptions,
): Promise<WebGpuSdfRendererHandle> {
  const width = Math.max(16, Math.round(options.width ?? 1280));
  const height = Math.max(16, Math.round(options.height ?? 720));

  let ownedHandle: Awaited<ReturnType<typeof requestHeadlessWebGpu>> = null;
  let device = options.device ?? null;
  let format: 'rgba8unorm' | 'bgra8unorm' = options.format ?? 'rgba8unorm';
  let backend = 'custom-device';

  if (!device) {
    ownedHandle = await requestHeadlessWebGpu(options.gpu);
    if (!ownedHandle) {
      throw new Error(
        'createWebGpuSdfRenderer: no Headless WebGPU driver available (install wgpu-native or Dawn webgpu).',
      );
    }
    device = ownedHandle.device;
    format = ownedHandle.format;
    backend = ownedHandle.backend;
  }

  const fullWgsl = /* wgsl */ `
struct Uniforms {
  frame: vec4<f32>, // (width, height, timeSec, durationSec)
  p0: vec4<f32>,
  p1: vec4<f32>,
  p2: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;

${WGSL_SDF3D_STDLIB}

${options.fragmentBodyWgsl}

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0),
  );
  return vec4<f32>(pos[vid], 0.0, 1.0);
}

@fragment
fn fsMain(@builtin(position) fragPos: vec4<f32>) -> @location(0) vec4<f32> {
  return renderPixel(fragPos.xy);
}
`;

  const shaderModule = device.createShaderModule({ code: fullWgsl });
  const uniformBuffer = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage_UNIFORM | GPUBufferUsage_COPY_DST,
  });
  const indexBuffer = device.createBuffer({
    size: 8,
    usage: GPUBufferUsage_INDEX | GPUBufferUsage_COPY_DST,
  });
  device.queue.writeBuffer(indexBuffer, 0, new Uint16Array([0, 1, 2, 0]));

  const bindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage_FRAGMENT,
        buffer: { type: 'uniform' },
      },
    ],
  });
  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [bindGroupLayout],
  });
  const pipeline = device.createRenderPipeline({
    layout: pipelineLayout,
    vertex: { module: shaderModule, entryPoint: 'vsMain' },
    fragment: {
      module: shaderModule,
      entryPoint: 'fsMain',
      targets: [{ format }],
    },
    primitive: { topology: 'triangle-list' },
  });
  const bindGroup = device.createBindGroup({
    layout: bindGroupLayout,
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  const targetTex = device.createTexture({
    size: [width, height, 1],
    format,
    usage: GPUTextureUsage_RENDER_ATTACHMENT | GPUTextureUsage_COPY_SRC,
  });
  const targetView = targetTex.createView();

  const bytesPerRow = (width * 4 + 255) & ~255;
  const stagingSize = bytesPerRow * height;
  const stagingBuf = device.createBuffer({
    size: stagingSize,
    usage: GPUBufferUsage_MAP_READ | GPUBufferUsage_COPY_DST,
  });
  const stagingRaw = new Uint8Array(stagingSize);
  const uniformF32 = new Float32Array(16);

  async function renderFrameAsync(
    state: WebGpuSdfUniformState,
    out?: Uint8Array,
  ): Promise<Uint8Array> {
    uniformF32.fill(0);
    uniformF32[0] = width;
    uniformF32[1] = height;
    uniformF32[2] = state.timeSec;
    uniformF32[3] = state.durationSec;
    const p = state.params ?? [];
    for (let i = 0; i < Math.min(12, p.length); i++) {
      uniformF32[4 + i] = p[i];
    }
    device!.queue.writeBuffer(uniformBuffer, 0, uniformF32);

    const enc = device!.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [
        {
          view: targetView,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    pass.drawIndexed(3, 1, 0, 0, 0);
    pass.end();

    enc.copyTextureToBuffer(
      { texture: targetTex },
      { buffer: stagingBuf, offset: 0, bytesPerRow, rowsPerImage: height },
      [width, height, 1],
    );
    device!.queue.submit([enc.finish()]);

    const totalOut = width * height * 4;
    const dst = out && out.byteLength >= totalOut ? out : new Uint8Array(totalOut);

    if (typeof device!._readBufferSync === 'function') {
      if (bytesPerRow === width * 4 && format !== 'bgra8unorm') {
        device!._readBufferSync(stagingBuf, dst, totalOut);
        return dst;
      }
      device!._readBufferSync(stagingBuf, stagingRaw, stagingSize);
    } else {
      await stagingBuf.mapAsync(GPUMapMode_READ, 0, stagingSize);
      try {
        stagingRaw.set(new Uint8Array(stagingBuf.getMappedRange(0, stagingSize)));
      } finally {
        stagingBuf.unmap();
      }
    }

    const rowBytes = width * 4;
    const isBgra = format === 'bgra8unorm';
    for (let y = 0; y < height; y++) {
      const sOff = y * bytesPerRow;
      const dOff = y * rowBytes;
      if (!isBgra) {
        dst.set(stagingRaw.subarray(sOff, sOff + rowBytes), dOff);
      } else {
        for (let x = 0; x < rowBytes; x += 4) {
          dst[dOff + x] = stagingRaw[sOff + x + 2];
          dst[dOff + x + 1] = stagingRaw[sOff + x + 1];
          dst[dOff + x + 2] = stagingRaw[sOff + x];
          dst[dOff + x + 3] = stagingRaw[sOff + x + 3];
        }
      }
    }
    return dst;
  }

  return {
    width,
    height,
    backend,
    renderFrameAsync,
    destroy() {
      try { stagingBuf.destroy?.(); } catch {}
      try { targetTex.destroy?.(); } catch {}
      try { indexBuffer.destroy?.(); } catch {}
      try { uniformBuffer.destroy?.(); } catch {}
      ownedHandle?.destroy();
    },
  };
}

export interface RenderSdfSceneToMp4Options {
  readonly renderer: WebGpuSdfRendererHandle;
  readonly outputPath: string;
  readonly durationSec: number;
  readonly fps?: number;
  readonly crf?: number;
  readonly ffmpegPath?: string;
  readonly buildParams?: (timeSec: number, frameIndex: number) => readonly number[];
}

/**
 * Stream deterministic 60fps native WebGPU SDF frames directly into `ffmpeg` (`H.264 +faststart`)
 * with zero temporary PNG files and zero browser process.
 */
export async function renderSdfSceneToMp4(
  options: RenderSdfSceneToMp4Options,
): Promise<{ readonly totalFrames: number; readonly outputPath: string }> {
  const fps = options.fps ?? 60;
  const totalFrames = Math.max(1, Math.round(options.durationSec * fps));
  const ffmpegBin = options.ffmpegPath ?? 'ffmpeg';
  const outAbs = path.resolve(options.outputPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const { width, height } = options.renderer;
  const frameBuf = new Uint8Array(width * height * 4);

  await new Promise<void>((resolve, reject) => {
    const ff = spawn(
      ffmpegBin,
      [
        '-y',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        '-s',
        `${width}x${height}`,
        '-r',
        String(fps),
        '-i',
        'pipe:0',
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        String(options.crf ?? 18),
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        outAbs,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );

    let stderrTxt = '';
    ff.stderr.on('data', (d) => {
      stderrTxt += d.toString();
    });
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderrTxt.slice(-300)}`));
    });

    (async () => {
      for (let f = 0; f < totalFrames; f++) {
        const tSec = f / fps;
        const params = options.buildParams ? options.buildParams(tSec, f) : [];
        await options.renderer.renderFrameAsync(
          { timeSec: tSec, durationSec: options.durationSec, params },
          frameBuf,
        );
        if (!ff.stdin.write(frameBuf)) {
          await new Promise<void>((r) => ff.stdin.once('drain', r));
        }
      }
      ff.stdin.end();
    })().catch((err) => {
      ff.kill('SIGKILL');
      reject(err);
    });
  });

  return { totalFrames, outputPath: outAbs };
}
