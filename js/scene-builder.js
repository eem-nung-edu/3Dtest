/**
 * NovaBench 3D — Deterministic Procedural Scene (v3)
 *
 * 1. SECTORS (64) G-buffer materials x 4 texture arrays each = 256 texture bindings per frame,
 *    so every texture unit of the hot working set (up to 6 GB) is referenced every frame.
 *    Instances are spread over sectors with a coprime stride (idx * 37 mod 64): neighbouring
 *    objects use different materials, every ring of the amphitheatre contains all sectors.
 * 2. Invariance across phases: geometry, draw calls, lights and shader math are identical;
 *    only the texture units behind the bindings change (working-set size / streaming).
 * 3. Third-person camera (~2 m above the floor) walks a corridor between two colonnade rings
 *    at a fixed speed: near walls and floor fill most of the screen, so high mip levels are
 *    really sampled (texel density ~700 texels/m, LOD bias -0.5 as with TAA in games).
 * 4. Depth pre-pass mirror scene + low-poly shadow proxies (shadow LOD).
 * 5. Deterministic PRNG (Mulberry32) and analytic camera path (no arc-length lookups).
 */

import * as THREE from 'three';
import {
  SECTORS,
  TEX_PER_MATERIAL,
  UNIT_LAYERS,
  LOAD_PRESETS,
  DEFAULT_PRESET,
  PATH_LOOP_SEC,
  RENDER_WIDTH,
  RENDER_HEIGHT
} from './config.js?v=3.3.1';
import {
  GBUFFER_VERT,
  GBUFFER_FRAG,
  FOLIAGE_VERT,
  FOLIAGE_FRAG,
  CSM_DEPTH_VERT,
  CSM_DEPTH_FRAG,
  PREPASS_VERT
} from './shaders.js?v=3.3.1';

const FLOOR_COUNT = 529; // 23 x 23 courtyard grid
const PILLAR_COUNT = 1031; // 5 colonnade rings
const BEAM_COUNT = 480;
const WALL_COUNT = 520;
const TOTAL_INSTANCES = FLOOR_COUNT + PILLAR_COUNT + BEAM_COUNT + WALL_COUNT; // 2560
const SECTOR_STRIDE = 37; // coprime with SECTORS -> balanced, spatially spread assignment
const FOLIAGE_COUNT = 3200;
const MAX_LIGHTS = 64; // must match uPointPos[64] / uPointColor[64] in LIGHTING_FRAG
const TEX_UNIFORMS = ['uTexA', 'uTexB', 'uTexC', 'uTexD'];

// Corridor between colonnade ring 1 (r 15.3) and ring 2 (r 22.1)
const PATH_RADIUS = 18.7;
const RING_RADII = [8.5, 15.3, 22.1, 28.9, 35.7];
const LIGHT_RADII = [11.9, 18.7, 25.5, 32.3]; // corridor centre lines

if (TOTAL_INSTANCES % SECTORS !== 0) throw new Error('TOTAL_INSTANCES must be divisible by SECTORS');
if (TEX_UNIFORMS.length !== TEX_PER_MATERIAL) throw new Error('TEX_UNIFORMS must match TEX_PER_MATERIAL');

function unitTint(unitIdx, out) {
  const h = (unitIdx * 0.61803398875) % 1;
  const k = 0.5 + 0.5 * Math.sin(h * Math.PI * 2);
  return out.set(0.62 * k + 0.38 * (1 - k), 0.52 * k + 0.44 * (1 - k), 0.42 * k + 0.50 * (1 - k));
}

function createRng(seed) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fluted, banded column: 36 radial x 16 height segments (1224 triangles, ~3.1M per pass —
 *  modern games draw 3-10M triangles per frame). */
