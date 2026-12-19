/**
 * NovaBench 3D — Fixed-1080p Deferred HDR Pipeline (v3, zero external addons)
 *
 * Per frame (all offscreen, 1920x1080):
 *  0. 3-cascade shadow maps (3 x 2048² depth, texel-snapped)
 *  1. Depth pre-pass  2. G-buffer (MRT: albedo RGBA8, normal+rough RGBA16F, velocity RGBA16F)
 *  3. SSAO + bilateral blur  4. Half-res SSGI  5. Deferred lighting (sun/CSM, 64 lights, IBL,
 *  GI, sky) -> HDR  6. Half-res volumetrics  7. SSR  8. TAA  9. Motion blur  10. Bloom
 * 11. Composite + ACES -> LDR, FXAA -> present target.
 * Upscaling mode ('dlss', DLSS/FSR 2 Quality class): passes 0-7 run at 1280x720 with sub-pixel
 * jitter, pass 8 is a temporal upscaler to 1920x1080, FXAA is replaced by RCAS-like sharpening.
 * present() copies the present target to the canvas once per display refresh (not timed),
 * so K frames can be rendered per refresh without VSync idling the GPU.
 * Zero per-frame heap allocations.
 */

import * as THREE from 'three';
import {
  RENDER_WIDTH,
  RENDER_HEIGHT,
  HALF_WIDTH,
  HALF_HEIGHT,
  CSM_SIZE,
  CSM_SPLITS,
  LOAD_PRESETS,
  DEFAULT_PRESET,
  DLSS_WIDTH,
  DLSS_HEIGHT
} from './config.js?v=3.3.1';
import {
  FULLSCREEN_VERT,
  SSAO_FRAG,
  SSAO_BLUR_FRAG,
  SSGI_FRAG,
  LIGHTING_FRAG,
  VOLUMETRIC_FRAG,
  SSR_FRAG,
  TAA_FRAG,
  MOTION_BLUR_FRAG,
  BLOOM_DOWNSAMPLE_FRAG,
  BLOOM_UPSAMPLE_FRAG,
  TONEMAP_FRAG,
  FXAA_FRAG,
  UPSCALE_FRAG,
  SHARPEN_FRAG,
  COPY_FRAG
} from './shaders.js?v=3.3.1';

const W = RENDER_WIDTH;
const H = RENDER_HEIGHT;

// Halton(2,3) sub-pixel jitter sequence (8 phases, as DLSS / FSR 2 recommend at 1.5x scale)
function halton(i, b) {
  let f = 1;
  let r = 0;
  while (i > 0) {
    f /= b;
    r += f * (i % b);
    i = Math.floor(i / b);
  }
  return r;
}
const JITTER = Array.from({ length: 8 }, (_, k) => [halton(k + 1, 2) - 0.5, halton(k + 1, 3) - 0.5]);

function fsMaterial(fragmentShader, uniforms) {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: FULLSCREEN_VERT,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false
  });
}

function colorTarget(w, h, { type = THREE.HalfFloatType, format = THREE.RGBAFormat, filter = THREE.LinearFilter } = {}) {
  return new THREE.WebGLRenderTarget(w, h, {
    format,
    type,
    minFilter: filter,
    magFilter: filter,
    depthBuffer: false,
    stencilBuffer: false
  });
}

function depthTexture(w, h) {
  const t = new THREE.DepthTexture(w, h);
  t.format = THREE.DepthFormat;
  t.type = THREE.UnsignedIntType;
  t.minFilter = THREE.NearestFilter;
  t.magFilter = THREE.NearestFilter;
  return t;
}

export class RenderPipeline {
  constructor(renderer, benchScene) {
    this.renderer = renderer;
    this.benchScene = benchScene;

    this.fsScene = new THREE.Scene();
    this.fsCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.fsQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    this.fsQuad.frustumCulled = false;
    this.fsScene.add(this.fsQuad);

    // Scratch math (zero GC)
    this._invCamProj = new THREE.Matrix4();
    this._viewProj = new THREE.Matrix4();
    this._invViewProj = new THREE.Matrix4();
    this._prevViewProj = benchScene.sharedUniforms.uPrevViewProj.value; // shared with G-buffer
    this._lightView = new THREE.Matrix4();
    this._lightProj = new THREE.Matrix4();
    this._lightCenter = new THREE.Vector3();
    this._lightUp = new THREE.Vector3(0, 1, 0);
    this._lightPos = new THREE.Vector3();
    this._camFwd = new THREE.Vector3();
    this._frustumCorners = Array.from({ length: 8 }, () => new THREE.Vector3());
    this._tmpCorner = new THREE.Vector3();
    this._csmMatrices = [new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Matrix4()];
    this._splits = [0, CSM_SPLITS[0], CSM_SPLITS[1], CSM_SPLITS[2]];
    this._subProj = new THREE.Matrix4();

    this.taaIndex = 0;
    this.taaHistoryValid = false;
    this.renderMode = 'native';
    this.iw = W; // internal (render) resolution
    this.ih = H;
    this._jitterIndex = 0;
    this._jitter = new THREE.Vector2();
    this._prevJitter = new THREE.Vector2();

    this._initTargets();
    this._initMaterials();
    this.setLoadPreset(LOAD_PRESETS[DEFAULT_PRESET]);
  }

