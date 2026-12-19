/**
 * NovaBench 3D — All GLSL ES 3.00 Shaders (r186 ShaderMaterial, glslVersion GLSL3)
 *
 * Three.js prepends `#version 300 es`, `#define attribute in` and the standard attributes /
 * matrices (`position`, `normal`, `uv`, `instanceMatrix`, `modelMatrix`, `viewMatrix`,
 * `projectionMatrix`, `cameraPosition`). With GLSL3 every shader declares its own outputs.
 *
 * v3 frame (deferred, like UE4/UE5 games):
 *   CSM depth x3 -> depth pre-pass -> G-buffer (3 MRT) -> SSAO + blur -> deferred lighting
 *   (sun + CSM with cascade blending, 32 point lights, IBL, sky) -> volumetrics (half res)
 *   -> SSR -> TAA (velocity buffer) -> motion blur -> bloom -> tonemap -> FXAA.
 * Loops over shadow / depth taps use textureLod(…, 0.0): no implicit derivatives inside
 * non-uniform control flow (undefined in GLSL) and no LOD computation cost.
 */

// ---------------------------------------------------------------------------
// 1. FULLSCREEN QUAD VERTEX SHADER (shared by Baker & all full-screen passes)
// ---------------------------------------------------------------------------
export const FULLSCREEN_VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const IGN = /* glsl */ `
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}
`;

// ---------------------------------------------------------------------------
// 2. ANTI-DCC HIGH-ENTROPY PROCEDURAL TEXTURE BAKER (2048x2048 R8 per layer)
// ---------------------------------------------------------------------------
export const BAKER_FRAG = /* glsl */ `
precision highp float;
precision highp int;

in vec2 vUv;
out vec4 outColor;

uniform float uSeed;
uniform float uStyle; // 0: masonry, 1: brushed alloy, 2: weathered basalt, 3: carved panel
uniform float uTexSize;

uvec3 pcg3d(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

float hash21(vec2 p, float seed) {
  uvec3 u = uvec3(
    uint(int(floor(p.x)) + 32768),
    uint(int(floor(p.y)) + 32768),
    uint(int(seed * 131.0) + 1024)
  );
  return float(pcg3d(u).x) * (1.0 / 4294967295.0);
}

float valueNoise(vec2 p, float seed) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i, seed);
  float b = hash21(i + vec2(1.0, 0.0), seed);
  float c = hash21(i + vec2(0.0, 1.0), seed);
  float d = hash21(i + vec2(1.0, 1.0), seed);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

void main() {
  vec2 px = floor(vUv * uTexSize);
  float micro = hash21(px, uSeed * 37.7 + uStyle * 5.0);
  float macro = valueNoise(vUv * 12.0, uSeed);
  float mid   = valueNoise(vUv * 48.0 + vec2(macro * 1.4), uSeed + 19.0);

  vec2 gridUv = vUv * (uStyle < 1.5 ? vec2(8.0, 16.0) : vec2(12.0, 12.0));
  if (uStyle < 0.5) gridUv.x += step(1.0, mod(gridUv.y, 2.0)) * 0.5;
  vec2 cell = fract(gridUv);
  float seam = smoothstep(0.0, 0.04, cell.x) * smoothstep(0.0, 0.04, 1.0 - cell.x)
             * smoothstep(0.0, 0.04, cell.y) * smoothstep(0.0, 0.04, 1.0 - cell.y);

  float v = (0.22 + 0.42 * macro + 0.30 * mid) * mix(0.45, 1.0, seam);
  v += (micro - 0.5) * 0.18;
  outColor = vec4(clamp(v, 0.02, 0.98), 0.0, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 3. CSM DEPTH-ONLY PASS (instanced, foliage alpha-cutout)
// ---------------------------------------------------------------------------
export const CSM_DEPTH_VERT = /* glsl */ `
uniform mat4 uLightSpaceMatrix;
uniform float uTime;
uniform float uIsFoliage;

out vec2 vUv;

void main() {
  vUv = uv;
  vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
  if (uIsFoliage > 0.5) {
    float sway = sin(uTime * 1.8 + worldPos.x * 0.5 + worldPos.z * 0.4) * 0.14 * uv.y;
    worldPos.x += sway;
    worldPos.z += sway * 0.6;
  }
  gl_Position = uLightSpaceMatrix * worldPos;
}
`;

export const CSM_DEPTH_FRAG = /* glsl */ `
precision highp float;

uniform float uIsFoliage;
in vec2 vUv;
out vec4 outColor;

void main() {
  if (uIsFoliage > 0.5) {
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    float angle = atan(p.y, p.x);
    float lobes = 0.68 + 0.24 * cos(angle * 5.0) + 0.08 * sin(angle * 11.0);
    if (r > lobes) discard;
  }
  outColor = vec4(1.0);
}
`;

// ---------------------------------------------------------------------------
// 3B. CAMERA DEPTH PRE-PASS (same world-position expression as the G-buffer shaders)
// ---------------------------------------------------------------------------
export const PREPASS_VERT = /* glsl */ `
uniform float uTime;
uniform float uIsFoliage;

out vec2 vUv;

void main() {
  vUv = uv;
  vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
  if (uIsFoliage > 0.5) {
    float sway = sin(uTime * 1.8 + worldPos.x * 0.5 + worldPos.z * 0.4) * 0.14 * uv.y;
    worldPos.x += sway;
    worldPos.z += sway * 0.6;
  }
  gl_Position = projectionMatrix * (viewMatrix * worldPos);
}
`;

// ---------------------------------------------------------------------------
// 4. G-BUFFER PASS (architecture): POM + 5 fetches from 4 texture arrays (albedo/height,
//    detail, ORM, macro) -> MRT: gAlbedo RGBA8, gNormal RGBA16F, gMotion RGBA16F.
// ---------------------------------------------------------------------------
export const GBUFFER_VERT = /* glsl */ `
attribute float aLayerIndex;
attribute float aMetalness;

uniform float uUvScale;
uniform mat4 uPrevViewProj;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;
out float vLayer;
out float vMetal;
out vec4 vCurClip;
out vec4 vPrevClip;

