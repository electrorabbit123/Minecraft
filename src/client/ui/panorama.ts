/**
 * The scenery behind the menus: the view turns slowly in a circle around one spot in the game.
 * Six pictures taken there (north, east, south, west, up, down) cover every direction.
 */
import north from '../../../assets/panorama-0.jpg';
import east from '../../../assets/panorama-1.jpg';
import south from '../../../assets/panorama-2.jpg';
import west from '../../../assets/panorama-3.jpg';
import up from '../../../assets/panorama-4.jpg';
import down from '../../../assets/panorama-5.jpg';

const SIZE = 1024;
const SECONDS_PER_TURN = 150;

const VS = `#version 300 es
out vec2 vNdc;
void main() { vNdc = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0; gl_Position = vec4(vNdc, 0.0, 1.0); }`;
const FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec2 vNdc;
uniform sampler2DArray uFaces;
uniform vec2 uTan;
uniform float uYaw;
out vec4 outColor;
void main() {
  vec3 v = vec3(vNdc * uTan, -1.0);
  const float P = -0.1;  // looking down a little
  v = vec3(v.x, v.y * cos(P) - v.z * sin(P), v.y * sin(P) + v.z * cos(P));
  vec3 d = vec3(v.x * cos(uYaw) - v.z * sin(uYaw), v.y, v.x * sin(uYaw) + v.z * cos(uYaw));
  vec3 a = abs(d);
  // The picture this direction falls in, and where: right and up from its middle, -1..1.
  vec3 at = a.y >= a.x && a.y >= a.z ? (d.y > 0.0 ? vec3(d.x, d.z, 4.0) : vec3(d.x, -d.z, 5.0)) / vec3(a.y, a.y, 1.0)
    : a.z >= a.x ? (d.z < 0.0 ? vec3(d.x, d.y, 0.0) : vec3(-d.x, d.y, 2.0)) / vec3(a.z, a.z, 1.0)
    : (d.x > 0.0 ? vec3(d.z, d.y, 1.0) : vec3(-d.z, d.y, 3.0)) / vec3(a.x, a.x, 1.0);
  outColor = vec4(textureLod(uFaces, vec3(0.5 + 0.5 * at.x, 0.5 - 0.5 * at.y, at.z), 0.0).rgb, 1.0);
}`;

/** Fills the canvas while `moving` says so (otherwise the last picture stays), and turns unless `still`. */
export const startPanorama = async (canvas: HTMLCanvasElement, moving: () => boolean, still: () => boolean): Promise<void> => {
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'low-power' });
  // Without it the plain sky colours behind the canvas remain.
  if (!gl) return;
  const program = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  const pictures = await Promise.all(
    [north, east, south, west, up, down].map(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      return image;
    }),
  );
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, gl.createTexture());
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, SIZE, SIZE, 6);
  pictures.forEach((image, i) => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, SIZE, SIZE, 1, gl.RGBA, gl.UNSIGNED_BYTE, image));
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) gl.texParameteri(gl.TEXTURE_2D_ARRAY, k, v);
  gl.useProgram(program);
  const uTan = gl.getUniformLocation(program, 'uTan'), uYaw = gl.getUniformLocation(program, 'uYaw');
  // Begin just before the sunset.
  let yaw = 4;
  let last = performance.now();
  const frame = (now: number): void => {
    requestAnimationFrame(frame);
    const dt = Math.min(100, now - last) / 1000;
    last = now;
    if (!moving()) return;
    if (!still()) yaw += (dt * Math.PI * 2) / SECONDS_PER_TURN;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
    // A wide window sees a wide view; a tall one keeps enough of it.
    const tan = Math.max(0.75, 0.55 * (h / w));
    gl.uniform2f(uTan, (tan * w) / h, tan);
    gl.uniform1f(uYaw, yaw);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  requestAnimationFrame(frame);
};