  _initTargets() {
    // Shadow cascades: depth texture + minimal R8 colour attachment (Three always allocates one)
    this.csmTargets = [];
    for (let i = 0; i < 3; i++) {
      this.csmTargets.push(new THREE.WebGLRenderTarget(CSM_SIZE, CSM_SIZE, {
        format: THREE.RedFormat,
        type: THREE.UnsignedByteType,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: true,
        stencilBuffer: false,
        depthTexture: depthTexture(CSM_SIZE, CSM_SIZE)
      }));
    }

    // G-buffer: 3 MRT + depth (pre-pass and G-buffer share the depth buffer)
    this.gbuffer = new THREE.WebGLRenderTarget(W, H, {
      count: 3,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: depthTexture(W, H)
    });
    const [gAlbedo, gNormal, gMotion] = this.gbuffer.textures;
    gAlbedo.type = THREE.UnsignedByteType; // RGBA8 base colour + metalness
    gAlbedo.name = 'gAlbedo';
    gNormal.name = 'gNormal';
    gMotion.name = 'gMotion';
    this.gAlbedo = gAlbedo;
    this.gNormal = gNormal;
    this.gMotion = gMotion;
    this.depthTex = this.gbuffer.depthTexture;

    this.hdrTarget = colorTarget(W, H);
    const ao = { format: THREE.RGFormat };
    this.ssaoTarget = colorTarget(W, H, ao);
    this.ssaoBlurH = colorTarget(W, H, ao);
    this.ssaoBlurV = colorTarget(W, H, ao);
    this.volTarget = colorTarget(HALF_WIDTH, HALF_HEIGHT);
    this.giTarget = colorTarget(HALF_WIDTH, HALF_HEIGHT);
    this.ssrTarget = colorTarget(W, H);
    this.taaTargets = [colorTarget(W, H), colorTarget(W, H)];
    this.mbTarget = colorTarget(W, H);

    this.bloomDown = [];
    this.bloomUp = [];
    let bw = HALF_WIDTH;
    let bh = HALF_HEIGHT;
    for (let i = 0; i < 5; i++) {
      this.bloomDown.push(colorTarget(bw, bh));
      if (i < 4) this.bloomUp.push(colorTarget(bw, bh));
      bw = Math.max(16, Math.floor(bw / 2));
      bh = Math.max(16, Math.floor(bh / 2));
    }

    const ldr = { type: THREE.UnsignedByteType };
    this.ldrTarget = colorTarget(W, H, ldr);
    this.presentTarget = colorTarget(W, H, ldr);
  }