function createDetailedPillarGeometry() {
  const geo = new THREE.CylinderGeometry(0.88, 1.05, 4.2, 36, 16, false);
  const pos = geo.attributes.position;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const ang = Math.atan2(z, x);
    const r = Math.hypot(x, z);
    const ny = y / 2.1;
    const flute = 1.0 + 0.055 * Math.cos(ang * 12.0) * (1.0 - Math.min(1.0, Math.pow(Math.abs(ny), 6.0)));
    const band = Math.abs(ny) > 0.84 ? 1.16 : (Math.abs(ny) > 0.72 && Math.abs(ny) < 0.78 ? 1.08 : 1.0);
    if (r > 0.01) {
      pos.setX(i, x * flute * band);
      pos.setZ(i, z * flute * band);
    }
    uv.setXY(i, uv.getX(i) * 2.0, uv.getY(i) * 2.0);
  }
  geo.computeVertexNormals();
  return geo;
}

/** Shadow LOD1 proxy (16 sides x 2, 96 triangles), slightly inside the visible column. */
function createShadowProxyGeometry() {
  return new THREE.CylinderGeometry(0.8, 0.95, 4.1, 16, 2, false);
}

/** 3 crossed 2x2-segment cards (24 triangles) for alpha-cutout overdraw. */
function createFoliageTuftGeometry() {
  const planes = [];
  for (let k = 0; k < 3; k++) {
    const p = new THREE.PlaneGeometry(2.4, 2.4, 2, 2);
    p.rotateY((k * Math.PI) / 3);
    p.translate(0, 1.1, 0);
    planes.push(p);
  }
  return mergeSimpleGeometries(planes);
}