void main() {
  vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vWorldPos = worldPos.xyz;
  vNormal   = normalize(mat3(modelMatrix * instanceMatrix) * normal);
  vUv       = uv * uUvScale;
  vLayer    = aLayerIndex;
  vMetal    = aMetalness;
  vec4 clip = projectionMatrix * (viewMatrix * worldPos);
  vCurClip  = clip;
  vPrevClip = uPrevViewProj * worldPos;
  gl_Position = clip;
}
`;

export const GBUFFER_FRAG = /* glsl */ `
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray uTexA; // albedo / height (POM)
uniform sampler2DArray uTexB; // detail albedo + detail normal
uniform sampler2DArray uTexC; // ORM
uniform sampler2DArray uTexD; // macro variation
uniform float uLodBias;
uniform float uTime;
uniform int uPomSteps;
uniform float uUnitLayers;
uniform vec3 uPoolTint;
uniform vec2 uJitterVel;

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;
in float vLayer;
in float vMetal;
in vec4 vCurClip;
in vec4 vPrevClip;

layout(location = 0) out vec4 gAlbedo;
layout(location = 1) out vec4 gNormal;
layout(location = 2) out vec4 gMotion;

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 dpdx = dFdx(vWorldPos);
  vec3 dpdy = dFdy(vWorldPos);
  vec2 duvdx = dFdx(vUv);
  vec2 duvdy = dFdy(vUv);

  vec3 dp2perp = cross(dpdy, N);
  vec3 dp1perp = cross(N, dpdx);
  vec3 T = dp2perp * duvdx.x + dp1perp * duvdy.x;
  vec3 B = dp2perp * duvdx.y + dp1perp * duvdy.y;
  float invMax = inversesqrt(max(dot(T, T), dot(B, B)) + 1e-6);
  mat3 TBN = mat3(T * invMax, B * invMax, N);
  vec3 viewTS = normalize(transpose(TBN) * V);
  float layerIdx = floor(vLayer + 0.5);

  // LOD bias via gradient scale (textureGrad has no bias argument); -0.5 like TAA games
  float gs = exp2(uLodBias);
  vec2 gx = duvdx * gs;
  vec2 gy = duvdy * gs;

  // Parallax Occlusion Mapping with precomputed gradients
  int steps = max(uPomSteps, 4);
  float stepDepth = 1.0 / float(steps);
  vec2 parallaxDelta = (viewTS.xy / max(abs(viewTS.z), 0.25)) * 0.045 * stepDepth;
  vec2 curUv = vUv;
  float curDepth = 0.0;
  float hA = textureGrad(uTexA, vec3(curUv, layerIdx), gx, gy).r;
  float mapH = 1.0 - hA;
  for (int i = 0; i < 16; i++) {
    if (i >= steps || curDepth >= mapH) break;
    curUv -= parallaxDelta;
    curDepth += stepDepth;
    hA = textureGrad(uTexA, vec3(curUv, layerIdx), gx, gy).r;
    mapH = 1.0 - hA;
  }

  float l2 = mod(layerIdx + 3.0, uUnitLayers);
  float l3 = mod(layerIdx + 5.0, uUnitLayers);
  float hB = textureGrad(uTexB, vec3(curUv * 1.73 + vec2(0.31, 0.17), l2), gx * 1.73, gy * 1.73).r;
  float hC = textureGrad(uTexC, vec3(curUv * 2.89 - vec2(0.19, 0.43), layerIdx), gx * 2.89, gy * 2.89).r;
  float hD = textureGrad(uTexB, vec3(curUv * 4.31 + vec2(0.11, 0.53), l3), gx * 4.31, gy * 4.31).r;
  float hE = textureGrad(uTexD, vec3(curUv * 0.37 + vec2(0.71, 0.29), layerIdx), gx * 0.37, gy * 0.37).r;

  vec3 tint = uPoolTint * mix(0.82, 1.18, fract(layerIdx * 0.6180339));
  vec3 albedoSRGB = tint * (0.45 + 0.75 * hA) * (0.80 + 0.40 * hB) * (0.85 + 0.30 * hE);
  vec3 albedo = pow(clamp(albedoSRGB, vec3(0.001), vec3(0.96)), vec3(2.2));
  float rough = clamp(mix(0.86, 0.24, hC) + (hB - 0.5) * 0.2, 0.10, 0.95);

  // Screen-space bump from POM height + detail normal
  float lum = hA + 0.35 * hC + 0.25 * hD;
  float dhdx = dFdx(lum);
  float dhdy = dFdy(lum);
  float det = dot(dpdx, dp2perp);
  if (abs(det) > 1e-6) {
    vec3 surfGrad = sign(det) * (dhdx * dp2perp + dhdy * dp1perp);
    N = normalize(abs(det) * N - surfGrad * 0.52);
  }

  float strip = smoothstep(0.965, 0.995, sin(vWorldPos.y * 1.4 + layerIdx * 0.9))
              * smoothstep(0.65, 0.95, vMetal);
  float emissive = strip * (0.75 + 0.25 * sin(uTime * 2.5 + layerIdx));

  // Velocity without the sub-pixel jitter of the upscaling mode (as DLSS / FSR 2 expect)
  vec2 vel = (vCurClip.xy / vCurClip.w - vPrevClip.xy / vPrevClip.w) * 0.5 - uJitterVel;

  gAlbedo = vec4(sqrt(albedo), vMetal); // gamma-2 storage keeps RGBA8 precision in darks
  gNormal = vec4(N, rough);
  gMotion = vec4(vel, emissive, 0.0);
}
`;

// ---------------------------------------------------------------------------
// 5. FOLIAGE G-BUFFER (alpha-cutout, double-sided, wind sway with previous-frame velocity)
// ---------------------------------------------------------------------------
export const FOLIAGE_VERT = /* glsl */ `
attribute float aLayerIndex;
uniform float uTime;
uniform float uPrevTime;
uniform mat4 uPrevViewProj;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;
out float vLayer;
out vec4 vCurClip;
out vec4 vPrevClip;

