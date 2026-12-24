/**
 * WebGL2 renderer.
 *
 * Passes, in order: sky (no depth) -> opaque terrain -> cutout terrain (alpha test) ->
 * selection outline -> translucent terrain (blended, back to front, no depth writes).
 *
 * - One vertex buffer per section per layer; all share a single index buffer and one array
 *   texture, so a frame is a few state changes plus one draw call per visible section layer.
 * - Sections are frustum- and distance-culled on the CPU.
 * - Floating origin: the camera is always at (0,0,0) in view space and each section is drawn at
 *   (sectionOrigin - cameraPosition), computed in double precision, so precision does not
 *   degrade far from the world origin.
 *
 * The renderer only presents state; it never changes the simulation.
 */
import { chunkKey } from '../../core/coords.ts';
import { GameError } from '../../core/errors.ts';
import { getLogger } from '../../core/log.ts';
import { VERTEX_BYTES, type LayerMesh, type MeshOutput } from '../mesh/mesher.ts';
import { boxInFrustum, cameraBasis, frustumPlanes, multiply, perspective, viewRotation } from './mat4.ts';
import { CHUNK_FS, CHUNK_VS, DECAL_FS, DECAL_VS, LINE_FS, LINE_VS, SHADOW_FS, SKY_FS, SKY_VS } from './shaders.ts';
import { DECAL_FLOATS, DECAL_TEXTURE, SLOT_H, SLOT_W, type DecalFrame, type DecalUpload } from './decals.ts';
import type { SkyState } from './sky.ts';
import { TILE } from './textureGen.ts';

const log = getLogger('render');
const MAX_QUADS_PER_LAYER = 48_000;
/** Cast shadows: size of the depth picture, and how far around the camera it reaches. */
const SHADOW_SIZE = 2048;
const SHADOW_RADIUS = 60;
const SHADOW_DEPTH = 180;
const CLOUD_HEIGHT = 172;
/** Turns on the parts of the terrain shader that basic graphics do without. */
const fancy = (source: string): string => source.replace('#version 300 es\n', '#version 300 es\n#define FANCY\n');

export interface FrameState {
  /** Camera position in world space (double precision). */
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  fovDegrees: number;
  /** In chunks. */
  renderDistance: number;
  /** Seconds, for animation only. */
  time: number;
  sky: SkyState;
  /** Overrides fog when the camera is inside a fluid. */
  submerged: { color: [number, number, number]; density: number } | null;
  gamma: number;
  reducedMotion: boolean;
  /** Draws the outline of the targeted block in a colour that stands out. */
  highContrast: boolean;
  shadows: boolean;
  fancyWater: boolean;
  ambientOcclusion: boolean;
  /** How much of the sky is clouded, 0 for none. */
  clouds: number;
  /** How wet the ground is, 0..1, and how much rain hangs in the air. */
  wet: number;
  rain: number;
  /** Light of a torch in the player's hands, 0..1. */
  heldLight: number;
  /** The item in the player's hand, in view space. */
  hand?: DynamicMesh | null;
  /** World-space selection boxes [minX,minY,minZ,maxX,maxY,maxZ,...] or null. */
  selection: number[] | null;
  /** The world border (a square of half-size radius around x, z), drawn when the camera is near it. */
  border?: { x: number; z: number; radius: number } | null;
  /** Per-frame geometry drawn with the cutout pass (dropped items). */
  entities?: DynamicMesh | null;
  /** Per-frame geometry drawn blended on top (breaking cracks). */
  overlay?: DynamicMesh | null;
  /** Sign text and banner cloth quads (positions relative to the camera). */
  decals?: DecalFrame | null;
}

export interface DynamicMesh {
  data: ArrayBuffer;
  quads: number;
  originX: number;
  originY: number;
  originZ: number;
}

export interface RenderStats {
  drawCalls: number;
  triangles: number;
  sectionsVisible: number;
  sectionsTotal: number;
  /** Bytes of vertex data currently on the GPU. */
  vertexBytes: number;
}

interface LayerBuffers {
  vao: WebGLVertexArrayObject;
  vbo: WebGLBuffer;
  quads: number;
  bytes: number;
}

interface SectionMesh {
  cx: number;
  sy: number;
  cz: number;
  layers: (LayerBuffers | null)[];
  distance: number;
}

const compile = (gl: WebGL2RenderingContext, type: number, source: string, name: string): WebGLShader => {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? '';
    throw new GameError(`Shader "${name}" failed to compile:\n${info}`, {
      subsystem: 'render',
      code: 'render.shader_compile',
      severity: 'fatal',
      recovery: 'Update your graphics driver or browser. If this persists, report the message above.',
    });
  }
  return shader;
};

