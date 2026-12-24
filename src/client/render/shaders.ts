/** GLSL sources. Kept as plain strings so shader compile errors point at readable code. */

export const CHUNK_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in float aLayer;
layout(location=2) in vec2 aUV;
layout(location=3) in vec4 aLight;
layout(location=4) in vec4 aTint;
uniform mat4 uViewProj;
uniform vec3 uOffset;     // section origin minus camera position (floating origin)
uniform vec3 uWorldMod;   // section origin modulo 64, for world-stable animation phase
uniform float uTime;
uniform float uMotion;    // 0 disables vertex animation (reduced motion)
out vec3 vUVL;
out vec3 vLight;
out vec3 vTint;
out float vMask;
out float vDist;
flat out int vFace;
#ifdef FANCY
uniform mat4 uShadowMatrix;
out vec3 vShadow;
out vec3 vWorld;
out vec3 vEye;
flat out int vFluid;
#endif
// The two edges of each face, as in blocks/faces.ts.
const vec3 FACE_U[8] = vec3[8](vec3(1,0,0), vec3(1,0,0), vec3(-1,0,0), vec3(1,0,0), vec3(0,0,1), vec3(0,0,-1), vec3(0,0,0), vec3(0,0,0));
const vec3 FACE_V[8] = vec3[8](vec3(0,0,1), vec3(0,0,-1), vec3(0,1,0), vec3(0,1,0), vec3(0,1,0), vec3(0,1,0), vec3(0,0,0), vec3(0,0,0));
// One turn per 64 blocks: uWorldMod wraps there, so every wave must be a whole multiple of this
// or neighbouring sections would move apart and leave cracks.
const float W = 6.28318530718 / 64.0;
void main() {
  int flags = int(aLight.w * 255.0 + 0.5);
  vec3 local = aPos / 256.0;
  vec3 world = local + uWorldMod;
  vec3 p = local + uOffset;
  if ((flags & 16) != 0) {
    float phase = (world.x * 10.0 + world.z * 15.0) * W;
    p.x += sin(uTime * 1.6 + phase) * 0.045 * uMotion;
    p.z += cos(uTime * 1.25 + phase * 1.4) * 0.045 * uMotion;
  }
  if ((flags & 32) != 0) {
    p.y += (sin(uTime * 1.1 + (world.x * 8.0 + world.z * 6.0) * W) * 0.5 + 0.5) * -0.045 * uMotion;
  }
  // Merged faces meet others in the middle of an edge, where rounding leaves pinholes. Growing each
  // by a fraction of a pixel closes them.
  int corner = int(aTint.w * 255.0 + 0.5);
  if (corner > 0) p += (FACE_U[flags & 7] * (corner == 2 || corner == 3 ? 1.0 : -1.0) + FACE_V[flags & 7] * (corner > 2 ? 1.0 : -1.0)) * 0.0004 * length(p);
  gl_Position = uViewProj * vec4(p, 1.0);
  vUVL = vec3(aUV / 256.0, aLayer);
  vLight = aLight.xyz;
  vTint = aTint.rgb;
  vMask = (flags & 8) != 0 ? 1.0 : 0.0;
  vFace = flags & 7;
  vDist = length(p);
#ifdef FANCY
  vShadow = (uShadowMatrix * vec4(p, 1.0)).xyz * 0.5 + 0.5;
  vWorld = world;
  vEye = p;
  vFluid = (flags & 32) != 0 ? 1 : 0;
#endif
}`;

export const CHUNK_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec3 vUVL;
in vec3 vLight;
in vec3 vTint;
in float vMask;
in float vDist;
flat in int vFace;
uniform sampler2DArray uTex;
uniform float uAlphaTest;
uniform vec3 uSunDir;
uniform float uSkyLight;
uniform vec3 uAmbient;
uniform float uGlow;      // light everything gets in a realm without a sky (0 elsewhere)
uniform vec3 uFogColor;
uniform vec2 uFog;        // start, end distance
uniform float uGamma;
uniform float uTime;
uniform float uAnimate;   // 1 for the translucent pass: gentle texture drift on fluids
uniform float uAo;        // strength of the darkening in corners
uniform float uHeld;      // light of a torch in the player's hands, 0..1
uniform float uWet;       // 0 dry .. 1 soaked: ground open to the sky darkens and shines
#ifdef FANCY
uniform highp sampler2DShadow uShadowMap;
uniform float uShadow;    // strength of cast shadows (0 = none)
uniform float uWater;     // 1 while drawing water with reflections
uniform vec3 uZenith;
in vec3 vShadow;
in vec3 vWorld;
in vec3 vEye;
flat in int vFluid;
const float W = 6.28318530718 / 64.0;  // as in the vertex shader
float sunlit() {
  if (uShadow <= 0.0) return 1.0;
  vec2 edge = abs(vShadow.xy - 0.5) * 2.0;
  float inside = 1.0 - smoothstep(0.85, 1.0, max(edge.x, edge.y));
  if (inside <= 0.0 || vShadow.z > 1.0) return 1.0;
  vec2 px = 0.75 / vec2(textureSize(uShadowMap, 0));
  float s = 0.0;
  for (int i = 0; i < 4; i++) s += texture(uShadowMap, vec3(vShadow.xy + px * vec2(i < 2 ? -1.0 : 1.0, (i & 1) == 0 ? -1.0 : 1.0), vShadow.z));
  return mix(1.0, s * 0.25, inside);
}
#endif
out vec4 outColor;
const vec3 NORMALS[6] = vec3[6](vec3(0,-1,0), vec3(0,1,0), vec3(0,0,-1), vec3(0,0,1), vec3(-1,0,0), vec3(1,0,0));
float curve(float l) { return l / (4.0 - 3.0 * l); }
void main() {
  vec3 uvl = vUVL;
  if (uAnimate > 0.5) uvl.xy += vec2(uTime * 0.02, uTime * 0.013);
  vec4 t = texture(uTex, uvl);
  vec3 rgb;
  float a;
  if (vMask > 0.5) {
    rgb = mix(t.rgb, t.rgb * vTint, t.a);
    a = 1.0;
  } else {
    rgb = t.rgb * vTint;
    a = t.a;
  }
  if (a < uAlphaTest) discard;
  vec3 n = NORMALS[vFace];
  // Fixed per-face shading keeps shapes readable in flat light; the sun term adds direction by day.
  float faceShade = n.y > 0.5 ? 1.0 : (n.y < -0.5 ? 0.55 : (abs(n.x) > 0.5 ? 0.72 : 0.84));
  float sunShade = 0.58 + 0.42 * max(dot(n, uSunDir), 0.0);
  float sky = curve(vLight.x) * uSkyLight;
  float blk = curve(max(vLight.y, uHeld - vDist / 15.0));
  vec3 skyCol = sky * uAmbient * mix(faceShade, sunShade, 0.55);
#ifdef FANCY
  // Faces turned from the sun are in their own shade already.
  float lit = dot(n, uSunDir) > 0.01 ? sunlit() : 0.6;
  // Sunlight is warm; what reaches the shade is the blue of the sky.
  skyCol *= mix(vec3(1.0), mix(vec3(0.46, 0.52, 0.64), vec3(1.07, 1.01, 0.92), lit), uShadow);
#endif
  vec3 blkCol = blk * vec3(1.0, 0.87, 0.70) * faceShade;
  vec3 light = max(max(skyCol, blkCol), vec3(max(0.028, uGlow * faceShade)));
  float ao = mix(1.0, mix(0.42, 1.0, vLight.z), uAo);
  float wet = n.y > 0.5 ? uWet * smoothstep(0.85, 1.0, vLight.x) : 0.0;
  rgb *= light * ao * (1.0 - 0.3 * wet);
#ifdef FANCY
  if (uWater > 0.5 && vFluid == 1 && n.y > 0.5 && vLight.y < 0.95) {
    // Ripples tilt the surface; at a low angle it mirrors the sky, and the sun glitters on it.
    vec2 w = vWorld.xz * W;
    float calm = 14.0 + vDist * 0.9;  // far off they blur into a smooth sheet
    vec3 rn = normalize(vec3(sin(w.x * 17.0 + w.y * 6.0 + uTime * 1.3) + sin(w.y * 23.0 - uTime * 1.1 + w.x * 13.0), calm, cos(w.y * 11.0 - w.x * 8.0 + uTime * 1.2) + cos(w.x * 21.0 + uTime * 0.9 - w.y * 16.0)));
    vec3 eye = normalize(vEye);
    float up = max(dot(-eye, rn), 0.0);
    float mirror = pow(1.0 - up, 3.0) * curve(vLight.x);
    vec3 bounce = reflect(eye, rn);
    rgb = mix(rgb, mix(uFogColor, uZenith, clamp(bounce.y, 0.0, 1.0)), mirror * 0.75);
    rgb += vec3(1.0, 0.92, 0.75) * pow(max(dot(bounce, uSunDir), 0.0), 180.0) * uSkyLight * curve(vLight.x) * lit;
    a = mix(a, 1.0, mirror * 0.7);
  } else if (wet > 0.0) {
    // Puddles: patches of wet ground mirror the sky at a low angle.
    vec2 w = vWorld.xz * W;
    float puddle = smoothstep(-0.2, 0.9, sin(w.x * 14.0 + sin(w.y * 9.0) * 1.7) * sin(w.y * 12.0 + sin(w.x * 7.0) * 1.9));
    rgb = mix(rgb, uFogColor, wet * (0.12 + 0.5 * puddle) * pow(1.0 - max(dot(-normalize(vEye), n), 0.0), 3.0));
  }
#endif
  float f = clamp((vDist - uFog.x) / max(uFog.y - uFog.x, 0.001), 0.0, 1.0);
  rgb = mix(rgb, uFogColor, f * f);
  rgb = pow(max(rgb, vec3(0.0)), vec3(1.0 / uGamma));
  outColor = vec4(rgb, a);
}`;

