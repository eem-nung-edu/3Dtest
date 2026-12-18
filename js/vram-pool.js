/**
 * NovaBench 3D — Async Time-Sliced GPU VRAM Pool Baker
 *
 * Pools are R8 (1 byte/texel = same bytes per texel as BC7/BC5/BC4 game textures, so texture
 * bandwidth per sample is game-like, not 4x higher as with RGBA8).
 *
 * Key engineering invariants verified against Three.js r186:
 * 1. Uses WebGLArrayRenderTarget(2048, 2048, POOL_LAYERS) with depthBuffer: false, stencilBuffer: false.
 * 2. Prevents O(N^2) mipmap regeneration bug in three.module.js (`updateRenderTargetMipmap`):
 *    - Allocates with `generateMipmaps: false` while baking layers 0..N-2.
 *    - Flips `generateMipmaps = true` ONLY for the final layer, so render() generates the full
 *      array mipmap chain ONCE, then sets `generateMipmaps = false` forever.
 * 3. Time-slices baking (BAKE_LAYERS_PER_FRAME layers per rAF + gl.flush) far below the 2 s TDR.
 * 4. High-entropy per-pixel hash defeats render-target colour compression (DCC).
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
    this.pools = []; // Array of THREE.WebGLArrayRenderTarget (R8)
    this.maxAnisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
    this.aborted = false;
    this.generation = 0; // bumped on every create/dispose so bindings can detect stale textures

    // Lightweight reusable offscreen bake scene
    this.bakeScene = new THREE.Scene();
    this.bakeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.bakeUniforms = {
      uSeed: { value: 1.0 },
      uStyle: { value: 0.0 },
      uTexSize: { value: POOL_TEX_SIZE }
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

      // LinearMipmapLinearFilter set upfront, but generateMipmaps=false until the last layer
      // (avoids regenerating the whole array mip chain after every layer).
      const rt = new THREE.WebGLArrayRenderTarget(POOL_TEX_SIZE, POOL_TEX_SIZE, POOL_LAYERS, {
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

      this.pools.push(rt);
      this.generation++;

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

        // r186: updateRenderTargetMipmap() runs at the END of renderer.render().
        // Flip generateMipmaps=true BEFORE render() of the last layer so gl.generateMipmap
        // executes EXACTLY ONCE for the whole array (all 12 mip levels), then lock it off.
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

        // Yield every BAKE_LAYERS_PER_FRAME layers to keep GPU command queues short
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
   * Releases pools above `keepCount` (used when stepping down to the repeat phase).
   */
  trimTo(keepCount) {
    while (this.pools.length > keepCount) {
      const rt = this.pools.pop();
      rt.dispose();
      this.generation++;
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
    this.generation++;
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
