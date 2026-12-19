/**
 * NovaBench 3D — Time-Sliced GPU Texture Unit Baker + Streaming Slot Table (v3)
 *
 * A "unit" = WebGLArrayRenderTarget 2048 x 2048 x UNIT_LAYERS, R8 + full mip chain (42.67 MiB,
 * about two game materials). Small units make paging / streaming as granular as in games
 * (v2 used 170 MB pools -> one 20-45 ms spike per swap).
 *
 * Invariants (Three.js r186):
 * 1. generateMipmaps stays false while baking layers 0..N-2 and is flipped on only for the
 *    last layer, so updateRenderTargetMipmap() builds the array mip chain exactly once.
 * 2. Baking is time-sliced (BAKE_LAYERS_PER_FRAME layers per rAF + flush), far below TDR.
 * 3. High-entropy per-texel hash defeats render-target colour compression (DCC).
 */

import * as THREE from 'three';
import { UNIT_TEX_SIZE, UNIT_LAYERS, BAKE_LAYERS_PER_FRAME, UNIT_MB } from './config.js?v=3.3.1';
import { FULLSCREEN_VERT, BAKER_FRAG } from './shaders.js?v=3.3.1';

export class VramPoolManager {
  constructor(renderer) {
    this.renderer = renderer;
    this.units = []; // THREE.WebGLArrayRenderTarget (R8)
    this.maxAnisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
    // Bake generation: abort()/disposeAll() bump it, so a bake coroutine suspended in
    // `await nextFrame()` can never resume into a newer run (abort -> immediate restart race).
    this.bakeGen = 0;

    this.bakeScene = new THREE.Scene();
    this.bakeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.bakeUniforms = {
      uSeed: { value: 1.0 },
      uStyle: { value: 0.0 },
      uTexSize: { value: UNIT_TEX_SIZE }
    };
    this.bakeMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BAKER_FRAG,
      uniforms: this.bakeUniforms,
      depthTest: false,
      depthWrite: false
    });
    this.bakeQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.bakeMat);
    this.bakeQuad.frustumCulled = false;
    this.bakeScene.add(this.bakeQuad);
  }

  get allocatedCount() {
    return this.units.length;
  }

  get allocatedMB() {
    return this.units.length * UNIT_MB;
  }

  getTexture(unitIndex) {
    const n = this.units.length;
    return n === 0 ? null : this.units[((unitIndex % n) + n) % n].texture;
  }

  /**
   * Bakes units until `targetCount` exist. Yields every BAKE_LAYERS_PER_FRAME layers.
   * Returns { ok, error?, allocatedCount }.
   */
  async ensureUnitCount(targetCount, onProgress) {
    const gen = ++this.bakeGen;
    const renderer = this.renderer;
    const gl = renderer.getContext();
    const startCount = this.units.length;
    if (startCount >= targetCount) return { ok: true, allocatedCount: startCount };

    const totalLayers = (targetCount - startCount) * UNIT_LAYERS;
    let baked = 0;
    const fail = (error) => ({ ok: false, error, allocatedCount: this.units.length });

    for (let u = startCount; u < targetCount; u++) {
      const rt = new THREE.WebGLArrayRenderTarget(UNIT_TEX_SIZE, UNIT_TEX_SIZE, UNIT_LAYERS, {
        format: THREE.RedFormat,
        type: THREE.UnsignedByteType,
        minFilter: THREE.LinearMipmapLinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.RepeatWrapping,
        wrapT: THREE.RepeatWrapping,
        generateMipmaps: false,
        depthBuffer: false,
        stencilBuffer: false,
        anisotropy: this.maxAnisotropy
      });
      this.units.push(rt);

      for (let layer = 0; layer < UNIT_LAYERS; layer++) {
        if (gen !== this.bakeGen) return fail('aborted');
        if (gl.isContextLost()) return fail('webglcontextlost');

        const isLast = layer === UNIT_LAYERS - 1;
        this.bakeUniforms.uSeed.value = u * 31.7 + layer * 3.13 + 1.0;
        this.bakeUniforms.uStyle.value = (u + layer) % 4;
        if (isLast) rt.texture.generateMipmaps = true; // whole array mip chain, once
        renderer.setRenderTarget(rt, layer);
        renderer.render(this.bakeScene, this.bakeCamera);
        if (isLast) rt.texture.generateMipmaps = false;
        baked++;

        if (baked % BAKE_LAYERS_PER_FRAME === 0 || baked === totalLayers) {
          renderer.setRenderTarget(null);
          gl.flush();
          if (gl.getError() === gl.OUT_OF_MEMORY) return fail('GL_OUT_OF_MEMORY');
          if (onProgress) {
            onProgress({
              bakedLayers: baked,
              totalLayers,
              unitsReady: isLast ? u + 1 : u,
              targetCount
            });
          }
          await nextFrame();
        }
      }
    }
    renderer.setRenderTarget(null);
    return { ok: true, allocatedCount: this.units.length };
  }

  /** Releases units above `keepCount` (stepping down to the repeat phase). */
  trimTo(keepCount) {
    while (this.units.length > keepCount) this.units.pop().dispose();
  }

  abort() {
    this.bakeGen++;
  }

  disposeAll() {
    this.bakeGen++;
    for (const rt of this.units) rt.dispose();
    this.units.length = 0;
  }

  destroy() {
    this.disposeAll();
    this.bakeQuad.geometry.dispose();
    this.bakeMat.dispose();
  }
}

/**
 * Streaming slot table: MATERIAL_SLOTS texture bindings -> unit indices.
 * Hot set = `hot` consecutive units (mod total) starting at `start`. rotate() streams one unit
 * out and the next cold one in, re-pointing ONLY the slots of the leaving unit (like a game
 * replacing one material's textures), so the rest of the scene keeps its textures.
 */
export class TextureStreamer {
  constructor(slotCount) {
    this.slotUnit = new Int32Array(slotCount);
    this.total = 0;
    this.hot = 0;
    this.start = 0;
    this.version = 0;
  }

  reset(total, hot) {
    this.total = Math.max(1, total);
    this.hot = Math.max(1, Math.min(hot, this.total));
    this.start = 0;
    for (let i = 0; i < this.slotUnit.length; i++) this.slotUnit[i] = i % this.hot;
    this.version++;
  }

  /** Returns true if bindings changed (only when cold units exist). */
  rotate() {
    if (this.total <= this.hot) return false;
    const leaving = this.start;
    const entering = (this.start + this.hot) % this.total;
    this.start = (this.start + 1) % this.total;
    const s = this.slotUnit;
    for (let i = 0; i < s.length; i++) if (s[i] === leaving) s[i] = entering;
    this.version++;
    return true;
  }
}

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}