/** Draws only depth, for the shadow map. Leaves and plants keep their holes. */
export const SHADOW_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec3 vUVL;
in float vMask;
uniform sampler2DArray uTex;
uniform float uAlphaTest;
void main() {
  if (uAlphaTest > 0.0 && vMask < 0.5 && texture(uTex, vUVL).a < uAlphaTest) discard;
}`;

export const SKY_VS = `#version 300 es
precision highp float;
out vec2 vNdc;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vNdc = p;
  gl_Position = vec4(p, 1.0, 1.0);
}`;

export const SKY_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform vec3 uForward;
uniform vec3 uRight;
uniform vec3 uUp;
uniform vec2 uTan;        // tan(fov/2) * aspect, tan(fov/2)
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform float uMoonPhase;
uniform float uStars;
uniform float uSunGlow;
uniform float uGamma;
uniform float uTime;
uniform vec4 uCloud;      // height above the eye, drift x and z, cover (0 = no clouds)
uniform float uDaylight;
out vec4 outColor;
float hash(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}
float cell(vec2 p) { return hash(vec3(p, 7.0)); }
/** Smooth noise between whole numbers. */
float smoothCell(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(cell(i), cell(i + vec2(1, 0)), f.x), mix(cell(i + vec2(0, 1)), cell(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  vec3 ray = normalize(uForward + uRight * vNdc.x * uTan.x + uUp * vNdc.y * uTan.y);
  float h = ray.y;
  // At and below the horizon the sky is exactly the fog colour, so distant terrain fades into it
  // with no visible seam.
  vec3 col = mix(uHorizon, uZenith, pow(clamp(h, 0.0, 1.0), 0.55));

  float sd = dot(ray, uSunDir);
  col += vec3(1.0, 0.55, 0.25) * uSunGlow * pow(max(sd, 0.0), 6.0) * 0.55;
  // Sun: a soft-edged disc with a pale halo.
  float sun = smoothstep(0.99905, 0.99945, sd);
  float halo = pow(max(sd, 0.0), 220.0) * 0.35;
  col = mix(col, vec3(1.0, 0.96, 0.84), sun) + vec3(1.0, 0.9, 0.7) * halo * step(-0.08, uSunDir.y);

  // Moon: a disc with a shadow disc sliding across it for the phase.
  float md = dot(ray, uMoonDir);
  float moon = smoothstep(0.99935, 0.9996, md);
  if (moon > 0.0) {
    vec3 side = normalize(cross(uMoonDir, vec3(0.0, 0.0, 1.0)));
    float offset = (uMoonPhase / 8.0) * 2.0 - 1.0;
    float shadow = smoothstep(0.99935, 0.9996, dot(ray, normalize(uMoonDir + side * offset * 0.052)));
    col = mix(col, vec3(0.86, 0.9, 1.0), moon * (1.0 - shadow * 0.92) * step(-0.08, uMoonDir.y));
  }

  if (uStars > 0.01 && h > -0.05) {
    vec3 cell = floor(ray * 190.0);
    float s = hash(cell);
    float twinkle = 0.75 + 0.25 * sin(uTime * 1.7 + s * 80.0);
    col += vec3(0.85, 0.9, 1.0) * step(0.9972, s) * uStars * twinkle * clamp(h * 4.0 + 0.3, 0.0, 1.0);
  }
  // A flat layer of square-edged clouds, seen from below or above.
  if (uCloud.w > 0.0 && uCloud.x * h > 0.0) {
    float t = uCloud.x / h;
    vec2 p = floor((ray.xz * t + uCloud.yz) / 8.0);
    float n = smoothCell(p / 9.0) * 0.65 + smoothCell(p / 3.5) * 0.35;
    float edge = 1.0 - uCloud.w;
    if (n > edge && t < 1100.0) {
      float thick = smoothstep(edge, edge + 0.25, n);
      vec3 cloud = mix(vec3(1.0), vec3(0.8, 0.84, 0.9), thick) * mix(0.1, 1.0, uDaylight);
      cloud = mix(cloud, uHorizon, 0.25 + uSunGlow * 0.35);
      col = mix(col, cloud, (0.6 + 0.3 * thick) * (1.0 - smoothstep(350.0, 1100.0, t)));
    }
  }
  outColor = vec4(pow(max(col, vec3(0.0)), vec3(1.0 / uGamma)), 1.0);
}`;