  _initMaterials() {
    const su = this.benchScene.sharedUniforms;
    const texel = new THREE.Vector2(1 / W, 1 / H);

    this.ssaoMat = fsMaterial(SSAO_FRAG, {
      uDepthTex: { value: this.depthTex },
      uNormalTex: { value: this.gNormal },
      uInvProj: { value: new THREE.Matrix4() },
      uProj: { value: new THREE.Matrix4() },
      uViewMat: { value: new THREE.Matrix4() },
      uSsaoSamples: { value: 16 }
    });

    this.ssaoBlurMat = fsMaterial(SSAO_BLUR_FRAG, {
      uAoTex: { value: null },
      uDir: { value: new THREE.Vector2() }
    });

    this.giMat = fsMaterial(SSGI_FRAG, {
      uDepthTex: { value: this.depthTex },
      uNormalTex: { value: this.gNormal },
      uMotionTex: { value: this.gMotion },
      uPrevColorTex: { value: null },
      uInvProj: this.ssaoMat.uniforms.uInvProj,
      uProj: this.ssaoMat.uniforms.uProj,
      uViewMat: this.ssaoMat.uniforms.uViewMat,
      uGiRays: { value: 12 },
      uGiSteps: { value: 8 },
      uHistValid: { value: 0.0 }
    });

    this.lightingMat = fsMaterial(LIGHTING_FRAG, {
      uDepthTex: { value: this.depthTex },
      uAlbedoTex: { value: this.gAlbedo },
      uNormalTex: { value: this.gNormal },
      uMotionTex: { value: this.gMotion },
      uAoTex: { value: this.ssaoBlurV.texture },
      uGiTex: { value: this.giTarget.texture },
      uShadowMap0: { value: this.csmTargets[0].depthTexture },
      uShadowMap1: { value: this.csmTargets[1].depthTexture },
      uShadowMap2: { value: this.csmTargets[2].depthTexture },
      uLightMatrix0: { value: this._csmMatrices[0] },
      uLightMatrix1: { value: this._csmMatrices[1] },
      uLightMatrix2: { value: this._csmMatrices[2] },
      uCsmSplits: { value: new THREE.Vector3(CSM_SPLITS[0], CSM_SPLITS[1], CSM_SPLITS[2]) },
      uInvViewProj: { value: this._invViewProj },
      uCamPos: { value: new THREE.Vector3() },
      uCamForward: { value: this._camFwd },
      uSunDir: su.uSunDir,
      uSunColor: su.uSunColor,
      uPointPos: su.uPointPos,
      uPointColor: su.uPointColor,
      uLightCount: su.uLightCount
    });

    this.volMat = fsMaterial(VOLUMETRIC_FRAG, {
      uDepthTex: { value: this.depthTex },
      uShadowMap1: { value: this.csmTargets[1].depthTexture },
      uInvViewProj: { value: this._invViewProj },
      uLightMatrix1: { value: this._csmMatrices[1] },
      uSunDir: su.uSunDir,
      uSunColor: su.uSunColor,
      uCamPos: this.lightingMat.uniforms.uCamPos,
      uVolSteps: { value: 48 }
    });

    this.ssrMat = fsMaterial(SSR_FRAG, {
      uSceneTex: { value: this.hdrTarget.texture },
      uDepthTex: { value: this.depthTex },
      uNormalTex: { value: this.gNormal },
      uInvProj: this.ssaoMat.uniforms.uInvProj,
      uProj: this.ssaoMat.uniforms.uProj,
      uViewMat: this.ssaoMat.uniforms.uViewMat,
      uSsrSteps: { value: 32 }
    });

    this.taaMat = fsMaterial(TAA_FRAG, {
      uCurrTex: { value: this.hdrTarget.texture },
      uHistTex: { value: null },
      uMotionTex: { value: this.gMotion },
      uTexelSize: { value: new THREE.Vector2(1 / W, 1 / H) }, // internal res (own object)
      uHistValid: { value: 0.0 }
    });

    this.upscaleMat = fsMaterial(UPSCALE_FRAG, {
      uCurrTex: { value: this.hdrTarget.texture },
      uHistTex: { value: null },
      uMotionTex: { value: this.gMotion },
      uDepthTex: { value: this.depthTex },
      uInSize: { value: new THREE.Vector2(DLSS_WIDTH, DLSS_HEIGHT) },
      uOutTexel: { value: new THREE.Vector2(1 / W, 1 / H) },
      uJitterUv: { value: new THREE.Vector2() },
      uHistValid: { value: 0.0 }
    });

    this.mbMat = fsMaterial(MOTION_BLUR_FRAG, {
      uSrcTex: { value: null },
      uMotionTex: { value: this.gMotion },
      uMbSamples: { value: 12 },
      uResolution: { value: new THREE.Vector2(W, H) }
    });

    this.bloomDownMat = fsMaterial(BLOOM_DOWNSAMPLE_FRAG, {
      uSrcTex: { value: null },
      uTexelSize: { value: new THREE.Vector2() },
      uIsPrefilter: { value: 0.0 }
    });

    this.bloomUpMat = fsMaterial(BLOOM_UPSAMPLE_FRAG, {
      uSrcTex: { value: null },
      uBaseTex: { value: null },
      uTexelSize: { value: new THREE.Vector2() }
    });

    this.tonemapMat = fsMaterial(TONEMAP_FRAG, {
      uSceneTex: { value: this.mbTarget.texture },
      uVolTex: { value: this.volTarget.texture },
      uSsrTex: { value: this.ssrTarget.texture },
      uBloomTex: { value: this.bloomUp[0].texture }
    });

    this.fxaaMat = fsMaterial(FXAA_FRAG, {
      uLdrTex: { value: this.ldrTarget.texture },
      uTexelSize: { value: texel }
    });

    this.sharpenMat = fsMaterial(SHARPEN_FRAG, {
      uLdrTex: { value: this.ldrTarget.texture },
      uTexelSize: { value: texel }
    });

    this.copyMat = fsMaterial(COPY_FRAG, {
      uSrcTex: { value: this.presentTarget.texture }
    });
  }

