/* Charts for the results section: the main results table of the paper as small horizontal bar charts.
   Plain script and inline SVG (no library, no network), so that it also runs from file://. The numbers come from charts_data.js. */
(function () {
  "use strict";
  var D = window.__chartData, root = document.querySelector("[data-charts]");
  if (!D || !root) return;
  // one chart per measure; "state": the measure exists before (A) and after (S) the simulation
  var METRICS = [
    { key: "comp", title: "Completeness", unit: " cm", lower: true, state: true },
    { key: "r3", title: "Recall@3 cm", unit: "", state: true },
    { key: "r5", title: "Recall@5 cm", unit: "", state: true },
    { key: "stable", title: "Stable@5", unit: " %", state: false, when: "A → S" },
    { key: "psnr", title: "PSNR", unit: " dB", state: true },
    { key: "ssim", title: "SSIM", unit: "", state: true },
    { key: "lpips", title: "LPIPS", unit: "", lower: true, state: true },
    { key: "recall", title: "Instance recall", unit: " %", state: false, when: "A" }
  ];
  var TABLES = ["all", "scannetpp", "seasoned"];
  var NARROW = window.matchMedia("(max-width: 480px)");  // the same query as in style.css
  var dataset = "all", state = "A";                    // chosen with the buttons above the charts
  function esc(t) { return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"); }
  function tag(name, attrs, text) {                     // SVG markup as text: the HTML parser puts it in the SVG namespace
    var a = "";
    for (var k in attrs) a += " " + k + '="' + esc(attrs[k]) + '"';
    return "<" + name + a + (text == null ? "/>" : ">" + esc(text) + "</" + name + ">");
  }
  function values(m, st) { var d = D[dataset]; return m.state ? d[st][m.key] : d[m.key]; }
  function signed(x, dec) { return (x > 0 ? "+" : x < 0 ? "−" : "±") + Math.abs(x).toFixed(dec); }
  function draw() {
    root.textContent = "";
    var d = D[dataset];
    METRICS.forEach(function (m) {
      var raw = values(m, state), v = raw.map(parseFloat), dec = raw[0].indexOf(".") < 0 ? 0 : raw[0].length - raw[0].indexOf(".") - 1;
      var all = m.state ? d.A[m.key].concat(d.S[m.key]).map(parseFloat) : v;       // one scale for A and S, so that switching shows the change
      var max = Math.max.apply(null, all), best = m.lower ? Math.min.apply(null, v) : Math.max.apply(null, v);
      var card = document.createElement("div"), h = document.createElement("h3"), sub = document.createElement("p"), tip = document.createElement("div");
      card.className = "chart"; sub.className = "dir"; tip.className = "chart-tip"; tip.hidden = true;
      h.textContent = m.title + (m.unit ? " (" + m.unit.trim() + ")" : "");
      sub.textContent = (m.lower ? "lower is better" : "higher is better") + " · " + (m.state ? state : m.when);
      var N = NARROW.matches, W = N ? 156 : 204, ROW = 24, X0 = N ? 68 : 76, LEN = W - X0 - (N ? 32 : 40), H = ROW * v.length + 6;   // drawn close to 1:1 in a four-column grid (two columns on a phone), so the 11.5px labels keep their size
      var parts = [tag("line", { class: "axis", x1: X0, x2: X0, y1: 2, y2: H - 4 })];
      v.forEach(function (x, i) {
        var y = 3 + i * ROW, w = Math.max(1.5, LEN * x / max), ours = d.methods[i] === "Ours", r = Math.min(4, w), by = y + 4, bh = ROW - 10;
        parts.push(tag("text", { class: "name" + (ours ? " ours" : ""), x: X0 - 8, y: y + ROW / 2 + 3, "text-anchor": "end" }, d.methods[i]));
        // bar: square at the baseline, rounded at the data end
        parts.push(tag("path", { class: "bar" + (ours ? " ours" : ""), d: "M" + X0 + " " + by + "h" + (w - r) + "a" + r + " " + r + " 0 0 1 " + r + " " + r + "v" + (bh - 2 * r) + "a" + r + " " + r + " 0 0 1 " + (-r) + " " + r + "h" + (-(w - r)) + "z" }));
        parts.push(tag("text", { class: x === best ? "best" : "", x: X0 + w + 6, y: y + ROW / 2 + 3 }, raw[i]));
        parts.push(tag("rect", { class: "hit", "data-i": i, x: 0, y: y, width: W, height: ROW }));
      });
      var holder = document.createElement("div");
      holder.innerHTML = tag("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": m.title + ", " + d.label + ": " + d.methods.map(function (n, i) { return n + " " + raw[i]; }).join(", ") }, "").replace("></svg>", ">" + parts.join("") + "</svg>");
      var svg = holder.firstChild;
      Array.prototype.forEach.call(svg.querySelectorAll(".hit"), function (hit) {
        var i = +hit.getAttribute("data-i");
        hit.addEventListener("mousemove", function (e) {
          var b = card.getBoundingClientRect(), lines = [d.methods[i] + " · " + m.title];
          // what the bar does not show: the value in the other state and the change, and the difference to our method
          if (m.state) {
            var a0 = parseFloat(d.A[m.key][i]), s0 = parseFloat(d.S[m.key][i]);
            lines.push("before simulation " + d.A[m.key][i] + m.unit + " → after " + d.S[m.key][i] + m.unit + " (" + signed(s0 - a0, dec) + ")");
          }
          var oi = d.methods.indexOf("Ours");
          if (i !== oi && oi >= 0) lines.push(signed(v[i] - v[oi], dec) + m.unit + " compared with ours");
          tip.innerHTML = lines.map(esc).join("<br>");
          tip.style.left = Math.max(110, Math.min(b.width - 110, e.clientX - b.left)) + "px"; tip.style.top = (e.clientY - b.top - 10) + "px";
          tip.hidden = false;
        });
        hit.addEventListener("mouseleave", function () { tip.hidden = true; });
      });
      card.appendChild(h); card.appendChild(sub); card.appendChild(svg); card.appendChild(tip);
      root.appendChild(card);
    });
    table();
  }
  // the same numbers as tables (all columns of the paper table: the average over all scenes and each dataset)
  function table() {
    var box = document.querySelector("[data-chart-table]");
    if (!box || box.firstChild) return;
    var G = ["comp", "r3", "r5"], P = ["psnr", "ssim", "lpips"];
    box.innerHTML = TABLES.map(function (key) {
      var d = D[key];
      var head = "<thead><tr><th rowspan='2'>" + d.label + "</th><th colspan='3'>Geometry (A)</th><th colspan='3'>Geometry (S)</th><th colspan='3'>Appearance (A)</th><th colspan='3'>Appearance (S)</th><th rowspan='2'>Stable@5 &uarr;</th><th rowspan='2'>Instance recall &uarr;</th></tr><tr>" +
        "<th>Comp. &darr;</th><th>R@3 &uarr;</th><th>R@5 &uarr;</th><th>Comp. &darr;</th><th>R@3 &uarr;</th><th>R@5 &uarr;</th><th>PSNR &uarr;</th><th>SSIM &uarr;</th><th>LPIPS &darr;</th><th>PSNR &uarr;</th><th>SSIM &uarr;</th><th>LPIPS &darr;</th></tr></thead>";
      var rows = d.methods.map(function (n, i) {
        var c = [n];
        [["A", G], ["S", G], ["A", P], ["S", P]].forEach(function (g) { g[1].forEach(function (k) { c.push(d[g[0]][k][i]); }); });
        c.push(d.stable[i], d.recall[i]);
        return "<tr" + (n === "Ours" ? " class='ours'" : "") + "><td>" + c.join("</td><td>") + "</td></tr>";
      }).join("");
      return "<table>" + head + "<tbody>" + rows + "</tbody></table>";
    }).join("");
  }
  function seg(sel, set) {
    var group = document.querySelector(sel);
    if (!group) return;
    var bs = Array.prototype.slice.call(group.querySelectorAll("button"));
    bs.forEach(function (b) {
      b.setAttribute("aria-pressed", b.classList.contains("is-active") ? "true" : "false");
      b.addEventListener("click", function () {
        bs.forEach(function (x) { x.classList.toggle("is-active", x === b); x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
        set(b.getAttribute("data-value")); draw();
      });
    });
  }
  seg("[data-chart-dataset]", function (v) { dataset = v; });
  seg("[data-chart-state]", function (v) { state = v; });
  if (NARROW.addEventListener) NARROW.addEventListener("change", draw);
  draw();

  // ---------- slide show: share of our objects that stay in place after 10 s of gravity (Stable@5, all ten scenes) ----------
  (function () {
    var d = D.all;
    Array.prototype.forEach.call(document.querySelectorAll("[data-stay-pct]"), function (e) { e.textContent = Math.round(parseFloat(d.stable[d.methods.indexOf("Ours")])) + " %"; });
  })();
})();