export const LINE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
uniform mat4 uViewProj;
uniform vec3 uOffset;
void main() {
  gl_Position = uViewProj * vec4(aPos + uOffset, 1.0);
  // Pull lines slightly toward the camera so they sit on top of the block faces.
  gl_Position.z -= 0.0006 * gl_Position.w;
}`;

export const LINE_FS = `#version 300 es
precision highp float;
uniform vec4 uColor;
out vec4 outColor;
void main() { outColor = uColor; }`;

/**
 * Decals: sign text and banner cloth, drawn from a separate 2D texture of per-block images.
 * Vertex: position relative to the camera, uv, and light (sky, block) 0..1. Lit like terrain.
 */
export const DECAL_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec2 aUv;
layout(location = 2) in vec2 aLight;
uniform mat4 uViewProj;
out vec2 vUv;
out vec2 vLight;
out float vDist;
void main() {
  vUv = aUv;
  vLight = aLight;
  vDist = length(aPos);
  gl_Position = uViewProj * vec4(aPos, 1.0);
}`;

export const DECAL_FS = `#version 300 es
precision highp float;
in vec2 vUv;
in vec2 vLight;
in float vDist;
uniform sampler2D uTex;
uniform float uSkyLight;
uniform vec3 uAmbient;
uniform float uGlow;      // light everything gets in a realm without a sky (0 elsewhere)
uniform vec3 uFogColor;
uniform vec2 uFog;
uniform float uGamma;
out vec4 outColor;
float curve(float l) { return l / (4.0 - 3.0 * l); }
void main() {
  vec4 t = texture(uTex, vUv);
  if (t.a < 0.35) discard;
  vec3 light = max(max(curve(vLight.x) * uSkyLight * uAmbient * 0.86, curve(vLight.y) * vec3(1.0, 0.87, 0.70) * 0.86), vec3(max(0.028, uGlow * 0.86)));
  vec3 rgb = t.rgb * light;
  float f = clamp((vDist - uFog.x) / max(uFog.y - uFog.x, 0.001), 0.0, 1.0);
  rgb = mix(rgb, uFogColor, f * f);
  rgb = pow(max(rgb, vec3(0.0)), vec3(1.0 / uGamma));
  outColor = vec4(rgb, 1.0);
}`;
