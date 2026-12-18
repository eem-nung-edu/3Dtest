/**
 * NovaBench 3D — Fixed-1080p HDR Rendering Pipeline (Zero External Addons)
 *
 * Passes executed every frame (strictly internal 1920x1080):
 * 1. 3-Cascade Shadow Map (3 x 2048x2048 DepthTexture, depth-only writes, texel-snapped)
 * 2. Camera depth pre-pass + Main HDR Scene Pass (1920x1080 RGBA16F + DepthTexture)
 * 3. Full-Res Horizon SSAO + 2-Pass Depth-Aware Bilateral Blur
 * 4. Half-Res Volumetric Light Shafts, Full-Res SSR, TAA resolve (history ping-pong)
 * 5. Jimenez Dual-Kawase 5-Level Bloom Pyramid (13-tap Karis Down + 9-tap Tent Up)
 * 6. Composite + ACES -> LDR RGBA8 target, then FXAA -> Display Canvas
 *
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
  LOAD_PRESETS
} from './config.js';
import {
  FULLSCREEN_VERT,
  SSAO_FRAG,
  SSAO_BLUR_FRAG,
  VOLUMETRIC_FRAG,
  SSR_FRAG,
  BLOOM_DOWNSAMPLE_FRAG,
  BLOOM_UPSAMPLE_FRAG,
  TAA_FRAG,
  TONEMAP_FRAG,
  FXAA_FRAG
} from './shaders.js';

export class RenderPipeline {
  constructor(renderer, benchScene) {
    this.renderer = renderer;
    this.benchScene = benchScene;

    // Fullscreen post-process quad rig
    this.fsScene = new THREE.Scene();
    this.fsCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.fsQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    this.fsQuad.frustumCulled = false;
    this.fsScene.add(this.fsQuad);

    // Pre-allocated math scratch objects for texel-snapped CSM (zero GC!)
    this._invCamProj = new THREE.Matrix4();
    this._invViewProj = new THREE.Matrix4();
    this._lightView = new THREE.Matrix4();
    this._lightProj = new THREE.Matrix4();
    this._lightCenter = new THREE.Vector3();
    this._lightUp = new THREE.Vector3(0, 1, 0);
    this._lightPos = new THREE.Vector3();
    this._frustumCorners = Array.from({ length: 8 }, () => new THREE.Vector3());
    this._tmpCorner = new THREE.Vector3();
    this._csmMatrices = [new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Matrix4()];
    this._splits = [0, CSM_SPLITS[0], CSM_SPLITS[1], CSM_SPLITS[2]];
    this._subProj = new THREE.Matrix4();

    this._initTargets();
    this._initMaterials();
    this._bindShadowUniforms();
  }

  _initTargets() {
    // 1. Three 2048x2048 CSM Depth RenderTargets (16 MB each -> 48 MB total)
    this.csmTargets = [];
    for (let i = 0; i < 3; i++) {
      const depthTex = new THREE.DepthTexture(CSM_SIZE, CSM_SIZE);
      depthTex.format = THREE.DepthFormat;
      depthTex.type = THREE.UnsignedIntType;
      depthTex.minFilter = THREE.NearestFilter;
      depthTex.magFilter = THREE.NearestFilter;

      const rt = new THREE.WebGLRenderTarget(CSM_SIZE, CSM_SIZE, {
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: true,
        stencilBuffer: false,
        depthTexture: depthTex
      });
      this.csmTargets.push(rt);
    }

    // 2. Main HDR RenderTarget (1920x1080 RGBA16F + DepthTexture)
    const sceneDepth = new THREE.DepthTexture(RENDER_WIDTH, RENDER_HEIGHT);
    sceneDepth.format = THREE.DepthFormat;
    sceneDepth.type = THREE.UnsignedIntType;
    sceneDepth.minFilter = THREE.NearestFilter;
    sceneDepth.magFilter = THREE.NearestFilter;

    this.hdrTarget = new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, {
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: sceneDepth
    });

    const halfOpts = {
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false
    };
    // 3. Full-res SSAO + bilateral blur ping-pong (RG16F: ao, depth) — native-res AO as in
    //    current games (GTAO/XeGTAO run at full or near-full resolution at 1080p)
    const aoOpts = { ...halfOpts, format: THREE.RGFormat };
    this.ssaoTarget = new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, aoOpts);
    this.ssaoBlurH = new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, aoOpts);
    this.ssaoBlurV = new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, aoOpts);

    // 4. Half-res volumetric light shafts, full-res screen-space reflections
    this.volTarget = new THREE.WebGLRenderTarget(HALF_WIDTH, HALF_HEIGHT, halfOpts);
    this.ssrTarget = new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, halfOpts);

    // 4B. TAA history ping-pong (RGBA16F, full res)
    this.taaTargets = [
      new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, halfOpts),
      new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, halfOpts)
    ];
    this.taaIndex = 0;
    this.taaHistoryValid = false;
    this._prevViewProj = new THREE.Matrix4();

    // 5. Jimenez 5-level Bloom Pyramid (separate down & up RTs to prevent feedback loops)
    this.bloomDown = [];
    this.bloomUp = [];
    let bw = HALF_WIDTH;
    let bh = HALF_HEIGHT;
    for (let i = 0; i < 5; i++) {
      this.bloomDown.push(new THREE.WebGLRenderTarget(bw, bh, halfOpts));
      if (i < 4) {
        this.bloomUp.push(new THREE.WebGLRenderTarget(bw, bh, halfOpts));
      }
      bw = Math.max(16, Math.floor(bw / 2));
      bh = Math.max(16, Math.floor(bh / 2));
    }

    // 6. LDR tonemapped target (display-encoded RGBA8, luma in alpha) for the FXAA pass
    this.ldrTarget = new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false
    });
  }

  _initMaterials() {
    this.ssaoMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: SSAO_FRAG,
      uniforms: {
        uDepthTex: { value: this.hdrTarget.depthTexture },
        uInvProj: { value: new THREE.Matrix4() },
        uProj: { value: new THREE.Matrix4() },
        uTexelSize: { value: new THREE.Vector2(1 / RENDER_WIDTH, 1 / RENDER_HEIGHT) },
        uSsaoSamples: { value: LOAD_PRESETS.ultra.ssaoSamples }
      },
      depthTest: false,
      depthWrite: false
    });

    this.ssaoBlurMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: SSAO_BLUR_FRAG,
      uniforms: {
        uAoTex: { value: null },
        uDir: { value: new THREE.Vector2() }
      },
      depthTest: false,
      depthWrite: false
    });

    this.volMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: VOLUMETRIC_FRAG,
      uniforms: {
        uDepthTex: { value: this.hdrTarget.depthTexture },
        uShadowMap1: { value: this.csmTargets[1].depthTexture },
        uInvViewProj: { value: this._invViewProj },
        uLightMatrix1: { value: this._csmMatrices[1] },
        uSunDir: this.benchScene.sharedUniforms.uSunDir,
        uSunColor: this.benchScene.sharedUniforms.uSunColor,
        uCamPos: { value: new THREE.Vector3() },
        uVolSteps: { value: LOAD_PRESETS.ultra.volSteps }
      },
      depthTest: false,
      depthWrite: false
    });

    this.ssrMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: SSR_FRAG,
      uniforms: {
        uSceneTex: { value: this.hdrTarget.texture },
        uDepthTex: { value: this.hdrTarget.depthTexture },
        uInvProj: { value: new THREE.Matrix4() },
        uProj: { value: new THREE.Matrix4() },
        uSsrSteps: { value: LOAD_PRESETS.ultra.ssrSteps }
      },
      depthTest: false,
      depthWrite: false
    });

    this.bloomDownMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_DOWNSAMPLE_FRAG,
      uniforms: {
        uSrcTex: { value: null },
        uTexelSize: { value: new THREE.Vector2() },
        uIsPrefilter: { value: 0.0 }
      },
      depthTest: false,
      depthWrite: false
    });

    this.bloomUpMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_UPSAMPLE_FRAG,
      uniforms: {
        uSrcTex: { value: null },
        uBaseTex: { value: null },
        uTexelSize: { value: new THREE.Vector2() }
      },
      depthTest: false,
      depthWrite: false
    });

    this.taaMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: TAA_FRAG,
      uniforms: {
        uCurrTex: { value: this.hdrTarget.texture },
        uHistTex: { value: this.taaTargets[1].texture },
        uDepthTex: { value: this.hdrTarget.depthTexture },
        uInvViewProj: { value: this._invViewProj },
        uPrevViewProj: { value: this._prevViewProj },
        uTexelSize: { value: new THREE.Vector2(1 / RENDER_WIDTH, 1 / RENDER_HEIGHT) },
        uHistValid: { value: 0.0 }
      },
      depthTest: false,
      depthWrite: false
    });

    this.tonemapMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: TONEMAP_FRAG,
      uniforms: {
        uSceneTex: { value: this.hdrTarget.texture },
        uAoTex: { value: this.ssaoBlurV.texture },
        uVolTex: { value: this.volTarget.texture },
        uSsrTex: { value: this.ssrTarget.texture },
        uBloomTex: { value: this.bloomUp[0].texture }
      },
      depthTest: false,
      depthWrite: false
    });

    this.fxaaMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: FXAA_FRAG,
      uniforms: {
        uLdrTex: { value: this.ldrTarget.texture },
        uTexelSize: { value: new THREE.Vector2(1 / RENDER_WIDTH, 1 / RENDER_HEIGHT) }
      },
      depthTest: false,
      depthWrite: false
    });
  }

  _bindShadowUniforms() {
    const su = this.benchScene.sharedUniforms;
    su.uShadowMap0.value = this.csmTargets[0].depthTexture;
    su.uShadowMap1.value = this.csmTargets[1].depthTexture;
    su.uShadowMap2.value = this.csmTargets[2].depthTexture;
    su.uLightMatrix0.value = this._csmMatrices[0];
    su.uLightMatrix1.value = this._csmMatrices[1];
    su.uLightMatrix2.value = this._csmMatrices[2];
  }

  /**
   * Computes a tight texel-snapped orthographic light-space matrix for cascade `idx`.
   */
  _computeCascadeMatrix(cam, nearZ, farZ, outMatrix) {
    // Sub-frustum projection
    this._subProj.makePerspective(
      -Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5)) * nearZ * cam.aspect,
      Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5)) * nearZ * cam.aspect,
      Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5)) * nearZ,
      -Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5)) * nearZ,
      nearZ,
      farZ
    );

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

    // Bounding sphere radius stabilizes shadow texel density during camera rotation
    let radius = 0;
    for (let i = 0; i < 8; i++) {
      const d = this._frustumCorners[i].distanceTo(this._lightCenter);
      if (d > radius) radius = d;
    }
    radius = Math.ceil(radius * 16.0) / 16.0;

    // Build light view matrix looking at frustum center
    this._lightPos.copy(this._lightCenter).addScaledVector(this.benchScene.sunDir, radius + 45.0);
    this._lightView.lookAt(this._lightPos, this._lightCenter, this._lightUp);
    this._lightView.setPosition(this._lightPos);
    this._lightView.invert();

    // Texel snapping to prevent shadow shimmer
    const worldUnitsPerTexel = (radius * 2.0) / CSM_SIZE;
    this._tmpCorner.copy(this._lightCenter).applyMatrix4(this._lightView);
    this._tmpCorner.x = Math.floor(this._tmpCorner.x / worldUnitsPerTexel) * worldUnitsPerTexel;
    this._tmpCorner.y = Math.floor(this._tmpCorner.y / worldUnitsPerTexel) * worldUnitsPerTexel;

    const minX = this._tmpCorner.x - radius;
    const maxX = this._tmpCorner.x + radius;
    const minY = this._tmpCorner.y - radius;
    const maxY = this._tmpCorner.y + radius;
    const nearL = 1.0;
    const farL = radius * 2.0 + 95.0;

    this._lightProj.makeOrthographic(minX, maxX, maxY, minY, nearL, farL);
    outMatrix.multiplyMatrices(this._lightProj, this._lightView);
  }

  /** Next frame starts without TAA history (camera jumped). */
  resetHistory() {
    this.taaHistoryValid = false;
  }

  /**
   * Executes the full 1080p pipeline for one frame.
   * `prof` (PassProfiler or null): prof.mark(i) at the start of each pass (see PASS_NAMES).
   */
  renderFrame(prof = null) {
    const renderer = this.renderer;
    const cam = this.benchScene.camera;
    const shadowScene = this.benchScene.shadowScene;
    const masks = renderer.state.buffers;

    // 1. 3-Cascade Shadow Maps
    if (prof) prof.mark(0);
    const splits = this._splits;
    splits[0] = cam.near;
    for (let i = 0; i < 3; i++) {
      this._computeCascadeMatrix(cam, splits[i], splits[i + 1], this._csmMatrices[i]);
      this.benchScene.csmUniforms.uLightSpaceMatrix.value.copy(this._csmMatrices[i]);

      renderer.setRenderTarget(this.csmTargets[i]);
      masks.depth.setMask(true); // guarantee the clear is not masked by a previous material
      renderer.clear(false, true, false);
      renderer.render(shadowScene, cam);
    }

    // 2. Depth pre-pass + Main 1920x1080 HDR Scene Pass (same depth buffer, no clear between)
    renderer.setRenderTarget(this.hdrTarget);
    masks.color.setMask(true);
    masks.depth.setMask(true);
    renderer.clear(true, true, false);
    if (prof) prof.mark(1);
    renderer.render(this.benchScene.prepassScene, cam);
    if (prof) prof.mark(2);
    renderer.render(this.benchScene.scene, cam);

    // 3. Full-res SSAO + bilateral blur
    if (prof) prof.mark(3);
    this.ssaoMat.uniforms.uProj.value.copy(cam.projectionMatrix);
    this.ssaoMat.uniforms.uInvProj.value.copy(cam.projectionMatrixInverse);
    this.fsQuad.material = this.ssaoMat;
    renderer.setRenderTarget(this.ssaoTarget);
    renderer.render(this.fsScene, this.fsCamera);

    this.ssaoBlurMat.uniforms.uAoTex.value = this.ssaoTarget.texture;
    this.ssaoBlurMat.uniforms.uDir.value.set(1 / RENDER_WIDTH, 0);
    this.fsQuad.material = this.ssaoBlurMat;
    renderer.setRenderTarget(this.ssaoBlurH);
    renderer.render(this.fsScene, this.fsCamera);

    this.ssaoBlurMat.uniforms.uAoTex.value = this.ssaoBlurH.texture;
    this.ssaoBlurMat.uniforms.uDir.value.set(0, 1 / RENDER_HEIGHT);
    renderer.setRenderTarget(this.ssaoBlurV);
    renderer.render(this.fsScene, this.fsCamera);

    // 4. Half-Res Volumetric Light Shafts
    if (prof) prof.mark(4);
    this._invViewProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).invert();
    this.volMat.uniforms.uCamPos.value.copy(cam.position);
    this.fsQuad.material = this.volMat;
    renderer.setRenderTarget(this.volTarget);
    renderer.render(this.fsScene, this.fsCamera);

    // 4B. Full-res Screen-Space Reflections
    if (prof) prof.mark(5);
    this.ssrMat.uniforms.uProj.value.copy(cam.projectionMatrix);
    this.ssrMat.uniforms.uInvProj.value.copy(cam.projectionMatrixInverse);
    this.fsQuad.material = this.ssrMat;
    renderer.setRenderTarget(this.ssrTarget);
    renderer.render(this.fsScene, this.fsCamera);

    // 4C. TAA resolve (reprojected history, 3x3 variance clamp) into the ping-pong target
    if (prof) prof.mark(6);
    const taaOut = this.taaTargets[this.taaIndex];
    const taaHist = this.taaTargets[1 - this.taaIndex];
    const tu = this.taaMat.uniforms;
    tu.uHistTex.value = taaHist.texture;
    tu.uHistValid.value = this.taaHistoryValid ? 1.0 : 0.0;
    this.fsQuad.material = this.taaMat;
    renderer.setRenderTarget(taaOut);
    renderer.render(this.fsScene, this.fsCamera);
    this._prevViewProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.taaIndex = 1 - this.taaIndex;
    this.taaHistoryValid = true;

    // 5. Jimenez 5-Level Dual-Kawase Bloom (from the TAA-resolved image, as in games)
    if (prof) prof.mark(7);
    this.fsQuad.material = this.bloomDownMat;
    let srcTex = taaOut.texture;
    let srcW = RENDER_WIDTH;
    let srcH = RENDER_HEIGHT;
    for (let i = 0; i < 5; i++) {
      this.bloomDownMat.uniforms.uSrcTex.value = srcTex;
      this.bloomDownMat.uniforms.uTexelSize.value.set(1 / srcW, 1 / srcH);
      this.bloomDownMat.uniforms.uIsPrefilter.value = i === 0 ? 1.0 : 0.0;
      renderer.setRenderTarget(this.bloomDown[i]);
      renderer.render(this.fsScene, this.fsCamera);
      srcTex = this.bloomDown[i].texture;
      srcW = this.bloomDown[i].width;
      srcH = this.bloomDown[i].height;
    }

    this.fsQuad.material = this.bloomUpMat;
    let upSrc = this.bloomDown[4].texture;
    for (let i = 3; i >= 0; i--) {
      const dst = this.bloomUp[i];
      this.bloomUpMat.uniforms.uSrcTex.value = upSrc;
      this.bloomUpMat.uniforms.uBaseTex.value = this.bloomDown[i].texture;
      this.bloomUpMat.uniforms.uTexelSize.value.set(1 / dst.width, 1 / dst.height);
      renderer.setRenderTarget(dst);
      renderer.render(this.fsScene, this.fsCamera);
      upSrc = dst.texture;
    }

    // 6. Composite + ACES -> LDR, then FXAA to the display canvas
    if (prof) prof.mark(8);
    this.tonemapMat.uniforms.uSceneTex.value = taaOut.texture;
    this.fsQuad.material = this.tonemapMat;
    renderer.setRenderTarget(this.ldrTarget);
    renderer.render(this.fsScene, this.fsCamera);

    this.fsQuad.material = this.fxaaMat;
    renderer.setRenderTarget(null);
    renderer.render(this.fsScene, this.fsCamera);
  }

  setLoadPreset(preset) {
    this.ssaoMat.uniforms.uSsaoSamples.value = preset.ssaoSamples;
    this.volMat.uniforms.uVolSteps.value = preset.volSteps;
    this.ssrMat.uniforms.uSsrSteps.value = preset.ssrSteps;
  }

  destroy() {
    for (const rt of this.csmTargets) {
      rt.depthTexture.dispose();
      rt.dispose();
    }
    this.hdrTarget.depthTexture.dispose();
    this.hdrTarget.dispose();
    this.ssaoTarget.dispose();
    this.ssaoBlurH.dispose();
    this.ssaoBlurV.dispose();
    this.volTarget.dispose();
    this.ssrTarget.dispose();
    for (const rt of this.bloomDown) rt.dispose();
    for (const rt of this.bloomUp) rt.dispose();
    this.ldrTarget.dispose();
    for (const rt of this.taaTargets) rt.dispose();

    this.ssaoMat.dispose();
    this.ssaoBlurMat.dispose();
    this.volMat.dispose();
    this.ssrMat.dispose();
    this.bloomDownMat.dispose();
    this.bloomUpMat.dispose();
    this.taaMat.dispose();
    this.tonemapMat.dispose();
    this.fxaaMat.dispose();
    this.fsQuad.geometry.dispose();
  }
}
