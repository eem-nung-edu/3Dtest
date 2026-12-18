/**
 * NovaBench 3D — Deterministic Interleaved Procedural Scene Builder
 *
 * Key architectural guarantees:
 * 1. Spatial interleaving across all MAX_POOLS (40) sectors: every sector has instances in
 *    the foreground, midground and background, so every bound pool is referenced by every
 *    frame (WDDM must keep the whole allocation resident) and all layers are used.
 * 2. Invariance across phases: triangle count (~2.8M + foliage), draw calls, lighting and
 *    shader math are IDENTICAL in all phases. Only which pools are bound changes
 *    (total pools / hot pools / rotation), isolating VRAM & PCIe effects.
 * 3. Depth pre-pass mirror scene (each visible pixel shaded once, as in real engines).
 * 4. Deterministic PRNG (Mulberry32) + fixed CatmullRomCurve3 camera spline.
 */

import * as THREE from 'three';
import { MAX_POOLS, POOL_LAYERS, CSM_SPLITS, LOAD_PRESETS } from './config.js';
import {
  PBR_VERT,
  PBR_FRAG,
  FOLIAGE_VERT,
  FOLIAGE_FRAG,
  CSM_DEPTH_VERT,
  CSM_DEPTH_FRAG,
  PREPASS_VERT,
  SKY_VERT,
  SKY_FRAG
} from './shaders.js';

// Architecture instances (index ranges below are tuned for exactly this count)
const TOTAL_INSTANCES = 2400;
const MAX_LIGHTS = 32; // must match uPointPos[32] / uPointColor[32] in PBR_FRAG
if (TOTAL_INSTANCES % MAX_POOLS !== 0) {
  throw new Error('TOTAL_INSTANCES must be divisible by MAX_POOLS');
}

// Deterministic per-pool albedo tint (pools hold only height/detail in R8)
function poolTint(poolIdx, out) {
  const h = (poolIdx * 0.61803398875) % 1;
  const warm = [0.62, 0.52, 0.42];
  const cool = [0.38, 0.44, 0.50];
  const k = 0.5 + 0.5 * Math.sin(h * Math.PI * 2);
  return out.set(
    warm[0] * k + cool[0] * (1 - k),
    warm[1] * k + cool[1] * (1 - k),
    warm[2] * k + cool[2] * (1 - k)
  );
}

// Deterministic PRNG (Mulberry32) so both laptops build the exact same world
function createRng(seed) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Builds a single high-detail architectural block geometry (fluted beveled monolith)
 * 528 triangles per instance -> 2,400 instances ≈ 1.27M triangles per pass (v2.0 had
 * 1,152 -> 2.76M x 5 passes ≈ 14M tris/frame: geometry-bound, unlike real games).
 */