class Program {
  readonly program: WebGLProgram;
  private readonly gl: WebGL2RenderingContext;
  private readonly locations = new Map<string, WebGLUniformLocation | null>();

  constructor(gl: WebGL2RenderingContext, name: string, vs: string, fs: string) {
    this.gl = gl;
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vs, `${name}.vert`));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fs, `${name}.frag`));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new GameError(`Shader program "${name}" failed to link:\n${gl.getProgramInfoLog(program) ?? ''}`, {
        subsystem: 'render',
        code: 'render.shader_link',
        severity: 'fatal',
      });
    }
    this.program = program;
  }

  loc(name: string): WebGLUniformLocation | null {
    let l = this.locations.get(name);
    if (l === undefined) {
      l = this.gl.getUniformLocation(this.program, name);
      this.locations.set(name, l);
    }
    return l;
  }
}

export class Renderer {
  readonly gl: WebGL2RenderingContext;
  private readonly canvas: HTMLCanvasElement;
  /** The terrain shader without extras: cheaper, and what is left if the full one does not compile. */
  private readonly basicProgram: Program;
  private fancyProgram: Program | null = null;
  private fancyFailed = false;
  /** Which of the two is drawing this frame. */
  private chunkProgram: Program;
  private shadow: { program: Program; texture: WebGLTexture; buffer: WebGLFramebuffer } | null = null;
  private readonly skyProgram: Program;
  private readonly lineProgram: Program;
  private readonly decalProgram: Program;
  private readonly decalTexture: WebGLTexture;
  private readonly decalVao: WebGLVertexArrayObject;
  private readonly decalVbo: WebGLBuffer;
  private readonly texture: WebGLTexture;
  private readonly indexBuffer: WebGLBuffer;
  private readonly skyVao: WebGLVertexArrayObject;
  private readonly lineVao: WebGLVertexArrayObject;
  private readonly lineVbo: WebGLBuffer;
  /** Reusable buffers for per-frame geometry: [0] entities, [1] overlay, [2] the hand. */
  private readonly dynamic: LayerBuffers[] = [];
  private readonly sections = new Map<number, SectionMesh>();
  private readonly minY: number;
  private vertexBytes = 0;
  private contextLost = false;
  /** Scratch list reused every frame to avoid garbage. */
  private readonly visible: SectionMesh[] = [];
  /** The graphics driver gave up; nothing more can be drawn. */
  onLost: (() => void) | null = null;
  /** The last frame's camera-relative view-projection (for screen-space overlays). */
  lastViewProj: Float32Array | null = null;
  stats: RenderStats = { drawCalls: 0, triangles: 0, sectionsVisible: 0, sectionsTotal: 0, vertexBytes: 0 };