function mergeSimpleGeometries(geoms) {
  let totalVerts = 0;
  let totalIndices = 0;
  for (const g of geoms) {
    totalVerts += g.attributes.position.count;
    totalIndices += g.index ? g.index.count : g.attributes.position.count;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = new Uint32Array(totalIndices);
  let vOffset = 0;
  let iOffset = 0;
  for (const g of geoms) {
    positions.set(g.attributes.position.array, vOffset * 3);
    normals.set(g.attributes.normal.array, vOffset * 3);
    uvs.set(g.attributes.uv.array, vOffset * 2);
    const count = g.attributes.position.count;
    if (g.index) {
      const idx = g.index.array;
      for (let i = 0; i < idx.length; i++) indices[iOffset + i] = idx[i] + vOffset;
      iOffset += idx.length;
    } else {
      for (let i = 0; i < count; i++) indices[iOffset + i] = vOffset + i;
      iOffset += count;
    }
    vOffset += count;
    g.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  return merged;
}

export class BenchmarkScene {
  constructor() {
    this.scene = new THREE.Scene(); // G-buffer pass
    this.shadowScene = new THREE.Scene(); // CSM depth (shadow proxies)
    this.prepassScene = new THREE.Scene(); // camera depth pre-pass
    this.camera = new THREE.PerspectiveCamera(56, RENDER_WIDTH / RENDER_HEIGHT, 0.4, 260);

    this.sunDir = new THREE.Vector3(0.58, 0.68, 0.45).normalize();
    this.sunColor = new THREE.Vector3(3.15, 2.75, 2.25);

    this.pointPositions = [];
    this.pointColors = [];
    const palette = [
      [12.0, 5.2, 1.8], [2.4, 7.8, 13.5], [13.0, 4.0, 2.2], [2.8, 9.5, 11.0],
      [11.5, 6.4, 2.5], [3.5, 6.2, 13.0], [12.5, 5.0, 3.0], [4.0, 10.5, 9.5]
    ];
    for (let i = 0; i < MAX_LIGHTS; i++) {
      const c = palette[i % palette.length];
      this.pointPositions.push(new THREE.Vector3());
      this.pointColors.push(new THREE.Vector3(c[0], c[1], c[2]).multiplyScalar(0.2)); // 64 lights: dimmer each, similar total brightness
    }

    const preset = LOAD_PRESETS[DEFAULT_PRESET];
    // Uniform objects shared by reference between materials and the render pipeline
    this.sharedUniforms = {
      uSunDir: { value: this.sunDir },
      uSunColor: { value: this.sunColor },
      uPointPos: { value: this.pointPositions },
      uPointColor: { value: this.pointColors },
      uLightCount: { value: Math.min(MAX_LIGHTS, preset.lights) },
      uLodBias: { value: -0.5 },
      uUnitLayers: { value: UNIT_LAYERS },
      uTime: { value: 0.0 },
      uPrevTime: { value: 0.0 },
      uPomSteps: { value: preset.pomSteps },
      uPrevViewProj: { value: new THREE.Matrix4() },
      uJitterVel: { value: new THREE.Vector2() } // upscaling-mode jitter delta (UV), set by the pipeline
    };
    this.csmUniforms = {
      uLightSpaceMatrix: { value: new THREE.Matrix4() }
    };

    this.sectorMaterials = [];
    this.sectorMeshes = [];
    this.foliageMaterial = null;
    this.totalTriangles = 0;
    this._lastTime = 0;
    this._hasTime = false;

    this._camPos = new THREE.Vector3();
    this._camLook = new THREE.Vector3();

    this._buildArchitecture();
    this._buildFoliage();
    this.update(0);
  }

  _makePrepassMaterial(isFoliage) {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PREPASS_VERT,
      fragmentShader: CSM_DEPTH_FRAG,
      uniforms: {
        uTime: this.sharedUniforms.uTime,
        uIsFoliage: { value: isFoliage ? 1.0 : 0.0 }
      },
      side: isFoliage ? THREE.DoubleSide : THREE.FrontSide,
      colorWrite: false,
      // Pre-pass depth sits slightly behind the G-buffer pass -> LessEqual passes exactly
      // the visible surface even with different float rounding (each pixel shaded once).
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1
    });
  }

  _makeCsmMaterial(isFoliage) {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: CSM_DEPTH_VERT,
      fragmentShader: CSM_DEPTH_FRAG,
      uniforms: {
        uLightSpaceMatrix: this.csmUniforms.uLightSpaceMatrix,
        uTime: this.sharedUniforms.uTime,
        uIsFoliage: { value: isFoliage ? 1.0 : 0.0 }
      },
      side: isFoliage ? THREE.DoubleSide : THREE.FrontSide,
      colorWrite: false // depth-only, as in games
    });
  }

  _buildArchitecture() {
    const rng = createRng(20261218);
    const baseGeo = createDetailedPillarGeometry();
    this.shadowProxyGeo = createShadowProxyGeometry();
    const trisPerInstance = baseGeo.index.count / 3;

    const matrices = Array.from({ length: SECTORS }, () => []);
    const layers = Array.from({ length: SECTORS }, () => []);
    const metals = Array.from({ length: SECTORS }, () => []);
    const dummy = new THREE.Object3D();
    const perRing = PILLAR_COUNT / RING_RADII.length;

    for (let idx = 0; idx < TOTAL_INSTANCES; idx++) {
      const sector = (idx * SECTOR_STRIDE) % SECTORS;
      let metal;

      if (idx < FLOOR_COUNT) {
        const gridN = 23;
        const gx = (idx % gridN) - gridN * 0.5 + 0.5;
        const gz = Math.floor(idx / gridN) - gridN * 0.5 + 0.5;
        dummy.position.set(gx * 3.8 + (rng() - 0.5) * 0.14, -2.0 + (rng() - 0.5) * 0.25, gz * 3.8 + (rng() - 0.5) * 0.14);
        dummy.rotation.set(0, Math.floor(rng() * 4) * (Math.PI * 0.5), 0);
        dummy.scale.set(2.15, 0.35 + rng() * 0.2, 2.15);
        metal = rng() < 0.32 ? 0.76 : 0.10;
      } else if (idx < FLOOR_COUNT + PILLAR_COUNT) {
        // Colonnade rings: consecutive instances per ring (every ring holds all sectors)
        const k = idx - FLOOR_COUNT;
        const ring = Math.min(RING_RADII.length - 1, Math.floor(k / perRing));
        const kr = k - ring * perRing;
        const angle = (kr / perRing) * Math.PI * 2.0 + ring * 0.37;
        const radius = RING_RADII[ring] + (rng() - 0.5) * 1.0;
        const heightScale = 1.4 + ring * 0.65 + rng() * 1.15;
        dummy.position.set(Math.cos(angle) * radius, heightScale * 2.0 - 1.8 + ring * 0.75, Math.sin(angle) * radius);
        dummy.rotation.set((rng() - 0.5) * 0.04, -angle, (rng() - 0.5) * 0.04);
        dummy.scale.set(0.85 + rng() * 0.55, heightScale, 0.85 + rng() * 0.55);
        metal = rng() < 0.42 ? 0.84 : 0.12;
      } else if (idx < FLOOR_COUNT + PILLAR_COUNT + BEAM_COUNT) {
        // Overhead beams / arches (lowest underside ~3.5 m, above the camera)
        const k = idx - FLOOR_COUNT - PILLAR_COUNT;
        const angle = (k / BEAM_COUNT) * Math.PI * 2.0 * 3.0;
        const radius = 11.0 + (k % 5) * 6.4;
        const elev = 4.2 + (k % 4) * 3.1;
        dummy.position.set(Math.cos(angle) * radius, elev, Math.sin(angle) * radius);
        dummy.rotation.set(Math.PI * 0.5, angle + Math.PI * 0.5, (rng() - 0.5) * 0.18);
        dummy.scale.set(0.62, 1.9 + rng() * 1.1, 0.62);
        metal = rng() < 0.48 ? 0.86 : 0.15;
      } else {
        // Outer citadel walls & spires (radius 38..62 m)
        const k = idx - FLOOR_COUNT - PILLAR_COUNT - BEAM_COUNT;
        const angle = (k / WALL_COUNT) * Math.PI * 2.0 * 2.0;
        const radius = 38.0 + (k % 3) * 10.5 + (rng() - 0.5) * 3.0;
        const heightScale = 3.2 + (k % 3) * 1.6 + rng() * 2.0;
        dummy.position.set(Math.cos(angle) * radius, heightScale * 1.9 - 1.5, Math.sin(angle) * radius);
        dummy.rotation.set(0, -angle, 0);
        dummy.scale.set(1.6 + rng() * 0.9, heightScale, 1.6 + rng() * 0.9);
        metal = rng() < 0.38 ? 0.78 : 0.14;
      }

      dummy.updateMatrix();
      layers[sector].push(matrices[sector].length % UNIT_LAYERS);
      matrices[sector].push(dummy.matrix.clone());
      metals[sector].push(metal);
    }

    this.csmArchMaterial = this._makeCsmMaterial(false);
    this.prepassArchMaterial = this._makePrepassMaterial(false);
    const su = this.sharedUniforms;

    for (let s = 0; s < SECTORS; s++) {
      const geo = baseGeo.clone();
      const count = matrices[s].length;
      geo.setAttribute('aLayerIndex', new THREE.InstancedBufferAttribute(new Float32Array(layers[s]), 1));
      geo.setAttribute('aMetalness', new THREE.InstancedBufferAttribute(new Float32Array(metals[s]), 1));

      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: GBUFFER_VERT,
        fragmentShader: GBUFFER_FRAG,
        uniforms: {
          uLodBias: su.uLodBias,
          uTime: su.uTime,
          uPomSteps: su.uPomSteps,
          uUnitLayers: su.uUnitLayers,
          uPrevViewProj: su.uPrevViewProj,
          uJitterVel: su.uJitterVel,
          uTexA: { value: null },
          uTexB: { value: null },
          uTexC: { value: null },
          uTexD: { value: null },
          uUvScale: { value: 1.0 }, // geometry UV x2 -> ~2 tiles per column = ~700 texels/m
          uPoolTint: { value: new THREE.Vector3(0.5, 0.5, 0.5) }
        }
      });

      const mesh = new THREE.InstancedMesh(geo, mat, count);
      mesh.frustumCulled = false;
      for (let i = 0; i < count; i++) mesh.setMatrixAt(i, matrices[s][i]);
      mesh.instanceMatrix.needsUpdate = true;
      this.scene.add(mesh);
      this.sectorMeshes.push(mesh);
      this.sectorMaterials.push(mat);

      const smesh = new THREE.InstancedMesh(this.shadowProxyGeo, this.csmArchMaterial, count);
      smesh.instanceMatrix = mesh.instanceMatrix;
      smesh.frustumCulled = false;
      this.shadowScene.add(smesh);

      const pmesh = new THREE.InstancedMesh(geo, this.prepassArchMaterial, count);
      pmesh.instanceMatrix = mesh.instanceMatrix;
      pmesh.frustumCulled = false;
      this.prepassScene.add(pmesh);

      this.totalTriangles += trisPerInstance * count;
    }
    baseGeo.dispose();
  }

  _buildFoliage() {
    const rng = createRng(99117733);
    const geo = createFoliageTuftGeometry();
    const layers = new Float32Array(FOLIAGE_COUNT);
    const dummy = new THREE.Object3D();
    const su = this.sharedUniforms;

    this.foliageMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FOLIAGE_VERT,
      fragmentShader: FOLIAGE_FRAG,
      uniforms: {
        uTexArray: { value: null },
        uTime: su.uTime,
        uPrevTime: su.uPrevTime,
        uPrevViewProj: su.uPrevViewProj,
        uJitterVel: su.uJitterVel
      },
      side: THREE.DoubleSide
    });
    this.csmFoliageMaterial = this._makeCsmMaterial(true);
    this.prepassFoliageMaterial = this._makePrepassMaterial(true);

    const mesh = new THREE.InstancedMesh(geo, this.foliageMaterial, FOLIAGE_COUNT);
    mesh.frustumCulled = false;
    for (let i = 0; i < FOLIAGE_COUNT; i++) {
      const angle = rng() * Math.PI * 2.0;
      const radius = 5.0 + Math.sqrt(rng()) * 36.0;
      // Smaller tufts standing on the floor along the walking path (grass, not a wall of
      // leaves in front of the camera); rng() call order is kept identical on every path.
      const nearPath = Math.abs(radius - PATH_RADIUS) < 1.6;
      const yRnd = rng();
      const y = nearPath ? -1.0 : -1.7 + (radius > 22 ? (radius - 22) * 0.14 : 0) + yRnd * 2.8;
      dummy.position.set(Math.cos(angle) * radius, y, Math.sin(angle) * radius);
      dummy.rotation.set((rng() - 0.5) * 0.35, rng() * Math.PI * 2.0, (rng() - 0.5) * 0.35);
      const sc = (0.7 + rng() * 1.45) * (nearPath ? 0.45 : 1.0);
      dummy.scale.set(sc, sc * (0.85 + rng() * 0.5), sc);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      layers[i] = i % UNIT_LAYERS;
    }
    geo.setAttribute('aLayerIndex', new THREE.InstancedBufferAttribute(layers, 1));
    mesh.instanceMatrix.needsUpdate = true;
    this.scene.add(mesh);
    this.foliageMesh = mesh;

    const smesh = new THREE.InstancedMesh(geo, this.csmFoliageMaterial, FOLIAGE_COUNT);
    smesh.instanceMatrix = mesh.instanceMatrix;
    smesh.frustumCulled = false;
    this.shadowScene.add(smesh);

    const pmesh = new THREE.InstancedMesh(geo, this.prepassFoliageMaterial, FOLIAGE_COUNT);
    pmesh.instanceMatrix = mesh.instanceMatrix;
    pmesh.frustumCulled = false;
    this.prepassScene.add(pmesh);

    this.totalTriangles += (geo.index.count / 3) * FOLIAGE_COUNT;
  }

  /** Points every material texture slot at its streamed unit (256 cheap assignments). */
  applySlots(pool, streamer) {
    const slots = streamer.slotUnit;
    for (let s = 0; s < this.sectorMaterials.length; s++) {
      const u = this.sectorMaterials[s].uniforms;
      const base = s * TEX_PER_MATERIAL;
      for (let c = 0; c < TEX_PER_MATERIAL; c++) {
        u[TEX_UNIFORMS[c]].value = pool.getTexture(slots[base + c]);
      }
      unitTint(slots[base], u.uPoolTint.value);
    }
    this.foliageMaterial.uniforms.uTexArray.value = pool.getTexture(slots[1]);
  }

  /** Releases texture references (units disposed). */
  clearSlots() {
    for (const m of this.sectorMaterials) {
      for (const name of TEX_UNIFORMS) m.uniforms[name].value = null;
    }
    this.foliageMaterial.uniforms.uTexArray.value = null;
  }

  setLoadPreset(preset) {
    this.sharedUniforms.uPomSteps.value = preset.pomSteps;
    this.sharedUniforms.uLightCount.value = Math.min(MAX_LIGHTS, preset.lights);
  }

  /** Next frame has no motion history (phase start / camera jump). */
  resetMotion() {
    this._hasTime = false;
  }

  /**
   * Deterministic per-frame update (zero heap allocations). `pathTimeSec` = seconds since the
   * camera started moving in this phase; the same value renders the same frame everywhere.
   */
  update(pathTimeSec) {
    const t = pathTimeSec;
    const a = ((t / PATH_LOOP_SEC) % 1) * Math.PI * 2.0;
    const r = PATH_RADIUS + 0.25 * Math.sin(a * 7.0);
    const y = 1.2 + 0.35 * Math.sin(a * 5.0);
    this._camPos.set(Math.cos(a) * r, y, Math.sin(a) * r);
    const la = a + 0.22; // ~4 m ahead along the corridor
    const lr = PATH_RADIUS + 1.1 * Math.sin(a * 3.0);
    this._camLook.set(Math.cos(la) * lr, y - 0.3 + 0.7 * Math.sin(a * 4.0), Math.sin(la) * lr);
    this.camera.position.copy(this._camPos);
    this.camera.lookAt(this._camLook);
    this.camera.updateMatrixWorld();

    const su = this.sharedUniforms;
    su.uPrevTime.value = this._hasTime ? this._lastTime : t;
    su.uTime.value = t;
    this._lastTime = t;
    this._hasTime = true;

    // Deterministic point lights along the corridor centre lines (torches / beacons)
    for (let i = 0; i < MAX_LIGHTS; i++) {
      const ang = t * (0.05 + (i % 3) * 0.02) * (i % 2 ? 1 : -1) + (i * Math.PI * 2.0) / MAX_LIGHTS;
      const rad = LIGHT_RADII[i % LIGHT_RADII.length];
      const ly = 1.9 + Math.sin(t * 0.9 + i * 1.3) * 1.1;
      this.pointPositions[i].set(Math.cos(ang) * rad, ly, Math.sin(ang) * rad);
    }
  }

  destroy() {
    for (const m of this.sectorMeshes) m.geometry.dispose();
    this.shadowProxyGeo.dispose();
    for (const mat of this.sectorMaterials) mat.dispose();
    this.foliageMesh.geometry.dispose();
    this.foliageMaterial.dispose();
    this.csmArchMaterial.dispose();
    this.csmFoliageMaterial.dispose();
    this.prepassArchMaterial.dispose();
    this.prepassFoliageMaterial.dispose();
  }
}
