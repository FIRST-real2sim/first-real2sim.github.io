/* Page behaviour. Plain script (no modules, no network) so that it also runs from file://. */
(function () {
  "use strict";

  // ---------- play videos only while they are on screen ----------
  var io = "IntersectionObserver" in window ? new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      var v = e.target;
      v._onscreen = e.isIntersecting;
      if (!v.hasAttribute("data-auto")) return;
      if (e.isIntersecting && !v._userPaused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); } else v.pause();
    });
  }, { threshold: 0.15 }) : null;
  function auto(v) { v.setAttribute("data-auto", ""); if (io) io.observe(v); else { var p = v.play(); if (p && p.catch) p.catch(function () {}); } }
  // run fn once, when el comes within one screen height of the viewport (used to start downloading videos only near their section)
  function whenNear(el, fn) {
    if (!("IntersectionObserver" in window)) { fn(); return; }
    var near = new IntersectionObserver(function (es) {
      if (es.some(function (e) { return e.isIntersecting; })) { near.disconnect(); fn(); }
    }, { rootMargin: "100% 0px 100% 0px" });
    near.observe(el);
  }

  // ---------- keep the reading position when the window is resized (the text reflows, so the same scroll offset would show another part) ----------
  (function () {
    var LINE = 90, els = Array.prototype.slice.call(document.querySelectorAll("header, section, section > *, section > * > *"));
    var at = null, w0 = window.innerWidth, h0 = window.innerHeight, tSave = null, tDone = null;
    var fine = window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches;   // on phones the address bar changes the height while scrolling: only the width counts there
    function save() {                                    // the innermost block under a line near the top of the window, and how far down that block the line is
      tSave = null; at = null;
      if (window.scrollY <= 1) return;
      var best = null;
      els.forEach(function (e) { var r = e.getBoundingClientRect(); if (r.height && r.top <= LINE && r.bottom > LINE && (!best || r.height <= best.h)) best = { e: e, h: r.height, u: (LINE - r.top) / r.height }; });
      at = best;
    }
    function restore() {
      if (!at) return;
      var r = at.e.getBoundingClientRect(), d = r.top + at.u * r.height - LINE;
      if (Math.abs(d) >= 1) window.scrollTo({ top: window.scrollY + d, behavior: "instant" });
    }
    window.addEventListener("scroll", function () { if (tDone) return; if (tSave) clearTimeout(tSave); tSave = setTimeout(save, 80); }, { passive: true });
    window.addEventListener("resize", function () {
      var same = window.innerWidth === w0 && (!fine || window.innerHeight === h0);
      w0 = window.innerWidth; h0 = window.innerHeight;
      if (same) return;
      if (tSave) { clearTimeout(tSave); tSave = null; }
      restore(); requestAnimationFrame(restore);
      if (tDone) clearTimeout(tDone);
      tDone = setTimeout(function () { restore(); tDone = setTimeout(function () { tDone = null; }, 60); }, 200);
    });
  })();

  // ---------- section links: mark the section in view; on wide screens the links are a rail on the left that appears below the title image ----------
  (function () {
    var toc = document.querySelector("[data-toc]"), hero = document.querySelector("[data-hero95]") || document.querySelector(".hero");
    if (!toc) return;
    var links = Array.prototype.slice.call(toc.querySelectorAll("a:not(.toc-top)"));
    var secs = links.map(function (a) { return document.getElementById(a.getAttribute("href").slice(1)); });
    var queued = false;
    function update() {
      queued = false;
      var y = window.innerHeight * 0.35, cur = -1;
      secs.forEach(function (s, i) { if (s && s.getBoundingClientRect().top <= y) cur = i; });
      links.forEach(function (a, i) { a.classList.toggle("is-active", i === cur); });
      toc.classList.toggle("is-shown", !hero || hero.getBoundingClientRect().bottom < window.innerHeight * 0.5);   // from the overview on (the title area has a skip button instead)
    }
    function ask() { if (!queued) { queued = true; setTimeout(update, 60); } }
    window.addEventListener("scroll", ask, { passive: true });
    window.addEventListener("resize", ask);
    update();
  })();

  // ---------- buttons that choose the baseline on the right (sections 4 and 5) ----------
  function choose(group, fn) {
    var bs = Array.prototype.slice.call(group.querySelectorAll("button"));
    bs.forEach(function (b) {
      b.addEventListener("click", function () {
        bs.forEach(function (x) { x.classList.toggle("is-active", x === b); x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
        fn(b.getAttribute("data-m"), b.textContent);
      });
    });
  }

  // ---------- 4. real photo vs. render: ours on the left, the chosen baseline on the right ----------
  // each clip holds the real photo (left half) and a render (right half) from the same cameras: compare_<scene>.mp4 for ours, compare_<scene>_<method>.mp4 for a baseline.
  // one divider position for both views (drag in either); the baseline clip follows the time of ours and is downloaded when it is chosen.
  (function () {
    var box = document.querySelector("[data-compare]");
    if (!box) return;
    var tabs = Array.prototype.slice.call(document.querySelectorAll("[data-compare-tabs] .tab"));
    var bar = document.querySelector("[data-cmp-bar]"), tog = bar.querySelector("[data-cmp-toggle]"), track = bar.querySelector("[data-cmp-track]"),
        fill = bar.querySelector("[data-cmp-fill]"), knob = bar.querySelector("[data-cmp-knob]"), tOut = bar.querySelector("[data-cmp-time]"), dOut = bar.querySelector("[data-cmp-dur]");
    var cells = Array.prototype.slice.call(box.querySelectorAll(".cmp-cell")).map(function (el) {
      var cv = el.querySelector("canvas");
      return { el: el, cv: cv, ctx: cv.getContext("2d"), div: el.querySelector(".divider"), miss: el.querySelector(".missing"), tr: el.querySelector(".tag-right"), v: null };
    });
    var split = 0.5, cache = {}, paused = false, onscreen = true, base = null, method = "astra", mname = "Astra";
    function make(src) {
      var v = document.createElement("video");
      v.muted = true; v.loop = true; v.playsInline = true; v.preload = "auto";
      v.setAttribute("muted", ""); v.setAttribute("playsinline", "");
      v.style.cssText = "position:absolute;width:2px;height:2px;opacity:0;pointer-events:none;left:0;top:0";
      ["error", "loadeddata", "canplay", "seeked"].forEach(function (ev) { v.addEventListener(ev, function () { v._failed = ev === "error"; show(); }); });
      v.src = src;
      box.appendChild(v);
      return v;
    }
    function lead() { return cells[0].v; }
    function show() {                                    // a view whose clip is not there yet says so instead of keeping the previous picture
      cells[1].tr.textContent = mname;
      cells.forEach(function (c) {
        var bad = !c.v || c.v._failed, wait = !bad && c.v.readyState < 2;
        c.miss.textContent = bad ? "Not available." : "Loading…";
        c.miss.hidden = !bad && !wait; c.div.style.display = bad || wait ? "none" : "";
      });
    }
    function sync() {
      cells.forEach(function (c) {
        if (!c.v || c.v._failed) return;
        if (onscreen && !paused) { var p = c.v.play(); if (p && p.catch) p.catch(function () {}); } else c.v.pause();
      });
    }
    if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { onscreen = es[es.length - 1].isIntersecting; sync(); }, { threshold: 0.15 }).observe(box);
    function assign() {
      [base, base.replace(/\.mp4$/, "_" + method + ".mp4")].forEach(function (src, i) {
        var c = cells[i], v = cache[src] || (cache[src] = make(src));
        if (c.v && c.v !== v) c.v.pause();
        c.v = v;
      });
      show(); sync();
    }
    function select(tab) {
      tabs.forEach(function (t) { t.classList.toggle("is-active", t === tab); t.setAttribute("aria-selected", t === tab ? "true" : "false"); });
      base = tab.getAttribute("data-src");
      assign();
      cells.forEach(function (c) { if (c.v.readyState >= 1) c.v.currentTime = 0; });
    }
    choose(document.querySelector("[data-cmp-pick]"), function (m, name) { method = m; mname = name; if (base) assign(); });
    function paint() {
      requestAnimationFrame(paint);
      var L = lead(), ok = L && !L._failed && L.readyState >= 2;
      cells.forEach(function (c) {
        var v = c.v;
        if (!v || v._failed || v.readyState < 2) return;
        if (ok && v !== L && Math.abs(v.currentTime - L.currentTime) > 0.1) v.currentTime = L.currentTime;   // follow ours
        var w = v.videoWidth / 2, h = v.videoHeight;
        if (c.cv.width !== w || c.cv.height !== h) { c.cv.width = w; c.cv.height = h; }
        var sx = Math.max(1, Math.min(w - 1, Math.round(split * w)));
        c.ctx.drawImage(v, 0, 0, sx, h, 0, 0, sx, h);                 // left of the divider: real photo
        c.ctx.drawImage(v, w + sx, 0, w - sx, h, sx, 0, w - sx, h);   // right of the divider: the render
      });
      if (L && L.duration > 0) {
        var f = Math.max(0, Math.min(1, L.currentTime / L.duration));
        fill.style.width = knob.style.left = (100 * f) + "%";
        track.setAttribute("aria-valuenow", Math.round(100 * f));
        tOut.textContent = L.currentTime.toFixed(1); dOut.textContent = L.duration.toFixed(1);
      }
      var pz = paused; if (tog._p !== pz) { tog._p = pz; tog.textContent = pz ? "▶" : "❚❚"; tog.setAttribute("aria-label", pz ? "Play" : "Pause"); }
    }
    // divider: press or drag in either view
    function setSplit(e, el) {
      var r = el.getBoundingClientRect();
      split = Math.max(0.02, Math.min(0.98, (e.clientX - r.left) / r.width));
      cells.forEach(function (c) { c.div.style.left = (split * 100) + "%"; });
    }
    var press = null;
    box.addEventListener("pointerdown", function (e) {
      press = (e.target.closest && e.target.closest(".cmp-cell")) || null;
      if (press) { box.setPointerCapture(e.pointerId); setSplit(e, press); }
    });
    box.addEventListener("pointermove", function (e) { if (press) setSplit(e, press); });
    ["pointerup", "pointercancel"].forEach(function (ev) { box.addEventListener(ev, function () { press = null; }); });
    // playback bar: play / pause, seek (the baseline follows ours)
    function setPaused(p) {
      paused = p;
      if (!p) { var L = lead(); cells.forEach(function (c) { if (c.v && L && c.v !== L && L.readyState >= 1) c.v.currentTime = L.currentTime; }); }
      sync();
    }
    tog.addEventListener("click", function () { setPaused(!paused); });
    var seeking = false, wasPaused = false;
    function seek(e) {
      var L = lead(); if (!L || !(L.duration > 0)) return;
      var r = track.getBoundingClientRect(), f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), t = f * L.duration;
      cells.forEach(function (c) { if (c.v && c.v.readyState >= 1) c.v.currentTime = t; });
    }
    track.addEventListener("pointerdown", function (e) { seeking = true; wasPaused = paused; paused = true; sync(); track.setPointerCapture(e.pointerId); seek(e); });
    track.addEventListener("pointermove", function (e) { if (seeking) seek(e); });
    function end() { if (!seeking) return; seeking = false; setPaused(wasPaused); }
    track.addEventListener("pointerup", end); track.addEventListener("pointercancel", end);
    track.addEventListener("keydown", function (e) {
      var L = lead(); if (!L || !(L.duration > 0)) return;
      var d = e.key === "ArrowRight" ? 0.5 : e.key === "ArrowLeft" ? -0.5 : 0;
      if (!d) return;
      e.preventDefault();
      var t = Math.max(0, Math.min(L.duration - 0.05, L.currentTime + d));
      cells.forEach(function (c) { if (c.v && c.v.readyState >= 1) c.v.currentTime = t; });
    });
    tabs.forEach(function (t) { t.addEventListener("click", function () { select(t); }); });
    whenNear(box, function () { if (!base) select(tabs[0]); });   // the clips are downloaded only near this section (a tab click loads at once)
    paint();
  })();

  // ---------- 5. physics: ours on the left, the chosen baseline on the right ----------
  (function () {
    var v = document.querySelector("[data-sim]"), out = document.querySelector("[data-simtime]");
    if (!v) return;
    auto(v);
    v.addEventListener("pause", function () { if (v._onscreen) v._userPaused = true; });
    v.addEventListener("play", function () { v._userPaused = false; });
    var HOLD = 1.0, SIM = 10.0;
    var tabs = Array.prototype.slice.call(document.querySelectorAll("[data-sim-tabs] .tab"));
    tabs.forEach(function (t) {
      t.setAttribute("aria-selected", t.classList.contains("is-active") ? "true" : "false");
      t.addEventListener("click", function () {
        tabs.forEach(function (x) { x.classList.toggle("is-active", x === t); x.setAttribute("aria-selected", x === t ? "true" : "false"); });
        v.src = t.getAttribute("data-src");
        if (v._pick) v._pick();
        v._userPaused = false;
        v.load();
        var p = v.play(); if (p && p.catch) p.catch(function () {});
      });
    });
    // playback bar under the clip: play / pause, a track to seek on, and the simulated time
    var track = document.querySelector("[data-sim-track]"), fill = document.querySelector("[data-sim-fill]"), knob = document.querySelector("[data-sim-knob]"), tog = document.querySelector("[data-sim-toggle]");
    function toggle() { if (v.paused) { v._userPaused = false; var p = v.play(); if (p && p.catch) p.catch(function () {}); } else { v._userPaused = true; v.pause(); } }
    if (tog) tog.addEventListener("click", toggle);
    // the scene clip holds Ours (left, 960 x 640) and small versions of the four baselines (right, 2 x 2 at 480 x 320). The chosen baseline has
    // its own full-resolution clip (sim_<scene>_<method>.mp4), kept in step with the scene clip; its small version is shown until that clip is there.
    var ours = document.querySelector("[data-sim-ours]"), theirs = document.querySelector("[data-sim-base]"), nameTag = document.querySelector("[data-sim-name]");
    var ca = ours.getContext("2d"), cb = theirs.getContext("2d"), SLOT = { astra: [960, 0], holoscene: [1440, 0], simrecon: [960, 320], decomvoxel: [1440, 320] };
    var method = "astra", near = false, solo = document.createElement("video");
    solo.muted = true; solo.loop = true; solo.playsInline = true; solo.preload = "auto"; solo.setAttribute("playsinline", ""); solo.setAttribute("muted", "");
    function follow() {                                  // the baseline clip follows the scene clip: same time, same play / pause
      if (!near) return;
      if (Math.abs(solo.currentTime - v.currentTime) > 0.08) { try { solo.currentTime = v.currentTime; } catch (e) {} }
      if (v.paused && !solo.paused) solo.pause();
      if (!v.paused && solo.paused) { var q = solo.play(); if (q && q.catch) q.catch(function () {}); }
    }
    v._pick = function () {                              // load the baseline clip of the scene and the method chosen now
      if (!near) return;
      solo.src = v.getAttribute("src").replace(/\.mp4$/, "_" + method + ".mp4"); solo.load(); follow();
    };
    choose(document.querySelector("[data-sim-pick]"), function (m, name) { method = m; nameTag.textContent = name; v._pick(); });
    [ours, theirs].forEach(function (c) { c.parentNode.addEventListener("click", toggle); });
    ["play", "pause", "seeked"].forEach(function (ev) { v.addEventListener(ev, follow); });
    whenNear(ours, function () { near = true; v._pick(); });
    (function draw() {
      requestAnimationFrame(draw);
      if (v.readyState < 2) return;
      var t = v.currentTime, full = solo.readyState >= 2, key = [t, method, full, full ? solo.currentTime : 0].join();
      if (key === draw._k) return;
      draw._k = key;
      ca.drawImage(v, 0, 0, 960, 640, 0, 0, 960, 640);
      if (full) cb.drawImage(solo, 0, 0, 960, 640);
      else cb.drawImage(v, SLOT[method][0], SLOT[method][1], 480, 320, 0, 0, 960, 640);
      if (Math.abs(solo.currentTime - t) > 0.25) follow();
    })();
    function seek(e) {
      var r = track.getBoundingClientRect(), d = v.duration;
      if (!(d > 0)) return;
      v.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (d - 0.05);
    }
    if (track) {
      var seeking = false, wasPlaying = false;
      track.addEventListener("pointerdown", function (e) { seeking = true; wasPlaying = !v.paused; v.pause(); track.setPointerCapture(e.pointerId); seek(e); });
      track.addEventListener("pointermove", function (e) { if (seeking) seek(e); });
      var end = function () { if (!seeking) return; seeking = false; if (wasPlaying) { v._userPaused = false; var p = v.play(); if (p && p.catch) p.catch(function () {}); } };
      track.addEventListener("pointerup", end); track.addEventListener("pointercancel", end);
      track.addEventListener("keydown", function (e) {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault(); v.currentTime = Math.max(0, Math.min((v.duration || 0) - 0.05, v.currentTime + (e.key === "ArrowLeft" ? -0.5 : 0.5)));
      });
    }
    (function tick() {
      requestAnimationFrame(tick);
      if (out) out.textContent = Math.max(0, Math.min(SIM, v.currentTime - HOLD)).toFixed(1);
      var f = v.duration > 0 ? Math.max(0, Math.min(1, v.currentTime / v.duration)) : 0;
      if (fill) fill.style.width = (100 * f) + "%";
      if (knob) knob.style.left = (100 * f) + "%";
      if (track) track.setAttribute("aria-valuenow", Math.round(100 * f));
      if (tog) { var pz = v.paused; if (tog._p !== pz) { tog._p = pz; tog.textContent = pz ? "▶" : "❚❚"; tog.setAttribute("aria-label", pz ? "Play" : "Pause"); } }
    })();
  })();

  // ---------- fullscreen buttons of the playback bars: the clip and its bar fill the screen together ----------
  Array.prototype.forEach.call(document.querySelectorAll("[data-pb-full]"), function (b) {
    b.addEventListener("click", function () {
      var w = b.closest ? b.closest(".fs-wrap") : null;
      if (!w) return;
      if (document.fullscreenElement) document.exitFullscreen();
      else if (w.requestFullscreen) w.requestFullscreen();
      else if (w.webkitRequestFullscreen) w.webkitRequestFullscreen();
    });
  });

  // ---------- overview video: playback bar below it (play / pause, seek, time, fullscreen) ----------
  (function () {
    var v = document.querySelector("[data-ov]"), bar = document.querySelector("[data-ov-bar]");
    if (!v || !bar) return;
    var track = bar.querySelector("[data-pb-track]"), fill = bar.querySelector("[data-pb-fill]"), knob = bar.querySelector("[data-pb-knob]"), tog = bar.querySelector("[data-pb-toggle]"), out = bar.querySelector("[data-pb-time]");
    function mmss(t) { t = Math.max(0, Math.floor(t || 0)); return Math.floor(t / 60) + ":" + ("0" + (t % 60)).slice(-2); }
    function toggle() { if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); } else v.pause(); }
    function seek(e) {
      var r = track.getBoundingClientRect(), d = v.duration;
      if (d > 0) v.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (d - 0.05);
    }
    tog.addEventListener("click", toggle);
    v.addEventListener("click", toggle);
    var seeking = false, wasPlaying = false;
    track.addEventListener("pointerdown", function (e) { seeking = true; wasPlaying = !v.paused; v.pause(); track.setPointerCapture(e.pointerId); seek(e); });
    track.addEventListener("pointermove", function (e) { if (seeking) seek(e); });
    var end = function () { if (!seeking) return; seeking = false; if (wasPlaying) { var p = v.play(); if (p && p.catch) p.catch(function () {}); } };
    track.addEventListener("pointerup", end); track.addEventListener("pointercancel", end);
    track.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault(); v.currentTime = Math.max(0, Math.min((v.duration || 0) - 0.05, v.currentTime + (e.key === "ArrowLeft" ? -5 : 5)));
    });
    (function tick() {
      requestAnimationFrame(tick);
      var d = v.duration > 0 ? v.duration : 0, f = d ? Math.max(0, Math.min(1, v.currentTime / d)) : 0;
      fill.style.width = (100 * f) + "%"; knob.style.left = (100 * f) + "%";
      track.setAttribute("aria-valuenow", Math.round(100 * f));
      var label = mmss(v.currentTime) + " / " + mmss(d);
      if (out._t !== label) { out._t = label; out.textContent = label; }
      var pz = v.paused; if (tog._p !== pz) { tog._p = pz; tog.textContent = pz ? "▶" : "❚❚"; tog.setAttribute("aria-label", pz ? "Play" : "Pause"); }
    })();
  })();

  // ---------- earthquake: three clips of the same length played together, with one playback bar ----------
  // carousel: the chosen scene large in the middle, the other two small and faded at the sides; a click on a side clip changes the scene
  Array.prototype.forEach.call(document.querySelectorAll("[data-quad]"), function (box) {
    var bar = box.parentNode.querySelector("[data-quad-bar]");
    if (!bar) return;
    var vs = Array.prototype.slice.call(box.querySelectorAll("video")), m = vs[0];
    var track = bar.querySelector("[data-pb-track]"), fill = bar.querySelector("[data-pb-fill]"), knob = bar.querySelector("[data-pb-knob]"), tog = bar.querySelector("[data-pb-toggle]"), out = bar.querySelector("[data-pb-time]");
    var T0 = parseFloat(box.getAttribute("data-t0")) || 0;   // time shown at the start of the clips (the earthquake clips start 0.5 s into the simulation)
    var userPaused = false, onscreen = false, seeking = false;
    function playAll() { vs.forEach(function (v) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }); }
    function pauseAll() { vs.forEach(function (v) { v.pause(); }); }
    function sync() { if (onscreen && !userPaused && !seeking) playAll(); else pauseAll(); }
    function toggle() { userPaused = !m.paused; sync(); }
    function setTime(t) { vs.forEach(function (v) { if (v.readyState > 0) v.currentTime = t; }); }
    function seek(e) {
      var r = track.getBoundingClientRect(), d = m.duration;
      if (d > 0) setTime(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (d - 0.05));
    }
    tog.addEventListener("click", toggle);
    whenNear(box, function () { vs.forEach(function (v) { if (v.preload !== "auto") { v.preload = "auto"; v.load(); } }); });   // preload="none" in the page: download near this section
    var cells = Array.prototype.slice.call(box.querySelectorAll(".quad-cell")), cur = 0, n = cells.length;
    function place() {
      cells.forEach(function (c, i) {
        var d = (i - cur + n) % n;
        c.classList.toggle("pos-c", d === 0); c.classList.toggle("pos-r", d === 1); c.classList.toggle("pos-l", d === n - 1);
      });
    }
    function go(i) { cur = (i + n) % n; place(); }
    vs.forEach(function (v, i) { v.addEventListener("click", function () { if (box.classList.contains("carousel") && i !== cur) go(i); else toggle(); }); });
    var prev = box.querySelector("[data-car-prev]"), next = box.querySelector("[data-car-next]");
    if (prev) prev.addEventListener("click", function () { go(cur - 1); });
    if (next) next.addEventListener("click", function () { go(cur + 1); });
    place();
    track.addEventListener("pointerdown", function (e) { seeking = true; pauseAll(); track.setPointerCapture(e.pointerId); seek(e); });
    track.addEventListener("pointermove", function (e) { if (seeking) seek(e); });
    var end = function () { if (seeking) { seeking = false; sync(); } };
    track.addEventListener("pointerup", end); track.addEventListener("pointercancel", end);
    track.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault(); setTime(Math.max(0, Math.min((m.duration || 0) - 0.05, m.currentTime + (e.key === "ArrowLeft" ? -0.5 : 0.5))));
    });
    m.addEventListener("seeked", function () { if (m.currentTime < 0.05) vs.forEach(function (v) { if (v !== m && v.currentTime > 0.2) v.currentTime = 0; }); });   // the first clip looped: start the others again with it
    if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { onscreen = es[es.length - 1].isIntersecting; sync(); }, { threshold: 0.15 }).observe(box);
    else { onscreen = true; sync(); }
    (function tick() {
      requestAnimationFrame(tick);
      var d = m.duration > 0 ? m.duration : 0, f = d ? Math.max(0, Math.min(1, m.currentTime / d)) : 0;
      if (!m.paused && !seeking) vs.forEach(function (v) { if (v !== m && v.readyState > 1 && Math.abs(v.currentTime - m.currentTime) > 0.12) v.currentTime = m.currentTime; });   // keep the four clips together
      fill.style.width = (100 * f) + "%"; knob.style.left = (100 * f) + "%";
      track.setAttribute("aria-valuenow", Math.round(100 * f));
      out.textContent = (T0 + m.currentTime).toFixed(1);
      var pz = m.paused; if (tog._p !== pz) { tog._p = pz; tog.textContent = pz ? "▶" : "❚❚"; tog.setAttribute("aria-label", pz ? "Play" : "Pause"); }
    })();
  });

  // ---------- humanoid (three clips) · VR (two clips): the chosen one large, the others small and faded beside it; each has its own length, the playback bar follows the large one ----------
  Array.prototype.forEach.call(document.querySelectorAll("[data-clips]"), function (box) {
    var cells = Array.prototype.slice.call(box.querySelectorAll(".quad-cell")), vs = cells.map(function (c) { return c.querySelector("video"); }), bar = box.querySelector(".playbar");
    if (!vs.length || !bar) return;
    var track = bar.querySelector("[data-pb-track]"), fill = bar.querySelector("[data-pb-fill]"), knob = bar.querySelector("[data-pb-knob]"), tog = bar.querySelector("[data-pb-toggle]"), out = bar.querySelector("[data-pb-time]");
    var v = vs[0], userPaused = false, onscreen = false, seeking = false;
    function sync() { vs.forEach(function (x) { if (onscreen && !userPaused && !(seeking && x === v)) { var p = x.play(); if (p && p.catch) p.catch(function () {}); } else x.pause(); }); }
    function toggle() { userPaused = !v.paused; sync(); }
    function place() {
      cells.forEach(function (c, i) { var n = cells.length, d = i - vs.indexOf(v); if (n > 2) { d = (d + n) % n; if (d === n - 1) d = -1; } c.classList.toggle("pos-c", d === 0); c.classList.toggle("pos-l", d < 0); c.classList.toggle("pos-r", d > 0); });
    }
    function go(x) { v = x; if (v.readyState > 0) v.currentTime = 0; userPaused = false; place(); sync(); }   // the chosen clip plays from its start
    vs.forEach(function (x) { x.addEventListener("click", function () { if (x === v) toggle(); else go(x); }); });
    place();
    whenNear(box, function () { vs.forEach(function (x) { x.preload = "auto"; x.load(); }); sync(); });
    if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { onscreen = es[es.length - 1].isIntersecting; sync(); }, { threshold: 0.15 }).observe(box);
    else { onscreen = true; sync(); }
    tog.addEventListener("click", toggle);
    function seek(e) {
      var r = track.getBoundingClientRect(), d = v.duration;
      if (d > 0) v.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (d - 0.05);
    }
    track.addEventListener("pointerdown", function (e) { seeking = true; sync(); track.setPointerCapture(e.pointerId); seek(e); });
    track.addEventListener("pointermove", function (e) { if (seeking) seek(e); });
    var end = function () { if (seeking) { seeking = false; sync(); } };
    track.addEventListener("pointerup", end); track.addEventListener("pointercancel", end);
    track.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault(); v.currentTime = Math.max(0, Math.min((v.duration || 0) - 0.05, v.currentTime + (e.key === "ArrowLeft" ? -0.5 : 0.5)));
    });
    (function tick() {
      requestAnimationFrame(tick);
      var d = v.duration > 0 ? v.duration : 0, f = d ? Math.max(0, Math.min(1, v.currentTime / d)) : 0;
      fill.style.width = (100 * f) + "%"; knob.style.left = (100 * f) + "%";
      track.setAttribute("aria-valuenow", Math.round(100 * f));
      var label = v.currentTime.toFixed(1) + " s / " + d.toFixed(1) + " s";
      if (out._t !== label) { out._t = label; out.textContent = label; }
      var pz = v.paused; if (tog._p !== pz) { tog._p = pz; tog.textContent = pz ? "▶" : "❚❚"; tog.setAttribute("aria-label", pz ? "Play" : "Pause"); }
    })();
  });

  // ---------- 4. interactive viewer: one scene at a time, loaded on request ----------
  (function () {
    var root = document.querySelector("[data-viewer]");
    if (!root) return;
    var tabs = Array.prototype.slice.call(document.querySelectorAll("[data-viewer-tabs] .tab"));
    var pristine = root.cloneNode(true), handle = null;
    function wire(tab) {                                  // prepare the (fresh) container for the scene of this tab
      var scene = tab.getAttribute("data-scene"), preview = root.querySelector("[data-viewer-preview]"), btn = root.querySelector("[data-viewer-load]");
      if (preview) { preview.src = "assets/video/viewer_" + scene + ".mp4?v=2"; auto(preview); }
      // "Look around" | "Move objects": viewer.js knows one button that switches moving on and off
      var tool = root.querySelector(".vb-tool"), look = root.querySelector("[data-viewer-look]"), hand = root.querySelector("[data-viewer-hand]"), box = root;
      tool.addEventListener("click", function (e) {
        var moving = box.classList.contains("viewer-hand");
        if (look.contains(e.target) ? !moving : hand.contains(e.target) && moving && e.isTrusted) { e.stopPropagation(); return; }   // already chosen
        if (look.contains(e.target)) hand.click();
        look.setAttribute("aria-pressed", look.contains(e.target) ? "true" : "false");
      }, true);
      var full = root.querySelector("[data-viewer-full]");
      full.hidden = !root.querySelector("[data-viewer-stage]").requestFullscreen;   // iPhones have no fullscreen for a page element
      btn.addEventListener("click", function () {
        root.classList.add("viewer-loading");
        handle = window.SceneViewer.mount(root, { base: "assets/viewer/", meta: scene + "_meta.js", onReady: function () {
          if (preview) { preview.removeAttribute("data-auto"); preview.pause(); }
        } });
      });
    }
    function select(tab) {
      tabs.forEach(function (t) { t.classList.toggle("is-active", t === tab); t.setAttribute("aria-selected", t === tab ? "true" : "false"); });
      if (handle) { handle.destroy(); handle = null; }
      var old = root.querySelector("[data-viewer-preview]");
      if (old) { old.pause(); if (io) io.unobserve(old); }
      var fresh = pristine.cloneNode(true);               // a new canvas and new controls: nothing of the previous scene stays attached
      root.parentNode.replaceChild(fresh, root);
      root = fresh;
      wire(tab);
    }
    tabs.forEach(function (t) { t.addEventListener("click", function () { if (t.getAttribute("aria-selected") !== "true") select(t); }); });
    if (tabs.length) { tabs[0].setAttribute("aria-selected", "true"); wire(tabs[0]); }
  })();
})();