function createDetailedPillarGeometry() {
  // Cylinder with 24 radial segments (12 flutes) & 10 height segments + capital/base bands
  const geo = new THREE.CylinderGeometry(0.88, 1.05, 4.2, 24, 10, false);
  const pos = geo.attributes.position;
  const uv = geo.attributes.uv;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const ang = Math.atan2(z, x);
    const r = Math.hypot(x, z);

    // Fluting ridges + stepped cornice bands near top & bottom
    const ny = y / 2.1; // [-1, 1]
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

/**
 * Low-poly shadow proxy (shadow LOD as in games): 8-sided, 32 triangles, slightly INSIDE
 * the visible pillar (vertex radius <= the flute minimum, 0.1 shorter) so lit surfaces
 * never self-shadow against the proxy.
 */
function createShadowProxyGeometry() {
  return new THREE.CylinderGeometry(0.8, 0.95, 4.1, 8, 1, false);
}

/**
 * Builds a crossed double-card foliage tuft geometry for heavy alpha-cutout overdraw
 */
function createFoliageTuftGeometry() {
  // 3 intersecting 2x2-segment planes at 60 degrees = 24 triangles per tuft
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
    const p = g.attributes.position.array;
    const n = g.attributes.normal.array;
    const u = g.attributes.uv.array;
    positions.set(p, vOffset * 3);
    normals.set(n, vOffset * 3);
    uvs.set(u, vOffset * 2);

    if (g.index) {
      const idx = g.index.array;
      for (let i = 0; i < idx.length; i++) {
        indices[iOffset + i] = idx[i] + vOffset;
      }
      iOffset += idx.length;
    } else {
      for (let i = 0; i < g.attributes.position.count; i++) {
        indices[iOffset + i] = vOffset + i;
      }
      iOffset += g.attributes.position.count;
    }
    vOffset += g.attributes.position.count;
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
    this.scene = new THREE.Scene();
    this.shadowScene = new THREE.Scene(); // Mirrors geometry with lightweight depth material
    this.prepassScene = new THREE.Scene(); // Camera depth pre-pass mirror (shares buffers)
    this.camera = new THREE.PerspectiveCamera(56, 1920 / 1080, 0.4, 260);

    // Sun & dynamic point lights
    this.sunDir = new THREE.Vector3(0.58, 0.68, 0.45).normalize();
    this.sunColor = new THREE.Vector3(3.15, 2.75, 2.25);

    this.pointPositions = [];
    this.pointColors = [];
    const palette = [
      new THREE.Vector3(12.0, 5.2, 1.8),
      new THREE.Vector3(2.4, 7.8, 13.5),
      new THREE.Vector3(13.0, 4.0, 2.2),
      new THREE.Vector3(2.8, 9.5, 11.0),
      new THREE.Vector3(11.5, 6.4, 2.5),
      new THREE.Vector3(3.5, 6.2, 13.0),
      new THREE.Vector3(12.5, 5.0, 3.0),
      new THREE.Vector3(4.0, 10.5, 9.5)
    ];
    // 32 light slots (shader loops over uLightCount of them); dimmer than the old 8 so the
    // scene brightness stays similar with 24-32 active lights
    for (let i = 0; i < MAX_LIGHTS; i++) {
      this.pointPositions.push(new THREE.Vector3());
      this.pointColors.push(palette[i % palette.length].clone().multiplyScalar(0.4));
    }

    // Shared shadow uniforms updated by render pipeline every frame
    this.sharedUniforms = {
      uShadowMap0: { value: null },
      uShadowMap1: { value: null },
      uShadowMap2: { value: null },
      uLightMatrix0: { value: new THREE.Matrix4() },
      uLightMatrix1: { value: new THREE.Matrix4() },
      uLightMatrix2: { value: new THREE.Matrix4() },
      uCsmSplits: { value: new THREE.Vector3(CSM_SPLITS[0], CSM_SPLITS[1], CSM_SPLITS[2]) },
      uSunDir: { value: this.sunDir },
      uSunColor: { value: this.sunColor },
      uPointPos: { value: this.pointPositions },
      uPointColor: { value: this.pointColors },
      uLightCount: { value: LOAD_PRESETS.ultra.lights },
      uLodBias: { value: 0.0 },
      uPoolLayers: { value: POOL_LAYERS },
      uTime: { value: 0.0 },
      uPomSteps: { value: LOAD_PRESETS.ultra.pomSteps }
    };

    this.csmUniforms = {
      uLightSpaceMatrix: { value: new THREE.Matrix4() },
      uTime: { value: 0.0 },
      uIsFoliage: { value: 0.0 }
    };

    this.sectorMeshes = [];
    this.sectorMaterials = [];
    this.shadowMeshes = [];
    this.prepassMeshes = [];
    this._boundTotal = -1;
    this.foliageMesh = null;
    this.foliageMaterial = null;
    this.foliageShadowMesh = null;
    this.skyMesh = null;
    this.totalTriangles = 0;

    // Pre-allocated helpers for zero-GC update()
    this._camPos = new THREE.Vector3();
    this._camLook = new THREE.Vector3();

    this._buildSky();
    this._buildAmphitheater();
    this._buildFoliage();
    this._buildCameraSpline();
    this.update(0, 0);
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
      // Pre-pass depth sits slightly behind the main pass -> main pass passes LessEqual
      // even with different float rounding, occluded surfaces are still rejected.
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1
    });
  }

  _buildSky() {
    const geo = new THREE.BoxGeometry(2, 2, 2);
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      uniforms: {
        uSunDir: this.sharedUniforms.uSunDir,
        uSunColor: this.sharedUniforms.uSunColor
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: true,
      depthFunc: THREE.LessEqualDepth
    });
    this.skyMesh = new THREE.Mesh(geo, mat);
    this.skyMesh.frustumCulled = false;
    this.skyMesh.renderOrder = 999;
    this.scene.add(this.skyMesh);
  }

  _buildAmphitheater() {
    const rng = createRng(20261218);
    const baseGeo = createDetailedPillarGeometry();
    this.shadowProxyGeo = createShadowProxyGeometry(); // shared by all 40 shadow meshes
    const trisPerInstance = baseGeo.index
      ? baseGeo.index.count / 3
      : baseGeo.attributes.position.count / 3;

    // 2,400 architectural transforms evenly across MAX_POOLS interleaved sectors (60 per sector)
    // Concentric amphitheater tiers + paved courtyard tiles + overhead lintels (~1.27M tris)
    const totalInstances = TOTAL_INSTANCES;

    const matricesBySector = Array.from({ length: MAX_POOLS }, () => []);
    const layersBySector = Array.from({ length: MAX_POOLS }, () => []);
    const metalsBySector = Array.from({ length: MAX_POOLS }, () => []);

    const dummy = new THREE.Object3D();

    for (let idx = 0; idx < totalInstances; idx++) {
      // Interleave spatially so EVERY ring contains instances of ALL sectors
      const sector = idx % MAX_POOLS;
      const localSlot = Math.floor(idx / MAX_POOLS);
      const layerIdx = localSlot % POOL_LAYERS;

      let metal = 0.08;

      if (idx < 529) {
        // Inner courtyard floor slabs & low pedestals (23x23 grid -> foreground Mip 0 guarantee!)
        const gridN = 23;
        const gx = (idx % gridN) - gridN * 0.5 + 0.5;
        const gz = Math.floor(idx / gridN) - gridN * 0.5 + 0.5;
        dummy.position.set(gx * 3.8 + (rng() - 0.5) * 0.14, -2.0 + (rng() - 0.5) * 0.25, gz * 3.8 + (rng() - 0.5) * 0.14);
        dummy.rotation.set(0, Math.floor(rng() * 4) * (Math.PI * 0.5), 0);
        dummy.scale.set(2.15, 0.35 + rng() * 0.20, 2.15);
        metal = rng() < 0.32 ? 0.76 : 0.10;
      } else if (idx < 1380) {
        // Tiered colonnade pillars & inner sanctuary monoliths (rings radius 8m..38m)
        const k = idx - 529;
        const ring = k % 5;
        const angle = (k / 851) * Math.PI * 2.0 * 4.0 + ring * 0.37;
        const radius = 8.5 + ring * 6.8 + (rng() - 0.5) * 2.0;
        const heightScale = 1.4 + ring * 0.65 + rng() * 1.15;
        dummy.position.set(
          Math.cos(angle) * radius,
          heightScale * 2.0 - 1.8 + ring * 0.75,
          Math.sin(angle) * radius
        );
        dummy.rotation.set((rng() - 0.5) * 0.04, -angle, (rng() - 0.5) * 0.04);
        dummy.scale.set(0.85 + rng() * 0.55, heightScale, 0.85 + rng() * 0.55);
        metal = rng() < 0.42 ? 0.84 : 0.12;
      } else if (idx < 1860) {
        // Horizontal arches, fallen megaliths & overhead beams (strong cast shadows!)
        const k = idx - 1380;
        const angle = (k / 480) * Math.PI * 2.0 * 3.0;
        const radius = 11.0 + (k % 5) * 6.4;
        const elev = 4.2 + (k % 4) * 3.1;
        dummy.position.set(Math.cos(angle) * radius, elev, Math.sin(angle) * radius);
        dummy.rotation.set(Math.PI * 0.5, angle + Math.PI * 0.5, (rng() - 0.5) * 0.18);
        dummy.scale.set(0.62, 1.9 + rng() * 1.1, 0.62);
        metal = rng() < 0.48 ? 0.86 : 0.15;
      } else {
        // Outer amphitheater citadel walls & giant spires (radius 38m..68m)
        const k = idx - 1860;
        const angle = (k / 540) * Math.PI * 2.0 * 2.0;
        const radius = 38.0 + (k % 3) * 10.5 + (rng() - 0.5) * 3.0;
        const heightScale = 3.2 + (k % 3) * 1.6 + rng() * 2.0;
        dummy.position.set(
          Math.cos(angle) * radius,
          heightScale * 1.9 - 1.5,
          Math.sin(angle) * radius
        );
        dummy.rotation.set(0, -angle, 0);
        dummy.scale.set(1.6 + rng() * 0.9, heightScale, 1.6 + rng() * 0.9);
        metal = rng() < 0.38 ? 0.78 : 0.14;
      }

      dummy.updateMatrix();
      matricesBySector[sector].push(dummy.matrix.clone());
      layersBySector[sector].push(layerIdx);
      metalsBySector[sector].push(metal);
    }

    // Shared CSM depth material for opaque architecture
    this.csmArchMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: CSM_DEPTH_VERT,
      fragmentShader: CSM_DEPTH_FRAG,
      uniforms: {
        uLightSpaceMatrix: this.csmUniforms.uLightSpaceMatrix,
        uTime: this.csmUniforms.uTime,
        uIsFoliage: { value: 0.0 }
      },
      colorWrite: false // shadow maps are depth-only in games; skip 3x 2048² RGBA8 writes
    });
    this.prepassArchMaterial = this._makePrepassMaterial(false);

    for (let s = 0; s < MAX_POOLS; s++) {
      const geo = baseGeo.clone();
      const count = matricesBySector[s].length;

      geo.setAttribute(
        'aLayerIndex',
        new THREE.InstancedBufferAttribute(new Float32Array(layersBySector[s]), 1)
      );
      geo.setAttribute(
        'aMetalness',
        new THREE.InstancedBufferAttribute(new Float32Array(metalsBySector[s]), 1)
      );

      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: PBR_VERT,
        fragmentShader: PBR_FRAG,
        uniforms: {
          ...this.sharedUniforms,
          uTexArray: { value: null },
          uUvScale: { value: 3.4 },
          uPoolTint: { value: new THREE.Vector3(0.5, 0.5, 0.5) }
        }
      });

      const mesh = new THREE.InstancedMesh(geo, mat, count);
      mesh.frustumCulled = false; // Spans whole amphitheater; always visible
      for (let i = 0; i < count; i++) {
        mesh.setMatrixAt(i, matricesBySector[s][i]);
      }
      mesh.instanceMatrix.needsUpdate = true;

      this.scene.add(mesh);
      this.sectorMeshes.push(mesh);
      this.sectorMaterials.push(mat);

      // Shadow-pass mirror mesh sharing the exact same instanceMatrix buffer
      // Shadow LOD: low-poly proxy, same instance transforms
      const smesh = new THREE.InstancedMesh(this.shadowProxyGeo, this.csmArchMaterial, count);
      smesh.instanceMatrix = mesh.instanceMatrix;
      smesh.frustumCulled = false;
      this.shadowScene.add(smesh);
      this.shadowMeshes.push(smesh);

      const pmesh = new THREE.InstancedMesh(geo, this.prepassArchMaterial, count);
      pmesh.instanceMatrix = mesh.instanceMatrix;
      pmesh.frustumCulled = false;
      this.prepassScene.add(pmesh);
      this.prepassMeshes.push(pmesh);

      this.totalTriangles += Math.round(trisPerInstance * count);
    }

    baseGeo.dispose();
  }

  _buildFoliage() {
    const rng = createRng(99117733);
    const geo = createFoliageTuftGeometry();
    const count = 3200;

    const layers = new Float32Array(count);
    const dummy = new THREE.Object3D();

    this.foliageMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FOLIAGE_VERT,
      fragmentShader: FOLIAGE_FRAG,
      uniforms: {
        uTexArray: { value: null },
        uTime: this.sharedUniforms.uTime,
        uSunDir: this.sharedUniforms.uSunDir,
        uSunColor: this.sharedUniforms.uSunColor
      },
      side: THREE.DoubleSide
    });

    this.csmFoliageMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: CSM_DEPTH_VERT,
      fragmentShader: CSM_DEPTH_FRAG,
      uniforms: {
        uLightSpaceMatrix: this.csmUniforms.uLightSpaceMatrix,
        uTime: this.csmUniforms.uTime,
        uIsFoliage: { value: 1.0 }
      },
      side: THREE.DoubleSide,
      colorWrite: false
    });
    this.prepassFoliageMaterial = this._makePrepassMaterial(true);

    const mesh = new THREE.InstancedMesh(geo, this.foliageMaterial, count);
    mesh.frustumCulled = false;

    for (let i = 0; i < count; i++) {
      const angle = rng() * Math.PI * 2.0;
      const radius = 5.0 + Math.sqrt(rng()) * 36.0;
      const y = -1.7 + (radius > 22 ? (radius - 22) * 0.14 : 0) + rng() * 2.8;
      dummy.position.set(Math.cos(angle) * radius, y, Math.sin(angle) * radius);
      dummy.rotation.set((rng() - 0.5) * 0.35, rng() * Math.PI * 2.0, (rng() - 0.5) * 0.35);
      const sc = 0.7 + rng() * 1.45;
      dummy.scale.set(sc, sc * (0.85 + rng() * 0.5), sc);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      layers[i] = i % POOL_LAYERS;
    }

    geo.setAttribute('aLayerIndex', new THREE.InstancedBufferAttribute(layers, 1));
    mesh.instanceMatrix.needsUpdate = true;
    this.scene.add(mesh);
    this.foliageMesh = mesh;

    const smesh = new THREE.InstancedMesh(geo, this.csmFoliageMaterial, count);
    smesh.instanceMatrix = mesh.instanceMatrix;
    smesh.frustumCulled = false;
    this.shadowScene.add(smesh);
    this.foliageShadowMesh = smesh;

    const pmesh = new THREE.InstancedMesh(geo, this.prepassFoliageMaterial, count);
    pmesh.instanceMatrix = mesh.instanceMatrix;
    pmesh.frustumCulled = false;
    this.prepassScene.add(pmesh);
    this.foliagePrepassMesh = pmesh;

    const tris = geo.index ? geo.index.count / 3 : geo.attributes.position.count / 3;
    this.totalTriangles += Math.round(tris * count);
  }

  _buildCameraSpline() {
    // Sweeping panoramic orbit looking inward across all 13 interleaved sectors
    const pts = [];
    const steps = 16;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2.0;
      const r = 21.5 + Math.sin(a * 2.0) * 6.5;
      const y = 6.2 + Math.cos(a * 3.0) * 3.2;
      pts.push(new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r));
    }
    this.camCurve = new THREE.CatmullRomCurve3(pts, true, 'catmullrom', 0.5);

    const lookPts = [];
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2.0 + 0.55;
      const r = 4.5 + Math.cos(a * 2.0) * 2.5;
      const y = 3.2 + Math.sin(a * 2.0) * 1.6;
      lookPts.push(new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r));
    }
    this.lookCurve = new THREE.CatmullRomCurve3(lookPts, true, 'catmullrom', 0.5);
  }

  /**
   * Binds the hot working set: `hotPools` consecutive pools (mod `totalPools`) starting at
   * `rotation`. Sectors wrap modulo hotPools, so geometry/shading stay identical while the
   * per-frame VRAM working set and the cold (not referenced) remainder change.
   * Returns true when the binding actually changed. No allocations if unchanged.
   */
  bindVramPools(poolManager, totalPools, hotPools, rotation = 0) {
    const total = Math.max(1, Math.min(totalPools, poolManager.allocatedCount));
    const hot = Math.max(1, Math.min(hotPools, total));
    const start = ((rotation % total) + total) % total;
    if (this._boundTotal === total && this._boundHot === hot && this._boundStart === start &&
        this._boundGen === poolManager.generation) {
      return false;
    }
    this._boundTotal = total;
    this._boundHot = hot;
    this._boundStart = start;
    this._boundGen = poolManager.generation;
    for (let s = 0; s < this.sectorMaterials.length; s++) {
      const poolIdx = (start + (s % hot)) % total;
      const u = this.sectorMaterials[s].uniforms;
      u.uTexArray.value = poolManager.getTexture(poolIdx);
      poolTint(poolIdx, u.uPoolTint.value);
    }
    if (this.foliageMaterial) {
      this.foliageMaterial.uniforms.uTexArray.value = poolManager.getTexture((start + hot - 1) % total);
    }
    return true;
  }

  /** Forget the cached binding (pools were re-created / disposed). */
  invalidateBinding() {
    this._boundTotal = -1;
  }

  setLoadPreset(preset) {
    this.sharedUniforms.uPomSteps.value = preset.pomSteps;
    this.sharedUniforms.uLightCount.value = Math.min(MAX_LIGHTS, preset.lights);
  }

  /**
   * Deterministic per-frame scene update (zero heap allocations).
   * `animTimeSec` is derived from the camera path position, so the same path position
   * renders the same frame (lights, foliage sway) in every phase and on every laptop.
   */
  update(pathProgress, animTimeSec) {
    const u = ((pathProgress % 1) + 1) % 1;
    this.camCurve.getPointAt(u, this._camPos);
    this.lookCurve.getPointAt(u, this._camLook);

    this.camera.position.copy(this._camPos);
    this.camera.lookAt(this._camLook);
    this.camera.updateMatrixWorld();

    const globalTimeSec = animTimeSec;
    this.sharedUniforms.uTime.value = globalTimeSec;
    this.csmUniforms.uTime.value = globalTimeSec;

    // Deterministic orbiting dynamic point lights
    for (let i = 0; i < MAX_LIGHTS; i++) {
      const ang = globalTimeSec * (0.28 + (i % 3) * 0.09) + (i * Math.PI * 2.0) / MAX_LIGHTS;
      const rad = 8.5 + (i % 4) * 6.0;
      const y = 3.2 + Math.sin(globalTimeSec * 0.9 + i * 1.3) * 2.2;
      this.pointPositions[i].set(Math.cos(ang) * rad, y, Math.sin(ang) * rad);
    }
  }

  destroy() {
    for (const m of this.sectorMeshes) m.geometry.dispose();
    if (this.shadowProxyGeo) this.shadowProxyGeo.dispose();
    for (const mat of this.sectorMaterials) mat.dispose();
    if (this.foliageMesh) this.foliageMesh.geometry.dispose();
    if (this.foliageMaterial) this.foliageMaterial.dispose();
    if (this.csmArchMaterial) this.csmArchMaterial.dispose();
    if (this.csmFoliageMaterial) this.csmFoliageMaterial.dispose();
    if (this.prepassArchMaterial) this.prepassArchMaterial.dispose();
    if (this.prepassFoliageMaterial) this.prepassFoliageMaterial.dispose();
    if (this.skyMesh) {
      this.skyMesh.geometry.dispose();
      this.skyMesh.material.dispose();
    }
  }
}
