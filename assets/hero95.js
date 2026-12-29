/* Title area (ScanNet++ 95d525fbfd): our pipeline plays by itself from pre-rendered frames, whatever the scroll does, and the page draws what belongs on top of them. It ends in the slide show, which stays.
   Frames: assets/hero95d/f/<g>.webp, 1600 x 900 (f960/: 960 x 540 for narrow screens), rendered offline (meshes with nvdiffrast, the final scene in Isaac Sim).
   Upright screens (phones) have their own frames, fp/: 792 x 1408, with their own cameras (window.__hero95dP: W, H, end_box, cams).
   window.__hero95d: per frame the camera (R row-major world->camera in OpenCV axes, t, fx, fy), the SAM 3 photo cards, the object cards
   and the Structure Graph (nodes at their centroids, hold edges with the relation); the page projects them with the camera of the frame.
   Order: our render -> the reconstructed mesh, zooming out -> SAM 3 masks projected (semantic mesh) -> Structure Graph -> completed objects
   placed -> context-aware optimization (gravity before and after it) -> appearance filled in while zooming back in -> real photo | our render -> pulling back to the whole house (the 95d view of the slide show)
   -> the ten scenes as a slide show (the 95d slide sits exactly where the last frame shows the house). */
(function () {
  "use strict";
  var box = document.querySelector("[data-hero95]"), D = window.__hero95d, DP = window.__hero95dP;
  if (!box || !D) return;
  var pin = box.querySelector("[data-pin]"), cv = box.querySelector("[data-frame]"), ctx = cv.getContext("2d");
  var ov = box.querySelector("[data-ov]"), octx = ov.getContext("2d"), fly = box.querySelector("[data-fly]");
  var ours = box.querySelector("[data-ours]"), photo = box.querySelector("[data-photo]"), title = box.querySelector("[data-title]");
  var split = box.querySelector("[data-split]"), knob = box.querySelector("[data-knob]");
  var inst = box.querySelector("[data-inst]");
  var viewBtns = Array.prototype.slice.call(box.querySelectorAll("[data-view]")), instOn = false;
  var stage = box.querySelector("[data-slides]"), clock = box.querySelector("[data-clock]");
  var beats = Array.prototype.slice.call(box.querySelectorAll(".beat"));
  var UP = window.matchMedia ? window.matchMedia("(max-aspect-ratio: 4/5)") : { matches: false };   // the same query as in style.css and the <picture> elements
  var view = DP && UP.matches ? DP : D;                  // size, slide box and cameras of the frames in use
  var W = view.W, H = view.H, NG = D.cams.length, SH = {};
  D.shots.forEach(function (s) { SH[s.name] = s; });

  function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
  function sm(x) { x = clamp01(x); return x * x * (3 - 2 * x); }
  function seg(p, a, b) { return clamp01((p - a) / (b - a)); }

  // ---------- progress -> frame ----------
  // progress p runs from 0 (title) to P_STOP (slide show); it is a state of the title area, not a scroll position
  var P_OP = 0.64, P_FI = 0.98;                          // context-aware optimization: from P_OP to P_FI
  var P_OUT0 = 0.06, P_IN = 0.10, P_END = 1.18, P_CMP = 1.21, P_TURN = 1.262, P_PB = 1.34, P_SL = 1.44, P_STOP = P_SL + 0.004;
  var SEGS = [["out", 0.10, 0.22], ["sem", 0.22, 0.36], ["sg", 0.36, 0.48], ["gen", 0.48, P_OP], ["opt", P_OP, P_FI], ["fill", P_FI, P_END], ["end", P_PB, P_SL]];
  var OPT_T = [[0, 0.06], [0.10, 0.42], [0.43, 0.50], [0.50, 0.755], [0.765, 0.99]];   // when each phase of the opt shot plays: overlaps in red, gravity, back, refinement, gravity
  function optFrame(u) {                                 // frame inside the opt shot
    var f = 0;
    D.opt.ph.forEach(function (h, i) { var t = OPT_T[i]; if (u >= t[0]) f = h[2] + (h[3] - h[2]) * seg(u, t[0], t[1]); });
    return f;
  }
  function frameAt(p) {
    if (p <= SEGS[0][1]) return 0;
    if (p >= P_END && p < P_PB) return SH.fill.g1 - 1;    // back at V: real photo | our render
    for (var i = 0; i < SEGS.length; i++) {
      var s = SH[SEGS[i][0]];
      if (SEGS[i][0] === "opt" && p < SEGS[i][2]) return s.g0 + optFrame(seg(p, SEGS[i][1], SEGS[i][2]));
      if (p < SEGS[i][2]) return s.g0 + (s.g1 - 1 - s.g0) * seg(p, SEGS[i][1], SEGS[i][2]);
    }
    return NG - 1;
  }

  // ---------- frames: every 16th (and the last) at once; the rest only once the intro starts, around the frame on screen, ahead first ----------
  var SMALL = window.matchMedia ? window.matchMedia("(max-width: 760px)") : { matches: false };   // narrow screens: the 960 x 540 frames (f960)
  function dirOf() { return "assets/hero95d/" + (view === DP ? "fp/" : SMALL.matches ? "f960/" : "f/"); }
  var FDIR = dirOf();
  var imgs, ok, coarse;
  function clearFrames() {
    imgs = new Array(NG); ok = new Uint8Array(NG); coarse = [];
    for (var c0 = 0; c0 < NG; c0 += 16) coarse.push(c0);
    coarse.push(NG - 1);
  }
  clearFrames();
  function pickView() {                                  // the screen was turned: the other set of frames, loaded anew
    var v = DP && UP.matches ? DP : D;
    if (v === view) return;
    view = v; W = v.W; H = v.H; FDIR = dirOf(); clearFrames(); drawn = -1; pump();
  }
  var AHEAD = 90, BEHIND = 12, started = false, fDir = 1, prevF = 0, inflight = 0;
  function fileOf(g) {                                   // the opt shot has its own files (o000 ...), the numbers of the others skip it
    var o = D.opt, i = g - o.g0;
    return i < 0 ? ("00" + g).slice(-3) : i < o.n ? "o" + ("00" + i).slice(-3) : ("00" + (g - o.n)).slice(-3);
  }
  function nextFrame() {
    while (coarse.length) { var c = coarse.shift(); if (!imgs[c]) return c; }
    if (!started) return -1;
    var g0 = Math.round(curF);
    for (var d = 0; d <= AHEAD; d++) {
      var f = g0 + fDir * d;
      if (f >= 0 && f < NG && !imgs[f]) return f;
      var b = g0 - fDir * d;
      if (d <= BEHIND && b >= 0 && b < NG && !imgs[b]) return b;
    }
    return -1;
  }
  function pump() {
    while (inflight < 6) {
      var g = nextFrame();
      if (g < 0) return;
      (function (g) {
        var im = new Image();
        imgs[g] = im; inflight++;
        im.onload = function () { inflight--; if (imgs[g] === im) ok[g] = 1; if (Math.abs(g - curF) < 20) dirty = true; ask(); pump(); };
        im.onerror = function () { inflight--; pump(); };
        im.src = FDIR + fileOf(g) + ".webp";
      })(g);
    }
  }
  function nearestLoaded(g) {
    g = Math.round(g);
    for (var d = 0; d < NG; d++) { if (g - d >= 0 && ok[g - d]) return g - d; if (g + d < NG && ok[g + d]) return g + d; }
    return -1;
  }

  // ---------- geometry: cover mapping and projection with the camera of a frame ----------
  var cw = 1, ch = 1, dpr = 1, sc = 1, ox = 0, oy = 0;
  function layout() {
    dpr = Math.min(window.devicePixelRatio || 1, 2); cw = pin.clientWidth; ch = pin.clientHeight;
    sc = Math.max(cw / W, ch / H); ox = (cw - W * sc) / 2; oy = (ch - H * sc) / 2;
    var EB = view.end_box;                                  // the slide box = where the last frame shows the house
    stage.style.left = (ox + (W - EB[0]) / 2 * sc) + "px"; stage.style.top = (oy + (H - EB[1]) / 2 * sc) + "px";
    stage.style.width = (EB[0] * sc) + "px"; stage.style.height = (EB[1] * sc) + "px";
    [cv, ov].forEach(function (c) { var w = Math.round(cw * dpr), h = Math.round(ch * dpr); if (c.width !== w || c.height !== h) { c.width = w; c.height = h; } });
    stepsB = steps.offsetTop + steps.offsetHeight + 12;
    capT = 1e9;
    beats.forEach(function (b) { if (!b.classList.contains("beat-end")) capT = Math.min(capT, b.offsetTop); });   // top of the tallest caption
    box.style.setProperty("--cap", (ch - capT) + "px");
    dirty = true;
  }
  function project(g, p) {                             // world point -> CSS pixels on the screen (null behind the camera)
    g = Math.max(0, Math.min(NG - 1, g));
    var i = Math.floor(g), u = g - i, c = view.cams[i], e = view.cams[Math.min(NG - 1, i + 1)];
    if (u > 0.001) c = c.map(function (v, k) { return v + (e[k] - v) * u; });   // neighbouring frames are close
    var x = c[0] * p[0] + c[1] * p[1] + c[2] * p[2] + c[9], y = c[3] * p[0] + c[4] * p[1] + c[5] * p[2] + c[10], z = c[6] * p[0] + c[7] * p[1] + c[8] * p[2] + c[11];
    if (z < 0.08) return null;
    return [ox + (c[12] * x / z + W / 2) * sc, oy + (c[13] * y / z + H / 2) * sc];
  }

  // ---------- flying cards: SAM 3 photos (sem), completed objects (gen) ----------
  function mkCard(src, cls, label) {
    var el = document.createElement("div");
    el.className = "fcard " + cls;
    var im = document.createElement("img"); im.src = src; im.alt = ""; im.decoding = "async"; im.loading = "lazy";
    el.appendChild(im);
    if (label) { var s = document.createElement("span"); s.textContent = label; el.appendChild(s); }
    fly.appendChild(el);
    return el;
  }
  var cards = D.cards.map(function (c) { return { d: c, el: mkCard("assets/hero95d/cards/" + c.photo.replace(/\.JPG$/i, "") + ".webp", "photo") }; });
  var thumbs = D.thumbs.map(function (t) { return { d: t, el: mkCard("assets/hero95d/thumbs/" + t.name + ".webp", "obj", t.label) }; });
  var steps = box.querySelector("[data-steps]"), stepBtns = Array.prototype.slice.call(steps.querySelectorAll("button")), stepsB = 64, capT = 1e9;   // bottom of the step list, top of the captions
  function slot(list, i, side, wcard, hcard, cols) {   // the same place on the left and on the right edge, both below the step list
    var mine = list.filter(function (x) { return x.d.side === side; }), j = mine.indexOf(list[i]), rows = Math.ceil(mine.length / cols);
    var step = rows > 1 ? Math.min(hcard + 8, (cardsB() - stepsB - hcard) / (rows - 1)) : 0, dx = 14 + (j % cols) * (wcard + 8);
    return [side === "left" ? dx : cw - dx - wcard, stepsB + Math.floor(j / cols) * step];
  }
  function cardsB() { return Math.min(ch - 90, capT - 12); }   // the cards end here, above the caption
  function placeCards(list, g, shot, wcard, hcard, cols, target) {
    var s = SH[shot], show0 = s.g0 - 10;
    list.forEach(function (c, i) {
      var d = c.d, el = c.el;
      if (g < show0 || g >= d.g_hit) { el.style.opacity = 0; el.style.visibility = "hidden"; return; }
      var xy = slot(list, i, d.side, wcard, hcard, cols), slide = sm((g - show0) / 8), dx = (1 - slide) * (d.side === "left" ? -1 : 1) * cols * (wcard + 30);
      var x = xy[0] + dx, y = xy[1], k = 1, a = slide;
      if (g > d.g_in) {
        var u = sm((g - d.g_in) / (d.g_hit - d.g_in)), tg = target(d, g) || [cw / 2, ch / 2];
        x = x + (tg[0] - wcard / 2 - x) * u; y = y + (tg[1] - hcard / 2 - y) * u; k = 1 - 0.7 * u; a = 1 - u * u;
      }
      el.style.visibility = "visible"; el.style.opacity = a.toFixed(3);
      el.style.width = wcard + "px"; el.style.transform = "translate(" + x.toFixed(1) + "px," + y.toFixed(1) + "px) scale(" + k.toFixed(3) + ")";
    });
  }

  // ---------- Structure Graph over the semantic mesh ----------
  var nodeById = {};
  D.sg.nodes.forEach(function (n) { nodeById[n.id] = n; });
  function rgb(c, a) { return "rgba(" + Math.round(c[0] * 255) + "," + Math.round(c[1] * 255) + "," + Math.round(c[2] * 255) + "," + a + ")"; }
  function pill(x, y, text, size, bg, fg, a) {
    octx.font = "600 " + size + "px Inter, system-ui, sans-serif";
    var w = octx.measureText(text).width + 10, h = size + 6;
    octx.globalAlpha = a; octx.fillStyle = bg; octx.beginPath();
    if (octx.roundRect) octx.roundRect(x, y - h / 2, w, h, h / 2); else octx.rect(x, y - h / 2, w, h);
    octx.fill(); octx.fillStyle = fg; octx.textBaseline = "middle"; octx.fillText(text, x + 5, y + 0.5); octx.globalAlpha = 1;
  }
  // keep the names, then the relations, that do not cover one another in the middle of the shot
  var sgKeep = null, sgKeepAt = "", F_NAME = 16, F_REL = 13;
  function font(w, px) { octx.font = w + " " + px + "px Inter, system-ui, sans-serif"; }
  function pickTexts() {
    var at = cw + "x" + ch;
    if (at === sgKeepAt) return;
    sgKeepAt = at; F_NAME = cw < 760 ? 13 : 16; F_REL = cw < 760 ? 11.5 : 13;
    var gm = (SH.sg.g0 + SH.sg.g1) / 2, put = [], keep = { n: {}, e: {} };
    function fits(x, y, w, h) {
      if (x < 4 || x + w > cw - 4) return false;
      for (var i = 0; i < put.length; i++) { var q = put[i]; if (x < q[0] + q[2] && q[0] < x + w && y < q[1] + q[3] && q[1] < y + h) return false; }
      put.push([x, y, w, h]); return true;
    }
    D.sg.nodes.forEach(function (n) {
      var p = project(gm, n.p);
      if (!p || !n.big || n.kind === "wall") return;
      font(600, F_NAME);
      if (fits(p[0] - 9, p[1] - F_NAME / 2 - 5, octx.measureText(n.name).width + 32, F_NAME + 10)) keep.n[n.id] = 1;
    });
    D.sg.edges.forEach(function (e, i) {
      var p = project(gm, nodeById[e.a].p), q = project(gm, nodeById[e.b].p);
      if (!p || !q || !keep.n[e.a]) return;
      font(600, F_REL);
      var w = octx.measureText(e.rel).width + 14;
      [0.5, 0.35, 0.65, 0.22, 0.78].some(function (u) {   // the first free place along the edge
        return fits(p[0] + (q[0] - p[0]) * u - w / 2, p[1] + (q[1] - p[1]) * u - F_REL / 2 - 5, w, F_REL + 10) && (keep.e[i] = u);
      });
    });
    sgKeep = keep;
  }
  function drawSG(g) {
    pickTexts();
    var s = SH.sg, a = sm((g - s.g0 + 2) / 8) * (1 - sm((g - (s.g1 - 8)) / 8));
    if (a <= 0.001) return;
    var pos = {};
    D.sg.nodes.forEach(function (n) { pos[n.id] = project(g, n.p); });
    var grow = sm((g - s.g0) / 14);
    octx.lineWidth = 1.6; octx.strokeStyle = "rgba(24,34,44," + (0.85 * a) + ")";
    D.sg.edges.forEach(function (e) {
      var p = pos[e.a], q = pos[e.b];
      if (!p || !q) return;
      octx.beginPath(); octx.moveTo(p[0], p[1]); octx.lineTo(p[0] + (q[0] - p[0]) * grow, p[1] + (q[1] - p[1]) * grow); octx.stroke();
    });
    D.sg.edges.forEach(function (e, i) {                // relation on the edge (only where the child carries a name, to keep it readable)
      var p = pos[e.a], q = pos[e.b], n = nodeById[e.a];
      if (!p || !q || !n.big || n.kind !== "object" || (sgKeep && !sgKeep.e[i])) return;
      font(600, F_REL);
      var t = e.rel, w = octx.measureText(t).width + 8, u = sgKeep ? sgKeep.e[i] : 0.5;
      pill(p[0] + (q[0] - p[0]) * u - w / 2, p[1] + (q[1] - p[1]) * u, t, F_REL, "rgba(255,255,255,0.86)", "#3b4a53", a * sm((g - s.g0 - 8) / 8));
    });
    D.sg.nodes.forEach(function (n) {
      var p = pos[n.id];
      if (!p) return;
      var r = n.big ? 7 : 4.5;
      octx.globalAlpha = a; octx.beginPath(); octx.arc(p[0], p[1], r, 0, 6.2832);
      octx.fillStyle = rgb(n.c, 1); octx.fill(); octx.lineWidth = 1.6; octx.strokeStyle = "#1b2a33"; octx.stroke(); octx.globalAlpha = 1;
    });
    D.sg.nodes.forEach(function (n) {
      var p = pos[n.id];
      if (!p || !n.big || n.kind === "wall" || (sgKeep && !sgKeep.n[n.id])) return;
      pill(p[0] + 10, p[1], n.name, F_NAME, "rgba(255,255,255,0.94)", "#152731", a);
    });
  }

  // ---------- end: real photo | our render, the divider can be dragged ----------
  var userX = null;
  (function () {
    var on = false;
    function to(e) { var r = pin.getBoundingClientRect(); userX = Math.min(0.97, Math.max(0.03, (e.clientX - r.left) / r.width)); dirty = true; ask(); }
    knob.addEventListener("pointerdown", function (e) { on = true; knob.setPointerCapture(e.pointerId); e.preventDefault(); });
    knob.addEventListener("pointermove", function (e) { if (on) to(e); });
    knob.addEventListener("pointerup", function () { on = false; }); knob.addEventListener("pointercancel", function () { on = false; });
  })();

  // ---------- end: right side of the divider shows our Isaac Sim render or the instances (pastel color per object and background plane) ----------
  viewBtns.forEach(function (b) {
    b.addEventListener("click", function () {
      instOn = b.getAttribute("data-view") === "inst";
      viewBtns.forEach(function (o) { o.setAttribute("aria-pressed", o === b ? "true" : "false"); });
      dirty = true; ask();
    });
  });

  // ---------- slide show of the ten scenes (current one large in the middle, neighbours small and faint at the sides) ----------
  var slides = Array.prototype.slice.call(stage.querySelectorAll(".hero-slide")), NS = slides.length, slCur = 0, slOn = false, slTimer = null, slVisible = true;
  var slName = box.querySelector("[data-hero-name]"), dotBox = box.querySelector("[data-hero-dots]"), dots = [];
  var still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  function slLayout() {
    slides.forEach(function (s, i) {
      var d = ((i - slCur) % NS + NS) % NS;
      if (d > NS / 2) d -= NS;                             // shortest way round the circle
      s.setAttribute("data-pos", !slOn ? (d === 0 ? 0 : "far") : Math.abs(d) <= 2 ? d : "far");
      s.setAttribute("aria-hidden", d === 0 && slOn ? "false" : "true");
    });
    dots.forEach(function (b, i) { b.classList.toggle("is-active", i === slCur); });
    slName.textContent = slides[slCur].getAttribute("data-name");
  }
  function slRestart() {
    if (slTimer) clearInterval(slTimer);
    slTimer = still || !slOn ? null : setInterval(function () { if (slVisible && !document.hidden) { slCur = (slCur + 1) % NS; slLayout(); } }, 4200);
  }
  function slGo(i) { slCur = ((i % NS) + NS) % NS; slLayout(); slRestart(); }
  function slSet(on) {                                   // entering: 95d stays where the frame was, the others come out from behind it; leaving: back to 95d at once
    slOn = on;
    box.classList.toggle("in-slides", on);
    if (on) { slLayout(); slRestart(); return; }
    slCur = 0;
    stage.classList.add("no-anim"); slLayout(); void stage.offsetWidth; stage.classList.remove("no-anim");
    slRestart();
  }
  slides.forEach(function (s, i) { s.addEventListener("click", function () { if (slOn && i !== slCur) slGo(i); }); });
  slides.forEach(function (s, i) {
    var b = document.createElement("button");
    b.type = "button"; b.setAttribute("aria-label", "Show " + s.getAttribute("data-name"));
    b.addEventListener("click", function () { slGo(i); });
    dotBox.appendChild(b); dots.push(b);
  });
  (function () {                                       // Rendering | Instance meshes (the mesh images are loaded when first asked for)
    var tbs = Array.prototype.slice.call(box.querySelectorAll("[data-hero-toggle] button"));
    tbs.forEach(function (b) {
      b.setAttribute("aria-pressed", b.classList.contains("is-active") ? "true" : "false");
      b.addEventListener("click", function () {
        var mesh = b.getAttribute("data-value") === "mesh";
        if (mesh) Array.prototype.forEach.call(stage.querySelectorAll(".hero-mesh"), function (im) { if (!im.getAttribute("src")) im.setAttribute("src", im.getAttribute("data-src")); });
        box.classList.toggle("is-mesh", mesh);
        tbs.forEach(function (x) { x.classList.toggle("is-active", x === b); x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
      });
    });
  })();
  if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { slVisible = es[es.length - 1].isIntersecting; }, { threshold: 0.2 }).observe(pin);
  slLayout();

  // ---------- one progress position ----------
  var P = 0, curF = 0, dirty = true, drawn = -1, drawnMix = 0, queued = false;
  function apply() {
    var p = P, g = frameAt(p);
    curF = g;
    if (p > 0.002) started = true;                     // the first step starts loading the frames around the one on screen
    if (Math.round(g) !== prevF) { fDir = Math.round(g) > prevF ? 1 : -1; prevF = Math.round(g); }
    if (started) pump();
    askTilt();
    var t = 1 - sm(seg(p, 0, 0.05));
    title.style.opacity = t; title.style.transform = "translateY(" + (-(1 - t) * 30) + "px)"; title.style.visibility = t <= 0.001 ? "hidden" : "";
    box.classList.toggle("at-top", p < 0.02);
    beats.forEach(function (b) { b.classList.toggle("on", p >= +b.getAttribute("data-a") && p < +b.getAttribute("data-b")); });
    var oi = Math.round(g) - D.opt.g0, ot = p >= P_OP && p < P_FI && oi >= 0 && oi < D.opt.n ? D.opt.t[oi] : null;   // simulation clock
    clock.classList.toggle("on", ot !== null);
    if (ot !== null) clock.textContent = "Gravity on · " + ot.toFixed(1) + " s";
    // our render at both ends, the frames in between
    var oa = p < P_IN ? 1 - sm(seg(p, P_OUT0, P_IN)) : sm(seg(p, P_END, P_END + 0.015)) * (1 - sm(seg(p, P_PB, P_PB + 0.004)));
    ours.style.opacity = oa.toFixed(3);
    // end: photo on the left of the divider
    var inCmp = p >= P_CMP && p < P_PB, x = 0, wipe = 1 - sm(seg(p, P_TURN, P_PB));   // the photo slides in from the left, turns and slides out again
    if (inCmp) x = (userX !== null ? userX : 0.75 * sm(seg(p, P_CMP, P_TURN))) * wipe;
    else if (p < P_CMP) userX = null;
    photo.style.opacity = inCmp && x > 0.002 ? 1 : 0;
    inst.style.opacity = inCmp && instOn ? wipe.toFixed(3) : 0;
    if ((p >= P_SL) !== slOn) slSet(p >= P_SL);
    photo.style.clipPath = "inset(0 " + ((1 - x) * 100).toFixed(2) + "% 0 0)";
    split.classList.toggle("on", inCmp && x > 0.02);
    split.style.setProperty("--x", (x * 100).toFixed(2) + "%");
    // frame
    var soft = g >= SH.sem.g0 && g < SH.opt.g0, gi = soft ? Math.floor(g) : Math.round(g), mix = soft && gi + 1 < SH.opt.g0 ? g - gi : 0;   // slow shots (the camera hardly moves): blend neighbouring frames
    if (gi !== drawn || mix !== drawnMix || dirty) {
      var n = nearestLoaded(gi);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (n >= 0) { ctx.drawImage(imgs[n], ox * dpr, oy * dpr, W * sc * dpr, H * sc * dpr); drawn = n === gi ? gi : -1; drawnMix = mix; }
      if (mix > 0 && n === gi && ok[gi + 1]) { ctx.globalAlpha = mix; ctx.drawImage(imgs[gi + 1], ox * dpr, oy * dpr, W * sc * dpr, H * sc * dpr); ctx.globalAlpha = 1; }
      // overlay
      octx.setTransform(dpr, 0, 0, dpr, 0, 0); octx.clearRect(0, 0, cw, ch);
      var sgOn = g >= SH.sg.g0 - 2 && g < SH.sg.g1;
      ov.style.display = sgOn ? "" : "none";             // hidden outside the graph shot: a canvas that was only cleared can keep showing its last picture
      if (sgOn) drawSG(g);
      dirty = n !== gi;
    }
    var room = cardsB() - stepsB, two = cw >= 760;       // sizes at which the cards of a side do not cover one another (five photos; seven objects, in two columns where there is room)
    var wc = Math.max(70, Math.min(200, cw * 0.13, (room - 32) / 5 * 1.5)), wt = two ? Math.max(60, Math.min(150, cw * 0.1, (room - 24) / 4 - 28)) : Math.max(84, cw * 0.1);
    placeCards(cards, g, "sem", wc, wc * 2 / 3, 1, function () { return [cw / 2, ch / 2]; });
    placeCards(thumbs, g, "gen", wt, wt + 28, two ? 2 : 1, function (d, gg) { return project(gg, d.center); });
  }
  function update() { queued = false; apply(); if (dirty) ask(); }
  function ask() { if (!queued) { queued = true; requestAnimationFrame(update); } }
  window.addEventListener("resize", function () { pickView(); layout(); ask(); });

  // ---------- mouse: the camera seems to follow it a little (the pictures tilt as a plane, cards and title as a nearer layer move a bit more); not for touch, not from the divider on (photo comparison, final scenes) ----------
  var scene = box.querySelector("[data-scene]"), tiltSeen = false, tiltTo = [0, 0], tilt = [0, 0, 0], tiltRaf = 0, tiltT = 0, words = Array.prototype.slice.call(title.children);   // tilt: x, y (-1 .. 1), strength
  var turn = "", zoom = still ? 0 : 1, zRate = 0, zRaf = 0, zT = 0;   // zoom: the title starts 12 % closer and pulls back until the frames take over (zRate: share per second)
  function place(t) {
    if (t !== undefined) turn = t;
    var k = 1 + 0.04 * tilt[2] + 0.12 * zoom;
    scene.style.transform = turn || zoom ? turn + " scale(" + k.toFixed(5) + ")" : "";
  }
  function zoomStep(now) {
    zRaf = 0;
    if (!running() || !zoom) return;
    if (zT) { zoom = Math.max(0, zoom - zRate * Math.min(0.1, (now - zT) / 1000)); place(); }
    zT = now; zRaf = requestAnimationFrame(zoomStep);
  }
  function askZoom() { if (zoom && !zRaf) { zT = 0; zRaf = requestAnimationFrame(zoomStep); } }
  function jump(p) { zoom = p <= EPS && !still ? 1 : 0; place(); setP(p); }
  function askTilt() { if (tiltSeen && !tiltRaf) { tiltT = 0; tiltRaf = requestAnimationFrame(tiltStep); } }
  function tiltStep(now) {
    tiltRaf = 0;
    var dt = tiltT ? Math.min(0.1, (now - tiltT) / 1000) : 0.016, far = false;
    tiltT = now;
    [tiltTo[0], tiltTo[1], P >= P_CMP - 0.03 ? 0 : 1].forEach(function (v, i) {
      tilt[i] += (v - tilt[i]) * (1 - Math.exp(-dt * (i < 2 ? 8.5 : 5)));
      if (Math.abs(v - tilt[i]) < 0.0004) tilt[i] = v; else far = true;
    });
    var x = tilt[0] * tilt[2], y = tilt[1] * tilt[2];
    place(tilt[2] ? "perspective(" + Math.max(700, cw * 1.1, ch * 1.1).toFixed(0) + "px) rotateX(" + (-y * 1.7).toFixed(3) + "deg) rotateY(" + (-x * 2.4).toFixed(3) + "deg)" : "");   // the scale keeps the edges of the picture outside the screen
    fly.style.transform = "translate(" + (-x * 10).toFixed(2) + "px," + (y * 7).toFixed(2) + "px)";
    words.forEach(function (w) { w.style.translate = (-x * 10).toFixed(2) + "px " + (y * 6).toFixed(2) + "px"; });   // not the shade behind them
    if (far) tiltRaf = requestAnimationFrame(tiltStep);
  }
  if (!still) {
    pin.addEventListener("pointermove", function (e) {
      if (e.pointerType !== "mouse" || e.buttons) return;
      var r = pin.getBoundingClientRect();
      tiltTo = [2 * clamp01((e.clientX - r.left) / r.width) - 1, 2 * clamp01((e.clientY - r.top) / r.height) - 1];
      tiltSeen = true; askTilt();
    });
    pin.addEventListener("pointerleave", function () { tiltTo = [0, 0]; askTilt(); });
  }

  // ---------- scrolled a little: the lower edge of the picture melts into the page ----------
  var fade = box.querySelector("[data-fade]");
  function fadeStep() { fade.style.transform = "scaleY(" + Math.min(1, Math.max(0, window.scrollY) * 2.2 / (0.38 * ch)).toFixed(3) + ")"; }
  window.addEventListener("scroll", fadeStep, { passive: true });
  window.addEventListener("resize", fadeStep);

  // ---------- playing: from the title through all steps to the slide show ----------
  // [progress from, to, seconds]: no rest between the steps; each lasts long enough to read its caption
  var TIMES = [[0, 0.06, 0.8], [0.06, P_IN, 0.7], [P_IN, 0.22, 2.6], [0.22, 0.36, 4.5], [0.36, 0.48, 4.5], [0.48, P_OP, 4.8], [P_OP, P_FI, 9], [P_FI, P_END, 3.2],
    [P_END, P_CMP, 0.25], [P_CMP, P_TURN, 1.6], [P_TURN, P_PB, 3.2], [P_PB, P_STOP, 2]];
  var STEPS = [0, 0.06, 0.222, 0.362, 0.482, P_OP, P_FI, P_PB];   // where each step of the list starts (0: the title)
  var STILLS = [0.202, 0.352, 0.455, 0.632, 0.788, 0.974, 1.25, P_STOP];   // reduced motion: only these pictures
  var play = box.querySelector("[data-play]"), EPS = 1e-4;
  var skip = box.querySelector("[data-skip]"), T_TITLE = 2.5;   // seconds the title stays
  var moving = false, lastT = 0, tGo = 0, stall = 0, waitT = null, raf = 0;
  function speed(p) {                                   // progress per second
    for (var i = 0; i < TIMES.length; i++) if (p < TIMES[i][1]) return (TIMES[i][1] - TIMES[i][0]) / TIMES[i][2];
    return 0.05;
  }
  function running() { return moving || !!waitT; }
  function show() {                                     // state of the buttons and of the step list
    var run = running(), end = P >= P_STOP - EPS, k = -1;
    STEPS.forEach(function (a, i) { if (P >= a - EPS) k = i; });
    stepBtns.forEach(function (b, i) {
      b.classList.toggle("is-active", i === k); b.classList.toggle("is-done", i < k);
      if (i === k) b.setAttribute("aria-current", "step"); else b.removeAttribute("aria-current");
    });
    box.setAttribute("data-step", k);
    box.classList.toggle("is-running", run);
    play.setAttribute("aria-pressed", run ? "true" : "false");
    play.textContent = run ? "❚❚ Pause" : end ? "↺ Replay" : "▶ Play";
  }
  function setP(p) { P = p; apply(); show(); if (dirty) ask(); }
  function halt() { moving = false; if (waitT) clearTimeout(waitT); waitT = null; show(); }
  function wait(sec) { if (P <= EPS) zRate = zoom / (sec + 1.6); waitT = setTimeout(function () { waitT = null; go(); }, sec * 1000); show(); askZoom(); }   // 1.6 s: from the title to the first frames
  function go() {                                       // on to the slide show
    if (waitT) clearTimeout(waitT);
    waitT = null; stall = 0; tGo = performance.now(); started = true;
    if (still) {
      var nx = STILLS.filter(function (a) { return a > P + EPS; });
      if (nx.length) { setP(nx[0]); if (nx.length > 1) wait(4); else show(); }
      return;
    }
    if (!moving) { moving = true; lastT = 0; cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); }
    show(); askZoom();
  }
  function tick(now) {
    if (!moving) return;
    if (!lastT) lastT = now;
    var dt = Math.min(0.1, (now - lastT) / 1000), left = P_STOP - P;
    lastT = now;
    var v = speed(P);
    v *= Math.min(1, 0.2 + (now - tGo) / 300, 0.15 + left / (v * 0.3));   // soft start and end
    var nx = left <= v * dt + EPS ? P_STOP : P + v * dt, f = Math.round(frameAt(nx)), n = nearestLoaded(f);
    if (dt && Math.abs(n - f) > 3 && stall < 2) { stall += dt; pump(); }   // slow network: wait for the frames, but never longer than 2 s in a row
    else { if (Math.abs(n - f) <= 3) stall = 0; setP(nx); }
    if (P === P_STOP) { moving = false; show(); return; }
    raf = requestAnimationFrame(tick);
  }
  function toSlides() { halt(); jump(P_STOP); }

  play.addEventListener("click", function () {
    begun = true; held = false;
    if (running()) { halt(); return; }
    if (P >= P_STOP - EPS) jump(0);                      // replay from the title
    if (P <= EPS) wait(1); else go();
  });
  skip.addEventListener("click", function () { begun = true; toSlides(); });
  stepBtns.forEach(function (b, i) {                    // go on from the start of the chosen step
    b.addEventListener("click", function () { begun = true; halt(); held = false; started = true; jump(STEPS[i]); if (i) go(); else wait(T_TITLE); });   // the title stays as long as on opening the page
  });

  // the button below the authors: up to the title area, which plays from the title (once it is in view)
  Array.prototype.forEach.call(document.querySelectorAll("[data-watch]"), function (b) {
    b.addEventListener("click", function () {
      var r = pin.getBoundingClientRect();
      begun = true; halt(); started = true; jump(0);
      if (r.bottom >= 0.33 * r.height) { held = false; wait(T_TITLE); } else held = "title";
      window.scrollTo(0, 0);                             // smooth (style.css)
    });
  });

  // ---------- starts by itself once the first picture is there; pauses while less than a third of it is in view; who has scrolled past it finds the slide show on coming back ----------
  var begun = false, held = false;
  function begin() {
    if (begun) return;
    begun = true;
    if (still) toSlides(); else wait(T_TITLE);
  }
  if ("IntersectionObserver" in window) new IntersectionObserver(function (es) {
    var e = es[es.length - 1];
    if (e.intersectionRatio < 0.01) { if (held === "title") return; begun = true; held = false; if (P < P_STOP - EPS) toSlides(); }
    else if (e.intersectionRatio < 0.33) { if (running()) { halt(); held = true; } }
    else if (held) { var first = held === "title"; held = false; if (P <= EPS) wait(first ? T_TITLE : 1); else if (P < P_STOP - EPS) go(); }
  }, { threshold: [0, 0.01, 0.33] }).observe(pin);
  layout(); place(); fadeStep(); pump(); update(); show();
  if (ours.complete) begin(); else { ours.addEventListener("load", begin); setTimeout(begin, 4000); }

})();
