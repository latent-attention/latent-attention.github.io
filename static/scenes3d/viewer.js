// Aion 4D viewer: static scene (all frames), moving objects at the current time, Aion's 3D tracks, and cameras.
// Data per scene: scenes/<id>/meta.json + data.bin (see qual/scripts/web/export_scene.py).
// Forecast scenes (meta.T_ctx < meta.T): frames from T_ctx on are Aion's forecast (t_src = last frame); movers, track segments,
// heads and cameras there are drawn orange. opts.trk = 'time' colours tracks blue (context) / orange (future) instead of one hue per track.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const PT_VS = `
  attribute vec3 col;
  uniform vec3 uLo, uHi, uCam; uniform float uSize, uScale, uPx;
  varying vec3 vCol;
  void main() {
    vec3 p = uLo + (position * 0.5 + 0.5) * (uHi - uLo);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float sz = uPx > 0.0 ? 1.5 * uPx * distance(p, uCam) : uSize;   // per-frame mode: one sampled pixel's width at the point's distance
    gl_PointSize = clamp(sz * uScale / -mv.z, 1.5, 64.0);
    vCol = col;
  }`;
const PT_FS = `
  varying vec3 vCol; uniform float uAlpha, uSoft, uTint;
  void main() {
    vec2 c = gl_PointCoord * 2.0 - 1.0; float r2 = dot(c, c); if (r2 > 1.0) discard;
    vec3 col = mix(vCol, vec3(0.933, 0.541, 0.235), uTint);   // forecast: tinted orange
    // soft, Gaussian-like edge via alpha-to-coverage (MSAA): neighbouring splats blend without depth sorting
    gl_FragColor = vec4(col, uAlpha * (uSoft > 0.5 ? 1.0 - smoothstep(0.35, 1.0, r2) : 1.0));   // soft-edged (movers) or hard (background) disc
  }`;
const TRK_VS = `
  attribute vec3 iA, iB, iCol; attribute float iT;
  uniform float uTime, uTrail, uDim, uWidth, uFade; uniform vec2 uRes; varying vec3 vCol; varying float vA;
  void main() {   // one screen-space ribbon per track segment (WebGL ignores line width)
    float age = uTime - iT;
    vA = (age < -0.001 || age > uTrail) ? 0.0 : 1.0 - uFade * age / max(uTrail, 1e-3);   // trail fading with age (uFade 0: solid)
    vA *= uDim; vCol = iCol;
    // depth-tested against the scene, pulled 3% towards the camera: a track is not hidden by its own object's surface, but nearer
    // structure (a pole in front of the swing) does hide it
    vec4 va = modelViewMatrix * vec4(iA, 1.0), vb = modelViewMatrix * vec4(iB, 1.0); va.xyz *= 0.97; vb.xyz *= 0.97;
    vec4 a = projectionMatrix * va, b = projectionMatrix * vb;
    if (a.w <= 0.0 || b.w <= 0.0) vA = 0.0;
    vec2 d = (b.xy / b.w - a.xy / a.w) * uRes; d = length(d) > 1e-6 ? normalize(d) : vec2(1.0, 0.0);
    vec4 c = position.x < 0.5 ? a : b;
    c.xy += vec2(-d.y, d.x) * position.y * uWidth / uRes * c.w;
    gl_Position = c;
  }`;
const TRK_FS = `
  varying vec3 vCol; varying float vA;
  void main() { if (vA <= 0.0) discard; gl_FragColor = vec4(vCol, vA); }`;
const HEAD_VS = `
  attribute vec3 color; attribute float vis; uniform float uPt, uDim, uFut; varying vec3 vCol; varying float vA;
  void main() { vCol = mix(color, vec3(0.933, 0.541, 0.235), uFut); vA = vis * uDim; vec4 mv = modelViewMatrix * vec4(position, 1.0); mv.xyz *= 0.97; gl_Position = projectionMatrix * mv; gl_PointSize = uPt; }`;
const HEAD_FS = `
  varying vec3 vCol; varying float vA;
  void main() { vec2 q = gl_PointCoord * 2.0 - 1.0; float r2 = dot(q, q); if (vA <= 0.0 || r2 > 1.0) discard;
    gl_FragColor = vec4(vCol, vA); }`;   // small plain dot at the current position

function hsv(h) { const c = new THREE.Color(); c.setHSL(h, 1.0, 0.5); return c; }
// page colours (--at, --beyond) as raw sRGB: the track/head shaders write colours unconverted, so THREE.Color(hex) (which converts
// to linear) would come out darker and redder
const raw = (h) => new THREE.Color().setRGB(((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255, THREE.LinearSRGBColorSpace);
const BLUE = raw(0x4a7fd6), ORANGE = raw(0xee8a3c);

export class Viewer4D {
  constructor(el, ui, opts = {}) {
    this.el = el; this.ui = ui; this.opts = opts;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0xffffff, 1);
    this.renderer.domElement.className = 'gl'; el.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.01, 1000);   // same vertical FOV as the 4D videos
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true; this.controls.dampingFactor = 0.08;
    this.t = 0; this.playing = true; this.speed = 1; this.size = 1.0;
    this.layers = { scene: true, movers: true, tracks: true, cams: true };
    this.group = new THREE.Group(); this.scene.add(this.group);
    new ResizeObserver(() => this.resize()).observe(el);
    this.onscreen = true; new IntersectionObserver((es) => { this.onscreen = es[0].isIntersecting; }).observe(el);   // no rendering while off screen
    this.resize();
    this.clock = new THREE.Clock();
    this.renderer.setAnimationLoop(() => this.tick());
  }

  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight; if (!w || !h) return;
    this.renderer.setSize(w, h, false); this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
    if (this.tracks) this.renderer.getDrawingBufferSize(this.tracks.material.uniforms.uRes.value);
    this.scale = h * this.renderer.getPixelRatio() / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2));
  }

  async fetchProgress(url, signal) {
    const r = await fetch(url, { signal, cache: 'no-cache' }); const n = +r.headers.get('content-length') || 0;
    if (!r.body || !n) return r.arrayBuffer();
    // content-length is the compressed size when the server gzips (GitHub Pages), so collect chunks instead of preallocating
    const rd = r.body.getReader(), parts = []; let got = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; this.ui.progress?.(Math.min(got / n, 1)); }
    const out = new Uint8Array(got); let o = 0; for (const c of parts) { out.set(c, o); o += c.length; }
    return out.buffer;
  }

  async load(base, view = {}) {
    this.abort?.abort(); const ac = new AbortController(); this.abort = ac; const id = (this.loadId = (this.loadId || 0) + 1);
    this.ui.status(true); this.ui.progress?.(0); const spr = new Image(); spr.src = `${base}/frames.jpg`;   // input frames start loading with the data
    let meta, buf;
    try {
      [meta, buf] = await Promise.all([fetch(`${base}/meta.json`, { signal: ac.signal, cache: 'no-cache' }).then(r => r.json()), this.fetchProgress(`${base}/data.bin`, ac.signal, true)]);
    } catch (e) { if (e.name === 'AbortError') return; throw e; }
    if (id !== this.loadId) return;   // a newer scene was requested meanwhile
    this.clear(); this.meta = meta; this.base = base;
    const o = meta.offsets, lo = new THREE.Vector3(...meta.bbox[0]), hi = new THREE.Vector3(...meta.bbox[1]);
    // point size = the exported point spacing (static scene voxel-thinned to ~1/300 of the scene extent), as in the videos
    this.spacing = 2.2 * (meta.spacing || 0.004);   // ~2.5x the median nearest-neighbour spacing: closes gaps, no blobs
    const mkMat = (alpha) => new THREE.ShaderMaterial({ vertexShader: PT_VS, fragmentShader: PT_FS, transparent: alpha < 1, alphaToCoverage: true,
      depthWrite: alpha >= 1, uniforms: { uLo: { value: lo }, uHi: { value: hi }, uSize: { value: this.spacing }, uScale: { value: 1 }, uAlpha: { value: alpha }, uCam: { value: new THREE.Vector3() }, uPx: { value: 0 }, uSoft: { value: 1 }, uTint: { value: 0 } } });
    const pts = (pk, ck, n, alpha) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Int16Array(buf, o[pk][0], n * 3), 3, true));
      g.setAttribute('col', new THREE.BufferAttribute(new Uint8Array(buf, o[ck][0], n * 3), 3, true));
      g.boundingSphere = new THREE.Sphere(lo.clone().add(hi).multiplyScalar(0.5), lo.distanceTo(hi));
      return new THREE.Points(g, mkMat(alpha));
    };
    const nd = meta.dyn_off[meta.dyn_off.length - 1];
    this.static = pts('static_pos', 'static_col', meta.n_static, 1.0);
    this.dyn = pts('dyn_pos', 'dyn_col', nd, 1.0);
    this.dyn.material.uniforms.uSize.value = 2.2 * (meta.spacing_dyn || meta.spacing || 0.004);   // movers are thinned harder: own spacing
    if (meta.perframe) { this.dyn.material.uniforms.uPx.value = meta.px_world; this.static.material.uniforms.uPx.value = meta.px_world_st || meta.px_world; this.static.material.uniforms.uSoft.value = this.dyn.material.uniforms.uSoft.value = 0; }   // accumulated background: sparser voxels, matching discs
    this.group.add(this.static, this.dyn);
    if (meta.crowd_off && meta.offsets.crowd_pos) {   // people and other moving background: one dense snapshot every crowd_every frames
      const nc = meta.crowd_off[meta.crowd_off.length - 1];
      this.crowd = pts('crowd_pos', 'crowd_col', nc, 1.0); this.crowd.material.uniforms.uSize.value = this.spacing; this.group.add(this.crowd);
      if (meta.perframe) this.crowd.material.uniforms.uPx.value = meta.px_world_mv || meta.px_world;
    }

    this.buf = buf; this.meta = meta; this.useTracks('main');
    const T = meta.T, TC = meta.T_ctx ?? T;   // frames; forecast frames start at TC

    // cameras: every frustum faint (the trajectory), the current one bright
    const ext = lo.distanceTo(hi), fs = 0.012 * ext, ar = meta.hw[1] / meta.hw[0];
    const fy = Math.tan(THREE.MathUtils.degToRad(meta.fovy) / 2), fx = fy * ar;
    const frustum = () => {
      const c = [[-fx, fy], [fx, fy], [fx, -fy], [-fx, -fy]].map(([x, y]) => new THREE.Vector3(x * fs, y * fs, -fs));
      const v = [];
      for (let i = 0; i < 4; i++) { v.push(0, 0, 0, c[i].x, c[i].y, c[i].z); const n = c[(i + 1) % 4]; v.push(c[i].x, c[i].y, c[i].z, n.x, n.y, n.z); }
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3)); return g;
    };
    const fg = frustum(); this.camGroup = new THREE.Group(); this.camMeshes = [];
    meta.cams.forEach((m, i) => {
      const l = new THREE.LineSegments(fg, new THREE.LineBasicMaterial({ color: i >= TC ? 0xee8a3c : 0x6aa6ff, transparent: true, opacity: 0.22 }));
      l.matrixAutoUpdate = false; l.matrix.fromArray(m.flat()).transpose(); this.camGroup.add(l); this.camMeshes.push(l);
    });
    const cp = (ms) => new THREE.BufferGeometry().setFromPoints(ms.map(m => new THREE.Vector3(m[0][3], m[1][3], m[2][3])));
    // camera path up to the current time (blue, orange past the last observed frame), drawn progressively in tick()
    this.camPath = new THREE.Line(cp(meta.cams.slice(0, TC)), new THREE.LineBasicMaterial({ color: 0x6aa6ff, transparent: true, opacity: 0.55 }));
    this.camPathF = TC < T ? new THREE.Line(cp(meta.cams.slice(TC - 1)), new THREE.LineBasicMaterial({ color: 0xee8a3c, transparent: true, opacity: 0.8 })) : null;
    this.camGroup.add(this.camPath); if (this.camPathF) this.camGroup.add(this.camPathF);
    this.group.add(this.camGroup);

    // initial view: same rule as the rendered 4D videos (render_4d_video.py): orbit about the movers' median position, starting
    // from the middle input camera, rotated az about that camera's up axis and el upwards, at zoom x its distance; 38 deg vfov
    const mid = view.from === 'last' && meta.T_ctx ? meta.T_ctx - 1 : Math.floor((meta.T_ctx ?? T) / 2), ctr = new THREE.Vector3(), deq = (q, i) => lo.getComponent(i) + ((q / 32767) * 0.5 + 0.5) * hi.clone().sub(lo).getComponent(i);
    const med = (key, n, i0 = 0) => {   // per-axis median of a quantised layer (subsampled), points i0 .. i0 + n
      if (!n) return null; const q = new Int16Array(buf, o[key][0] + 6 * i0, n * 3), st = Math.max(1, Math.floor(n / 20000)), ax = [[], [], []];
      for (let i = 0; i < n; i += st) for (let j = 0; j < 3; j++) ax[j].push(q[3 * i + j]);
      ax.forEach(a_ => a_.sort((x, y) => x - y)); const pc = (p) => new THREE.Vector3(...ax.map((a_, j) => deq(a_[Math.floor(p * (a_.length - 1))], j)));
      const m = pc(0.5); m.lo = pc(0.05); m.hi = pc(0.95); return m;
    };
    const nCrowd = meta.crowd_off ? meta.crowd_off[meta.crowd_off.length - 1] : 0;
    const lc = view.centre === 'last' && meta.T_ctx ? meta.T_ctx - 1 : -1;   // view.centre 'last': look at the movers at the last observed frame
    const mc = (lc >= 0 && med('crowd_pos', meta.crowd_off[lc + 1] - meta.crowd_off[lc], meta.crowd_off[lc])) || med('crowd_pos', nCrowd) || med('dyn_pos', nd) || med('static_pos', meta.n_static) || new THREE.Vector3(0, 0, -1); ctr.copy(mc); ctr.lo = mc.lo; ctr.hi = mc.hi;
    const cm = new THREE.Matrix4().fromArray(meta.cams[mid].flat()).transpose(), cpos = new THREE.Vector3().setFromMatrixPosition(cm);
    const up = new THREE.Vector3().setFromMatrixColumn(cm, 1).normalize();
    // at least far enough back that the movers' whole path over the clip (5-95th percentile box) fits in view
    // ... and the cameras of the observed clip (the trajectory is part of what Aion reconstructs); view.pad scales the margin
    if (ctr.lo && view.cams !== false) meta.cams.slice(0, meta.T_ctx ?? T).forEach(m => { const p = new THREE.Vector3(m[0][3], m[1][3], m[2][3]); ctr.lo = ctr.lo.clone().min(p); ctr.hi = ctr.hi.clone().max(p); });
    if (ctr.lo && view.bg) { const sb = med('static_pos', meta.n_static); if (sb && sb.lo) { const k = view.bg; ctr.lo = ctr.lo.clone().min(ctr.lo.clone().lerp(sb.lo, k)); ctr.hi = ctr.hi.clone().max(ctr.hi.clone().lerp(sb.hi, k)); } }   // view.bg (0..1): also fit (that fraction of the way to) the background's 5-95% box
    const fitR = ctr.lo && view.fit !== false ? 0.5 * ctr.hi.clone().sub(ctr.lo).length() : 0, fitD = (view.pad ?? 1.15) * fitR / Math.tan(THREE.MathUtils.degToRad(19));
    if (ctr.lo && view.cams !== false && view.fit !== false) { const bc = ctr.lo.clone().add(ctr.hi).multiplyScalar(0.5); ctr.lerp(bc, view.centreMix ?? 0.5); }   // look between the movers and the box centre: movers stay central, cameras in frame
    const dir = cpos.clone().sub(ctr); const dist = Math.max(Math.max(dir.length(), 0.3) * (view.zoom ?? 1.5), fitD);
    dir.normalize().applyAxisAngle(up, THREE.MathUtils.degToRad(view.az ?? 0));
    const right = new THREE.Vector3().crossVectors(up, dir).normalize();
    dir.applyAxisAngle(right, -THREE.MathUtils.degToRad(view.el ?? 15));
    this.camera.position.copy(ctr).addScaledVector(dir, dist);   // camera.up stays world +y (OrbitControls fixes it at construction)
    this.camera.near = 0.01 * dist; this.camera.far = 100 * ext; this.camera.updateProjectionMatrix();
    this.controls.target.copy(ctr); this.controls.update();
    this.home = { pos: this.camera.position.clone(), tgt: ctr.clone() };

    this.sprite = spr; spr.addEventListener('load', () => this.ui.spriteLoaded?.(), { once: true });
    this.t = 0; this.applyLayers(); this.ui.status(false); this.ui.loaded(meta);
  }

  // tracks: one segment per visible step, coloured per track (paper rule), shown as a fading trail up to the current time.
  // set 'main' = meta.n_trk tracks over all T frames; 'first' = meta.n_trk0 tracks anchored on the first frame, over the T_ctx context frames
  useTracks(set = 'main') {
    const meta = this.meta, o = meta.offsets, buf = this.buf; if (!meta) return;
    if (this.tracks) { this.group.remove(this.tracks); this.tracks.geometry.dispose(); this.tracks.material.dispose(); this.tracks = null; }
    if (this.heads) { this.group.remove(this.heads); this.heads.geometry.dispose(); this.heads.material.dispose(); this.heads = null; }
    this.trk = null; this.trkSet = set;
    const first = set === 'first' && meta.n_trk0 > 0 && o.trk0_pos, pk = first ? 'trk0_pos' : 'trk_pos', vk = first ? 'trk0_vis' : 'trk_vis';
    const n = first ? meta.n_trk0 : meta.n_trk, hue = first ? meta.hue0 : meta.hue, T = first ? (meta.T_ctx ?? meta.T) : meta.T;
    const QA = n, Q = Math.min(QA, this.opts.trkShow || meta.trk_show || QA);   // all kept tracks are exported spread-first: draw a prefix
    const TC = meta.T_ctx ?? meta.T, byTime = this.opts.trk === 'time';   // forecast frames start at TC
    if (Q > 0) {
      const tp = new Float32Array(buf, o[pk][0], Q * T * 3), tv = new Uint8Array(buf, o[vk][0], Q * T);
      const P = [], Cc = [], S = [];
      const span = new Int32Array(Q * 2);   // first / last visible frame per track: occlusion is bridged only in between
      for (let q = 0; q < Q; q++) { let a = -1, b = -1; for (let t = 0; t < T; t++) if (tv[q * T + t]) { if (a < 0) a = t; b = t; } span[2 * q] = a; span[2 * q + 1] = b; }
      // a hidden stretch is bridged only if it is short (<= GAP frames) and none of its steps jumps (> 4x the track's median visible step):
      // brief occlusions (a pole) stay continuous, long self-occlusions (a twirl, Aion's guesses drift) are left out
      const GAP = this.opts.occGap ?? 8, stepLen = (q, t) => { const a = (q * T + t) * 3, b = a + 3; return Math.hypot(tp[b] - tp[a], tp[b + 1] - tp[a + 1], tp[b + 2] - tp[a + 2]); };
      const bridge = new Uint8Array(Q * T);
      for (let q = 0; q < Q; q++) {
        const st = []; for (let t = 0; t + 1 < T; t++) if (tv[q * T + t] && tv[q * T + t + 1]) st.push(stepLen(q, t)); st.sort((x, y) => x - y); const lim = 4 * (st.length ? st[st.length >> 1] : 1e9) + 1e-6;
        for (let t = span[2 * q]; t >= 0 && t < span[2 * q + 1]; ) { if (tv[q * T + t + 1]) { t++; continue; }
          let e = t + 1; while (e < span[2 * q + 1] && !tv[q * T + e]) e++; let ok = e - t - 1 <= GAP; for (let k = t; ok && k < e; k++) if (stepLen(q, k) > lim) ok = false;
          if (ok) for (let k = t; k < e; k++) bridge[q * T + k] = 1; t = e; }
      }
      for (let q = 0; q < Q; q++) {
        const ch = byTime ? BLUE : hsv(hue[q]);
        for (let t = 0; t + 1 < T; t++) {
          const c = t + 1 >= TC ? ORANGE : ch;
          const both = tv[q * T + t] && tv[q * T + t + 1];
          if (!both && !(this.opts.occ && bridge[q * T + t])) continue;   // opts.occ: bridge hidden stretches between the first and last visible frame
          const a = (q * T + t) * 3, b = a + 3;
          P.push(tp[a], tp[a + 1], tp[a + 2], tp[b], tp[b + 1], tp[b + 2]);
          Cc.push(c.r, c.g, c.b, c.r, c.g, c.b); S.push(t + 1, t + 1);
        }
      }
      const g = new THREE.InstancedBufferGeometry(), nS = S.length / 2, A = new Float32Array(nS * 3), B = new Float32Array(nS * 3), CI = new Float32Array(nS * 3), TI = new Float32Array(nS);
      for (let i = 0; i < nS; i++) { for (let j = 0; j < 3; j++) { A[i * 3 + j] = P[i * 6 + j]; B[i * 3 + j] = P[i * 6 + 3 + j]; CI[i * 3 + j] = Cc[i * 6 + j]; } TI[i] = S[i * 2]; }
      g.setAttribute('position', new THREE.Float32BufferAttribute([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, -1, 0, 1, 1, 0, 0, 1, 0], 3));
      g.setAttribute('iA', new THREE.InstancedBufferAttribute(A, 3)); g.setAttribute('iB', new THREE.InstancedBufferAttribute(B, 3));
      g.setAttribute('iCol', new THREE.InstancedBufferAttribute(CI, 3)); g.setAttribute('iT', new THREE.InstancedBufferAttribute(TI, 1)); g.instanceCount = nS;
      const pr = this.renderer.getPixelRatio(), sz = new THREE.Vector2(); this.renderer.getDrawingBufferSize(sz);
      this.tracks = new THREE.Mesh(g, new THREE.ShaderMaterial({ vertexShader: TRK_VS, fragmentShader: TRK_FS, transparent: true, depthWrite: false, depthTest: true,
        uniforms: { uTime: { value: 0 }, uTrail: { value: this.opts.trail ?? Math.min(10, T) }, uFade: { value: 0.85 }, uDim: { value: 1 }, uWidth: { value: 0.9 * pr }, uRes: { value: sz } } }));
      this.tracks.frustumCulled = false;
      const hg = new THREE.BufferGeometry(); const HC = new Float32Array(Q * 3);
      for (let q = 0; q < Q; q++) { const c = byTime ? BLUE : hsv(hue[q]); HC[q * 3] = c.r; HC[q * 3 + 1] = c.g; HC[q * 3 + 2] = c.b; }
      hg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(Q * 3), 3)); hg.setAttribute('color', new THREE.BufferAttribute(HC, 3)); hg.setAttribute('vis', new THREE.BufferAttribute(new Float32Array(Q), 1));
      this.heads = new THREE.Points(hg, new THREE.ShaderMaterial({ vertexShader: HEAD_VS, fragmentShader: HEAD_FS, transparent: true, depthWrite: false, depthTest: true,
        uniforms: { uPt: { value: 3.0 * pr }, uDim: { value: 1 }, uFut: { value: 0 } } }));
      this.heads.frustumCulled = false; this.heads.renderOrder = 3; this.group.add(this.heads);
      this.trk = { pos: tp, vis: tv, Q, T, span };
      this.tracks.renderOrder = 2; this.group.add(this.tracks);
    }

    if (this.camGroup) this.applyLayers();   // not during load(): the cameras are built after the tracks
  }

  clear() {
    this.group.traverse(o => { o.geometry?.dispose(); o.material?.dispose?.(); });
    this.scene.remove(this.group); this.group = new THREE.Group(); this.scene.add(this.group);
    this.static = this.dyn = this.crowd = this.tracks = this.heads = this.camGroup = null; this.trk = null; this.sel = null; this.selObj = null;
  }

  // camera pose of input frame f, looking at the scene centre's depth: the 3D view then matches that frame's framing (same vertical FOV)
  camPose(f) {
    const M = new THREE.Matrix4().fromArray(this.meta.cams[f].flat()).transpose(), pos = new THREE.Vector3().setFromMatrixPosition(M);
    const fwd = new THREE.Vector3(0, 0, -1).transformDirection(M), d = pos.distanceTo(this.home.tgt);
    return { pos, tgt: pos.clone().addScaledVector(fwd, d) };
  }
  fly(from, to, dur = 1.6, delay = 0, fov0 = null) {   // eased camera move (position, orbit target, optionally field of view) after an optional hold
    const f1 = this.camera.fov; this.anim = { from, to, t0: performance.now() + delay * 1000, dur: dur * 1000, fov0: fov0 ?? f1, fov1: f1 };
    this.camera.position.copy(from.pos); this.controls.target.copy(from.tgt); if (fov0) { this.camera.fov = fov0; this.camera.updateProjectionMatrix(); } this.controls.update();
  }
  resetView() { if (!this.home) return; this.camera.position.copy(this.home.pos); this.controls.target.copy(this.home.tgt); this.controls.update(); }
  applyLayers() {
    if (!this.meta) return;
    this.static.visible = this.layers.scene; this.dyn.visible = this.layers.movers; if (this.crowd) this.crowd.visible = this.layers.movers;
    if (this.tracks) this.tracks.visible = this.layers.tracks; if (this.heads) this.heads.visible = this.layers.tracks && !!this.opts.heads; this.camGroup.visible = this.layers.cams;   // no head dots unless opts.heads
  }
  setFrame(t) { this.t = Math.max(0, Math.min(this.meta.T - 1, t)); }

  // 2D position of track q at frame f in the input image (normalized 0..1), from the frame's camera and field of view
  trackUV(q, f) {
    const T = this.trk.T, k = (q * T + f) * 3, p = new THREE.Vector3(this.trk.pos[k], this.trk.pos[k + 1], this.trk.pos[k + 2]);
    const M = new THREE.Matrix4().fromArray(this.meta.cams[f].flat()).transpose().invert(); p.applyMatrix4(M);
    if (p.z >= -1e-4) return null;
    const ty = Math.tan(THREE.MathUtils.degToRad(this.meta.fovy) / 2), tx = ty * this.meta.hw[1] / this.meta.hw[0];
    return [0.5 + p.x / (-p.z) / (2 * tx), 0.5 - p.y / (-p.z) / (2 * ty)];
  }
  // click on the input frame at (u, v): follow the nearest Aion track visible at the current frame
  pick(u, v) {
    if (!this.trk) return false;
    const f = Math.min(this.meta.T - 1, Math.floor(this.t)); let best = -1, bd = 0.06 * 0.06;
    for (let q = 0; q < this.trk.Q; q++) {
      if (!this.trk.vis[q * this.trk.T + f]) continue; const uv = this.trackUV(q, f); if (!uv) continue;
      const d = (uv[0] - u) ** 2 + (uv[1] - v) ** 2; if (d < bd) { bd = d; best = q; }
    }
    this.select(best); return best >= 0;
  }
  select(q) {
    if (this.selObj) { this.group.remove(this.selObj.line, this.selObj.marker); this.selObj.line.geometry.dispose(); this.selObj = null; }
    this.sel = q >= 0 ? q : null; if (this.tracks) this.tracks.material.uniforms.uDim.value = this.sel === null ? 1 : 0.18; if (this.heads) this.heads.material.uniforms.uDim.value = this.sel === null ? 1 : 0.18;
    if (this.sel === null) return;
    const T = this.trk.T, pts = [];
    for (let t = 0; t < T; t++) if (this.trk.vis[q * T + t]) { const k = (q * T + t) * 3; pts.push(new THREE.Vector3(this.trk.pos[k], this.trk.pos[k + 1], this.trk.pos[k + 2])); }
    const c = new THREE.Color().setHSL(this.meta.hue[q], 1, 0.55);
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: c, depthTest: false, transparent: true }));
    const r = 0.012 * this.meta.bbox[0].reduce((a, x, i) => a + (this.meta.bbox[1][i] - x) ** 2, 0) ** 0.5;
    const marker = new THREE.Mesh(new THREE.SphereGeometry(r * 0.3, 16, 12), new THREE.MeshBasicMaterial({ color: 0x111111, depthTest: false }));
    line.renderOrder = marker.renderOrder = 5; this.group.add(line, marker); this.selObj = { line, marker };
  }

  tick() {
    const dt = this.clock.getDelta();
    if (!this.onscreen) return;
    if (this.meta) {
      const T = this.meta.T;
      if (this.playing && this.hold > 0) this.hold -= dt;   // opts.cutHold: seconds held on the last observed frame before the forecast
      else if (this.playing) { const p0 = this.t, c = (this.meta.T_ctx ?? 0) - 1; this.t += dt * this.meta.fps * this.speed;
        if (this.opts.cutHold && c > 0 && p0 < c && this.t >= c) { this.t = c; this.hold = this.opts.cutHold; }
        if (this.t > T - 1 + (this.opts.endHold != null ? this.opts.endHold * this.meta.fps : 0.6)) this.t = 0; }   // opts.endHold: seconds held on the last frame
      const fut = this.meta.T_ctx != null && this.t > this.meta.T_ctx - 1 + 1e-3;
      if (this.crowd) { const u = this.crowd.material.uniforms; const fr = this.opts.fut === 'freeze'; u.uTint.value = fut && !fr ? 0.7 : 0; if (this.meta.perframe) u.uPx.value = (this.meta.px_world_mv || this.meta.px_world) * (this.opts.mvScale || 1) * (fut && !fr ? 1.6 : 1); }   // opts.mvScale: larger mover discs (small objects read as solid) if (this.heads) this.heads.material.uniforms.uFut.value = fut ? 1 : 0;   // forecast movers: tinted, larger discs (sparser); 'freeze': as last seen
      const f = Math.min(T - 1, Math.floor(this.t));
      const ts = this.meta.tsub || 1, fd = Math.min(this.meta.dyn_off.length - 2, Math.round(Math.min(this.t, T - 1) * ts));   // dense movers at in-between times
      const a = this.meta.dyn_off[fd], b = this.meta.dyn_off[fd + 1];
      this.dyn.geometry.setDrawRange(a, b - a);
      if (this.crowd) { const co = this.meta.crowd_off, fz = this.opts.fut === 'freeze' && this.meta.T_ctx != null ? Math.min(f, this.meta.T_ctx - 1) : f, k = Math.min(co.length - 2, Math.floor(fz / (this.meta.crowd_every || 8))); this.crowd.geometry.setDrawRange(co[k], co[k + 1] - co[k]); }   // opts.fut 'freeze': past the last frame the movers stay as last seen; only the tracks go on
      if (this.tracks && this.trk) { const tt = Math.min(this.t, T - 1), tu = this.tracks.material.uniforms;   // trkWin [a, b]: draw each track between times a and b (method block: t_src..t_tgt)
        if (this.trkWin) { tu.uTime.value = Math.max(this.trkWin[0], this.trkWin[1]); tu.uTrail.value = Math.abs(this.trkWin[1] - this.trkWin[0]) + 1e-3; } else { tu.uTime.value = tt; tu.uTrail.value = this.opts.trail ?? Math.min(10, T); }
        const TK = this.trk.T, tk = Math.min(tt, TK - 1);   // track set length (the 'first' set covers the context only)
        const hp = this.heads.geometry.attributes.position, hv = this.heads.geometry.attributes.vis, Q = this.trk.Q, t0 = Math.floor(tk), t1 = Math.min(TK - 1, t0 + 1), fr = tk - t0, tp = this.trk.pos, tv = this.trk.vis;
        for (let q = 0; q < Q; q++) { const a = (q * TK + t0) * 3, b = (q * TK + t1) * 3, v1 = this.opts.occ || tv[q * TK + t1] ? fr : 0;
          const sp = this.trk.span; hv.array[q] = (this.opts.occ ? (t0 >= sp[2 * q] && t0 <= sp[2 * q + 1]) : tv[q * TK + t0]) ? 1 : 0; for (let j = 0; j < 3; j++) hp.array[q * 3 + j] = tp[a + j] * (1 - v1) + tp[b + j] * v1; }
        hp.needsUpdate = hv.needsUpdate = true; }
      if (this.meta.perframe) { const c = this.meta.cams[f]; this.dyn.material.uniforms.uCam.value.set(c[0][3], c[1][3], c[2][3]); this.static.material.uniforms.uCam.value.set(c[0][3], c[1][3], c[2][3]); if (this.crowd) this.crowd.material.uniforms.uCam.value.set(c[0][3], c[1][3], c[2][3]); }
      const TC_ = this.meta.T_ctx ?? T, every = Math.max(1, Math.round(T / 12));   // past cameras only: a faint frustum every ~1/12 of the clip, the current one solid
      this.camMeshes.forEach((m, i) => { const cur = i === f; m.visible = cur || (i < f && i % every === 0); m.material.opacity = cur ? 1.0 : 0.25;
        m.material.color.setHex(cur ? (i >= TC_ ? 0xc8641e : 0x222222) : (i >= TC_ ? 0xee8a3c : 0x6aa6ff)); });
      this.camPath.geometry.setDrawRange(0, Math.min(f, TC_ - 1) + 1); if (this.camPathF) { this.camPathF.visible = f >= TC_; this.camPathF.geometry.setDrawRange(0, Math.max(0, f - TC_ + 2)); }
      // point size follows the CURRENT field of view (a resize during a field-of-view animation, e.g. the playground hand-off, would
      // otherwise freeze a wide-angle scale and leave every point too small afterwards)
      this.scale = this.el.clientHeight * this.renderer.getPixelRatio() / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2));
      for (const p of [this.static, this.dyn, this.crowd].filter(Boolean)) { p.material.uniforms.uScale.value = this.scale * this.size; }
      if (this.selObj) { const q = this.sel, k = (q * T + Math.min(T - 1, Math.round(this.t))) * 3, p = this.trk.pos;
        this.selObj.marker.position.set(p[k], p[k + 1], p[k + 2]); this.selObj.marker.visible = !!this.trk.vis[q * T + Math.min(T - 1, Math.round(this.t))]; }
      this.ui.frame(f, this.sprite);
    }
    if (this.anim) { const a = this.anim, k = Math.max(0, Math.min(1, (performance.now() - a.t0) / a.dur)), e = k * k * k * (k * (6 * k - 15) + 10);   // smootherstep: soft start and landing
      this.camera.position.lerpVectors(a.from.pos, a.to.pos, e); this.controls.target.lerpVectors(a.from.tgt, a.to.tgt, e);
      if (a.fov0 !== a.fov1) { this.camera.fov = a.fov0 + (a.fov1 - a.fov0) * e; this.camera.updateProjectionMatrix(); } if (k >= 1) this.anim = null; }
    this.controls.update(); this.renderer.render(this.scene, this.camera);
  }
}
