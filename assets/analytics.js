// Google Analytics events for the interactive parts of the page. Only measures, never changes what the page does.
// gtag exists only on the public address (see index.html), so local previews send nothing.
// Each event is sent once per page load and detail (scene, baseline or mode), so the counts are not inflated by repeated presses.
(function () {
  if (typeof window.gtag !== "function") return;
  var sent = {};
  function send(name, detail) {
    var key = name + "|" + (detail || "");
    if (sent[key]) return;
    sent[key] = true;
    window.gtag("event", name, detail ? { demo_detail: detail } : {});
  }
  function text(el) { return el ? el.textContent.trim() : ""; }
  function scene(tabs) { return text(document.querySelector("[" + tabs + "] .tab.is-active")); }

  // capture phase on the document: the viewer is replaced on every scene change, and some handlers stop the event
  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("button");
    if (!t || t.classList.contains("is-active")) return;          // pressing what is already chosen is not counted
    if (t.matches("[data-viewer-load]")) send("viewer_load", scene("data-viewer-tabs"));
    else if (t.matches("[data-viewer-hand]")) send("viewer_move_objects", scene("data-viewer-tabs"));
    else if (t.matches("[data-compare-tabs] .tab")) send("compare_scene", text(t));
    else if (t.matches("[data-cmp-pick] button")) send("compare_baseline", text(t));
    else if (t.matches("[data-sim-tabs] .tab")) send("physics_scene", text(t));
    else if (t.matches("[data-sim-pick] button")) send("physics_baseline", text(t));
  }, true);

  document.addEventListener("change", function (e) {
    if (e.target.matches("[data-viewer-mode]")) send("viewer_mode", e.target.value);
  }, true);

  // real photo vs. render: the divider was pressed or dragged
  document.addEventListener("pointerdown", function (e) {
    if (e.target.closest && e.target.closest("[data-compare] .cmp-cell")) send("compare_slider", scene("data-compare-tabs"));
  }, true);

  // the viewer finished loading (compare with viewer_load to see how many gave up)
  var viewer = window.SceneViewer;
  if (viewer && viewer.mount) {
    var mount = viewer.mount;
    viewer.mount = function (root, opts) {
      var name = scene("data-viewer-tabs"), ready = opts && opts.onReady;
      if (opts) opts.onReady = function () {
        send("viewer_ready", name);
        if (ready) return ready.apply(this, arguments);
      };
      return mount.apply(this, arguments);
    };
  }

  // BibTeX copied (selected by hand)
  document.addEventListener("copy", function () {
    var s = window.getSelection(), box = document.querySelector(".bibtex");
    if (s && s.rangeCount && box && s.getRangeAt(0).intersectsNode(box)) send("bibtex_copy");
  });

  // YouTube intro: a press inside the embedded player moves the focus to it (the page cannot see the press itself)
  var yt = document.querySelector(".yt-wrap iframe");
  window.addEventListener("blur", function () {
    setTimeout(function () { if (yt && document.activeElement === yt) send("intro_video_play"); }, 0);
  });
})();
