/**
 * NovaBench 3D — All GLSL ES 3.00 Shaders (Zero external addons, r186 GLSL3)
 *
 * Notice for Three.js r186 ShaderMaterial({ glslVersion: THREE.GLSL3 }):
 * Three.js automatically prepends `#version 300 es`, precision qualifiers,
 * and standard vertex attributes (`position`, `normal`, `uv`, `instanceMatrix`)
 * and matrices (`modelMatrix`, `viewMatrix`, `projectionMatrix`, `cameraPosition`).
 */

// ---------------------------------------------------------------------------
// 1. FULLSCREEN QUAD VERTEX SHADER (shared by Baker & all Post-Process passes)
// ---------------------------------------------------------------------------
export const FULLSCREEN_VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 2. ANTI-DCC HIGH-ENTROPY PROCEDURAL TEXTURE BAKER (2048x2048 R8 per layer)
//    Output: R = height / albedo detail (colour comes from per-pool tint in the PBR shader).
//    Per-pixel hash grain keeps render-target colour compression (DCC) from collapsing
//    the data. Cheap: 9 hashes per texel (was ~37) — content only needs structure + entropy.
// ---------------------------------------------------------------------------
export const BAKER_FRAG = /* glsl */ `
precision highp float;
precision highp int;

in vec2 vUv;
out vec4 outColor;

uniform float uSeed;
uniform float uStyle; // 0: masonry, 1: brushed alloy, 2: weathered basalt, 3: carved panel
uniform float uTexSize;

// PCG3D integer hash — fast, zero periodic artifacts, high per-pixel entropy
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
  float a = hash21(i + vec2(0.0, 0.0), seed);
  float b = hash21(i + vec2(1.0, 0.0), seed);
  float c = hash21(i + vec2(0.0, 1.0), seed);
  float d = hash21(i + vec2(1.0, 1.0), seed);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

void main() {
  // Per-pixel integer coordinate guarantees uncompressible micro-entropy
  vec2 px = floor(vUv * uTexSize);
  float micro = hash21(px, uSeed * 37.7 + uStyle * 5.0);

  float macro = valueNoise(vUv * 12.0, uSeed);
  float mid   = valueNoise(vUv * 48.0 + vec2(macro * 1.4), uSeed + 19.0);

  // Architectural tiling pattern depending on style
  vec2 gridUv = vUv * (uStyle < 1.5 ? vec2(8.0, 16.0) : vec2(12.0, 12.0));
  if (uStyle < 0.5) {
    gridUv.x += step(1.0, mod(gridUv.y, 2.0)) * 0.5;
  }
  vec2 cell = fract(gridUv);
  float seam = smoothstep(0.0, 0.04, cell.x) * smoothstep(0.0, 0.04, 1.0 - cell.x)
             * smoothstep(0.0, 0.04, cell.y) * smoothstep(0.0, 0.04, 1.0 - cell.y);

  float v = (0.22 + 0.42 * macro + 0.30 * mid) * mix(0.45, 1.0, seam);
  v += (micro - 0.5) * 0.18; // high-entropy per-pixel grain
  outColor = vec4(clamp(v, 0.02, 0.98), 0.0, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 3. CSM DEPTH-ONLY PASS (Supports InstancedMesh + Foliage Alpha-Cutout)
// ---------------------------------------------------------------------------
export const CSM_DEPTH_VERT = /* glsl */ `
uniform mat4 uLightSpaceMatrix;
uniform float uTime;
uniform float uIsFoliage;

out vec2 vUv;