void main() {
  vec4 basePos = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vec4 worldPos = basePos;
  float sway = sin(uTime * 1.8 + basePos.x * 0.5 + basePos.z * 0.4) * 0.14 * uv.y;
  worldPos.x += sway;
  worldPos.z += sway * 0.6;
  vec4 prevPos = basePos;
  float prevSway = sin(uPrevTime * 1.8 + basePos.x * 0.5 + basePos.z * 0.4) * 0.14 * uv.y;
  prevPos.x += prevSway;
  prevPos.z += prevSway * 0.6;

  vWorldPos = worldPos.xyz;
  vNormal   = normalize(mat3(modelMatrix * instanceMatrix) * normal);
  vUv       = uv;
  vLayer    = aLayerIndex;
  vec4 clip = projectionMatrix * (viewMatrix * worldPos);
  vCurClip  = clip;
  vPrevClip = uPrevViewProj * prevPos;
  gl_Position = clip;
}
`;

export const FOLIAGE_FRAG = /* glsl */ `
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray uTexArray;
uniform vec2 uJitterVel;

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;
in float vLayer;
in vec4 vCurClip;
in vec4 vPrevClip;

layout(location = 0) out vec4 gAlbedo;
layout(location = 1) out vec4 gNormal;
layout(location = 2) out vec4 gMotion;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  float angle = atan(p.y, p.x);
  float lobes = 0.68 + 0.24 * cos(angle * 5.0) + 0.08 * sin(angle * 11.0);
  if (r > lobes) discard;

  float tex = texture(uTexArray, vec3(vUv * 2.0, floor(vLayer + 0.5))).r;
  vec3 leaf = mix(vec3(0.07, 0.22, 0.08), vec3(0.24, 0.36, 0.10), tex);
  vec3 N = normalize(gl_FrontFacing ? vNormal : -vNormal);
  // Velocity without the sub-pixel jitter of the upscaling mode (as DLSS / FSR 2 expect)
  vec2 vel = (vCurClip.xy / vCurClip.w - vPrevClip.xy / vPrevClip.w) * 0.5 - uJitterVel;

  gAlbedo = vec4(sqrt(leaf), 0.0); // leaf colour is linear; gamma-2 storage like architecture
  gNormal = vec4(N, 0.62);
  gMotion = vec4(vel, 0.0, 1.0); // w = 1: foliage (transmission in the lighting pass)
}
`;

// ---------------------------------------------------------------------------
// 6. SSAO (hemisphere, G-buffer normals, Vogel spiral + IGN rotation), full resolution
// ---------------------------------------------------------------------------
export const SSAO_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uDepthTex;
uniform sampler2D uNormalTex;
uniform mat4 uInvProj;
uniform mat4 uProj;
uniform mat4 uViewMat;
uniform int uSsaoSamples;

in vec2 vUv;
out vec4 outColor;

${IGN}

vec3 reconstructViewPos(vec2 uv, float depth) {
  vec4 vp = uInvProj * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  return vp.xyz / vp.w;
}

void main() {
  float depth = textureLod(uDepthTex, vUv, 0.0).r;
  if (depth >= 0.99999) {
    outColor = vec4(1.0, depth, 0.0, 1.0);
    return;
  }
  vec3 P = reconstructViewPos(vUv, depth);
  vec3 N = normalize(mat3(uViewMat) * textureLod(uNormalTex, vUv, 0.0).xyz);

  float ang = ign(gl_FragCoord.xy) * 6.2831853;
  vec3 randVec = vec3(cos(ang), sin(ang), 0.0);
  vec3 T = normalize(randVec - N * dot(randVec, N));
  mat3 TBN = mat3(T, cross(N, T), N);

  float radius = clamp(-P.z * 0.07, 0.5, 2.4);
  int count = max(uSsaoSamples, 8);
  float occ = 0.0;
  for (int i = 0; i < 32; i++) {
    if (i >= count) break;
    float fi = (float(i) + 0.5) / float(count);
    float rr = sqrt(fi);
    float theta = float(i) * 2.3999632 + ang;
    vec3 hemi = vec3(cos(theta) * rr, sin(theta) * rr, mix(0.18, 0.92, fi));
    vec3 sp = P + (TBN * hemi) * (radius * mix(0.25, 1.0, fi));
    vec4 clip = uProj * vec4(sp, 1.0);
    vec2 suv = (clip.xy / clip.w) * 0.5 + 0.5;
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
    float sDepth = textureLod(uDepthTex, suv, 0.0).r;
    vec3 sPos = reconstructViewPos(suv, sDepth);
    float rangeCheck = smoothstep(0.0, 1.0, radius / max(abs(P.z - sPos.z), 0.001));
    occ += (sPos.z >= sp.z + 0.04 ? 1.0 : 0.0) * rangeCheck;
  }
  float ao = 1.0 - (occ / float(count)) * 0.80;
  outColor = vec4(ao, depth, 0.0, 1.0);
}
`;