  /** Tight texel-snapped orthographic light matrix for one cascade. */
  _computeCascadeMatrix(cam, nearZ, farZ, outMatrix) {
    const tanY = Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5));
    const tanX = tanY * cam.aspect;
    this._subProj.makePerspective(-tanX * nearZ, tanX * nearZ, tanY * nearZ, -tanY * nearZ, nearZ, farZ);
    this._invCamProj.copy(this._subProj).invert();
    this._lightCenter.set(0, 0, 0);
    let ci = 0;
    for (let x = -1; x <= 1; x += 2) {
      for (let y = -1; y <= 1; y += 2) {
        for (let z = -1; z <= 1; z += 2) {
          const corner = this._frustumCorners[ci++];
          corner.set(x, y, z).applyMatrix4(this._invCamProj).applyMatrix4(cam.matrixWorld);
          this._lightCenter.add(corner);
        }
      }
    }
    this._lightCenter.multiplyScalar(1 / 8);

    // Bounding-sphere radius keeps texel density stable while the camera rotates
    let radius = 0;
    for (let i = 0; i < 8; i++) radius = Math.max(radius, this._frustumCorners[i].distanceTo(this._lightCenter));
    radius = Math.ceil(radius * 16.0) / 16.0;

    this._lightPos.copy(this._lightCenter).addScaledVector(this.benchScene.sunDir, radius + 45.0);
    this._lightView.lookAt(this._lightPos, this._lightCenter, this._lightUp);
    this._lightView.setPosition(this._lightPos);
    this._lightView.invert();

    const unitsPerTexel = (radius * 2.0) / CSM_SIZE;
    this._tmpCorner.copy(this._lightCenter).applyMatrix4(this._lightView);
    this._tmpCorner.x = Math.floor(this._tmpCorner.x / unitsPerTexel) * unitsPerTexel;
    this._tmpCorner.y = Math.floor(this._tmpCorner.y / unitsPerTexel) * unitsPerTexel;
    this._lightProj.makeOrthographic(
      this._tmpCorner.x - radius,
      this._tmpCorner.x + radius,
      this._tmpCorner.y + radius,
      this._tmpCorner.y - radius,
      1.0,
      radius * 2.0 + 95.0
    );
    outMatrix.multiplyMatrices(this._lightProj, this._lightView);
  }

  /** Next frame starts without TAA / motion history (camera jumped). */
  resetHistory() {
    this.taaHistoryValid = false;
  }

  _fs(material, target) {
    this.fsQuad.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.fsScene, this.fsCamera);
  }

  /**
   * Renders one full frame into the present target.
   * `prof` (PassProfiler or null): prof.mark(i) at the start of each pass (see PASS_NAMES).
   */
  renderFrame(prof = null) {
    const renderer = this.renderer;
    const scene = this.benchScene;
    const cam = scene.camera;
    const masks = renderer.state.buffers;
    const dl = this.renderMode === 'dlss';
    const jitterVel = scene.sharedUniforms.uJitterVel.value;

    if (dl) {
      // Sub-pixel jitter of the projection (NDC shift = +jx, +jy)
      cam.updateProjectionMatrix();
      const j = JITTER[this._jitterIndex++ & 7];
      const jx = (j[0] * 2) / this.iw;
      const jy = (j[1] * 2) / this.ih;
      cam.projectionMatrix.elements[8] -= jx;
      cam.projectionMatrix.elements[9] -= jy;
      cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
      if (!this.taaHistoryValid) this._prevJitter.set(jx, jy);
      this._jitter.set(jx, jy);
      jitterVel.set((jx - this._prevJitter.x) * 0.5, (jy - this._prevJitter.y) * 0.5);
    } else {
      jitterVel.set(0, 0);
    }

    this._viewProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this._invViewProj.copy(this._viewProj).invert();
    if (!this.taaHistoryValid) this._prevViewProj.copy(this._viewProj); // no bogus velocity
    cam.getWorldDirection(this._camFwd);
    this.lightingMat.uniforms.uCamPos.value.copy(cam.position);

    // 0. Shadow cascades (depth only)
    if (prof) prof.mark(0);
    const splits = this._splits;
    splits[0] = cam.near;
    for (let i = 0; i < 3; i++) {
      this._computeCascadeMatrix(cam, splits[i], splits[i + 1], this._csmMatrices[i]);
      scene.csmUniforms.uLightSpaceMatrix.value.copy(this._csmMatrices[i]);
      renderer.setRenderTarget(this.csmTargets[i]);
      masks.depth.setMask(true); // a previous depthWrite:false material must not mask the clear
      renderer.clear(false, true, false);
      renderer.render(scene.shadowScene, cam);
    }

    // 1-2. Depth pre-pass + G-buffer (shared depth, cleared colour = zero velocity for sky)
    renderer.setRenderTarget(this.gbuffer);
    masks.color.setMask(true);
    masks.depth.setMask(true);
    renderer.clear(true, true, false);
    if (prof) prof.mark(1);
    renderer.render(scene.prepassScene, cam);
    if (prof) prof.mark(2);
    renderer.render(scene.scene, cam);

    // 3. SSAO + bilateral blur
    if (prof) prof.mark(3);
    const su = this.ssaoMat.uniforms;
    su.uProj.value.copy(cam.projectionMatrix);
    su.uInvProj.value.copy(cam.projectionMatrixInverse);
    su.uViewMat.value.copy(cam.matrixWorldInverse);
    this._fs(this.ssaoMat, this.ssaoTarget);
    const bu = this.ssaoBlurMat.uniforms;
    bu.uAoTex.value = this.ssaoTarget.texture;
    bu.uDir.value.set(1 / this.iw, 0);
    this._fs(this.ssaoBlurMat, this.ssaoBlurH);
    bu.uAoTex.value = this.ssaoBlurH.texture;
    bu.uDir.value.set(0, 1 / this.ih);
    this._fs(this.ssaoBlurMat, this.ssaoBlurV);

    // 4. Screen-space GI (half res) from last frame's resolved HDR
    if (prof) prof.mark(4);
    const gu = this.giMat.uniforms;
    gu.uPrevColorTex.value = this.taaTargets[1 - this.taaIndex].texture; // previous TAA output
    gu.uHistValid.value = this.taaHistoryValid ? 1.0 : 0.0;
    this._fs(this.giMat, this.giTarget);

    // 5. Deferred lighting
    if (prof) prof.mark(5);
    this._fs(this.lightingMat, this.hdrTarget);

    // 6. Half-res volumetrics
    if (prof) prof.mark(6);
    this._fs(this.volMat, this.volTarget);

    // 7. SSR
    if (prof) prof.mark(7);
    this._fs(this.ssrMat, this.ssrTarget);

    // 8. TAA resolve, or temporal upscale 720p -> 1080p (ping-pong, output resolution)
    if (prof) prof.mark(8);
    const taaOut = this.taaTargets[this.taaIndex];
    const histTex = this.taaTargets[1 - this.taaIndex].texture;
    if (dl) {
      const uu = this.upscaleMat.uniforms;
      uu.uHistTex.value = histTex;
      uu.uHistValid.value = this.taaHistoryValid ? 1.0 : 0.0;
      uu.uJitterUv.value.set(this._jitter.x * 0.5, this._jitter.y * 0.5);
      this._fs(this.upscaleMat, taaOut);
    } else {
      const tu = this.taaMat.uniforms;
      tu.uHistTex.value = histTex;
      tu.uHistValid.value = this.taaHistoryValid ? 1.0 : 0.0;
      this._fs(this.taaMat, taaOut);
    }
    this.taaIndex = 1 - this.taaIndex;

    // 9. Motion blur
    if (prof) prof.mark(9);
    this.mbMat.uniforms.uSrcTex.value = taaOut.texture;
    this._fs(this.mbMat, this.mbTarget);

    // 10. Bloom pyramid
    if (prof) prof.mark(10);
    const dm = this.bloomDownMat.uniforms;
    let srcTex = this.mbTarget.texture;
    let srcW = W;
    let srcH = H;
    for (let i = 0; i < 5; i++) {
      dm.uSrcTex.value = srcTex;
      dm.uTexelSize.value.set(1 / srcW, 1 / srcH);
      dm.uIsPrefilter.value = i === 0 ? 1.0 : 0.0;
      this._fs(this.bloomDownMat, this.bloomDown[i]);
      srcTex = this.bloomDown[i].texture;
      srcW = this.bloomDown[i].width;
      srcH = this.bloomDown[i].height;
    }
    const um = this.bloomUpMat.uniforms;
    let upSrc = this.bloomDown[4].texture;
    for (let i = 3; i >= 0; i--) {
      const dst = this.bloomUp[i];
      um.uSrcTex.value = upSrc;
      um.uBaseTex.value = this.bloomDown[i].texture;
      um.uTexelSize.value.set(1 / dst.width, 1 / dst.height);
      this._fs(this.bloomUpMat, dst);
      upSrc = dst.texture;
    }

    // 11. Composite + ACES -> LDR, FXAA (native) / sharpening (upscaled) -> present target
    if (prof) prof.mark(11);
    this._fs(this.tonemapMat, this.ldrTarget);
    this._fs(dl ? this.sharpenMat : this.fxaaMat, this.presentTarget);

    this._prevViewProj.copy(this._viewProj);
    this._prevJitter.copy(this._jitter);
    this.taaHistoryValid = true;
  }

  /** Copies the last frame to the canvas (once per display refresh, outside the GPU timer). */
  present() {
    this._fs(this.copyMat, null);
  }

  /**
   * 'native' (1920x1080) or 'dlss' (1280x720 internal + temporal upscale to 1080p). Resizes the
   * internal-resolution targets (reallocated on next use), sets the texture LOD bias like
   * upscalers do (textures sharp as at native res) and resets the history.
   */
  setRenderMode(mode) {
    const m = mode === 'dlss' ? 'dlss' : 'native';
    if (m === this.renderMode) return;
    this.renderMode = m;
    const iw = m === 'dlss' ? DLSS_WIDTH : W;
    const ih = m === 'dlss' ? DLSS_HEIGHT : H;
    this.iw = iw;
    this.ih = ih;
    for (const rt of [this.gbuffer, this.hdrTarget, this.ssaoTarget, this.ssaoBlurH, this.ssaoBlurV, this.ssrTarget]) {
      rt.setSize(iw, ih);
    }
    const dt = this.gbuffer.depthTexture; // make sure the depth texture is re-created at the new size
    dt.image.width = iw;
    dt.image.height = ih;
    dt.dispose();
    this.volTarget.setSize(iw >> 1, ih >> 1);
    this.giTarget.setSize(iw >> 1, ih >> 1);
    this.taaMat.uniforms.uTexelSize.value.set(1 / iw, 1 / ih);
    this.upscaleMat.uniforms.uInSize.value.set(iw, ih);
    this.benchScene.sharedUniforms.uLodBias.value = -0.5 + Math.log2(ih / H);
    this.benchScene.sharedUniforms.uJitterVel.value.set(0, 0);
    this.benchScene.camera.updateProjectionMatrix();
    this._jitter.set(0, 0);
    this._prevJitter.set(0, 0);
    this.resetHistory();
  }

  setLoadPreset(preset) {
    this.ssaoMat.uniforms.uSsaoSamples.value = preset.ssaoSamples;
    this.volMat.uniforms.uVolSteps.value = preset.volSteps;
    this.ssrMat.uniforms.uSsrSteps.value = preset.ssrSteps;
    this.mbMat.uniforms.uMbSamples.value = preset.mbSamples;
    this.giMat.uniforms.uGiRays.value = preset.giRays;
    this.giMat.uniforms.uGiSteps.value = preset.giSteps;
  }

  destroy() {
    for (const rt of this.csmTargets) {
      rt.depthTexture.dispose();
      rt.dispose();
    }
    this.gbuffer.depthTexture.dispose();
    this.gbuffer.dispose();
    const targets = [
      this.hdrTarget, this.ssaoTarget, this.ssaoBlurH, this.ssaoBlurV, this.volTarget, this.giTarget,
      this.ssrTarget, this.mbTarget, this.ldrTarget, this.presentTarget,
      ...this.taaTargets, ...this.bloomDown, ...this.bloomUp
    ];
    for (const rt of targets) rt.dispose();
    const mats = [
      this.upscaleMat, this.sharpenMat,
      this.ssaoMat, this.ssaoBlurMat, this.giMat, this.lightingMat, this.volMat, this.ssrMat, this.taaMat,
      this.mbMat, this.bloomDownMat, this.bloomUpMat, this.tonemapMat, this.fxaaMat, this.copyMat
    ];
    for (const m of mats) m.dispose();
    this.fsQuad.geometry.dispose();
  }
}