  constructor(canvas: HTMLCanvasElement, tiles: readonly Uint8ClampedArray[], minY: number, anisotropy = 1) {
    this.canvas = canvas;
    this.minY = minY;
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' });
    if (!gl) {
      throw new GameError('WebGL2 is not available', {
        subsystem: 'render',
        code: 'render.no_webgl2',
        severity: 'fatal',
        recovery: 'Enable hardware acceleration or use a current version of Chrome, Edge, Firefox or Safari.',
      });
    }
    this.gl = gl;
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.contextLost = true;
      log.error('WebGL context lost');
      this.onLost?.();
    });

    this.chunkProgram = this.basicProgram = new Program(gl, 'chunk', CHUNK_VS, CHUNK_FS);
    this.skyProgram = new Program(gl, 'sky', SKY_VS, SKY_FS);
    this.lineProgram = new Program(gl, 'line', LINE_VS, LINE_FS);

    // Array texture: one layer per tile, so greedy quads can repeat a tile without atlas bleeding.
    this.texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 5, gl.RGBA8, TILE, TILE, Math.max(1, tiles.length));
    tiles.forEach((tile, layer) => {
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, TILE, TILE, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(tile.buffer, tile.byteOffset, tile.byteLength));
    });
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, 4);
    this.setAnisotropy(anisotropy);

    // Shared quad index pattern.
    const indices = new Uint32Array(MAX_QUADS_PER_LAYER * 6);
    for (let q = 0; q < MAX_QUADS_PER_LAYER; q++) {
      const v = q * 4;
      indices.set([v, v + 1, v + 2, v, v + 2, v + 3], q * 6);
    }
    this.indexBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    this.skyVao = gl.createVertexArray()!;
    this.lineVao = gl.createVertexArray()!;
    this.lineVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
    gl.bindVertexArray(null);
    for (let i = 0; i < 3; i++) this.dynamic.push(this.createLayer());

    // Decals: a plain 2D texture of per-block images, filled in slot by slot.
    this.decalProgram = new Program(gl, 'decal', DECAL_VS, DECAL_FS);
    this.decalTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.decalTexture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, DECAL_TEXTURE, DECAL_TEXTURE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.decalVao = gl.createVertexArray()!;
    this.decalVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.decalVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.decalVbo);
    const stride = DECAL_FLOATS * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 20);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bindVertexArray(null);
  }

  /** True once this device turned out not to manage the full effects. */
  get limited(): boolean {
    return this.fancyFailed;
  }

  /** The full terrain shader and the shadow picture, made when first wanted. Null where they do not work. */
  private fancyParts(): Program | null {
    if (this.fancyProgram || this.fancyFailed) return this.fancyProgram;
    const gl = this.gl;
    try {
      const program = new Program(gl, 'chunk-fancy', fancy(CHUNK_VS), fancy(CHUNK_FS));
      const depth = new Program(gl, 'shadow', CHUNK_VS, SHADOW_FS);
      const texture = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, SHADOW_SIZE, SHADOW_SIZE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.activeTexture(gl.TEXTURE0);
      const buffer = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texture, 0);
      gl.drawBuffers([gl.NONE]);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!ok) throw new Error('shadow framebuffer incomplete');
      this.shadow = { program: depth, texture, buffer };
      this.fancyProgram = program;
    } catch (e) {
      this.fancyFailed = true;
      log.error('Full graphics effects are not available here; using the basic ones', { message: (e as Error).message });
    }
    return this.fancyProgram;
  }

  /**
   * Draws the depth of everything near the camera as the sun sees it. Returns the matrix that takes
   * camera-relative positions into that picture. It moves in whole pixels, so edges do not crawl
   * while walking.
   */
  private drawShadows(frame: FrameState): Float32Array {
    const gl = this.gl;
    const s = this.shadow!;
    // The sun moves in small steps, for the same reason.
    const raw = frame.sky.sunDir.map((v) => Math.round(v * 200) / 200);
    const len = Math.hypot(raw[0]!, raw[1]!, raw[2]!);
    const d = raw.map((v) => v / len);
    const flat = Math.hypot(d[1]!, d[2]!);
    const right = [0, d[2]! / flat, -d[1]! / flat];
    const up = [right[1]! * d[2]! - right[2]! * d[1]!, right[2]! * d[0]!, -right[1]! * d[0]!];
    const texel = (SHADOW_RADIUS * 2) / SHADOW_SIZE;
    const snap = (axis: number[]): number => {
      const at = frame.x * axis[0]! + frame.y * axis[1]! + frame.z * axis[2]!;
      return Math.round(at / texel) * texel - at;
    };
    const m = new Float32Array(16);
    for (let i = 0; i < 3; i++) {
      m[i * 4] = right[i]! / SHADOW_RADIUS;
      m[i * 4 + 1] = up[i]! / SHADOW_RADIUS;
      m[i * 4 + 2] = -d[i]! / SHADOW_DEPTH;
    }
    m[12] = -snap(right) / SHADOW_RADIUS;
    m[13] = -snap(up) / SHADOW_RADIUS;
    m[15] = 1;

    gl.bindFramebuffer(gl.FRAMEBUFFER, s.buffer);
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(2.5, 6);
    const p = s.program;
    gl.useProgram(p.program);
    gl.uniformMatrix4fv(p.loc('uViewProj'), false, m);
    gl.uniform1f(p.loc('uTime'), frame.time);
    gl.uniform1f(p.loc('uMotion'), frame.reducedMotion ? 0 : 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.uniform1i(p.loc('uTex'), 0);
    const planes = frustumPlanes(m);
    for (const layer of [0, 1]) {
      gl.uniform1f(p.loc('uAlphaTest'), layer === 0 ? 0 : 0.4);
      for (const mesh of this.sections.values()) {
        const buffers = mesh.layers[layer];
        if (!buffers) continue;
        const ox = mesh.cx * 16 - frame.x, oy = this.minY + mesh.sy * 16 - frame.y, oz = mesh.cz * 16 - frame.z;
        if (!boxInFrustum(planes, ox, oy, oz, ox + 16, oy + 16, oz + 16)) continue;
        gl.uniform3f(p.loc('uOffset'), ox, oy, oz);
        gl.uniform3f(p.loc('uWorldMod'), (((mesh.cx * 16) % 64) + 64) % 64, (mesh.sy * 16) % 64, (((mesh.cz * 16) % 64) + 64) % 64);
        gl.bindVertexArray(buffers.vao);
        gl.drawElements(gl.TRIANGLES, buffers.quads * 6, gl.UNSIGNED_INT, 0);
        this.stats.drawCalls++;
      }
    }
    this.chunkProgram = p;
    this.drawDynamic(0, frame.entities, frame);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    return m;
  }

  /** Copies freshly painted decal images into their slots. */
  uploadDecals(uploads: DecalUpload[]): void {
    if (uploads.length === 0) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.decalTexture);
    const cols = DECAL_TEXTURE / SLOT_W;
    for (const u of uploads) gl.texSubImage2D(gl.TEXTURE_2D, 0, (u.slot % cols) * SLOT_W, Math.floor(u.slot / cols) * SLOT_H, gl.RGBA, gl.UNSIGNED_BYTE, u.image);
    uploads.length = 0;
  }

  private drawDecals(frame: FrameState, viewProj: Float32Array, fogColor: ArrayLike<number>, fogStart: number, fogEnd: number): void {
    const d = frame.decals;
    if (!d || d.quads === 0) return;
    const gl = this.gl;
    const p = this.decalProgram;
    gl.useProgram(p.program);
    gl.uniformMatrix4fv(p.loc('uViewProj'), false, viewProj);
    gl.uniform1f(p.loc('uSkyLight'), frame.sky.skyLight);
    gl.uniform3fv(p.loc('uAmbient'), frame.sky.ambient);
    gl.uniform1f(p.loc('uGlow'), frame.sky.glow);
    gl.uniform3f(p.loc('uFogColor'), fogColor[0]!, fogColor[1]!, fogColor[2]!);
    gl.uniform2f(p.loc('uFog'), fogStart, fogEnd);
    gl.uniform1f(p.loc('uGamma'), frame.gamma);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.decalTexture);
    gl.uniform1i(p.loc('uTex'), 1);
    gl.bindVertexArray(this.decalVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.decalVbo);
    gl.bufferData(gl.ARRAY_BUFFER, d.data.subarray(0, d.quads * 4 * DECAL_FLOATS), gl.STREAM_DRAW);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(-1, -2);
    gl.drawElements(gl.TRIANGLES, d.quads * 6, gl.UNSIGNED_INT, 0);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.enable(gl.CULL_FACE);
    gl.activeTexture(gl.TEXTURE0);
    this.stats.drawCalls++;
    this.stats.triangles += d.quads * 2;
  }

  /** A vertex array + buffer configured for the chunk vertex format. */
  private createLayer(): LayerBuffers {
    const gl = this.gl;
    const layer: LayerBuffers = { vao: gl.createVertexArray()!, vbo: gl.createBuffer()!, quads: 0, bytes: 0 };
    gl.bindVertexArray(layer.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, layer.vbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.UNSIGNED_SHORT, false, VERTEX_BYTES, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.UNSIGNED_SHORT, false, VERTEX_BYTES, 6);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.UNSIGNED_SHORT, false, VERTEX_BYTES, 8);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, VERTEX_BYTES, 12);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 4, gl.UNSIGNED_BYTE, true, VERTEX_BYTES, 16);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bindVertexArray(null);
    return layer;
  }

  /** Uploads and draws one per-frame mesh with the chunk program already bound. */
  private drawDynamic(index: number, mesh: DynamicMesh | null | undefined, frame: FrameState): void {
    if (!mesh || mesh.quads === 0) return;
    const gl = this.gl;
    const layer = this.dynamic[index]!;
    gl.bindVertexArray(layer.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, layer.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(mesh.data, 0, mesh.quads * 4 * VERTEX_BYTES), gl.STREAM_DRAW);
    const p = this.chunkProgram;
    gl.uniform3f(p.loc('uOffset'), mesh.originX - frame.x, mesh.originY - frame.y, mesh.originZ - frame.z);
    gl.uniform3f(p.loc('uWorldMod'), 0, 0, 0);
    gl.drawElements(gl.TRIANGLES, mesh.quads * 6, gl.UNSIGNED_INT, 0);
    this.stats.drawCalls++;
    this.stats.triangles += mesh.quads * 2;
  }

  setAnisotropy(level: number): void {
    const gl = this.gl;
    const ext = gl.getExtension('EXT_texture_filter_anisotropic');
    if (!ext) return;
    const max = gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.texParameterf(gl.TEXTURE_2D_ARRAY, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.max(1, Math.min(max, level)));
  }

  /** Matches the drawing buffer to the canvas' displayed size. Returns true if it changed. */
  resize(pixelRatio: number): boolean {
    const w = Math.max(1, Math.floor(this.canvas.clientWidth * pixelRatio));
    const h = Math.max(1, Math.floor(this.canvas.clientHeight * pixelRatio));
    if (this.canvas.width === w && this.canvas.height === h) return false;
    this.canvas.width = w;
    this.canvas.height = h;
    return true;
  }

  private static sectionKey(cx: number, sy: number, cz: number): number {
    return chunkKey(cx, cz) * 64 + sy;
  }

  private uploadLayer(mesh: LayerMesh, previous: LayerBuffers | null): LayerBuffers | null {
    const gl = this.gl;
    if (mesh.quads === 0) {
      if (previous) this.freeLayer(previous);
      return null;
    }
    let quads = mesh.quads;
    if (quads > MAX_QUADS_PER_LAYER) {
      log.warn('Section mesh exceeds the per-layer quad limit; excess geometry dropped', { quads });
      quads = MAX_QUADS_PER_LAYER;
    }
    const layer = previous ?? { vao: gl.createVertexArray()!, vbo: gl.createBuffer()!, quads: 0, bytes: 0 };
    gl.bindVertexArray(layer.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, layer.vbo);
    const bytes = quads * 4 * VERTEX_BYTES;
    gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(mesh.data, 0, bytes), gl.STATIC_DRAW);
    if (!previous) {
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.UNSIGNED_SHORT, false, VERTEX_BYTES, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 1, gl.UNSIGNED_SHORT, false, VERTEX_BYTES, 6);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 2, gl.UNSIGNED_SHORT, false, VERTEX_BYTES, 8);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, VERTEX_BYTES, 12);
      gl.enableVertexAttribArray(4);
      gl.vertexAttribPointer(4, 4, gl.UNSIGNED_BYTE, true, VERTEX_BYTES, 16);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    }
    gl.bindVertexArray(null);
    this.vertexBytes += bytes - layer.bytes;
    layer.quads = quads;
    layer.bytes = bytes;
    return layer;
  }

  private freeLayer(layer: LayerBuffers): void {
    this.gl.deleteVertexArray(layer.vao);
    this.gl.deleteBuffer(layer.vbo);
    this.vertexBytes -= layer.bytes;
  }

  /** Replaces the geometry of one section. Empty output removes it. */
  setSectionMesh(cx: number, sy: number, cz: number, out: MeshOutput): void {
    if (this.contextLost) return;
    const key = Renderer.sectionKey(cx, sy, cz);
    const existing = this.sections.get(key);
    const layers = [
      this.uploadLayer(out.opaque, existing?.layers[0] ?? null),
      this.uploadLayer(out.cutout, existing?.layers[1] ?? null),
      this.uploadLayer(out.translucent, existing?.layers[2] ?? null),
    ];
    if (!layers[0] && !layers[1] && !layers[2]) {
      this.sections.delete(key);
      return;
    }
    if (existing) existing.layers = layers;
    else this.sections.set(key, { cx, sy, cz, layers, distance: 0 });
  }

  removeChunk(cx: number, cz: number, sectionCount: number): void {
    for (let sy = 0; sy < sectionCount; sy++) {
      const key = Renderer.sectionKey(cx, sy, cz);
      const mesh = this.sections.get(key);
      if (!mesh) continue;
      for (const layer of mesh.layers) if (layer) this.freeLayer(layer);
      this.sections.delete(key);
    }
  }

  clear(): void {
    for (const mesh of this.sections.values()) for (const layer of mesh.layers) if (layer) this.freeLayer(layer);
    this.sections.clear();
  }

  render(frame: FrameState): RenderStats {
    const gl = this.gl;
    const stats = this.stats;
    stats.drawCalls = 0;
    stats.triangles = 0;
    stats.sectionsVisible = 0;
    stats.sectionsTotal = this.sections.size;
    stats.vertexBytes = this.vertexBytes;
    if (this.contextLost) return stats;

    const width = this.canvas.width;
    const height = this.canvas.height;
    gl.viewport(0, 0, width, height);
    const aspect = width / height;
    const fov = (frame.fovDegrees * Math.PI) / 180;
    const far = frame.renderDistance * 16 * 1.25 + 96;
    const basis = cameraBasis(frame.yaw, frame.pitch);
    const viewProj = multiply(perspective(fov, aspect, 0.06, far), viewRotation(basis));
    this.lastViewProj = viewProj;
    const sky = frame.sky;
    const fogColor = frame.submerged ? frame.submerged.color : sky.fog;
    const fogEnd = frame.submerged ? frame.submerged.density : (frame.renderDistance * 16 - 4) * (1 - 0.15 * frame.rain);
    const fogStart = frame.submerged ? 0.5 : fogEnd * (0.62 - 0.5 * frame.rain);

    // The sun has to be well up: at the horizon shadows would be endless.
    const sunUp = Math.min(1, Math.max(0, (sky.sunDir[1] - 0.08) / 0.2)) * Math.min(1, Math.max(0, (sky.skyLight - 0.3) / 0.4)) * (1 - 0.8 * frame.rain);
    const wantShadows = frame.shadows && sunUp > 0 && !frame.submerged;
    const full = frame.shadows || frame.fancyWater ? this.fancyParts() : null;
    const shadowMatrix = full && wantShadows ? this.drawShadows(frame) : null;
    this.chunkProgram = full ?? this.basicProgram;

    /* ---- sky ---- */
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    if (frame.submerged) {
      const g = 1 / frame.gamma;
      gl.clearColor(fogColor[0] ** g, fogColor[1] ** g, fogColor[2] ** g, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else {
      const p = this.skyProgram;
      gl.useProgram(p.program);
      gl.uniform3fv(p.loc('uForward'), basis.forward);
      gl.uniform3fv(p.loc('uRight'), basis.right);
      gl.uniform3fv(p.loc('uUp'), basis.up);
      const t = Math.tan(fov / 2);
      gl.uniform2f(p.loc('uTan'), t * aspect, t);
      gl.uniform3fv(p.loc('uZenith'), sky.zenith);
      gl.uniform3fv(p.loc('uHorizon'), sky.horizon);
      gl.uniform3fv(p.loc('uSunDir'), sky.sunDir);
      gl.uniform3fv(p.loc('uMoonDir'), sky.moonDir);
      gl.uniform1f(p.loc('uMoonPhase'), sky.moonPhase);
      gl.uniform1f(p.loc('uStars'), sky.stars);
      gl.uniform1f(p.loc('uSunGlow'), sky.sunGlow);
      gl.uniform1f(p.loc('uGamma'), frame.gamma);
      gl.uniform1f(p.loc('uTime'), frame.reducedMotion ? 0 : frame.time);
      const drift = frame.reducedMotion ? 0 : frame.time * 1.6;
      const wrap = (v: number): number => ((v % 32768) + 32768) % 32768;
      gl.uniform4f(p.loc('uCloud'), CLOUD_HEIGHT - frame.y, wrap(frame.x + drift), wrap(frame.z), frame.clouds);
      gl.uniform1f(p.loc('uDaylight'), Math.max(0, (sky.skyLight - 0.22) / 0.78));
      gl.bindVertexArray(this.skyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      stats.drawCalls++;
    }

    /* ---- visibility ---- */
    const planes = frustumPlanes(viewProj);
    const visible = this.visible;
    visible.length = 0;
    const maxDist = frame.renderDistance * 16 + 16;
    for (const mesh of this.sections.values()) {
      const ox = mesh.cx * 16 - frame.x;
      const oy = this.minY + mesh.sy * 16 - frame.y;
      const oz = mesh.cz * 16 - frame.z;
      const hx = ox + 8;
      const hz = oz + 8;
      if (hx * hx + hz * hz > maxDist * maxDist) continue;
      if (!boxInFrustum(planes, ox, oy, oz, ox + 16, oy + 16, oz + 16)) continue;
      mesh.distance = hx * hx + (oy + 8) * (oy + 8) + hz * hz;
      visible.push(mesh);
    }
    visible.sort((a, b) => a.distance - b.distance);
    stats.sectionsVisible = visible.length;

    /* ---- terrain ---- */
    const p = this.chunkProgram;
    gl.useProgram(p.program);
    gl.uniformMatrix4fv(p.loc('uViewProj'), false, viewProj);
    gl.uniform1f(p.loc('uTime'), frame.time);
    gl.uniform1f(p.loc('uMotion'), frame.reducedMotion ? 0 : 1);
    gl.uniform3fv(p.loc('uSunDir'), sky.sunDir[1] > 0 ? sky.sunDir : sky.moonDir);
    gl.uniform1f(p.loc('uSkyLight'), sky.skyLight);
    gl.uniform3fv(p.loc('uAmbient'), sky.ambient);
    gl.uniform1f(p.loc('uGlow'), sky.glow);
    gl.uniform3fv(p.loc('uFogColor'), fogColor);
    gl.uniform2f(p.loc('uFog'), fogStart, fogEnd);
    gl.uniform1f(p.loc('uGamma'), frame.gamma);
    gl.uniform1f(p.loc('uAnimate'), 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.uniform1i(p.loc('uTex'), 0);
    gl.uniform1f(p.loc('uAo'), frame.ambientOcclusion ? 1 : 0);
    gl.uniform1f(p.loc('uWet'), frame.wet);
    gl.uniform1f(p.loc('uHeld'), frame.heldLight);
    if (full) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.shadow!.texture);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(p.loc('uShadowMap'), 2);
      gl.uniform1f(p.loc('uShadow'), shadowMatrix ? sunUp : 0);
      gl.uniformMatrix4fv(p.loc('uShadowMatrix'), false, shadowMatrix ?? viewProj);
      gl.uniform3fv(p.loc('uZenith'), sky.zenith);
      gl.uniform1f(p.loc('uWater'), 0);
    }
    const uOffset = p.loc('uOffset');
    const uWorldMod = p.loc('uWorldMod');

    const drawLayer = (index: number, backToFront: boolean): void => {
      const n = visible.length;
      for (let i = 0; i < n; i++) {
        const mesh = visible[backToFront ? n - 1 - i : i]!;
        const layer = mesh.layers[index];
        if (!layer) continue;
        gl.uniform3f(uOffset, mesh.cx * 16 - frame.x, this.minY + mesh.sy * 16 - frame.y, mesh.cz * 16 - frame.z);
        gl.uniform3f(uWorldMod, (((mesh.cx * 16) % 64) + 64) % 64, (mesh.sy * 16) % 64, (((mesh.cz * 16) % 64) + 64) % 64);
        gl.bindVertexArray(layer.vao);
        gl.drawElements(gl.TRIANGLES, layer.quads * 6, gl.UNSIGNED_INT, 0);
        stats.drawCalls++;
        stats.triangles += layer.quads * 2;
      }
    };

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.uniform1f(p.loc('uAlphaTest'), 0);
    drawLayer(0, false);
    gl.uniform1f(p.loc('uAlphaTest'), 0.4);
    drawLayer(1, false);
    // Dropped items are small models: draw both faces so thin sprites never vanish edge-on.
    gl.disable(gl.CULL_FACE);
    this.drawDynamic(0, frame.entities, frame);
    gl.enable(gl.CULL_FACE);
    this.drawDecals(frame, viewProj, fogColor, fogStart, fogEnd);

    /* ---- selection outline ---- */
    if (frame.selection && frame.selection.length >= 6) this.drawSelection(frame, viewProj);
    if (frame.border) this.drawBorder(frame, viewProj);

    /* ---- translucent ---- */
    gl.useProgram(p.program);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.uniform1f(p.loc('uAlphaTest'), 0.02);
    gl.uniform1f(p.loc('uAnimate'), frame.reducedMotion ? 0 : 1);
    if (full) gl.uniform1f(p.loc('uWater'), frame.fancyWater && !frame.submerged ? 1 : 0);
    drawLayer(2, true);
    if (full) gl.uniform1f(p.loc('uWater'), 0);
    gl.uniform1f(p.loc('uAnimate'), 0);
    // Cracks sit on the block surface; a small depth offset keeps them from flickering.
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(-1, -2);
    // Overlay quads are seen from outside only (the camera is never inside the mined block), so
    // winding does not matter; skipping culling keeps the geometry code simple.
    gl.disable(gl.CULL_FACE);
    this.drawDynamic(1, frame.overlay, frame);
    gl.enable(gl.CULL_FACE);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    if (frame.hand) {
      // In front of everything, however close the wall is.
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.disable(gl.CULL_FACE);
      gl.uniformMatrix4fv(p.loc('uViewProj'), false, perspective((65 * Math.PI) / 180, aspect, 0.05, 10));
      gl.uniform1f(p.loc('uAlphaTest'), 0.4);
      if (full) gl.uniform1f(p.loc('uShadow'), 0);
      this.drawDynamic(2, { ...frame.hand, originX: frame.x + frame.hand.originX, originY: frame.y + frame.hand.originY, originZ: frame.z + frame.hand.originZ }, frame);
      gl.enable(gl.CULL_FACE);
    }
    gl.bindVertexArray(null);
    return stats;
  }

  private drawSelection(frame: FrameState, viewProj: Float32Array): void {
    const gl = this.gl;
    const boxes = frame.selection!;
    const ox = Math.floor(frame.x);
    const oy = Math.floor(frame.y);
    const oz = Math.floor(frame.z);
    const verts: number[] = [];
    const e = 0.002;
    for (let i = 0; i + 5 < boxes.length; i += 6) {
      const x0 = boxes[i]! - ox - e, y0 = boxes[i + 1]! - oy - e, z0 = boxes[i + 2]! - oz - e;
      const x1 = boxes[i + 3]! - ox + e, y1 = boxes[i + 4]! - oy + e, z1 = boxes[i + 5]! - oz + e;
      const c = [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]];
      for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) verts.push(...c[a!]!, ...c[b!]!);
    }
    const p = this.lineProgram;
    gl.useProgram(p.program);
    gl.uniformMatrix4fv(p.loc('uViewProj'), false, viewProj);
    gl.uniform3f(p.loc('uOffset'), ox - frame.x, oy - frame.y, oz - frame.z);
    if (frame.highContrast) gl.uniform4f(p.loc('uColor'), 1, 0.9, 0.1, 1);
    else gl.uniform4f(p.loc('uColor'), 0.04, 0.04, 0.05, 0.85);
    gl.bindVertexArray(this.lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.DYNAMIC_DRAW);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.LINES, 0, verts.length / 3);
    gl.disable(gl.BLEND);
    this.stats.drawCalls++;
  }

  /**
   * The world border: a grid of glowing lines on each side of the square that the camera is
   * within BORDER_SHOW blocks of, fading in as it gets closer. Only the patch around the camera
   * is drawn, so the cost does not depend on the size of the border.
   */
  private drawBorder(frame: FrameState, viewProj: Float32Array): void {
    const b = frame.border!;
    const SHOW = 24;
    const SPAN = 28;
    const ox = Math.floor(frame.x), oy = Math.floor(frame.y), oz = Math.floor(frame.z);
    const x0 = b.x - b.radius, x1 = b.x + b.radius, z0 = b.z - b.radius, z1 = b.z + b.radius;
    const sides: { axis: 'x' | 'z'; at: number; d: number }[] = [
      { axis: 'x', at: x0, d: frame.x - x0 },
      { axis: 'x', at: x1, d: x1 - frame.x },
      { axis: 'z', at: z0, d: frame.z - z0 },
      { axis: 'z', at: z1, d: z1 - frame.z },
    ];
    const gl = this.gl;
    const p = this.lineProgram;
    let used = false;
    for (const side of sides) {
      if (side.d > SHOW || side.d < -SHOW) continue;
      const along = side.axis === 'x' ? frame.z : frame.x;
      const lo = Math.max(side.axis === 'x' ? z0 : x0, Math.floor(along - SPAN));
      const hi = Math.min(side.axis === 'x' ? z1 : x1, Math.ceil(along + SPAN));
      if (hi <= lo) continue;
      const yLo = Math.floor(frame.y - SPAN / 2), yHi = Math.ceil(frame.y + SPAN / 2);
      const verts: number[] = [];
      // Points on the wall, relative to the camera's block (as the line shader expects).
      const pt = (a: number, y: number): number[] => (side.axis === 'x' ? [side.at - ox, y - oy, a - oz] : [a - ox, y - oy, side.at - oz]);
      for (let a = Math.ceil(lo / 2) * 2; a <= hi; a += 2) verts.push(...pt(a, yLo), ...pt(a, yHi));
      for (let y = Math.ceil(yLo / 2) * 2; y <= yHi; y += 2) verts.push(...pt(lo, y), ...pt(hi, y));
      if (!used) {
        gl.useProgram(p.program);
        gl.uniformMatrix4fv(p.loc('uViewProj'), false, viewProj);
        gl.uniform3f(p.loc('uOffset'), ox - frame.x, oy - frame.y, oz - frame.z);
        gl.bindVertexArray(this.lineVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        used = true;
      }
      const alpha = 0.85 * (1 - Math.min(1, Math.abs(side.d) / SHOW));
      gl.uniform4f(p.loc('uColor'), 0.35, 0.78, 1.0, alpha);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.LINES, 0, verts.length / 3);
      this.stats.drawCalls++;
    }
    if (used) gl.disable(gl.BLEND);
  }

  /** Reads back the centre of the framebuffer (testing and diagnostics). */
  readPixel(xFraction: number, yFraction: number): [number, number, number, number] {
    const gl = this.gl;
    const out = new Uint8Array(4);
    gl.readPixels(Math.floor(this.canvas.width * xFraction), Math.floor(this.canvas.height * yFraction), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return [out[0]!, out[1]!, out[2]!, out[3]!];
  }

  dispose(): void {
    this.clear();
    const gl = this.gl;
    gl.deleteTexture(this.texture);
    gl.deleteBuffer(this.indexBuffer);
    gl.deleteBuffer(this.lineVbo);
    for (const d of this.dynamic) {
      gl.deleteVertexArray(d.vao);
      gl.deleteBuffer(d.vbo);
    }
    gl.deleteVertexArray(this.skyVao);
    gl.deleteVertexArray(this.lineVao);
    gl.deleteProgram(this.basicProgram.program);
    if (this.fancyProgram) gl.deleteProgram(this.fancyProgram.program);
    if (this.shadow) {
      gl.deleteProgram(this.shadow.program.program);
      gl.deleteTexture(this.shadow.texture);
      gl.deleteFramebuffer(this.shadow.buffer);
    }
    gl.deleteProgram(this.skyProgram.program);
    gl.deleteProgram(this.lineProgram.program);
    gl.deleteProgram(this.decalProgram.program);
    gl.deleteTexture(this.decalTexture);
    gl.deleteBuffer(this.decalVbo);
    gl.deleteVertexArray(this.decalVao);
  }
}