export const SSAO_BLUR_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uAoTex;
uniform vec2 uDir;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 center = texture(uAoTex, vUv).rg;
  float sum = center.r * 0.28;
  float wSum = 0.28;
  for (int i = -2; i <= 2; i++) {
    if (i == 0) continue;
    vec2 s = texture(uAoTex, vUv + uDir * float(i) * 1.5).rg;
    float w = exp(-abs(s.g - center.g) * 1800.0) * (i == -1 || i == 1 ? 0.22 : 0.14);
    sum += s.r * w;
    wSum += w;
  }
  outColor = vec4(sum / max(wSum, 0.0001), center.g, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 7. DEFERRED LIGHTING (full screen): sun + 3-cascade CSM 16-tap PCF with cascade blending,
//    up to 64 point lights (40 m range), SSGI bounce, (GGX), procedural IBL with SSAO, emissive, foliage transmission, fog, sky.
// ---------------------------------------------------------------------------
export const LIGHTING_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uDepthTex;
uniform sampler2D uAlbedoTex;
uniform sampler2D uNormalTex;
uniform sampler2D uMotionTex;
uniform sampler2D uAoTex;
uniform sampler2D uShadowMap0;
uniform sampler2D uShadowMap1;
uniform sampler2D uShadowMap2;
uniform mat4 uLightMatrix0;
uniform mat4 uLightMatrix1;
uniform mat4 uLightMatrix2;
uniform vec3 uCsmSplits;
uniform mat4 uInvViewProj;
uniform vec3 uCamPos;
uniform vec3 uCamForward;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uPointPos[64];
uniform vec3 uPointColor[64];
uniform sampler2D uGiTex;
uniform int uLightCount;

in vec2 vUv;
out vec4 outColor;

const float PI = 3.14159265359;
const float SHADOW_TEXEL = 1.0 / 2048.0;

const vec2 POISSON[16] = vec2[16](
  vec2(-0.94201624, -0.39906216), vec2( 0.94558609, -0.76890725),
  vec2(-0.09418410, -0.92938870), vec2( 0.34495938,  0.29387760),
  vec2(-0.91588581,  0.45771432), vec2(-0.81544232, -0.87912464),
  vec2(-0.38277543,  0.27676845), vec2( 0.97484398,  0.75648379),
  vec2( 0.44323325, -0.97511554), vec2( 0.53742981, -0.47373420),
  vec2(-0.26496911, -0.41893023), vec2( 0.79197514,  0.19090188),
  vec2(-0.24188840,  0.99706507), vec2(-0.81409955,  0.91437590),
  vec2( 0.19984126,  0.78641367), vec2( 0.14383161, -0.14100790)
);

${IGN}

float pcf(sampler2D smap, mat4 lightMat, vec3 P, vec3 N, float radius, float bias, float nOff, mat2 rot) {
  vec4 lp = lightMat * vec4(P + N * nOff, 1.0);
  vec3 proj = (lp.xyz / lp.w) * 0.5 + 0.5;
  if (proj.z > 1.0 || proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0) return 1.0;
  float lit = 0.0;
  for (int i = 0; i < 16; i++) {
    float d = textureLod(smap, proj.xy + (rot * POISSON[i]) * radius, 0.0).r;
    lit += (proj.z - bias <= d) ? 1.0 : 0.0;
  }
  return lit * (1.0 / 16.0);
}

float cascadeShadow(int c, vec3 P, vec3 N, float sb, mat2 rot) {
  if (c == 0) return pcf(uShadowMap0, uLightMatrix0, P, N, SHADOW_TEXEL * 1.8, sb, 0.04, rot);
  if (c == 1) return pcf(uShadowMap1, uLightMatrix1, P, N, SHADOW_TEXEL * 2.2, sb * 1.5, 0.09, rot);
  return pcf(uShadowMap2, uLightMatrix2, P, N, SHADOW_TEXEL * 2.8, sb * 2.2, 0.18, rot);
}

float computeShadow(vec3 P, vec3 N, float NdotL, float viewDepth) {
  if (viewDepth >= uCsmSplits.z) return 1.0;
  int c = viewDepth < uCsmSplits.x ? 0 : (viewDepth < uCsmSplits.y ? 1 : 2);
  float splitFar = c == 0 ? uCsmSplits.x : (c == 1 ? uCsmSplits.y : uCsmSplits.z);
  float sb = max(0.0016 * (1.0 - NdotL), 0.0005);
  float a = ign(gl_FragCoord.xy) * 6.2831853;
  mat2 rot = mat2(cos(a), -sin(a), sin(a), cos(a));
  float s = cascadeShadow(c, P, N, sb, rot);
  // Blend band in the last 12% of a cascade (hides seams, as in games; 2x taps there)
  float blendStart = splitFar * 0.88;
  if (c < 2 && viewDepth > blendStart) {
    s = mix(s, cascadeShadow(c + 1, P, N, sb, rot), (viewDepth - blendStart) / (splitFar - blendStart));
  }
  return s;
}

vec3 evalPBR(vec3 N, vec3 V, vec3 L, vec3 radiance, vec3 albedo, float rough, float metal, vec3 F0) {
  float NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) return vec3(0.0);
  vec3 H = normalize(V + L);
  float NdotV = max(dot(N, V), 0.001);
  float NdotH = max(dot(N, H), 0.0);
  float HdotV = max(dot(H, V), 0.0);
  float a = rough * rough;
  float a2 = a * a;
  float dn = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float D = a2 / max(PI * dn * dn, 0.00001);
  float k = (rough + 1.0) * (rough + 1.0) * 0.125;
  float G = (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));
  vec3 F = F0 + (1.0 - F0) * pow(clamp(1.0 - HdotV, 0.0, 1.0), 5.0);
  vec3 spec = (D * G * F) / max(4.0 * NdotV * NdotL, 0.001);
  vec3 kD = (vec3(1.0) - F) * (1.0 - metal);
  return (kD * albedo / PI + spec) * radiance * NdotL;
}

vec3 proceduralIBL(vec3 dir, float rough) {
  float up = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 env = mix(vec3(0.11, 0.10, 0.09),
                 mix(vec3(0.88, 0.62, 0.42), vec3(0.16, 0.30, 0.58), pow(up, 1.4)),
                 smoothstep(0.35, 0.65, up));
  env += uSunColor * pow(max(dot(dir, uSunDir), 0.0), mix(48.0, 4.0, rough)) * mix(0.65, 0.12, rough);
  return env;
}

vec3 skyColor(vec3 d) {
  float h = clamp(d.y, 0.0, 1.0);
  vec3 sky = mix(vec3(0.75, 0.48, 0.32), vec3(0.08, 0.18, 0.42), pow(h, 0.55));
  float sunCos = max(dot(d, uSunDir), 0.0);
  sky += uSunColor * pow(sunCos, 64.0) * 0.9;
  sky += uSunColor * smoothstep(0.9985, 0.9996, sunCos) * 4.5;
  return sky;
}