void main() {
  vUv = uv;
  vec3 pos = position;

  #ifdef USE_INSTANCING
    vec4 worldPos = modelMatrix * instanceMatrix * vec4(pos, 1.0);
  #else
    vec4 worldPos = modelMatrix * vec4(pos, 1.0);
  #endif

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
    // Procedural alpha-cutout leaf cluster (identical mask to main foliage shader)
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
// 3B. CAMERA DEPTH PRE-PASS (like real forward+/deferred engines: each visible pixel is
//     shaded once instead of once per overdraw layer). Fragment = CSM_DEPTH_FRAG with
//     colorWrite=false; materials use polygonOffset so the main pass passes LessEqual
//     even if the two vertex shaders round differently.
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
// 4. MAIN SCENE PBR + 3-CASCADE CSM + SAMPLER2DARRAY SHADER (GLSL3)
//    - Cook-Torrance GGX + Schlick Fresnel + Procedural IBL
//    - 1 Directional Sun with 3x2048 CSM + 9-tap Rotated Poisson PCF
//    - 8 Dynamic Point Lights (torch/energy beacons)
//    - R8 sampler2DArray, 3 layers per pixel + POM, native LOD (bias 0), colour from
//      per-pool tint. VRAM pressure comes from allocation residency (WDDM pages whole
//      allocations), not from touching every texel.
// ---------------------------------------------------------------------------
export const PBR_VERT = /* glsl */ `
attribute float aLayerIndex;
attribute float aMetalness;

uniform float uUvScale;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;
out float vLayer;
out float vMetal;
out float vViewDepth;

void main() {
  #ifdef USE_INSTANCING
    mat4 worldMat = modelMatrix * instanceMatrix;
    mat3 normMat  = mat3(worldMat);
  #else
    mat4 worldMat = modelMatrix;
    mat3 normMat  = mat3(modelMatrix);
  #endif

  vec4 worldPos = worldMat * vec4(position, 1.0);
  vec4 viewPos  = viewMatrix * worldPos;

  vWorldPos  = worldPos.xyz;
  vNormal    = normalize(normMat * normal);
  vUv        = uv * uUvScale;
  vLayer     = aLayerIndex;
  vMetal     = aMetalness;
  vViewDepth = -viewPos.z;

  gl_Position = projectionMatrix * viewPos;
}
`;

export const PBR_FRAG = /* glsl */ `
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray uTexArray;
uniform sampler2D uShadowMap0;
uniform sampler2D uShadowMap1;
uniform sampler2D uShadowMap2;
uniform mat4 uLightMatrix0;
uniform mat4 uLightMatrix1;
uniform mat4 uLightMatrix2;
uniform vec3 uCsmSplits;

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uPointPos[32];
uniform vec3 uPointColor[32];
uniform int uLightCount;
uniform float uLodBias;
uniform float uTime;
uniform int uPomSteps;
uniform float uPoolLayers;
uniform vec3 uPoolTint;

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;
in float vLayer;
in float vMetal;
in float vViewDepth;

out vec4 outColor;

const float PI = 3.14159265359;

// 16-tap Poisson disk for smooth, game-realistic PCF shadows
const vec2 POISSON[16] = vec2[16](
  vec2(-0.94201624, -0.39906216),
  vec2( 0.94558609, -0.76890725),
  vec2(-0.09418410, -0.92938870),
  vec2( 0.34495938,  0.29387760),
  vec2(-0.91588581,  0.45771432),
  vec2(-0.81544232, -0.87912464),
  vec2(-0.38277543,  0.27676845),
  vec2( 0.97484398,  0.75648379),
  vec2( 0.44323325, -0.97511554),
  vec2( 0.53742981, -0.47373420),
  vec2(-0.26496911, -0.41893023),
  vec2( 0.79197514,  0.19090188),
  vec2(-0.24188840,  0.99706507),
  vec2(-0.81409955,  0.91437590),
  vec2( 0.19984126,  0.78641367),
  vec2( 0.14383161, -0.14100790)
);

float ign(vec2 fragCoord) {
  return fract(52.9829189 * fract(dot(fragCoord, vec2(0.06711056, 0.00583715))));
}

float sampleCascade(sampler2D smap, mat4 lightMat, vec3 worldPos, vec3 N, float texelRadius, float bias, float normalOffset) {
  vec4 lp = lightMat * vec4(worldPos + N * normalOffset, 1.0);
  vec3 proj = lp.xyz / lp.w;
  proj = proj * 0.5 + 0.5;
  if (proj.z > 1.0 || proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0) {
    return 1.0;
  }

  float angle = ign(gl_FragCoord.xy) * 6.2831853;
  float s = sin(angle);
  float c = cos(angle);
  mat2 rot = mat2(c, -s, s, c);

  float lit = 0.0;
  for (int i = 0; i < 16; i++) {
    vec2 ofs = (rot * POISSON[i]) * texelRadius;
    float d = texture(smap, proj.xy + ofs).r;
    lit += (proj.z - bias <= d) ? 1.0 : 0.0;
  }
  return lit * (1.0 / 16.0);
}

float computeShadow(vec3 worldPos, vec3 N, float NdotL) {
  float slopeBias = max(0.0016 * (1.0 - NdotL), 0.0005);
  float texel = 1.0 / 2048.0;
  if (vViewDepth < uCsmSplits.x) {
    return sampleCascade(uShadowMap0, uLightMatrix0, worldPos, N, texel * 1.8, slopeBias, 0.04);
  } else if (vViewDepth < uCsmSplits.y) {
    return sampleCascade(uShadowMap1, uLightMatrix1, worldPos, N, texel * 2.2, slopeBias * 1.5, 0.09);
  } else if (vViewDepth < uCsmSplits.z) {
    return sampleCascade(uShadowMap2, uLightMatrix2, worldPos, N, texel * 2.8, slopeBias * 2.2, 0.18);
  }
  return 1.0;
}

float distributionGGX(float NdotH, float rough) {
  float a = rough * rough;
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(PI * denom * denom, 0.00001);
}

float geometrySmith(float NdotV, float NdotL, float rough) {
  float r = rough + 1.0;
  float k = (r * r) * 0.125;
  float gv = NdotV / (NdotV * (1.0 - k) + k);
  float gl = NdotL / (NdotL * (1.0 - k) + k);
  return gv * gl;
}

vec3 fresnelSchlick(float cosTheta, vec3 F0) {
  return F0 + (1.0 - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

vec3 evalPBR(vec3 N, vec3 V, vec3 L, vec3 radiance, vec3 albedo, float rough, float metal, vec3 F0) {
  float NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) return vec3(0.0);
  vec3 H = normalize(V + L);
  float NdotV = max(dot(N, V), 0.001);
  float NdotH = max(dot(N, H), 0.0);
  float HdotV = max(dot(H, V), 0.0);

  float D = distributionGGX(NdotH, rough);
  float G = geometrySmith(NdotV, NdotL, rough);
  vec3  F = fresnelSchlick(HdotV, F0);

  vec3 spec = (D * G * F) / max(4.0 * NdotV * NdotL, 0.001);
  vec3 kD = (vec3(1.0) - F) * (1.0 - metal);
  return (kD * albedo / PI + spec) * radiance * NdotL;
}

// Analytical procedural IBL (sky + horizon bounce + ground)
vec3 sampleProceduralIBL(vec3 dir, float rough) {
  float up = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 skyZenith  = vec3(0.16, 0.30, 0.58);
  vec3 skyHorizon = vec3(0.88, 0.62, 0.42);
  vec3 groundCol  = vec3(0.11, 0.10, 0.09);
  vec3 env = mix(groundCol, mix(skyHorizon, skyZenith, pow(up, 1.4)), smoothstep(0.35, 0.65, up));
  float sunGlow = pow(max(dot(dir, uSunDir), 0.0), mix(48.0, 4.0, rough));
  env += uSunColor * sunGlow * mix(0.65, 0.12, rough);
  return env;
}

void main() {
  // Construct screen-space cotangent frame for genuine Parallax Occlusion Mapping (POM)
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

  // Parallax Occlusion Mapping (8 or 16 steps) with precomputed gradients (no divergent-loop
  // derivative artifacts). Native LOD (bias 0) like games at native 1080p.
  vec2 gradX = duvdx;
  vec2 gradY = duvdy;
  int steps = max(uPomSteps, 4);
  float stepDepth = 1.0 / float(steps);
  vec2 parallaxDelta = (viewTS.xy / max(abs(viewTS.z), 0.25)) * 0.045 * stepDepth;
  vec2 curUv = vUv;
  float curDepth = 0.0;
  float hA = textureGrad(uTexArray, vec3(curUv, layerIdx), gradX, gradY).r;
  float mapH = 1.0 - hA;

  for (int i = 0; i < 16; i++) {
    if (i >= steps) break;
    if (curDepth >= mapH) break;
    curUv -= parallaxDelta;
    curDepth += stepDepth;
    hA = textureGrad(uTexArray, vec3(curUv, layerIdx), gradX, gradY).r;
    mapH = 1.0 - hA;
  }

  // Five texture reads per pixel from different layers, like a modern material:
  // albedo/height (POM) + detail albedo + ORM + detail normal + macro variation
  float nextLayer = mod(layerIdx + 5.0, uPoolLayers);
  float thirdLayer = mod(layerIdx + 11.0, uPoolLayers);
  float fourthLayer = mod(layerIdx + 17.0, uPoolLayers);
  float fifthLayer = mod(layerIdx + 23.0, uPoolLayers);
  float hB = texture(uTexArray, vec3(curUv * 1.73 + vec2(0.31, 0.17), nextLayer), uLodBias).r;
  float hC = texture(uTexArray, vec3(curUv * 2.89 - vec2(0.19, 0.43), thirdLayer), uLodBias).r;
  float hD = texture(uTexArray, vec3(curUv * 4.31 + vec2(0.11, 0.53), fourthLayer), uLodBias).r;
  float hE = texture(uTexArray, vec3(curUv * 0.37 + vec2(0.71, 0.29), fifthLayer), uLodBias).r;

  vec3 tint = uPoolTint * mix(0.82, 1.18, fract(layerIdx * 0.6180339));
  vec3 albedoSRGB = tint * (0.45 + 0.75 * hA) * (0.80 + 0.40 * hB) * (0.85 + 0.30 * hE);
  vec3 albedo = pow(clamp(albedoSRGB, vec3(0.001), vec3(0.96)), vec3(2.2)); // Linear space
  float rough = clamp(mix(0.86, 0.24, hC) + (hB - 0.5) * 0.2, 0.10, 0.95);
  float metal = vMetal;

  // Screen-space bump perturbation from POM-displaced height + detail normal
  float lum = hA + 0.35 * hC + 0.25 * hD;
  float dhdx = dFdx(lum);
  float dhdy = dFdy(lum);
  float det = dot(dpdx, dp2perp);
  if (abs(det) > 1e-6) {
    vec3 surfGrad = sign(det) * (dhdx * dp2perp + dhdy * dp1perp);
    N = normalize(abs(det) * N - surfGrad * 0.52);
  }

  vec3 F0 = mix(vec3(0.04), albedo, metal);

  // 1. Directional Sun + 3-Cascade CSM
  float NdotL = max(dot(N, uSunDir), 0.0);
  float shadow = (NdotL > 0.001) ? computeShadow(vWorldPos, N, NdotL) : 0.0;
  vec3 Lo = evalPBR(N, V, uSunDir, uSunColor * shadow, albedo, rough, metal, F0);

  // 2. Dynamic point lights (uLightCount of 32, courtyard beacons; forward+-style loop)
  for (int i = 0; i < 32; i++) {
    if (i >= uLightCount) break;
    vec3 toL = uPointPos[i] - vWorldPos;
    float dist2 = dot(toL, toL);
    if (dist2 < 784.0) { // 28m cutoff
      float dist = sqrt(dist2);
      vec3 L = toL / dist;
      float atten = 1.0 / (1.0 + 0.045 * dist + 0.018 * dist2);
      float smoothCut = clamp(1.0 - dist / 28.0, 0.0, 1.0);
      atten *= smoothCut * smoothCut;
      Lo += evalPBR(N, V, L, uPointColor[i] * atten, albedo, rough, metal, F0);
    }
  }

  // 3. Procedural IBL (Diffuse + Specular Reflection)
  vec3 R = reflect(-V, N);
  float NdotV = max(dot(N, V), 0.001);
  vec3 F_ibl = F0 + (max(vec3(1.0 - rough), F0) - F0) * pow(clamp(1.0 - NdotV, 0.0, 1.0), 5.0);
  vec3 kD_ibl = (1.0 - F_ibl) * (1.0 - metal);
  vec3 diffIBL = sampleProceduralIBL(N, 0.95) * albedo * kD_ibl * 0.42;
  vec3 specIBL = sampleProceduralIBL(R, rough) * F_ibl * mix(0.75, 0.15, rough);

  // Subtle architectural emissive energy strips on tall pillars for Bloom highlights
  float strip = smoothstep(0.965, 0.995, sin(vWorldPos.y * 1.4 + layerIdx * 0.9))
              * smoothstep(0.65, 0.95, metal);
  vec3 emissive = vec3(1.2, 2.4, 3.8) * strip * (0.75 + 0.25 * sin(uTime * 2.5 + layerIdx));

  // Exponential distance atmospheric haze
  float fogF = 1.0 - exp(-vViewDepth * 0.0052);
  vec3 fogCol = vec3(0.24, 0.28, 0.36);

  vec3 color = diffIBL + specIBL + Lo + emissive;
  color = mix(color, fogCol, clamp(fogF, 0.0, 0.72));

  outColor = vec4(color, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 5. OVERDRAW ALPHA-CUTOUT FOLIAGE SHADER (Breaks Early-Z, tests ROP/Fillrate)
// ---------------------------------------------------------------------------
export const FOLIAGE_VERT = /* glsl */ `
attribute float aLayerIndex;
uniform float uTime;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;
out float vLayer;
out float vViewDepth;

void main() {
  vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
  float sway = sin(uTime * 1.8 + worldPos.x * 0.5 + worldPos.z * 0.4) * 0.14 * uv.y;
  worldPos.x += sway;
  worldPos.z += sway * 0.6;

  vec4 viewPos = viewMatrix * worldPos;
  vWorldPos  = worldPos.xyz;
  vNormal    = normalize(mat3(modelMatrix * instanceMatrix) * normal);
  vUv        = uv;
  vLayer     = aLayerIndex;
  vViewDepth = -viewPos.z;
  gl_Position = projectionMatrix * viewPos;
}
`;

export const FOLIAGE_FRAG = /* glsl */ `
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray uTexArray;
uniform vec3 uSunDir;
uniform vec3 uSunColor;

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;
in float vLayer;
in float vViewDepth;

out vec4 outColor;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  float angle = atan(p.y, p.x);
  float lobes = 0.68 + 0.24 * cos(angle * 5.0) + 0.08 * sin(angle * 11.0);
  if (r > lobes) discard;

  float tex = texture(uTexArray, vec3(vUv * 2.0, floor(vLayer + 0.5))).r;
  vec3 leafBase = mix(vec3(0.07, 0.22, 0.08), vec3(0.24, 0.36, 0.10), tex);

  vec3 N = normalize(gl_FrontFacing ? vNormal : -vNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  float NdotL = max(dot(N, uSunDir), 0.0);
  // Subsurface scattering approximation for backlit foliage
  float sss = pow(clamp(dot(V, -uSunDir), 0.0, 1.0), 3.0) * 0.45;

  vec3 lit = leafBase * (vec3(0.18, 0.24, 0.28) + uSunColor * (NdotL * 0.85 + sss));
  float fogF = 1.0 - exp(-vViewDepth * 0.0052);
  lit = mix(lit, vec3(0.24, 0.28, 0.36), clamp(fogF, 0.0, 0.72));

  outColor = vec4(lit, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 6. PROCEDURAL HDR SKY DOME SHADER
// ---------------------------------------------------------------------------
export const SKY_VERT = /* glsl */ `
out vec3 vWorldDir;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldDir = wp.xyz;
  vec4 pos = projectionMatrix * mat4(mat3(viewMatrix)) * vec4(position, 1.0);
  gl_Position = pos.xyww; // Always at far plane (depth = 1.0)
}
`;

export const SKY_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
in vec3 vWorldDir;
out vec4 outColor;

void main() {
  vec3 d = normalize(vWorldDir);
  float h = clamp(d.y, 0.0, 1.0);
  vec3 zenith  = vec3(0.08, 0.18, 0.42);
  vec3 horizon = vec3(0.75, 0.48, 0.32);
  vec3 sky = mix(horizon, zenith, pow(h, 0.55));

  float sunCos = max(dot(d, uSunDir), 0.0);
  sky += uSunColor * pow(sunCos, 64.0) * 0.9;
  sky += uSunColor * smoothstep(0.9985, 0.9996, sunCos) * 4.5;

  outColor = vec4(sky, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 7. HALF-RES HORIZON/HEMISPHERE SSAO (16/24-tap Vogel Spiral + IGN Rotation)
// ---------------------------------------------------------------------------
export const SSAO_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uDepthTex;
uniform mat4 uInvProj;
uniform mat4 uProj;
uniform vec2 uTexelSize;
uniform int uSsaoSamples;

in vec2 vUv;
out vec4 outColor;

vec3 reconstructViewPos(vec2 uv, float depth) {
  vec4 clip = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec4 vp = uInvProj * clip;
  return vp.xyz / vp.w;
}

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  float depth = texture(uDepthTex, vUv).r;
  if (depth >= 0.9999) {
    outColor = vec4(1.0);
    return;
  }

  vec3 P = reconstructViewPos(vUv, depth);
  vec3 dpdx = dFdx(P);
  vec3 dpdy = dFdy(P);
  vec3 N = normalize(cross(dpdx, dpdy));

  float ang = ign(gl_FragCoord.xy) * 6.2831853;
  vec3 randVec = vec3(cos(ang), sin(ang), 0.0);
  vec3 T = normalize(randVec - N * dot(randVec, N));
  vec3 B = cross(N, T);
  mat3 TBN = mat3(T, B, N);

  float radius = clamp(-P.z * 0.07, 0.7, 2.8);
  int count = max(uSsaoSamples, 8);
  float occ = 0.0;

  for (int i = 0; i < 24; i++) {
    if (i >= count) break;
    float fi = (float(i) + 0.5) / float(count);
    float r = sqrt(fi);
    float theta = float(i) * 2.3999632 + ang;
    vec3 hemi = vec3(cos(theta) * r, sin(theta) * r, mix(0.18, 0.92, fi));
    vec3 sp = P + (TBN * hemi) * (radius * mix(0.25, 1.0, fi));
    vec4 clip = uProj * vec4(sp, 1.0);
    vec2 suv = (clip.xy / clip.w) * 0.5 + 0.5;
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
    float sDepth = texture(uDepthTex, suv).r;
    vec3 sPos = reconstructViewPos(suv, sDepth);
    float rangeCheck = smoothstep(0.0, 1.0, radius / max(abs(P.z - sPos.z), 0.001));
    occ += (sPos.z >= sp.z + 0.04 ? 1.0 : 0.0) * rangeCheck;
  }

  float ao = 1.0 - (occ / float(count)) * 0.80;
  outColor = vec4(ao, depth, 0.0, 1.0);
}
`;

// Depth-aware bilateral blur for SSAO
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
    float dz = abs(s.g - center.g);
    float w = exp(-dz * 1800.0) * (i == -1 || i == 1 ? 0.22 : 0.14);
    sum += s.r * w;
    wSum += w;
  }

  outColor = vec4(sum / max(wSum, 0.0001), center.g, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 8. HALF-RES VOLUMETRIC LIGHT SHAFTS (24/36-Step IGN Raymarching on CSM)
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

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

float hgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

void main() {
  float depth = texture(uDepthTex, vUv).r;
  vec4 clip = vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec4 worldEnd = uInvViewProj * clip;
  worldEnd.xyz /= worldEnd.w;

  vec3 rayVec = worldEnd.xyz - uCamPos;
  float maxDist = min(length(rayVec), 68.0);
  vec3 rayDir = rayVec / max(length(rayVec), 0.0001);

  float jitter = ign(gl_FragCoord.xy);
  int steps = max(uVolSteps, 12);
  float stepLen = maxDist / float(steps);
  float scatter = 0.0;

  for (int i = 0; i < 36; i++) {
    if (i >= steps) break;
    float t = (float(i) + jitter) * stepLen;
    vec3 p = uCamPos + rayDir * t;
    vec4 lp = uLightMatrix1 * vec4(p, 1.0);
    vec3 proj = (lp.xyz / lp.w) * 0.5 + 0.5;
    float lit = 1.0;
    if (proj.x >= 0.0 && proj.x <= 1.0 && proj.y >= 0.0 && proj.y <= 1.0 && proj.z <= 1.0) {
      float sd = texture(uShadowMap1, proj.xy).r;
      lit = (proj.z - 0.0015 <= sd) ? 1.0 : 0.0;
    }
    float heightDensity = exp(-max(p.y + 2.0, 0.0) * 0.075);
    scatter += lit * heightDensity * stepLen;
  }

  float phase = hgPhase(dot(rayDir, uSunDir), 0.62);
  vec3 vol = uSunColor * scatter * (0.014 + 0.032 * phase);
  outColor = vec4(vol, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 8B. HALF-RES SCREEN-SPACE REFLECTIONS (16/28-Step Linear + Binary Refine)
// ---------------------------------------------------------------------------
export const SSR_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uSceneTex;
uniform sampler2D uDepthTex;
uniform mat4 uInvProj;
uniform mat4 uProj;
uniform int uSsrSteps;

in vec2 vUv;
out vec4 outColor;

vec3 reconstructViewPos(vec2 uv, float depth) {
  vec4 clip = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec4 vp = uInvProj * clip;
  return vp.xyz / vp.w;
}

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  float depth = texture(uDepthTex, vUv).r;
  if (depth >= 0.9999) {
    outColor = vec4(0.0);
    return;
  }

  vec3 P = reconstructViewPos(vUv, depth);
  vec3 N = normalize(cross(dFdx(P), dFdy(P)));
  vec3 V = normalize(-P);
  vec3 R = reflect(-V, N);

  // Skip rays pointing back toward the camera
  if (R.z > 0.25) {
    outColor = vec4(0.0);
    return;
  }

  int steps = max(uSsrSteps, 8);
  float jitter = ign(gl_FragCoord.xy);
  float stepLen = clamp(-P.z * 0.06, 0.35, 1.6);
  vec3 prevPos = P;
  vec3 curPos = P + R * (stepLen * (0.4 + jitter));

  vec3 hitColor = vec3(0.0);
  float hitAlpha = 0.0;

  for (int i = 0; i < 28; i++) {
    if (i >= steps) break;
    vec4 clip = uProj * vec4(curPos, 1.0);
    if (clip.w <= 0.001) break;
    vec2 suv = (clip.xy / clip.w) * 0.5 + 0.5;
    if (suv.x < 0.01 || suv.x > 0.99 || suv.y < 0.01 || suv.y > 0.99) break;

    float sDepth = texture(uDepthTex, suv).r;
    if (sDepth < 0.9999) {
      vec3 sPos = reconstructViewPos(suv, sDepth);
      float diff = sPos.z - curPos.z;
      if (diff > 0.02 && diff < stepLen * 2.4) {
        // 3-step binary search refinement for crisp reflections
        vec3 lo = prevPos;
        vec3 hi = curPos;
        vec2 bestUv = suv;
        for (int b = 0; b < 3; b++) {
          vec3 mid = (lo + hi) * 0.5;
          vec4 mc = uProj * vec4(mid, 1.0);
          vec2 muv = (mc.xy / mc.w) * 0.5 + 0.5;
          float md = texture(uDepthTex, muv).r;
          vec3 mp = reconstructViewPos(muv, md);
          if (mp.z - mid.z > 0.0) {
            hi = mid;
            bestUv = muv;
          } else {
            lo = mid;
          }
        }
        vec2 edge = smoothstep(0.0, 0.12, bestUv) * smoothstep(1.0, 0.88, bestUv);
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
        hitColor = texture(uSceneTex, bestUv).rgb;
        hitAlpha = edge.x * edge.y * clamp(0.18 + fresnel * 0.55, 0.0, 0.55);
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
// 9. JIMENEZ DUAL-KAWASE BLOOM (13-Tap Karis Downsample + 9-Tap Tent Upsample)
// ---------------------------------------------------------------------------
export const BLOOM_DOWNSAMPLE_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uSrcTex;
uniform vec2 uTexelSize;
uniform float uIsPrefilter;

in vec2 vUv;
out vec4 outColor;

vec3 karisWeight(vec3 c) {
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return c / (1.0 + luma);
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
    vec3 g0 = karisWeight((k + l + m + n) * 0.25);
    vec3 g1 = karisWeight((a + b + e + f) * 0.25);
    vec3 g2 = karisWeight((b + c + f + g) * 0.25);
    vec3 g3 = karisWeight((e + f + h + i) * 0.25);
    vec3 g4 = karisWeight((f + g + i + j) * 0.25);
    res = g0 * 0.5 + (g1 + g2 + g3 + g4) * 0.125;
    float br = max(res.r, max(res.g, res.b));
    float knee = 0.35;
    float thresh = 1.05;
    float soft = clamp(br - thresh + knee, 0.0, 2.0 * knee);
    soft = (soft * soft) / (4.0 * knee + 0.0001);
    float contrib = max(soft, br - thresh) / max(br, 0.0001);
    res *= max(contrib, 0.0);
  } else {
    res = f * 0.125
        + (a + c + h + j) * 0.03125
        + (b + e + g + i) * 0.0625
        + (k + l + m + n) * 0.125;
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
  vec3 sum = vec3(0.0);
  sum += texture(uSrcTex, vUv + vec2(-d.x,  d.y)).rgb * 1.0;
  sum += texture(uSrcTex, vUv + vec2( 0.0,  d.y)).rgb * 2.0;
  sum += texture(uSrcTex, vUv + vec2( d.x,  d.y)).rgb * 1.0;
  sum += texture(uSrcTex, vUv + vec2(-d.x,  0.0)).rgb * 2.0;
  sum += texture(uSrcTex, vUv).rgb * 4.0;
  sum += texture(uSrcTex, vUv + vec2( d.x,  0.0)).rgb * 2.0;
  sum += texture(uSrcTex, vUv + vec2(-d.x, -d.y)).rgb * 1.0;
  sum += texture(uSrcTex, vUv + vec2( 0.0, -d.y)).rgb * 2.0;
  sum += texture(uSrcTex, vUv + vec2( d.x, -d.y)).rgb * 1.0;
  vec3 up = sum * (1.0 / 16.0);
  vec3 base = texture(uBaseTex, vUv).rgb;
  outColor = vec4(base + up, 1.0);
}
`;

// ---------------------------------------------------------------------------
// 9B. TAA RESOLVE: camera reprojection from depth + 3x3 variance clipping of history
//     (the standard modern-game temporal pass; full-res RGBA16F read/write traffic)
// ---------------------------------------------------------------------------
export const TAA_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uCurrTex;
uniform sampler2D uHistTex;
uniform sampler2D uDepthTex;
uniform mat4 uInvViewProj;
uniform mat4 uPrevViewProj;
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
  vec3 lo = m1 - 1.25 * sigma;
  vec3 hi = m1 + 1.25 * sigma;

  float depth = texture(uDepthTex, vUv).r;
  vec4 wp = uInvViewProj * vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  wp /= wp.w;
  vec4 pc = uPrevViewProj * wp;
  vec2 prevUv = (pc.xy / max(pc.w, 1e-5)) * 0.5 + 0.5;

  vec3 h = clamp(texture(uHistTex, prevUv).rgb, lo, hi);
  bool inside = all(greaterThanEqual(prevUv, vec2(0.0))) && all(lessThanEqual(prevUv, vec2(1.0)));
  float w = (uHistValid > 0.5 && inside && pc.w > 0.0) ? 0.88 : 0.0;
  outColor = vec4(mix(c, h, w), 1.0);
}
`;

// ---------------------------------------------------------------------------
// 10. COMPOSITE + ACES TONE MAPPING -> LDR target (luma in alpha), then FXAA pass.
//     Two passes like in games: 5 reads/pixel + 9 reads/pixel instead of 45 reads/pixel.
// ---------------------------------------------------------------------------
export const TONEMAP_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uSceneTex;
uniform sampler2D uAoTex;
uniform sampler2D uVolTex;
uniform sampler2D uSsrTex;
uniform sampler2D uBloomTex;

in vec2 vUv;
out vec4 outColor;

vec3 acesFilm(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 sampleHdr(vec2 uv) {
  vec3 col = texture(uSceneTex, uv).rgb;
  float ao = texture(uAoTex, uv).r;
  vec3 vol = texture(uVolTex, uv).rgb;
  vec4 ssr = texture(uSsrTex, uv);
  vec3 blm = texture(uBloomTex, uv).rgb;
  return col * mix(0.32, 1.0, ao) + ssr.rgb * 0.45 + vol + blm * 0.42;
}

void main() {
  vec3 c = pow(acesFilm(sampleHdr(vUv) * 1.08), vec3(1.0 / 2.2)); // display encoding
  outColor = vec4(c, dot(c, vec3(0.299, 0.587, 0.114)));
}
`;

export const FXAA_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uLdrTex;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  // Lightweight FXAA in tonemapped space (luma pre-stored in alpha)
  vec4 cM  = texture(uLdrTex, vUv);
  float lM = cM.a;
  float lNW = texture(uLdrTex, vUv + vec2(-1.0,  1.0) * uTexelSize).a;
  float lNE = texture(uLdrTex, vUv + vec2( 1.0,  1.0) * uTexelSize).a;
  float lSW = texture(uLdrTex, vUv + vec2(-1.0, -1.0) * uTexelSize).a;
  float lSE = texture(uLdrTex, vUv + vec2( 1.0, -1.0) * uTexelSize).a;
  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));

  vec2 dir;
  dir.x = -((lNW + lNE) - (lSW + lSE));
  dir.y =  ((lNW + lSW) - (lNE + lSE));
  float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
  float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
  dir = clamp(dir * rcpDirMin, vec2(-6.0), vec2(6.0)) * uTexelSize;

  vec3 rgbA = 0.5 * (
    texture(uLdrTex, vUv + dir * (1.0 / 3.0 - 0.5)).rgb +
    texture(uLdrTex, vUv + dir * (2.0 / 3.0 - 0.5)).rgb
  );
  vec3 rgbB = rgbA * 0.5 + 0.25 * (
    texture(uLdrTex, vUv + dir * -0.5).rgb +
    texture(uLdrTex, vUv + dir *  0.5).rgb
  );

  float lB = luma(rgbB);
  // LDR target is already display-encoded (gamma 2.2), like a game's RGBA8 LDR buffer
  outColor = vec4((lB < lMin || lB > lMax) ? rgbA : rgbB, 1.0);
}
`;
