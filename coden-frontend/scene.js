/* Landing page visuals only: mountains, fog, snow and the runestone. No backend code. */
(function () {
  "use strict";
  const atmos = document.getElementById("atmosphere");
  const stage = document.getElementById("stage");
  const strip = document.getElementById("compassStrip");
  const ctx = atmos.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const ink = () => (document.documentElement.dataset.theme === "light" ? "0,0,0" : "255,255,255");
  const paper = () => (document.documentElement.dataset.theme === "light" ? "255,255,255" : "0,0,0");

  const marks = ["N", "·", "NE", "·", "E", "·", "SE", "·", "S", "·", "SW", "·", "W", "·", "NW", "·"];
  strip.innerHTML = [...marks, ...marks, ...marks].map((m) => `<span>${m}</span>`).join("");

  let W = 0, H = 0, mx = 0, my = 0, gust = 0;
  let flakes = [], ridges = [], fog;

  function ridge(base, amp, seed) {
    let s = seed;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    let pts = [base, base];
    for (let d = 0, a = amp; d < 8; d++, a *= 0.54) {
      const next = [];
      for (let i = 0; i < pts.length - 1; i++) next.push(pts[i], (pts[i] + pts[i + 1]) / 2 + (rnd() - 0.5) * a);
      next.push(pts[pts.length - 1]);
      pts = next;
    }
    return pts;
  }

  function makeFog() {
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const g = c.getContext("2d");
    const grad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
    grad.addColorStop(0, `rgba(${ink()},.11)`);
    grad.addColorStop(1, `rgba(${ink()},0)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 256, 256);
    return c;
  }

  function resize() {
    const r = atmos.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    W = r.width; H = r.height;
    atmos.width = W * dpr; atmos.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ridges = [ridge(0.56, 0.46, 11), ridge(0.7, 0.3, 29), ridge(0.86, 0.2, 47)];
    flakes = Array.from({ length: Math.round(W / 6) }, () => ({ x: Math.random() * W, y: Math.random() * H, z: Math.random() }));
    fog = makeFog();
    three && three.resize();
  }

  function drawAtmosphere(t) {
    const i = ink(), p = paper();
    ctx.clearRect(0, 0, W, H);
    const halo = ctx.createRadialGradient(W * 0.73, H * 0.38, 0, W * 0.73, H * 0.38, H * 0.75);
    halo.addColorStop(0, `rgba(${i},.13)`);
    halo.addColorStop(1, `rgba(${i},0)`);
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, W, H);

    ridges.forEach((pts, k) => {
      const shift = mx * (k + 1) * 9;
      ctx.beginPath();
      ctx.moveTo(-60, H);
      pts.forEach((y, n) => ctx.lineTo(-60 + (n / (pts.length - 1)) * (W + 120) + shift, y * H + my * (k + 1) * 4));
      ctx.lineTo(W + 60, H);
      ctx.fillStyle = `rgb(${p})`;
      ctx.fill();
      ctx.fillStyle = `rgba(${i},${[0.1, 0.06, 0.025][k]})`;
      ctx.fill();
      ctx.strokeStyle = `rgba(${i},${[0.34, 0.22, 0.14][k]})`;
      ctx.lineWidth = 1;
      ctx.stroke();
      for (let f = 0; f < 3; f++) {
        const x = (((t * (0.008 + k * 0.004) + f * 0.37 + k * 0.21) % 1.6) - 0.3) * W;
        ctx.drawImage(fog, x - W * 0.3, H * (0.52 + k * 0.15) - H * 0.14, W * 0.6, H * 0.28);
      }
    });

    for (const s of flakes) {
      if (!still) {
        s.y += 0.25 + s.z * 1.1;
        s.x += Math.sin(t + s.z * 9) * 0.3 + mx * s.z + gust * (0.4 + s.z);
        if (s.y > H) { s.y = -4; s.x = Math.random() * W; }
        s.x = (s.x + W) % W;
      }
      ctx.fillStyle = `rgba(${i},${0.14 + s.z * 0.5})`;
      ctx.beginPath();
      ctx.arc(s.x, s.y, 0.4 + s.z * 1.5, 0, 6.3);
      ctx.fill();
    }
    gust *= 0.96;
  }

  /* ---------- runestone ---------- */
  let spin = 0, velocity = 0, dragging = false, lastX = 0, pulse = 0;

  function glyphTexture(THREE) {
    const c = document.createElement("canvas");
    c.width = 1024; c.height = 1024;
    const g = c.getContext("2d");
    g.fillStyle = "#000"; g.fillRect(0, 0, 1024, 1024);
    g.fillStyle = "#fff"; g.strokeStyle = "#fff"; g.textAlign = "center"; g.textBaseline = "middle";
    const glyphs = ["{", "}", "λ", "<", ">", ";", "∑", "#", "&", "∞", "[", "]", "=", "≠", "Ω", "*"];
    g.font = "700 76px Cinzel, serif";
    // Six faces, one column of carved symbols on each.
    for (let col = 0; col < 6; col++) {
      for (let row = 0; row < 7; row++) g.fillText(glyphs[(col * 5 + row * 3) % glyphs.length], (col + 0.5) * (1024 / 6), 200 + row * 108);
    }
    g.lineWidth = 5;
    [100, 130, 920, 950].forEach((y) => { g.beginPath(); g.moveTo(0, y); g.lineTo(1024, y); g.stroke(); });
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return tex;
  }

  function buildStone() {
    const THREE = window.THREE;
    if (!THREE) return null;
    let renderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }); } catch { return null; }
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    stage.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 100);
    camera.position.set(0, 0, 13);

    const rock = new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.6, metalness: 0.35, emissive: 0xffffff });
    const iron = new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.35, metalness: 0.7 });
    const edge = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.55 });
    const group = new THREE.Group();
    scene.add(group);

    const addPart = (geo, mat, y, parent = group) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.y = y;
      m.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 20), edge));
      parent.add(m);
      return m;
    };
    const carved = rock.clone();
    carved.emissiveMap = glyphTexture(THREE);
    addPart(new THREE.CylinderGeometry(0.82, 1.08, 4.6, 6, 1, true), carved, 0);
    addPart(new THREE.ConeGeometry(0.82, 1.15, 6), rock, 2.875);
    addPart(new THREE.CylinderGeometry(1.08, 0.5, 0.7, 6), rock, -2.65);

    const rings = [[2.25, 0.035, 1.25, 0.25], [2.8, 0.018, 1.75, -0.45], [1.75, 0.012, 1.55, 0.7]].map(([r, tube, rx, ry]) => {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(r, tube, 6, 140), iron);
      ring.rotation.set(rx, ry, 0);
      for (let k = 0; k < 4; k++) {
        const bead = new THREE.Mesh(new THREE.OctahedronGeometry(tube * 3.4), iron);
        bead.position.set(Math.cos((k * Math.PI) / 2) * r, Math.sin((k * Math.PI) / 2) * r, 0);
        ring.add(bead);
      }
      scene.add(ring);
      return ring;
    });

    const shards = new THREE.Group();
    for (let k = 0; k < 22; k++) {
      const a = k * 2.4, r = 2.1 + (k % 5) * 0.38;
      const s = addPart(new THREE.TetrahedronGeometry(0.07 + (k % 4) * 0.055), rock, ((k * 37) % 60) / 10 - 3, shards);
      s.position.x = Math.cos(a) * r; s.position.z = Math.sin(a) * r;
    }
    scene.add(shards);

    const hemi = new THREE.HemisphereLight(0xffffff, 0x000000, 0.35);
    const key = new THREE.DirectionalLight(0xffffff, 1.2); key.position.set(-5, 4, 4);
    const rim = new THREE.DirectionalLight(0xffffff, 1.6); rim.position.set(5, 2, -4);
    scene.add(hemi, key, rim);

    let theme = "";
    function paint() {
      theme = document.documentElement.dataset.theme;
      const dark = theme !== "light";
      [rock, carved].forEach((m) => { m.color.set(dark ? 0x555555 : 0x8a8a8a); });
      rock.emissive.set(0x000000);
      carved.emissive.set(0xffffff);
      iron.color.set(dark ? 0xbbbbbb : 0x222222);
      edge.color.set(dark ? 0xffffff : 0x000000);
      hemi.intensity = dark ? 0.35 : 0.9;
    }

    return {
      resize() {
        const r = stage.getBoundingClientRect();
        if (!r.width) return;
        renderer.setSize(r.width, r.height, false);
        camera.aspect = r.width / r.height;
        camera.position.z = camera.aspect < 0.85 ? 13 / Math.max(camera.aspect, 0.55) : 13;
        camera.updateProjectionMatrix();
      },
      render(t) {
        if (theme !== document.documentElement.dataset.theme) paint();
        group.rotation.y = spin;
        group.rotation.x = my * 0.12;
        group.position.y = Math.sin(t * 0.8) * 0.14;
        carved.emissiveIntensity = 0.45 + Math.sin(t * 1.6) * 0.15 + pulse * 1.4;
        rings.forEach((ring, k) => {
          ring.rotation.z = t * (0.12 + k * 0.07) * (k % 2 ? -1 : 1);
          ring.position.y = group.position.y * 0.6;
          ring.scale.setScalar(1 + pulse * 0.08 * (k + 1));
        });
        shards.rotation.y = -t * 0.06 + spin * 0.35;
        camera.position.x = mx * 0.7;
        camera.lookAt(0, 0, 0);
        renderer.render(scene, camera);
      },
    };
  }

  let three = null;
  const splineUrl = window.CODEN_CONFIG.SPLINE_SCENE_URL;
  function start() {
    if (splineUrl) {
      const s = document.createElement("script");
      s.type = "module";
      s.src = "https://unpkg.com/@splinetool/viewer@1.9.48/build/spline-viewer.js";
      document.head.appendChild(s);
      const viewer = document.createElement("spline-viewer");
      viewer.setAttribute("url", splineUrl);
      stage.appendChild(viewer);
    } else {
      three = buildStone();
      if (!three) stage.classList.add("no-3d");
    }
    resize();
    requestAnimationFrame(frame);
  }

  let drawnTheme = "", drawnSize = "";
  function frame(ms) {
    requestAnimationFrame(frame);
    if (document.body.dataset.view !== "home" || document.hidden) return;
    const size = `${atmos.clientWidth}x${atmos.clientHeight}`;
    const themeChanged = drawnTheme !== document.documentElement.dataset.theme;
    if (size !== drawnSize) resize();
    else if (themeChanged) fog = makeFog();
    drawnSize = size;
    drawnTheme = document.documentElement.dataset.theme;
    const t = still ? 0 : ms / 1000;
    if (!dragging) { velocity += ((still ? 0 : 0.0035) - velocity) * 0.04; spin += velocity; }
    pulse *= 0.95;
    drawAtmosphere(t);
    three && three.render(t);
    const turn = ((spin / (Math.PI * 2)) % 1 + 1) % 1;
    strip.style.transform = `translateX(${-(turn * 960 + 960) + strip.parentNode.clientWidth / 2 - 30}px)`;
  }

  addEventListener("pointermove", (e) => {
    mx = still ? 0 : e.clientX / innerWidth - 0.5;
    my = still ? 0 : e.clientY / innerHeight - 0.5;
    if (!dragging) return;
    velocity = (e.clientX - lastX) * 0.008;
    spin += velocity;
    lastX = e.clientX;
  });
  stage.addEventListener("pointerdown", (e) => { dragging = true; lastX = e.clientX; velocity = 0; pulse = 1; gust = 4; });
  addEventListener("pointerup", () => (dragging = false));
  addEventListener("pointercancel", () => (dragging = false));
  addEventListener("resize", () => { drawnSize = ""; });

  // Wait for the carving font so the glyphs are drawn in it, but never block on it.
  Promise.race([document.fonts.load("700 76px Cinzel"), new Promise((r) => setTimeout(r, 1500))]).then(start, start);
})();