void main() {
  float depth = textureLod(uDepthTex, vUv, 0.0).r;
  vec4 wp = uInvViewProj * vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec3 P = wp.xyz / wp.w;
  vec3 toP = P - uCamPos;
  if (depth >= 0.99999) {
    outColor = vec4(skyColor(normalize(toP)), 1.0);
    return;
  }

  vec4 ga = textureLod(uAlbedoTex, vUv, 0.0);
  vec4 gn = textureLod(uNormalTex, vUv, 0.0);
  vec4 gm = textureLod(uMotionTex, vUv, 0.0);
  float ao = textureLod(uAoTex, vUv, 0.0).r;
  vec3 albedo = ga.rgb * ga.rgb;
  float metal = ga.a;
  vec3 N = normalize(gn.xyz);
  float rough = gn.w;
  vec3 V = normalize(-toP);
  float viewDepth = dot(toP, uCamForward);
  vec3 F0 = mix(vec3(0.04), albedo, metal);

  float NdotL = max(dot(N, uSunDir), 0.0);
  float shadow = (NdotL > 0.001 || gm.w > 0.5) ? computeShadow(P, N, NdotL, viewDepth) : 0.0;
  vec3 Lo = evalPBR(N, V, uSunDir, uSunColor * shadow, albedo, rough, metal, F0);
  if (gm.w > 0.5) {
    // Foliage: back-lit transmission
    float sss = pow(clamp(dot(V, -uSunDir), 0.0, 1.0), 3.0) * 0.45;
    Lo += albedo * uSunColor * shadow * sss;
  }

  for (int i = 0; i < 64; i++) {
    if (i >= uLightCount) break;
    vec3 toL = uPointPos[i] - P;
    float dist2 = dot(toL, toL);
    if (dist2 < 1600.0) { // 40 m clustered-light range
      float dist = sqrt(dist2);
      float atten = 1.0 / (1.0 + 0.045 * dist + 0.018 * dist2);
      float smoothCut = clamp(1.0 - dist / 40.0, 0.0, 1.0);
      Lo += evalPBR(N, V, toL / dist, uPointColor[i] * (atten * smoothCut * smoothCut), albedo, rough, metal, F0);
    }
  }

  vec3 R = reflect(-V, N);
  float NdotV = max(dot(N, V), 0.001);
  vec3 Fibl = F0 + (max(vec3(1.0 - rough), F0) - F0) * pow(clamp(1.0 - NdotV, 0.0, 1.0), 5.0);
  vec3 kD = (1.0 - Fibl) * (1.0 - metal);
  vec3 ambient = (proceduralIBL(N, 0.95) * albedo * kD * 0.42
               + proceduralIBL(R, rough) * Fibl * mix(0.75, 0.15, rough)) * mix(0.32, 1.0, ao)
               + textureLod(uGiTex, vUv, 0.0).rgb * albedo * kD * 0.6; // screen-space GI (diffuse bounce)

  vec3 color = ambient + Lo + vec3(1.2, 2.4, 3.8) * gm.z;
  float fogF = 1.0 - exp(-max(viewDepth, 0.0) * 0.0052);
  color = mix(color, vec3(0.24, 0.28, 0.36), clamp(fogF, 0.0, 0.72));
  outColor = vec4(color, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 6B. HALF-RES SCREEN-SPACE GLOBAL ILLUMINATION (like Lumen-style screen traces in UE5 games):
//     cosine-hemisphere rays marched in screen space; hits fetch last frame's resolved HDR
//     (reprojected with the velocity buffer) as one diffuse bounce.
// ---------------------------------------------------------------------------
export const SSGI_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uDepthTex;
uniform sampler2D uNormalTex;
uniform sampler2D uMotionTex;
uniform sampler2D uPrevColorTex;
uniform mat4 uInvProj;
uniform mat4 uProj;
uniform mat4 uViewMat;
uniform int uGiRays;
uniform int uGiSteps;
uniform float uHistValid;

in vec2 vUv;
out vec4 outColor;

${IGN}

vec3 reconstructViewPos(vec2 uv, float depth) {
  vec4 vp = uInvProj * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  return vp.xyz / vp.w;
}

void main() {
  float depth = textureLod(uDepthTex, vUv, 0.0).r;
  if (depth >= 0.99999 || uHistValid < 0.5) {
    outColor = vec4(0.0);
    return;
  }
  vec3 P = reconstructViewPos(vUv, depth);
  vec3 N = normalize(mat3(uViewMat) * textureLod(uNormalTex, vUv, 0.0).xyz);
  vec3 T = normalize(abs(N.z) < 0.9 ? cross(N, vec3(0.0, 0.0, 1.0)) : cross(N, vec3(1.0, 0.0, 0.0)));
  vec3 B = cross(N, T);
  float j = ign(gl_FragCoord.xy);
  int rays = max(uGiRays, 1);
  int steps = max(uGiSteps, 2);
  float maxDist = clamp(-P.z * 0.25, 1.0, 6.0);
  vec3 sum = vec3(0.0);

  for (int r = 0; r < 16; r++) {
    if (r >= rays) break;
    float u1 = fract((float(r) + j) * 0.61803399);
    float u2 = (float(r) + 0.5) / float(rays);
    float phi = 6.2831853 * u1;
    float sr = sqrt(u2);
    vec3 dir = T * (cos(phi) * sr) + B * (sin(phi) * sr) + N * sqrt(1.0 - u2);
    for (int s = 0; s < 12; s++) {
      if (s >= steps) break;
      vec3 q = P + dir * (maxDist * (float(s) + 0.5 + 0.5 * j) / float(steps));
      vec4 clip = uProj * vec4(q, 1.0);
      if (clip.w <= 0.001) break;
      vec2 suv = (clip.xy / clip.w) * 0.5 + 0.5;
      if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) break;
      vec3 sp = reconstructViewPos(suv, textureLod(uDepthTex, suv, 0.0).r);
      float dz = sp.z - q.z;
      if (dz > 0.05 && dz < 1.5) {
        vec2 prevUv = suv - textureLod(uMotionTex, suv, 0.0).xy;
        sum += textureLod(uPrevColorTex, prevUv, 0.0).rgb;
        break;
      }
    }
  }
  outColor = vec4(sum / float(rays), 1.0);
}
`;

// ---------------------------------------------------------------------------
// 8. HALF-RES VOLUMETRIC LIGHT SHAFTS (IGN ray-march through cascade 1)
// ---------------------------------------------------------------------------
export const VOLUMETRIC_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uDepthTex;
uniform sampler2D uShadowMap1;
uniform mat4 uInvViewProj;
uniform mat4 uLightMatrix1;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uCamPos;
uniform int uVolSteps;

in vec2 vUv;
out vec4 outColor;

${IGN}

float hgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

void main() {
  float depth = textureLod(uDepthTex, vUv, 0.0).r;
  vec4 worldEnd = uInvViewProj * vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec3 rayVec = worldEnd.xyz / worldEnd.w - uCamPos;
  float rayLen = max(length(rayVec), 0.0001);
  float maxDist = min(rayLen, 68.0);
  vec3 rayDir = rayVec / rayLen;

  float jitter = ign(gl_FragCoord.xy);
  int steps = max(uVolSteps, 12);
  float stepLen = maxDist / float(steps);
  float scatter = 0.0;
  for (int i = 0; i < 128; i++) {
    if (i >= steps) break;
    vec3 p = uCamPos + rayDir * ((float(i) + jitter) * stepLen);
    vec4 lp = uLightMatrix1 * vec4(p, 1.0);
    vec3 proj = (lp.xyz / lp.w) * 0.5 + 0.5;
    float lit = 1.0;
    if (proj.x >= 0.0 && proj.x <= 1.0 && proj.y >= 0.0 && proj.y <= 1.0 && proj.z <= 1.0) {
      lit = (proj.z - 0.0015 <= textureLod(uShadowMap1, proj.xy, 0.0).r) ? 1.0 : 0.0;
    }
    scatter += lit * exp(-max(p.y + 2.0, 0.0) * 0.075) * stepLen;
  }
  vec3 vol = uSunColor * scatter * (0.014 + 0.032 * hgPhase(dot(rayDir, uSunDir), 0.62));
  outColor = vec4(vol, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 9. FULL-RES SCREEN-SPACE REFLECTIONS (G-buffer normal/roughness, linear march + refine)
// ---------------------------------------------------------------------------
export const SSR_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uSceneTex;
uniform sampler2D uDepthTex;
uniform sampler2D uNormalTex;
uniform mat4 uInvProj;
uniform mat4 uProj;
uniform mat4 uViewMat;
uniform int uSsrSteps;

in vec2 vUv;
out vec4 outColor;

${IGN}

vec3 reconstructViewPos(vec2 uv, float depth) {
  vec4 vp = uInvProj * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  return vp.xyz / vp.w;
}

void main() {
  float depth = textureLod(uDepthTex, vUv, 0.0).r;
  vec4 gn = textureLod(uNormalTex, vUv, 0.0);
  if (depth >= 0.99999 || gn.w > 0.8) { // games skip very rough surfaces
    outColor = vec4(0.0);
    return;
  }
  vec3 P = reconstructViewPos(vUv, depth);
  vec3 N = normalize(mat3(uViewMat) * gn.xyz);
  vec3 V = normalize(-P);
  vec3 R = reflect(-V, N);
  if (R.z > 0.25) {
    outColor = vec4(0.0);
    return;
  }

  int steps = max(uSsrSteps, 8);
  float stepLen = clamp(-P.z * 0.05, 0.25, 1.4);
  vec3 prevPos = P;
  vec3 curPos = P + R * (stepLen * (0.4 + ign(gl_FragCoord.xy)));
  vec3 hitColor = vec3(0.0);
  float hitAlpha = 0.0;

  for (int i = 0; i < 64; i++) {
    if (i >= steps) break;
    vec4 clip = uProj * vec4(curPos, 1.0);
    if (clip.w <= 0.001) break;
    vec2 suv = (clip.xy / clip.w) * 0.5 + 0.5;
    if (suv.x < 0.01 || suv.x > 0.99 || suv.y < 0.01 || suv.y > 0.99) break;
    float sDepth = textureLod(uDepthTex, suv, 0.0).r;
    if (sDepth < 0.99999) {
      float diff = reconstructViewPos(suv, sDepth).z - curPos.z;
      if (diff > 0.02 && diff < stepLen * 2.4) {
        vec3 lo = prevPos;
        vec3 hi = curPos;
        vec2 bestUv = suv;
        for (int b = 0; b < 4; b++) {
          vec3 mid = (lo + hi) * 0.5;
          vec4 mc = uProj * vec4(mid, 1.0);
          vec2 muv = (mc.xy / mc.w) * 0.5 + 0.5;
          vec3 mp = reconstructViewPos(muv, textureLod(uDepthTex, muv, 0.0).r);
          if (mp.z - mid.z > 0.0) {
            hi = mid;
            bestUv = muv;
          } else {
            lo = mid;
          }
        }
        vec2 edge = smoothstep(0.0, 0.12, bestUv) * smoothstep(1.0, 0.88, bestUv);
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
        hitColor = textureLod(uSceneTex, bestUv, 0.0).rgb;
        hitAlpha = edge.x * edge.y * clamp(0.18 + fresnel * 0.55, 0.0, 0.55) * (1.0 - gn.w);
        break;
      }
    }
    prevPos = curPos;
    curPos += R * stepLen;
    stepLen *= 1.07;
  }
  outColor = vec4(hitColor * hitAlpha, hitAlpha);
}
`;

// ---------------------------------------------------------------------------
// 10. TAA RESOLVE: velocity-buffer reprojection + 3x3 variance clipping
// ---------------------------------------------------------------------------
export const TAA_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uCurrTex;
uniform sampler2D uHistTex;
uniform sampler2D uMotionTex;
uniform vec2 uTexelSize;
uniform float uHistValid;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec3 c = texture(uCurrTex, vUv).rgb;
  vec3 m1 = c;
  vec3 m2 = c * c;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec3 s = texture(uCurrTex, vUv + vec2(float(x), float(y)) * uTexelSize).rgb;
      m1 += s;
      m2 += s * s;
    }
  }
  m1 *= (1.0 / 9.0);
  m2 *= (1.0 / 9.0);
  vec3 sigma = sqrt(max(m2 - m1 * m1, vec3(0.0)));

  vec2 prevUv = vUv - texture(uMotionTex, vUv).xy;
  vec3 h = clamp(texture(uHistTex, prevUv).rgb, m1 - 1.25 * sigma, m1 + 1.25 * sigma);
  bool inside = all(greaterThanEqual(prevUv, vec2(0.0))) && all(lessThanEqual(prevUv, vec2(1.0)));
  float w = (uHistValid > 0.5 && inside) ? 0.88 : 0.0;
  outColor = vec4(mix(c, h, w), 1.0);
}
`;

// ---------------------------------------------------------------------------
// 11. MOTION BLUR (per-pixel velocity, full res RGBA16F — bandwidth-heavy like in games)
// ---------------------------------------------------------------------------
export const MOTION_BLUR_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uSrcTex;
uniform sampler2D uMotionTex;
uniform int uMbSamples;
uniform vec2 uResolution;

in vec2 vUv;
out vec4 outColor;

${IGN}

void main() {
  vec2 vel = texture(uMotionTex, vUv).xy * 0.6; // ~ 1/100 s shutter at 60 FPS display
  float lenPx = length(vel * uResolution);
  vec3 c = texture(uSrcTex, vUv).rgb;
  if (lenPx < 0.75) {
    outColor = vec4(c, 1.0);
    return;
  }
  vel *= min(1.0, 32.0 / lenPx); // clamp blur length to 32 px
  int n = max(uMbSamples, 4);
  float j = ign(gl_FragCoord.xy);
  vec3 sum = c;
  for (int i = 0; i < 16; i++) {
    if (i >= n) break;
    sum += textureLod(uSrcTex, vUv + vel * ((float(i) + j) / float(n) - 0.5), 0.0).rgb;
  }
  outColor = vec4(sum / float(n + 1), 1.0);
}
`;

