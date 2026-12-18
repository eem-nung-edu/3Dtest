/**
 * NovaBench 3D — Async Time-Sliced GPU VRAM Pool Baker
 *
 * Key engineering invariants verified against Three.js r186:
 * 1. Uses WebGLArrayRenderTarget(2048, 2048, 16) with depthBuffer: false, stencilBuffer: false.
 * 2. Prevents O(N^2) mipmap regeneration bug in three.module.js (`updateRenderTargetMipmap`):
 *    - Allocates with `generateMipmaps: false` while baking layers 0..14.
 *    - Flips `generateMipmaps = true` ONLY on final layer 15, lets `setRenderTarget(null)`
 *      generate the full array mipmap chain ONCE, then sets `generateMipmaps = false` forever.
 * 3. Time-slices baking (4 layers per rAF + gl.flush) to avoid Windows 2s TDR driver resets.
 * 4. High-entropy PCG3D per-pixel procedural PBR textures defeat NVIDIA Ampere DCC compression.
 */

import * as THREE from 'three';
import {
  POOL_TEX_SIZE,
  POOL_LAYERS,
  BAKE_LAYERS_PER_FRAME,
  MB_PER_POOL
} from './config.js';
import { FULLSCREEN_VERT, BAKER_FRAG } from './shaders.js';

export class VramPoolManager {
  constructor(renderer) {
    this.renderer = renderer;
    this.pools = []; // Array of THREE.WebGLArrayRenderTarget
    this.maxAnisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
    this.aborted = false;

    // Lightweight reusable offscreen bake scene
    this.bakeScene = new THREE.Scene();
    this.bakeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.bakeUniforms = {
      uSeed: { value: 1.0 },
      uStyle: { value: 0.0 }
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
    return this.pools.length;
  }

  get allocatedMB() {
    return this.pools.length * MB_PER_POOL;
  }

  getTexture(poolIndex) {
    if (this.pools.length === 0) return null;
    return this.pools[poolIndex % this.pools.length].texture;
  }

  /**
   * Progressively bakes pools until `targetCount` pools exist in GPU VRAM.
   * Yields every BAKE_LAYERS_PER_FRAME layers so Windows TDR never fires.
   * Returns { ok: boolean, error?: string, allocatedCount: number }
   */
  async ensurePoolCount(targetCount, onProgress) {
    this.aborted = false;
    const gl = this.renderer.getContext();

    if (this.pools.length >= targetCount) {
      return { ok: true, allocatedCount: this.pools.length };
    }

    const startCount = this.pools.length;
    const totalLayersToBake = (targetCount - startCount) * POOL_LAYERS;
    let bakedLayers = 0;

    for (let poolIdx = startCount; poolIdx < targetCount; poolIdx++) {
      if (this.aborted || gl.isContextLost()) {
        return {
          ok: false,
          error: gl.isContextLost() ? 'webglcontextlost' : 'aborted',
          allocatedCount: this.pools.length
        };
      }

      // Create WebGLArrayRenderTarget with LinearMipmapLinearFilter set upfront,
      // but generateMipmaps=false during layers 0..14 to avoid O(N^2) rebuilds!
      const rt = new THREE.WebGLArrayRenderTarget(POOL_TEX_SIZE, POOL_TEX_SIZE, POOL_LAYERS, {
        format: THREE.RGBAFormat,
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

      this.pools.push(rt);

      for (let layer = 0; layer < POOL_LAYERS; layer++) {
        if (this.aborted || gl.isContextLost()) {
          return {
            ok: false,
            error: gl.isContextLost() ? 'webglcontextlost' : 'aborted',
            allocatedCount: this.pools.length
          };
        }

        const isLastLayer = layer === POOL_LAYERS - 1;
        this.bakeUniforms.uSeed.value = poolIdx * 31.7 + layer * 3.13 + 1.0;
        this.bakeUniforms.uStyle.value = (poolIdx + layer) % 4;

        // CRITICAL r186 INVARIANT: Three.js calls updateRenderTargetMipmap() at the END
        // of renderer.render(), NOT in setRenderTarget(null)!
        // Flip generateMipmaps=true BEFORE render() on layer 15 so gl.generateMipmap
        // executes EXACTLY ONCE for the whole 16-layer array (completing all 12 mip levels
        // and allocating full 341.33 MB VRAM), then lock it off permanently.
        if (isLastLayer) {
          rt.texture.generateMipmaps = true;
        }

        this.renderer.setRenderTarget(rt, layer);
        this.renderer.render(this.bakeScene, this.bakeCamera);

        if (isLastLayer) {
          rt.texture.generateMipmaps = false;
          this.renderer.setRenderTarget(null);
        }

        bakedLayers++;

        // Yield every BAKE_LAYERS_PER_FRAME layers to keep GPU command queues < 100ms
        if (bakedLayers % BAKE_LAYERS_PER_FRAME === 0 || isLastLayer) {
          this.renderer.setRenderTarget(null);
          gl.flush();

          const glErr = gl.getError();
          if (glErr === gl.OUT_OF_MEMORY) {
            return {
              ok: false,
              error: 'GL_OUT_OF_MEMORY',
              allocatedCount: this.pools.length
            };
          }

          if (onProgress) {
            onProgress({
              bakedLayers,
              totalLayersToBake,
              poolsReady: isLastLayer ? poolIdx + 1 : poolIdx,
              targetCount,
              allocatedMB: (poolIdx + (layer + 1) / POOL_LAYERS) * MB_PER_POOL
            });
          }

          await nextFrame();
        }
      }
    }

    return { ok: true, allocatedCount: this.pools.length };
  }

  /**
   * Releases pools above `keepCount` (used when stepping down from Phase 3 -> Phase 4).
   */
  trimTo(keepCount) {
    while (this.pools.length > keepCount) {
      const rt = this.pools.pop();
      rt.dispose();
    }
  }

  abort() {
    this.aborted = true;
  }

  disposeAll() {
    this.aborted = true;
    for (const rt of this.pools) {
      rt.dispose();
    }
    this.pools.length = 0;
  }

  destroy() {
    this.disposeAll();
    this.bakeQuad.geometry.dispose();
    this.bakeMat.dispose();
  }
}

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}
