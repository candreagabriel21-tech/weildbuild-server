// WeLua 2 - turns validated ops into Three.js objects and safe DOM HUD.
// THREE is passed in, so the same file runs in the app and in the playground.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Op, LIMITS } from './protocol';

export function createRenderer(T: any, root: HTMLElement, assets: Record<string, string>, onClick: (id: string) => void, overlay?: any) {
  // overlay = a group inside someone else's scene: no own canvas, camera or lights.
  const gl = overlay ? null : new T.WebGLRenderer({ antialias: true });
  // Keep the same look on old and new Three.js versions.
  const modern = !overlay && !!T.ColorManagement;
  if (modern && gl) gl.outputColorSpace = T.LinearSRGBColorSpace;
  const light = modern || overlay ? Math.PI : 1;
  const col = (c: string) => { const x = new T.Color(); if (modern) x.setStyle(c.slice(0, c.length > 7 ? 7 : c.length), T.LinearSRGBColorSpace); else x.setStyle(c.slice(0, 7)); return x; };
  if (gl) {
    gl.shadowMap.enabled = true;
    gl.shadowMap.type = T.PCFSoftShadowMap;
    gl.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    gl.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';
  }
  const hud = document.createElement('div');
  hud.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;font-family:Fredoka,system-ui,sans-serif';
  if (gl) root.append(gl.domElement, hud); else root.append(hud);

  const scene = overlay ?? new T.Scene();
  const camera = new T.PerspectiveCamera(50, 1, 0.1, 400);
  const hemi = new T.HemisphereLight(0xffffff, 0x55667a, 0.85 * light);
  const sun = new T.DirectionalLight(0xffffff, 0.45 * light);
  sun.position.set(5, 10, 7);
  if (!overlay) scene.add(hemi, sun);

  const nodes = new Map<string, any>(), geos = new Map<string, any>(), mats = new Map<string, any>(), texs = new Map<string, any>(), ui = new Map<string, any>();
  const loader = new T.TextureLoader();
  const owns = (k: string) => Object.prototype.hasOwnProperty.call(assets, k);
  let shift = [0, 0];

  function geometry(type: string, a: number[], jitter: number, uv: number) {
    let g: any;
    const pairs = (from: number) => { const p: any[] = []; for (let i = from; i < a.length; i += 2) p.push(new T.Vector2(a[i], a[i + 1])); return p; };
    if (type === 'box') g = new T.BoxGeometry(...a);
    else if (type === 'cyl') g = new T.CylinderGeometry(...a);
    else if (type === 'sphere') g = new T.SphereGeometry(...a);
    else if (type === 'torus') g = new T.TorusGeometry(...a);
    else if (type === 'dodeca') g = new T.DodecahedronGeometry(a[0]);
    else if (type === 'icosa') g = new T.IcosahedronGeometry(a[0]);
    else if (type === 'plane') g = new T.PlaneGeometry(...a);
    else if (type === 'lathe') g = new T.LatheGeometry(pairs(1), a[0]);
    else if (type === 'extrude') g = new T.ExtrudeGeometry(new T.Shape(pairs(2)), { depth: a[0], bevelEnabled: a[1] > 0, bevelSize: a[1], bevelThickness: a[1], bevelSegments: 1 });
    else { g = new T.BufferGeometry(); g.setAttribute('position', new T.Float32BufferAttribute(a, 3)); g.computeVertexNormals(); }
    if (jitter) {
      if (g.index) g = g.toNonIndexed();
      const p = g.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const x = p.getX(i), y = p.getY(i), z = p.getZ(i), k = 1 + jitter * Math.sin(x * 12.9 + y * 4.1 + z * 7.7);
        p.setXYZ(i, x * k, y, z * k);
      }
      g.computeVertexNormals();
    }
    if (uv && g.attributes.uv) { const u = g.attributes.uv; for (let i = 0; i < u.count; i++) u.setXY(i, u.getX(i) * uv, u.getY(i) * uv); }
    return g;
  }

  function texture(size: number, repeat: number, cmds: any[]) {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const x = c.getContext('2d')!;
    for (const [n, ...v] of cmds) {
      if (n === 'fill') { x.fillStyle = v[0]; x.fillRect(0, 0, size, size); }
      else if (n === 'rect') { x.fillStyle = v[4]; x.fillRect(v[0], v[1], v[2], v[3]); }
      else if (n === 'circle') { x.fillStyle = v[3]; x.beginPath(); x.arc(v[0], v[1], Math.abs(v[2]), 0, 7); x.fill(); }
      else {
        const g = n === 'vgrad' ? x.createLinearGradient(0, 0, 0, size) : x.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
        const clamp = (s: number) => Math.min(1, Math.max(0, s));
        if (n === 'vgrad') { g.addColorStop(clamp(v[1]), v[0]); g.addColorStop(clamp(v[3]), v[2]); }
        else { g.addColorStop(0, v[0]); g.addColorStop(0.5, v[1]); g.addColorStop(1, v[2]); }
        x.fillStyle = g; x.fillRect(0, 0, size, size);
      }
    }
    const t = new T.CanvasTexture(c);
    if (repeat > 1) { t.wrapS = t.wrapT = T.RepeatWrapping; t.repeat.set(repeat, repeat); }
    return t;
  }

  function material(p: any) {
    const o: any = { color: col(p.color ?? '#ffffff'), roughness: p.rough ?? 0.65, metalness: p.metal ?? 0, flatShading: !!p.flat };
    if (p.emissive) o.emissive = col(p.emissive);
    if (p.opacity !== undefined) { o.transparent = true; o.opacity = p.opacity; }
    if (p.fog === false) o.fog = false;
    if (p.tex && texs.has(p.tex)) o.map = texs.get(p.tex);
    if (p.asset && owns(p.asset)) { o.map = loader.load(assets[p.asset]); o.map.magFilter = T.NearestFilter; o.transparent = true; }
    return new T.MeshStandardMaterial(o);
  }

  function place(el: HTMLElement, p: any) {
    const s = el.style;
    s.position = 'absolute';
    s.left = `${(p.x ?? 0.5) * 100}%`;
    s.top = `${(p.y ?? 0.5) * 100}%`;
    s.transform = p.anchor === 'left' ? 'translate(0,-50%)' : 'translate(-50%,-50%)';
    if (p.w) s.width = `min(${p.w}px, 90%)`;
    if (p.size) s.fontSize = `min(${p.size}px, ${p.size / 6}vw + ${p.size / 3}px)`;
    if (p.color) s.color = p.color;
    if (p.bg) s.background = p.bg;
    s.display = p.visible === false ? 'none' : '';
    // textContent only: script text can never become HTML.
    if (p.text !== undefined && el.tagName !== 'IMG' && !el.dataset.bar) el.textContent = p.text;
    if (el.dataset.bar) (el.firstChild as HTMLElement).style.width = `${Math.min(1, Math.max(0, p.value ?? 0)) * 100}%`;
  }

  function addHud(id: string, kind: string, p: any) {
    ui.get(id)?.el.remove();
    if (!ui.has(id) && ui.size >= LIMITS.hud) return;
    const el = document.createElement(kind === 'button' ? 'button' : kind === 'image' ? 'img' : 'div');
    el.style.fontWeight = '600';
    if (kind === 'button') {
      el.style.cssText += ';pointer-events:auto;font:600 16px Fredoka,system-ui;padding:11px 18px;border:0;border-bottom:4px solid #0004;border-radius:10px;cursor:pointer';
      el.addEventListener('click', () => onClick(id));
    }
    if (kind === 'bar') { el.dataset.bar = '1'; el.style.cssText += ';height:16px;border-radius:8px;overflow:hidden'; const i = document.createElement('i'); i.style.cssText = 'display:block;height:100%;background:#ffbf1f'; el.append(i); }
    if (kind === 'panel') el.style.cssText += ';height:110px;border-radius:14px;border-bottom:6px solid #c9d3e6';
    if (kind === 'image' && p.asset && owns(p.asset)) (el as HTMLImageElement).src = assets[p.asset];
    place(el, p);
    hud.append(el);
    ui.set(id, { el, props: { ...p } });
  }

  function apply(op: Op) {
    const [n, a, b, c, d, e] = op as any[];
    const node = nodes.get(a);
    if (overlay && (n === 'cam' || n === 'env')) return;
    switch (n) {
      // internal (never accepted from scripts): the game stopped
      case 'reset':
        nodes.forEach((o) => o.parent?.remove(o)); nodes.clear();
        geos.forEach((g) => g.dispose()); geos.clear();
        mats.forEach((m) => m.dispose()); mats.clear();
        texs.forEach((t) => t.dispose()); texs.clear();
        ui.forEach((h) => h.el.remove()); ui.clear();
        break;
      case 'geo': if (geos.size < LIMITS.geos && !geos.has(a)) geos.set(a, geometry(b, c, d, e)); break;
      case 'mat': if (mats.size < LIMITS.mats && !mats.has(a)) mats.set(a, material(b)); break;
      case 'tex': if (texs.size < LIMITS.texs && !texs.has(a)) texs.set(a, texture(b, c, d)); break;
      case 'node': {
        if (nodes.size >= LIMITS.nodes || nodes.has(a)) break;
        let o: any;
        if (b === 'group') o = new T.Group();
        else if (b === 'mesh') { if (!geos.has(d) || !mats.has(e)) break; o = new T.Mesh(geos.get(d), mats.get(e)); o.castShadow = o.receiveShadow = true; }
        else if (b === 'sprite') { o = new T.Sprite(new T.SpriteMaterial({ map: texs.get(e) ?? null, transparent: true, depthWrite: false })); o.visible = false; }
        else o = new T.PointLight(0xffb347, 0, 30, 1);
        if (overlay) o.raycast = () => {}; // decoration never blocks clicks
        (nodes.get(c) ?? scene).add(o);
        nodes.set(a, o);
        break;
      }
      case 'p': node?.position.set(b, c, d); break;
      case 'r': node?.rotation.set(b, c, d); break;
      case 's': node?.scale.set(b, c, d); break;
      case 'vis': if (node) node.visible = b; break;
      case 'parent': {
        const parent = nodes.get(b) ?? scene;
        // refuse cycles: a node may not become its own ancestor
        for (let q = parent; q; q = q.parent) if (q === node) return;
        if (node) parent.add(node);
        break;
      }
      case 'del': if (node) { node.removeFromParent ? node.removeFromParent() : node.parent?.remove(node); node.traverse((x: any) => nodes.forEach((v, k) => { if (v === x) nodes.delete(k); })); } break;
      case 'opacity': if (node?.isSprite) node.material.opacity = b; break;
      case 'tint': if (node?.isSprite) node.material.color.copy(col(b)); else if (node?.isLight) node.color.copy(col(b)); break;
      case 'blend': if (node?.isSprite) node.material.blending = b ? T.AdditiveBlending : T.NormalBlending; break;
      case 'light': if (node?.isLight) node.intensity = b * light; break;
      case 'cam': {
        const [px, py, pz, tx, ty, tz, fov, sx, sy] = op.slice(1) as number[];
        camera.position.set(px, py, pz); camera.lookAt(tx, ty, tz); camera.fov = fov; shift = [sx, sy];
        break;
      }
      case 'env': {
        const p = a;
        if (p.sky) scene.background = col(p.sky);
        if (p.sky && p.skyTop) scene.background = texture(512, 1, [['vgrad', p.skyTop, 0, p.sky, 0.55]]);
        if (p.fogColor) scene.fog = new T.Fog(col(p.fogColor), p.fogNear ?? 50, p.fogFar ?? 200);
        if (p.hemi !== undefined) hemi.intensity = p.hemi * light;
        if (p.sun !== undefined) sun.intensity = p.sun * light;
        if (p.sunX !== undefined) sun.position.set(p.sunX, p.sunY ?? 10, p.sunZ ?? 0);
        if (p.shadow) {
          sun.castShadow = true; sun.shadow.bias = -0.0006;
          const res = Math.min(p.shadowRes ?? 1024, 2048);
          sun.shadow.mapSize.set(res, res);
          Object.assign(sun.shadow.camera, { left: -p.shadow, right: p.shadow, top: p.shadow, bottom: -p.shadow, far: 150 });
          sun.shadow.camera.updateProjectionMatrix();
        }
        break;
      }
      case 'hud': addHud(a, b, c); break;
      case 'hudset': { const h = ui.get(a); if (h) { h.props[b] = c; place(h.el, h.props); } break; }
      case 'hudclear': ui.forEach((h) => h.el.remove()); ui.clear(); break;
    }
  }

  return {
    apply,
    draw() {
      if (!gl) return;
      const w = root.clientWidth || 1, h = root.clientHeight || 1;
      const size = gl.getSize(new T.Vector2());
      if (size.x !== w || size.y !== h) gl.setSize(w, h, false);
      camera.aspect = w / h;
      camera.setViewOffset(w, h, shift[0] * w, shift[1] * h, w, h);
      camera.updateProjectionMatrix();
      gl.render(scene, camera);
    },
    dispose() {
      geos.forEach((g) => g.dispose()); mats.forEach((m) => m.dispose()); texs.forEach((t) => t.dispose());
      nodes.forEach((o) => o.parent?.remove(o));
      gl?.dispose(); gl?.domElement.remove(); hud.remove();
    },
  };
}