// ---------------------------------------------------------------------------
// 12. JIMENEZ DUAL-KAWASE BLOOM (13-Tap Karis Downsample + 9-Tap Tent Upsample)
// ---------------------------------------------------------------------------
export const BLOOM_DOWNSAMPLE_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uSrcTex;
uniform vec2 uTexelSize;
uniform float uIsPrefilter;

in vec2 vUv;
out vec4 outColor;

vec3 karisWeight(vec3 c) {
  return c / (1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722)));
}

void main() {
  vec2 d = uTexelSize;
  vec3 a = texture(uSrcTex, vUv + vec2(-2.0,  2.0) * d).rgb;
  vec3 b = texture(uSrcTex, vUv + vec2( 0.0,  2.0) * d).rgb;
  vec3 c = texture(uSrcTex, vUv + vec2( 2.0,  2.0) * d).rgb;
  vec3 e = texture(uSrcTex, vUv + vec2(-2.0,  0.0) * d).rgb;
  vec3 f = texture(uSrcTex, vUv).rgb;
  vec3 g = texture(uSrcTex, vUv + vec2( 2.0,  0.0) * d).rgb;
  vec3 h = texture(uSrcTex, vUv + vec2(-2.0, -2.0) * d).rgb;
  vec3 i = texture(uSrcTex, vUv + vec2( 0.0, -2.0) * d).rgb;
  vec3 j = texture(uSrcTex, vUv + vec2( 2.0, -2.0) * d).rgb;
  vec3 k = texture(uSrcTex, vUv + vec2(-1.0,  1.0) * d).rgb;
  vec3 l = texture(uSrcTex, vUv + vec2( 1.0,  1.0) * d).rgb;
  vec3 m = texture(uSrcTex, vUv + vec2(-1.0, -1.0) * d).rgb;
  vec3 n = texture(uSrcTex, vUv + vec2( 1.0, -1.0) * d).rgb;

  vec3 res;
  if (uIsPrefilter > 0.5) {
    res = karisWeight((k + l + m + n) * 0.25) * 0.5
        + (karisWeight((a + b + e + f) * 0.25) + karisWeight((b + c + f + g) * 0.25)
         + karisWeight((e + f + h + i) * 0.25) + karisWeight((f + g + i + j) * 0.25)) * 0.125;
    float br = max(res.r, max(res.g, res.b));
    float knee = 0.35;
    float soft = clamp(br - 1.05 + knee, 0.0, 2.0 * knee);
    soft = (soft * soft) / (4.0 * knee + 0.0001);
    res *= max(max(soft, br - 1.05) / max(br, 0.0001), 0.0);
  } else {
    res = f * 0.125 + (a + c + h + j) * 0.03125 + (b + e + g + i) * 0.0625 + (k + l + m + n) * 0.125;
  }
  outColor = vec4(max(res, vec3(0.0)), 1.0);
}
`;

export const BLOOM_UPSAMPLE_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uSrcTex;
uniform sampler2D uBaseTex;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 d = uTexelSize * 1.25;
  vec3 sum = texture(uSrcTex, vUv).rgb * 4.0;
  sum += (texture(uSrcTex, vUv + vec2(0.0,  d.y)).rgb + texture(uSrcTex, vUv + vec2(0.0, -d.y)).rgb
        + texture(uSrcTex, vUv + vec2(-d.x, 0.0)).rgb + texture(uSrcTex, vUv + vec2( d.x, 0.0)).rgb) * 2.0;
  sum += texture(uSrcTex, vUv + vec2(-d.x,  d.y)).rgb + texture(uSrcTex, vUv + vec2( d.x,  d.y)).rgb
       + texture(uSrcTex, vUv + vec2(-d.x, -d.y)).rgb + texture(uSrcTex, vUv + vec2( d.x, -d.y)).rgb;
  outColor = vec4(texture(uBaseTex, vUv).rgb + sum * (1.0 / 16.0), 1.0);
}
`;

// ---------------------------------------------------------------------------
// 13. COMPOSITE + ACES -> LDR (luma in alpha), FXAA -> present target, copy -> canvas
// ---------------------------------------------------------------------------
export const TONEMAP_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uSceneTex;
uniform sampler2D uVolTex;
uniform sampler2D uSsrTex;
uniform sampler2D uBloomTex;

in vec2 vUv;
out vec4 outColor;

vec3 acesFilm(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec3 hdr = texture(uSceneTex, vUv).rgb + texture(uSsrTex, vUv).rgb * 0.45
           + texture(uVolTex, vUv).rgb + texture(uBloomTex, vUv).rgb * 0.42;
  vec3 c = pow(acesFilm(hdr * 1.08), vec3(1.0 / 2.2));
  outColor = vec4(c, dot(c, vec3(0.299, 0.587, 0.114)));
}
`;

export const FXAA_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uLdrTex;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec4 cM = texture(uLdrTex, vUv);
  float lM = cM.a;
  float lNW = texture(uLdrTex, vUv + vec2(-1.0,  1.0) * uTexelSize).a;
  float lNE = texture(uLdrTex, vUv + vec2( 1.0,  1.0) * uTexelSize).a;
  float lSW = texture(uLdrTex, vUv + vec2(-1.0, -1.0) * uTexelSize).a;
  float lSE = texture(uLdrTex, vUv + vec2( 1.0, -1.0) * uTexelSize).a;
  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));

  vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
  float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
  float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
  dir = clamp(dir * rcpDirMin, vec2(-6.0), vec2(6.0)) * uTexelSize;

  vec3 rgbA = 0.5 * (texture(uLdrTex, vUv + dir * (1.0 / 3.0 - 0.5)).rgb
                   + texture(uLdrTex, vUv + dir * (2.0 / 3.0 - 0.5)).rgb);
  vec3 rgbB = rgbA * 0.5 + 0.25 * (texture(uLdrTex, vUv - dir * 0.5).rgb
                                  + texture(uLdrTex, vUv + dir * 0.5).rgb);
  float lB = dot(rgbB, vec3(0.299, 0.587, 0.114));
  outColor = vec4((lB < lMin || lB > lMax) ? rgbA : rgbB, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 14. TEMPORAL UPSCALER 720p -> 1080p (DLSS / FSR 2 Quality class): jittered input, 3x3
//     reconstruction filter, closest-depth dilated motion vectors, Catmull-Rom history fetch,
//     variance clipping. WebGL has no tensor cores, so this runs on shader cores like FSR 2
//     (cost on an RTX 3050 is in the same ~1 ms range as DLSS).
// ---------------------------------------------------------------------------
export const UPSCALE_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uCurrTex;   // internal-resolution HDR
uniform sampler2D uHistTex;   // output-resolution history
uniform sampler2D uMotionTex; // internal-resolution velocity (UV units)
uniform sampler2D uDepthTex;  // internal-resolution depth
uniform vec2 uInSize;
uniform vec2 uOutTexel;
uniform vec2 uJitterUv;
uniform float uHistValid;

in vec2 vUv;
out vec4 outColor;

vec3 catmullRomHistory(vec2 uv) {
  vec2 texSize = 1.0 / uOutTexel;
  vec2 samplePos = uv * texSize;
  vec2 tp1 = floor(samplePos - 0.5) + 0.5;
  vec2 f = samplePos - tp1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 tp0 = (tp1 - 1.0) * uOutTexel;
  vec2 tp3 = (tp1 + 2.0) * uOutTexel;
  vec2 tp12 = (tp1 + w2 / w12) * uOutTexel;
  vec3 r = textureLod(uHistTex, vec2(tp12.x, tp0.y), 0.0).rgb * (w12.x * w0.y)
         + textureLod(uHistTex, vec2(tp0.x, tp12.y), 0.0).rgb * (w0.x * w12.y)
         + textureLod(uHistTex, tp12, 0.0).rgb * (w12.x * w12.y)
         + textureLod(uHistTex, vec2(tp3.x, tp12.y), 0.0).rgb * (w3.x * w12.y)
         + textureLod(uHistTex, vec2(tp12.x, tp3.y), 0.0).rgb * (w12.x * w3.y);
  float wsum = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  return max(r / wsum, vec3(0.0));
}

void main() {
  vec2 inPos = vUv * uInSize;
  vec2 center = floor(inPos);
  vec3 sum = vec3(0.0);
  float wsum = 0.0;
  vec3 m1 = vec3(0.0);
  vec3 m2 = vec3(0.0);
  float closest = 1.0;
  vec2 closestUv = vUv;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 uvc = (center + vec2(float(x), float(y)) + 0.5) / uInSize;
      vec3 s = textureLod(uCurrTex, uvc, 0.0).rgb;
      vec2 d = (uvc - uJitterUv - vUv) * uInSize; // input pixels from this output pixel
      float w = exp(-2.29 * dot(d, d));
      sum += s * w;
      wsum += w;
      m1 += s;
      m2 += s * s;
      float z = textureLod(uDepthTex, uvc, 0.0).r;
      if (z < closest) {
        closest = z;
        closestUv = uvc;
      }
    }
  }
  vec3 c = sum / max(wsum, 1e-4);
  m1 *= (1.0 / 9.0);
  m2 *= (1.0 / 9.0);
  vec3 sigma = sqrt(max(m2 - m1 * m1, vec3(0.0)));

  vec2 prevUv = vUv - textureLod(uMotionTex, closestUv, 0.0).xy;
  vec3 h = clamp(catmullRomHistory(prevUv), m1 - 1.25 * sigma, m1 + 1.25 * sigma);
  bool inside = all(greaterThanEqual(prevUv, vec2(0.0))) && all(lessThanEqual(prevUv, vec2(1.0)));
  float hw = (uHistValid > 0.5 && inside) ? 0.92 : 0.0;
  outColor = vec4(mix(c, h, hw), 1.0);
}
`;

// Contrast-adaptive sharpening after the upscaler (FSR RCAS-like, LDR) -> present target
export const SHARPEN_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uLdrTex;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec3 c = texture(uLdrTex, vUv).rgb;
  vec3 n = texture(uLdrTex, vUv + vec2(0.0, uTexelSize.y)).rgb;
  vec3 s = texture(uLdrTex, vUv - vec2(0.0, uTexelSize.y)).rgb;
  vec3 e = texture(uLdrTex, vUv + vec2(uTexelSize.x, 0.0)).rgb;
  vec3 w = texture(uLdrTex, vUv - vec2(uTexelSize.x, 0.0)).rgb;
  vec3 mn = min(c, min(min(n, s), min(e, w)));
  vec3 mx = max(c, max(max(n, s), max(e, w)));
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
  vec3 lobe = -amp * 0.18;
  outColor = vec4(clamp((c + lobe * (n + s + e + w)) / (1.0 + 4.0 * lobe), 0.0, 1.0), 1.0);
}
`;

export const COPY_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uSrcTex;
in vec2 vUv;
out vec4 outColor;
void main() {
  outColor = vec4(texture(uSrcTex, vUv).rgb, 1.0);
}
`;
