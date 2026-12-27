/* Interactive scene viewer (WebGL2).
   Default: instance meshes in per-instance pastel colors over gray background planes.
   Optional: object Gaussians over textured background planes (a reduced, lower-quality web preview).
   Objects can be dragged in "move objects" mode.
   Works from file:// (no fetch, no ES modules): data arrives through <script> tags as base64.
   Usage: var v = SceneViewer.mount(containerElement, { base: "assets/viewer/", meta: "<scene>_meta.js" }); v.destroy() before mounting another scene. */
(function () {
  "use strict";

  var COV_K = 250000.0;            // covariance is stored as half floats in units of (2 mm)^2

  // ---------- small vector / matrix helpers (column-major 4x4) ----------
  function perspective(fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2), m = new Float32Array(16);
    m[0] = f / aspect; m[5] = f; m[10] = (far + near) / (near - far); m[11] = -1; m[14] = 2 * far * near / (near - far);
    return m;
  }
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function norm(a) { var l = Math.sqrt(dot(a, a)) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
  function lookAt(eye, target, up) {       // camera looks down -z, x right, y up
    var z = norm(sub(eye, target)), x = norm(cross(up, z)), y = cross(z, x), m = new Float32Array(16);
    m[0] = x[0]; m[4] = x[1]; m[8] = x[2]; m[12] = -dot(x, eye);
    m[1] = y[0]; m[5] = y[1]; m[9] = y[2]; m[13] = -dot(y, eye);
    m[2] = z[0]; m[6] = z[1]; m[10] = z[2]; m[14] = -dot(z, eye);
    m[15] = 1;
    return m;
  }

  // ---------- float32 -> float16 bits ----------
  var _f32 = new Float32Array(1), _i32 = new Int32Array(_f32.buffer);
  function toHalf(v) {
    _f32[0] = v > 65000 ? 65000 : (v < -65000 ? -65000 : v);
    var x = _i32[0], bits = (x >> 16) & 0x8000, m = (x >> 12) & 0x07ff, e = (x >> 23) & 0xff;
    if (e < 103) return bits;                                   // too small: signed zero
    if (e < 113) { m |= 0x0800; return bits | ((m >> (114 - e)) + ((m >> (113 - e)) & 1)); }   // subnormal half
    bits |= ((e - 112) << 10) | (m >> 1);
    return bits + (m & 1);                                      // round to nearest
  }

  // ---------- decode the packed instance meshes ----------
  // bytes: vertices u16x3 [nv] (objects one after another) | faces u16x3 [nf] (vertex numbers inside the object)
  // -> pos float32x3, col u8x4 (pastel color of the instance), obj u16 (object number), idx u32 (scene-wide), per-object ranges and boxes
  function decodeMesh(bytes, info) {
    var NV = info.nv, NF = info.nf;
    if (bytes.length !== NV * 6 + NF * 6) throw new Error("mesh data size mismatch");
    var q = new Uint16Array(bytes.buffer.slice(0, NV * 6)), f = new Uint16Array(bytes.buffer.slice(NV * 6, NV * 6 + NF * 6));
    var pos = new Float32Array(NV * 3), col = new Uint8Array(NV * 4), obj = new Uint16Array(NV), idx = new Uint32Array(NF * 3);
    var lo = info.lo, hi = info.hi, s = [(hi[0] - lo[0]) / 65535, (hi[1] - lo[1]) / 65535, (hi[2] - lo[2]) / 65535];
    var objs = [], v0 = 0, f0 = 0, k, i;
    for (k = 0; k < info.objects.length; k++) {
      var o = info.objects[k], c = info.palette[o.c], bb = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], cen = [0, 0, 0];
      for (i = v0; i < v0 + o.nv; i++) {
        for (var d = 0; d < 3; d++) {
          var x = lo[d] + q[3 * i + d] * s[d];
          pos[3 * i + d] = x; cen[d] += x / o.nv; if (x < bb[d]) bb[d] = x; if (x > bb[d + 3]) bb[d + 3] = x;
        }
        col[4 * i] = Math.round(c[0] * 255); col[4 * i + 1] = Math.round(c[1] * 255); col[4 * i + 2] = Math.round(c[2] * 255); col[4 * i + 3] = 255;
        obj[i] = k;
      }
      for (i = 3 * f0; i < 3 * (f0 + o.nf); i++) idx[i] = f[i] + v0;
      objs.push({ name: o.name, f0: f0, nf: o.nf, v0: v0, nv: o.nv, fixed: !!o.fixed, box: bb, cen: cen });
      v0 += o.nv; f0 += o.nf;
    }
    return { pos: pos, col: col, obj: obj, idx: idx, objects: objs };
  }

  // ---------- decode the packed splats into the GPU texture layout ----------
  // bytes: pos u16x3 [N] | scale u8x3 [N] | quat u8x4 (w x y z) [N] | rgba u8x4 [N]
  // texture: RGBA32UI, 2 texels per splat: (x, y, z as float bits, rgba) and (cov00|cov01, cov02|cov11, cov12|cov22 as half floats, object number)
  // objOf: per-object splat counts in storage order, already mapped to object numbers
  function decodeSplats(bytes, info, texW, objOf) {
    var N = info.n, o1 = N * 6, o2 = o1 + N * 3, o3 = o2 + N * 4;
    if (bytes.length !== o3 + N * 4) throw new Error("splat data size mismatch");
    var pos16 = new Uint16Array(bytes.buffer.slice(0, o1));
    var rows = Math.ceil(N / (texW / 2)), tex = new Uint32Array(texW * rows * 4), texF = new Float32Array(tex.buffer);
    var pos = new Float32Array(N * 3), oid = new Uint16Array(N);
    var lo = info.lo, hi = info.hi, sx = (hi[0] - lo[0]) / 65535, sy = (hi[1] - lo[1]) / 65535, sz = (hi[2] - lo[2]) / 65535;
    var slo = info.s_lo, sst = (info.s_hi - info.s_lo) / 255, lut = new Float32Array(256), i;
    for (i = 0; i < 256; i++) { var s = Math.exp(slo + i * sst); lut[i] = s * s * COV_K; }
    if (objOf) { var p = 0; for (var k = 0; k < objOf.length; k++) { for (i = 0; i < objOf[k].n; i++) oid[p++] = objOf[k].id; } }
    for (i = 0; i < N; i++) {
      var x = lo[0] + pos16[3 * i] * sx, y = lo[1] + pos16[3 * i + 1] * sy, z = lo[2] + pos16[3 * i + 2] * sz;
      pos[3 * i] = x; pos[3 * i + 1] = y; pos[3 * i + 2] = z;
      var qw = (bytes[o2 + 4 * i] - 127.5) / 127.5, qx = (bytes[o2 + 4 * i + 1] - 127.5) / 127.5,
          qy = (bytes[o2 + 4 * i + 2] - 127.5) / 127.5, qz = (bytes[o2 + 4 * i + 3] - 127.5) / 127.5;
      var ql = Math.sqrt(qw * qw + qx * qx + qy * qy + qz * qz) || 1;
      qw /= ql; qx /= ql; qy /= ql; qz /= ql;
      var r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - qw * qz), r02 = 2 * (qx * qz + qw * qy),
          r10 = 2 * (qx * qy + qw * qz), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - qw * qx),
          r20 = 2 * (qx * qz - qw * qy), r21 = 2 * (qy * qz + qw * qx), r22 = 1 - 2 * (qx * qx + qy * qy);
      var d0 = lut[bytes[o1 + 3 * i]], d1 = lut[bytes[o1 + 3 * i + 1]], d2 = lut[bytes[o1 + 3 * i + 2]];
      var c00 = r00 * r00 * d0 + r01 * r01 * d1 + r02 * r02 * d2, c01 = r00 * r10 * d0 + r01 * r11 * d1 + r02 * r12 * d2,
          c02 = r00 * r20 * d0 + r01 * r21 * d1 + r02 * r22 * d2, c11 = r10 * r10 * d0 + r11 * r11 * d1 + r12 * r12 * d2,
          c12 = r10 * r20 * d0 + r11 * r21 * d1 + r12 * r22 * d2, c22 = r20 * r20 * d0 + r21 * r21 * d1 + r22 * r22 * d2;
      var t = 8 * i;
      texF[t] = x; texF[t + 1] = y; texF[t + 2] = z;
      tex[t + 3] = (bytes[o3 + 4 * i] | (bytes[o3 + 4 * i + 1] << 8) | (bytes[o3 + 4 * i + 2] << 16) | (bytes[o3 + 4 * i + 3] << 24)) >>> 0;
      tex[t + 4] = (toHalf(c00) | (toHalf(c01) << 16)) >>> 0;
      tex[t + 5] = (toHalf(c02) | (toHalf(c11) << 16)) >>> 0;
      tex[t + 6] = (toHalf(c12) | (toHalf(c22) << 16)) >>> 0;
      tex[t + 7] = oid[i];
    }
    return { tex: tex, rows: rows, pos: pos, oid: oid };
  }

  // ---------- depth sort (back to front), 16-bit counting sort; objects may carry a translation ----------
  function sortSource() {
    var pos = null, oid = null, off = null, N = 0;
    function run(v) {
      var depth = new Float32Array(N), mn = Infinity, mx = -Infinity, i, z, doff = null;
      if (oid && off) {
        doff = new Float32Array(off.length / 3);
        for (i = 0; i < doff.length; i++) doff[i] = v[0] * off[3 * i] + v[1] * off[3 * i + 1] + v[2] * off[3 * i + 2];
      }
      for (i = 0; i < N; i++) {
        z = v[0] * pos[3 * i] + v[1] * pos[3 * i + 1] + v[2] * pos[3 * i + 2];
        if (doff) z += doff[oid[i]];
        depth[i] = z; if (z < mn) mn = z; if (z > mx) mx = z;
      }
      var sc = 65535 / ((mx - mn) || 1), counts = new Uint32Array(65536), keys = new Uint16Array(N);
      for (i = 0; i < N; i++) { var k = ((depth[i] - mn) * sc) | 0; keys[i] = k; counts[k]++; }
      var starts = new Uint32Array(65536), acc = 0;
      for (i = 0; i < 65536; i++) { starts[i] = acc; acc += counts[i]; }
      var out = new Uint32Array(N);
      for (i = 0; i < N; i++) out[starts[keys[i]]++] = i;
      return out;
    }
    self.onmessage = function (e) {
      var d = e.data;
      if (d.pos) { pos = d.pos; oid = d.oid || null; N = pos.length / 3; return; }
      if (d.off) { off = d.off; return; }
      var out = run(d.v);
      self.postMessage({ order: out, id: d.id }, [out.buffer]);
    };
    return run;      // used directly when no worker is available
  }

  // ---------- ray casting for picking ----------
  function rayBox(o, d, b, t) {                    // slab test against box b = [min xyz, max xyz] moved by t
    var t0 = 0, t1 = Infinity;
    for (var i = 0; i < 3; i++) {
      var inv = 1 / d[i], a = (b[i] + t[i] - o[i]) * inv, c = (b[i + 3] + t[i] - o[i]) * inv;
      if (a > c) { var s = a; a = c; c = s; }
      if (a > t0) t0 = a; if (c < t1) t1 = c;
      if (t0 > t1) return false;
    }
    return true;
  }
  function pick(mesh, off, o, d) {                 // nearest object hit by the ray: { id, t } or null
    var best = null, pos = mesh.pos, idx = mesh.idx;
    for (var k = 0; k < mesh.objects.length; k++) {
      var ob = mesh.objects[k], tr = [off[4 * k], off[4 * k + 1], off[4 * k + 2]];
      if (off[4 * k + 3] > 0.5 || !rayBox(o, d, ob.box, tr)) continue;
      var ox = o[0] - tr[0], oy = o[1] - tr[1], oz = o[2] - tr[2];
      for (var f = 3 * ob.f0, fe = 3 * (ob.f0 + ob.nf); f < fe; f += 3) {
        var a = 3 * idx[f], b = 3 * idx[f + 1], c = 3 * idx[f + 2];
        var e1x = pos[b] - pos[a], e1y = pos[b + 1] - pos[a + 1], e1z = pos[b + 2] - pos[a + 2];
        var e2x = pos[c] - pos[a], e2y = pos[c + 1] - pos[a + 1], e2z = pos[c + 2] - pos[a + 2];
        var px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
        var det = e1x * px + e1y * py + e1z * pz;
        if (det > -1e-12 && det < 1e-12) continue;
        var inv = 1 / det, tx = ox - pos[a], ty = oy - pos[a + 1], tz = oz - pos[a + 2];
        var u = (tx * px + ty * py + tz * pz) * inv;
        if (u < 0 || u > 1) continue;
        var qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
        var v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        var t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t > 0.02 && (!best || t < best.t)) best = { id: k, t: t };
      }
    }
    return best;
  }

  // ---------- shaders ----------
  var VS_SPLAT = [
    "#version 300 es",
    "precision highp float; precision highp int;",
    "uniform highp usampler2D u_tex;",
    "uniform highp sampler2D u_off;",
    "uniform highp sampler2D u_fx;",                  // story mode only: per object (x: drawn below this height, y: Gaussians below this height, z: glow)
    "uniform int u_useFx;",
    "uniform mat4 u_view, u_proj;",
    "uniform vec2 u_focal, u_viewport;",
    "in vec2 a_quad; in uint a_index;",
    "out vec4 v_col; out vec2 v_q;",
    "void main() {",
    "  ivec2 tc = ivec2(int((a_index & 1023u) << 1u), int(a_index >> 10u));",
    "  uvec4 t0 = texelFetch(u_tex, tc, 0);",
    "  uvec4 t1 = texelFetch(u_tex, tc + ivec2(1, 0), 0);",
    "  vec4 mv = texelFetch(u_off, ivec2(int(t1.w), 0), 0);",
    "  vec4 cam = u_view * vec4(uintBitsToFloat(t0.xyz) + mv.xyz, 1.0);",
    "  vec4 clip = u_proj * cam;",
    "  gl_Position = vec4(0.0, 0.0, 2.0, 1.0);",
    "  v_col = vec4(0.0); v_q = vec2(0.0);",
    "  if (u_useFx == 1) { vec4 fx = texelFetch(u_fx, ivec2(int(t1.w), 0), 0); float z0 = uintBitsToFloat(t0.z); if (z0 > fx.y || z0 > fx.x) return; }",
    "  if (mv.w > 0.5 || cam.z > -0.05) return;",
    "  float lim = 1.3 * clip.w;",
    "  if (abs(clip.x) > lim || abs(clip.y) > lim) return;",
    "  vec2 h0 = unpackHalf2x16(t1.x), h1 = unpackHalf2x16(t1.y), h2 = unpackHalf2x16(t1.z);",
    "  vec3 w0 = vec3(u_view[0][0], u_view[1][0], u_view[2][0]);",
    "  vec3 w1 = vec3(u_view[0][1], u_view[1][1], u_view[2][1]);",
    "  vec3 w2 = vec3(u_view[0][2], u_view[1][2], u_view[2][2]);",
    "  float iz = 1.0 / cam.z;",
    "  vec3 j0 = u_focal.x * (-iz * w0 + cam.x * iz * iz * w2);",
    "  vec3 j1 = u_focal.y * (-iz * w1 + cam.y * iz * iz * w2);",
    "  vec3 s0 = vec3(h0.x * j0.x + h0.y * j0.y + h1.x * j0.z, h0.y * j0.x + h1.y * j0.y + h2.x * j0.z, h1.x * j0.x + h2.x * j0.y + h2.y * j0.z);",
    "  vec3 s1 = vec3(h0.x * j1.x + h0.y * j1.y + h1.x * j1.z, h0.y * j1.x + h1.y * j1.y + h2.x * j1.z, h1.x * j1.x + h2.x * j1.y + h2.y * j1.z);",
    "  float a = dot(j0, s0) / " + COV_K.toFixed(1) + " + 0.3, b = dot(j0, s1) / " + COV_K.toFixed(1) + ", d = dot(j1, s1) / " + COV_K.toFixed(1) + " + 0.3;",
    "  float mid = 0.5 * (a + d), rad = length(vec2(0.5 * (a - d), b));",
    "  float l1 = mid + rad, l2 = max(mid - rad, 0.05);",
    "  vec2 v1 = abs(b) < 1e-6 * l1 ? (a >= d ? vec2(1.0, 0.0) : vec2(0.0, 1.0)) : normalize(vec2(b, l1 - a));",
    "  vec2 ax1 = min(sqrt(2.0 * l1), 1024.0) * v1, ax2 = min(sqrt(2.0 * l2), 1024.0) * vec2(-v1.y, v1.x);",
    "  v_col = vec4(float(t0.w & 255u), float((t0.w >> 8u) & 255u), float((t0.w >> 16u) & 255u), float(t0.w >> 24u)) / 255.0;",
    "  v_q = a_quad;",
    "  gl_Position = vec4(clip.xy / clip.w + (a_quad.x * ax1 + a_quad.y * ax2) * 2.0 / u_viewport, clip.z / clip.w, 1.0);",
    "}"].join("\n");
  var FS_SPLAT = [
    "#version 300 es",
    "precision highp float;",
    "in vec4 v_col; in vec2 v_q;",
    "out vec4 o;",
    "void main() {",
    "  float A = -dot(v_q, v_q);",
    "  if (A < -4.0) discard;",
    "  float B = exp(A) * v_col.a;",
    "  o = vec4(B * v_col.rgb, B);",
    "}"].join("\n");
  // background planes: a textured quad; u_tint.a > 0.5 replaces the texture color by u_tint.rgb (the texture still gives the shape)
  var VS_PLANE = [
    "#version 300 es",
    "precision highp float;",
    "uniform mat4 u_view, u_proj;",
    "in vec3 a_pos; in vec2 a_uv;",
    "out vec2 v_uv;",
    "void main() { v_uv = a_uv; gl_Position = u_proj * u_view * vec4(a_pos, 1.0); }"].join("\n");
  var FS_PLANE = [
    "#version 300 es",
    "precision highp float;",
    "uniform sampler2D u_img;",
    "uniform vec4 u_tint;",
    "in vec2 v_uv;",
    "out vec4 o;",
    "void main() { vec4 c = texture(u_img, v_uv); if (c.a < 0.5) discard; o = vec4(mix(c.rgb, u_tint.rgb, u_tint.a), 1.0); }"].join("\n");   // u_tint.a: 1 = tint, 0 = texture, between: a blend (story mode)
  // Structure Graph edges (story mode): one screen-space quad per edge, from a (child) towards b (parent) up to the fraction a_r, drawn over everything
  var VS_LINE = [
    "#version 300 es",
    "precision highp float;",
    "uniform mat4 u_view, u_proj;",
    "uniform vec2 u_viewport;",
    "uniform float u_w;",
    "in vec2 a_quad; in vec3 a_a; in vec3 a_b; in vec3 a_col; in float a_r;",
    "out vec3 v_col; out float v_y; out float v_r;",
    "void main() {",
    "  v_col = a_col; v_y = a_quad.y; v_r = a_r;",
    "  vec4 pa = u_proj * u_view * vec4(a_a, 1.0), pb = u_proj * u_view * vec4(mix(a_a, a_b, a_r), 1.0);",
    "  if (a_r <= 0.0 || pa.w < 0.05 || pb.w < 0.05) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }",
    "  vec2 sa = pa.xy / pa.w, sb = pb.xy / pb.w, d = (sb - sa) * u_viewport;",
    "  float L = length(d);",
    "  vec2 n = L > 1e-3 ? vec2(-d.y, d.x) / L : vec2(0.0, 1.0);",
    "  gl_Position = vec4(mix(sa, sb, a_quad.x) + n * a_quad.y * u_w / u_viewport, 0.0, 1.0);",
    "}"].join("\n");
  var FS_LINE = [
    "#version 300 es",
    "precision highp float;",
    "uniform float u_alpha;",
    "in vec3 v_col; in float v_y; in float v_r;",
    "out vec4 o;",
    "void main() { float a = u_alpha * clamp(1.6 * (1.0 - abs(v_y)), 0.0, 1.0); o = vec4(v_col * a, a); }"].join("\n");
  // instance meshes: flat shading from screen-space derivatives, brightness 0.6 + 0.4 |n . L| as in the paper figures
  var VS_OBJ = [
    "#version 300 es",
    "precision highp float; precision highp int;",
    "uniform highp sampler2D u_off;",
    "uniform highp sampler2D u_fx;",
    "uniform mat4 u_view, u_proj;",
    "uniform int u_sel;",
    "in vec3 a_pos; in vec4 a_col; in uint a_obj;",
    "out vec3 v_w; out vec3 v_c; out float v_z0; flat out vec4 v_fx;",
    "void main() {",
    "  vec4 mv = texelFetch(u_off, ivec2(int(a_obj), 0), 0);",
    "  v_fx = texelFetch(u_fx, ivec2(int(a_obj), 0), 0); v_z0 = a_pos.z;",
    "  v_w = a_pos + mv.xyz;",
    "  v_c = int(a_obj) == u_sel ? mix(a_col.rgb, vec3(1.0), 0.35) : a_col.rgb;",
    "  gl_Position = mv.w > 0.5 ? vec4(0.0, 0.0, 2.0, 1.0) : u_proj * u_view * vec4(v_w, 1.0);",
    "}"].join("\n");
  var FS_OBJ = [
    "#version 300 es",
    "precision highp float;",
    "uniform vec3 u_light;",
    "uniform float u_shade;",                       // 1: pastel instance colors with the figure shading, 0: vertex colors as they are (their lighting is already in the colors)
    "uniform vec3 u_glow;",
    "in vec3 v_w; in vec3 v_c; in float v_z0; flat in vec4 v_fx;",
    "out vec4 o;",
    "void main() {",
    "  if (v_z0 > v_fx.x || v_z0 < v_fx.y) discard;",   // story mode: not built up to here yet / already shown as Gaussians (defaults keep everything)
    "  vec3 n = normalize(cross(dFdx(v_w), dFdy(v_w)));",
    "  vec3 c = v_c * mix(1.0, 0.6 + 0.4 * abs(dot(n, u_light)), u_shade);",
    "  float band = v_fx.z * clamp(max(1.0 - (v_fx.x - v_z0) / 0.05, 1.0 - (v_z0 - v_fx.y) / 0.05), 0.0, 1.0);",
    "  o = vec4(mix(c, u_glow, band), 1.0);",
    "}"].join("\n");

  // gap filling: the scene is drawn into an offscreen buffer (premultiplied, cleared to alpha 0); a background pixel is a gap when the scene lies
  // on both sides of it along most directions within u_r pixels, and then takes the colors of the nearest scene pixels around it (inverse-square distance weights).
  // Background pixels outside the scene keep the page color, so a zoomed-out room still sits on the page background.
  var VS_FILL = [
    "#version 300 es",
    "void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }"].join("\n");
  var FS_FILL = [
    "#version 300 es",
    "precision highp float;",
    "uniform sampler2D u_scene;",
    "uniform vec3 u_clear;",
    "uniform float u_r;",
    "out vec4 o;",
    "void main() {",
    "  ivec2 sz = textureSize(u_scene, 0), p = ivec2(gl_FragCoord.xy);",
    "  vec4 s = texelFetch(u_scene, p, 0);",
    "  if (s.a > 0.999) { o = vec4(s.rgb, 1.0); return; }",
    "  vec3 acc = vec3(0.0); float wsum = 0.0; float hit[16];",
    "  for (int i = 0; i < 16; i++) {",
    "    float an = float(i) * 0.39269908, t = 0.0; vec2 d = vec2(cos(an), sin(an)); hit[i] = 0.0;",
    "    for (int k = 1; k <= 12; k++) {",
    "      ivec2 q = p + ivec2(round(d * u_r * float(k) / 12.0));",
    "      if (q.x < 0 || q.y < 0 || q.x >= sz.x || q.y >= sz.y) break;",
    "      vec4 c = texelFetch(u_scene, q, 0);",
    "      if (c.a > 0.5) { float r = u_r * float(k) / 12.0, w = 1.0 / (r * r); acc += c.rgb / c.a * w; wsum += w; hit[i] = 1.0; break; }",
    "    }",
    "  }",
    "  float pairs = 0.0;",
    "  for (int i = 0; i < 8; i++) pairs += hit[i] * hit[i + 8];",
    "  vec3 bg = pairs >= 6.0 ? acc / wsum : u_clear;",
    "  o = vec4(s.rgb + (1.0 - s.a) * bg, 1.0);",
    "}"].join("\n");

  function program(gl, vs, fs) {
    function sh(type, src) {
      var s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    }
    var p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }
  function uniforms(gl, p, names) { var u = {}; names.forEach(function (n) { u[n] = gl.getUniformLocation(p, n); }); return u; }

  function b64bytes(s) {
    var bin = atob(s), n = bin.length, out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function joinChunks(list) {
    var parts = list.map(b64bytes), total = 0, i;
    for (i = 0; i < parts.length; i++) total += parts[i].length;
    var bytes = new Uint8Array(total), ofs = 0;
    for (i = 0; i < parts.length; i++) { bytes.set(parts[i], ofs); ofs += parts[i].length; }
    return bytes;
  }
  function loadScript(src, cb, fail) {
    var el = document.createElement("script");
    el.src = src; el.onload = function () { cb(); }; el.onerror = function () { fail(new Error("cannot load " + src)); };
    document.head.appendChild(el);
  }

  // ---------- viewer ----------
  function mount(root, opt) {
    var status = root.querySelector("[data-viewer-status]"), canvas = root.querySelector("canvas");
    function say(t) { if (status) { status.textContent = t; status.style.display = t ? "" : "none"; } }
    function fail(e) { say("The interactive viewer could not start (" + (e && e.message ? e.message : e) + ")."); root.classList.add("viewer-failed"); }
    var gl = canvas.getContext("webgl2", { antialias: true, alpha: false, powerPreference: "high-performance" });
    if (!gl) { fail(new Error("WebGL2 is not available in this browser")); return { destroy: function () {} }; }
    var store = {}, dead = false, cleanup = [], dbg = null;
    window.__viewerChunk = function (group, i, s) { (store[group] = store[group] || [])[i] = s; };
    function loadGroup(names, label, done) {
      var k = 0;
      (function next() {
        if (dead) return;
        if (k === names.length) { setTimeout(function () { if (!dead) done(); }, 30); return; }
        say(label + " … " + Math.round(100 * k / names.length) + " %");
        loadScript(opt.base + names[k++], next, fail);
      })();
    }
    say("Loading scene data …");
    loadScript(opt.base + opt.meta, function () {
      if (dead) return;
      var meta = window.__viewerMeta;
      loadGroup(meta.mesh.chunks, "Loading meshes", function () { try { start(meta); } catch (e) { fail(e); } });
    }, fail);

    function start(meta) {
      var mesh = decodeMesh(joinChunks(store.mesh), meta.mesh), NOBJ = mesh.objects.length;
      store.mesh = null;
      var pP = program(gl, VS_PLANE, FS_PLANE), pO = program(gl, VS_OBJ, FS_OBJ), pS = null;
      var pF = program(gl, VS_FILL, FS_FILL), uF = uniforms(gl, pF, ["u_scene", "u_clear", "u_r"]), vaoF = gl.createVertexArray();
      var off_ = { w: 0, h: 0 }, SAMPLES = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) || 1);
      function offscreen(W, H) {                        // multisampled scene buffer + a resolved texture the gap pass reads
        if (off_.w === W && off_.h === H) return;
        if (off_.ms) { gl.deleteFramebuffer(off_.ms); gl.deleteRenderbuffer(off_.cb); gl.deleteRenderbuffer(off_.db); gl.deleteFramebuffer(off_.rf); gl.deleteTexture(off_.tex); }
        off_ = { w: W, h: H, ms: gl.createFramebuffer(), cb: gl.createRenderbuffer(), db: gl.createRenderbuffer(), rf: gl.createFramebuffer(), tex: gl.createTexture() };
        gl.bindRenderbuffer(gl.RENDERBUFFER, off_.cb); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, SAMPLES, gl.RGBA8, W, H);
        gl.bindRenderbuffer(gl.RENDERBUFFER, off_.db); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, SAMPLES, gl.DEPTH_COMPONENT24, W, H);
        gl.bindFramebuffer(gl.FRAMEBUFFER, off_.ms);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, off_.cb); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, off_.db);
        gl.bindTexture(gl.TEXTURE_2D, off_.tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, off_.rf); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, off_.tex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      }
      var uP = uniforms(gl, pP, ["u_img", "u_view", "u_proj", "u_tint"]), uO = uniforms(gl, pO, ["u_off", "u_fx", "u_view", "u_proj", "u_sel", "u_light", "u_shade", "u_glow"]), uS = null;
      var STORY = !!opt.story, CLEAR = opt.clear || [1, 1, 1];

      // per-object effects (story mode; the defaults leave everything as it is): RGBA32F texture on unit 2, one texel per object (+ the spare for Gaussians of no object)
      //   x: the object is drawn only below this height (it builds up from the bottom), y: below this height it is drawn as Gaussians instead of the mesh, z: glow of the cut edges
      var fx = new Float32Array((NOBJ + 1) * 4), fxTex = gl.createTexture();
      for (var fi0 = 0; fi0 <= NOBJ; fi0++) { fx[4 * fi0] = 1e9; fx[4 * fi0 + 1] = -1e9; }
      function uploadFx() {
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, fxTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, NOBJ + 1, 1, 0, gl.RGBA, gl.FLOAT, fx);
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, fxTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      uploadFx();
      var texMix = 0, gsOn = false, glow = [0.18, 0.62, 0.86];   // story mode: background planes textured (1) or gray (0); Gaussians drawn at all; color of the cut edges
      // camera given from outside (story mode): { eye, x, y, z (camera axes in the world: right, up, backward), fovy }; null: the orbit camera
      var ext = null;
      // Structure Graph edges (story mode)
      var pL = null, uL = null, lines = null, lineAlpha = 0;

      // per-object translation, shared by meshes and Gaussians: RGBA32F texture, one texel per object (+ one spare that stays zero)
      var off = new Float32Array((NOBJ + 1) * 4), offTex = gl.createTexture();
      function uploadOff() {
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, offTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, NOBJ + 1, 1, 0, gl.RGBA, gl.FLOAT, off);
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, offTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      uploadOff();

      // instance meshes: one indexed draw
      var vaoO = gl.createVertexArray();
      gl.bindVertexArray(vaoO);
      function attrib(data, name, size, type, normalized, integer) {      // data: a typed array (uploaded to a new buffer) or an existing buffer
        var b = data instanceof WebGLBuffer ? data : gl.createBuffer(), loc = gl.getAttribLocation(pO, name);
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        if (b !== data) gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(loc);
        if (integer) gl.vertexAttribIPointer(loc, size, type, 0, 0); else gl.vertexAttribPointer(loc, size, type, normalized, 0, 0);
        return b;
      }
      var bufPos = attrib(mesh.pos, "a_pos", 3, gl.FLOAT, false, false);
      attrib(mesh.col, "a_col", 4, gl.UNSIGNED_BYTE, true, false);
      var bufObj = attrib(mesh.obj, "a_obj", 1, gl.UNSIGNED_SHORT, false, true);
      var ib = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.idx, gl.STATIC_DRAW);
      gl.bindVertexArray(null);

      // background planes: one textured quad each
      var planes = [], aniso = gl.getExtension("EXT_texture_filter_anisotropic"), GRAY = meta.mesh.bg_gray;
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      meta.planes.forEach(function (pl) {
        var vao = gl.createVertexArray(), buf = gl.createBuffer(), d = [], j;
        for (j = 0; j < 4; j++) d.push(pl.corners[j][0], pl.corners[j][1], pl.corners[j][2], pl.uv[j][0], pl.uv[j][1]);
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(d), gl.STATIC_DRAW);
        var ap = gl.getAttribLocation(pP, "a_pos"), au = gl.getAttribLocation(pP, "a_uv");
        gl.enableVertexAttribArray(ap); gl.vertexAttribPointer(ap, 3, gl.FLOAT, false, 20, 0);
        gl.enableVertexAttribArray(au); gl.vertexAttribPointer(au, 2, gl.FLOAT, false, 20, 12);
        gl.bindVertexArray(null);
        var item = { vao: vao, tex: null, n: norm(cross(sub(pl.corners[1], pl.corners[0]), sub(pl.corners[3], pl.corners[0]))), p: pl.corners[0], box: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity] }, img = new Image();
        for (j = 0; j < 4; j++) for (var a3 = 0; a3 < 3; a3++) { item.box[a3] = Math.min(item.box[a3], pl.corners[j][a3] - 0.3); item.box[a3 + 3] = Math.max(item.box[a3 + 3], pl.corners[j][a3] + 0.3); }
        item.wall = Math.abs(item.n[2]) < 0.85;
        img.onload = function () {
          var t = gl.createTexture();
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
          gl.generateMipmap(gl.TEXTURE_2D);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
          item.tex = t; item.img = img; dirty = true;
        };
        img.src = pl.image;
        planes.push(item);
      });

      // camera: orbit around a target, z up
      var UP = [0, 0, 1], cam = {}, FOV = meta.view.fov * Math.PI / 180;
      var dirty = true, cull = true, mode = "mesh", hand = false, sel = -1;
      function resetView() {
        var e = sub(meta.view.eye, meta.view.target);
        cam.target = meta.view.target.slice(); cam.dist = Math.sqrt(dot(e, e));
        cam.az = Math.atan2(e[1], e[0]); cam.el = Math.asin(e[2] / cam.dist);
        dirty = true;
      }
      function eye() {
        if (ext) return ext.eye.slice();
        var c = Math.cos(cam.el);
        return [cam.target[0] + cam.dist * c * Math.cos(cam.az), cam.target[1] + cam.dist * c * Math.sin(cam.az), cam.target[2] + cam.dist * Math.sin(cam.el)];
      }
      function basis() {                                // the current camera: position, axes (right, up, backward) and tan of half the vertical field of view
        if (ext) return { o: ext.eye.slice(), x: ext.x, y: ext.y, z: ext.z, t: Math.tan(ext.fovy / 2) };
        var o = eye(), z = norm(sub(o, cam.target)), x = norm(cross(UP, z));
        return { o: o, x: x, y: cross(z, x), z: z, t: Math.tan(FOV / 2) };
      }
      function viewOf(b) {
        var m = new Float32Array(16), x = b.x, y = b.y, z = b.z, e = b.o;
        m[0] = x[0]; m[4] = x[1]; m[8] = x[2]; m[12] = -dot(x, e);
        m[1] = y[0]; m[5] = y[1]; m[9] = y[2]; m[13] = -dot(y, e);
        m[2] = z[0]; m[6] = z[1]; m[10] = z[2]; m[14] = -dot(z, e);
        m[15] = 1;
        return m;
      }
      function extToOrbit() {                          // the user starts to turn or pan: continue from the given camera with the orbit camera (z up, no roll)
        if (!ext) return;
        var f = [-ext.z[0], -ext.z[1], -ext.z[2]], d = ext.orbitDist || 3;
        cam.target = [ext.eye[0] + d * f[0], ext.eye[1] + d * f[1], ext.eye[2] + d * f[2]]; cam.dist = d;
        cam.az = Math.atan2(-f[1], -f[0]); cam.el = Math.max(0.03, Math.min(1.55, Math.asin(Math.max(-1, Math.min(1, -f[2])))));
        FOV = ext.fovy; ext = null; dirty = true;
      }
      resetView();

      // ---------- vertex colors (loaded only when asked for): the same meshes with one RGB color per vertex instead of the instance color ----------
      var vaoC = null, rgbState = "none";                // none -> loading -> ready
      function loadColors() {
        if (rgbState !== "none") return;
        rgbState = "loading";
        loadGroup(meta.vcolor.chunks, "Loading vertex colors", function () {
          try {
            var bytes = joinChunks(store.vcolor);
            store.vcolor = null;
            if (bytes.length !== meta.mesh.nv * 3) throw new Error("vertex color data size mismatch");
            vaoC = gl.createVertexArray();
            gl.bindVertexArray(vaoC);
            attrib(bufPos, "a_pos", 3, gl.FLOAT, false, false);
            attrib(bytes, "a_col", 3, gl.UNSIGNED_BYTE, true, false);
            attrib(bufObj, "a_obj", 1, gl.UNSIGNED_SHORT, false, true);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
            gl.bindVertexArray(null);
            rgbState = "ready"; say(""); dirty = true;
          } catch (e) { fail(e); }
        });
      }

      // ---------- Gaussians (loaded only when asked for) ----------
      var gs = null, gsState = "none", TEXW = 2048;       // none -> loading -> ready
      var order = null, sortBusy = false, sortedDir = null, sortStale = false, sortId = 0, worker = null, runLocal = null;
      function loadSplats() {
        if (gsState !== "none") return;
        gsState = "loading";
        loadGroup(meta.splats.chunks, "Loading 3D Gaussians", function () {
          try {
            say("Preparing " + meta.splats.n.toLocaleString("en-US") + " Gaussians …");
            var byName = {};
            mesh.objects.forEach(function (o, k) { byName[o.name] = k; });
            var objOf = meta.splats.objects.map(function (o) { return { n: o.n, id: byName.hasOwnProperty(o.name) ? byName[o.name] : NOBJ }; });
            var dec = decodeSplats(joinChunks(store.splats), meta.splats, TEXW, objOf), N = meta.splats.n;
            store.splats = null;
            pS = program(gl, VS_SPLAT, FS_SPLAT);
            uS = uniforms(gl, pS, ["u_tex", "u_off", "u_fx", "u_useFx", "u_view", "u_proj", "u_focal", "u_viewport"]);
            var tex = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, TEXW, dec.rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, dec.tex);
            dec.tex = null;
            var vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            var quad = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, quad);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-2, -2, 2, -2, 2, 2, -2, 2]), gl.STATIC_DRAW);
            var aq = gl.getAttribLocation(pS, "a_quad");
            gl.enableVertexAttribArray(aq); gl.vertexAttribPointer(aq, 2, gl.FLOAT, false, 0, 0);
            var idxBuf = gl.createBuffer(), ai = gl.getAttribLocation(pS, "a_index");
            gl.bindBuffer(gl.ARRAY_BUFFER, idxBuf);
            gl.bufferData(gl.ARRAY_BUFFER, new Uint32Array(N), gl.DYNAMIC_DRAW);
            gl.enableVertexAttribArray(ai); gl.vertexAttribIPointer(ai, 1, gl.UNSIGNED_INT, 0, 0); gl.vertexAttribDivisor(ai, 1);
            gl.bindVertexArray(null);
            gs = { tex: tex, vao: vao, idxBuf: idxBuf, n: N };
            // sorting: in a worker when possible (created from a Blob so that it also works from file://)
            function localSorter() {
              var scope = {}, run = (new Function("self", "return (" + sortSource.toString() + ")();"))(scope);
              scope.onmessage({ data: { pos: dec.pos, oid: dec.oid } });
              scope.onmessage({ data: { off: sortOff() } });
              runLocal = function (v) { scope.onmessage({ data: { off: sortOff() } }); return run(v); };
            }
            try {
              worker = new Worker(URL.createObjectURL(new Blob(["(" + sortSource.toString() + ")();"], { type: "text/javascript" })));
              worker.onmessage = function (e) { sortBusy = false; uploadOrder(e.data.order); };
              worker.onerror = function () { worker = null; localSorter(); sortBusy = false; dirty = true; };
              worker.postMessage({ pos: dec.pos, oid: dec.oid });
              worker.postMessage({ off: sortOff() });
            } catch (err) { worker = null; localSorter(); }
            gsState = "ready"; say("Sorting …"); dirty = true;
          } catch (e) { fail(e); }
        });
      }
      function sortOff() { var o = new Float32Array((NOBJ + 1) * 3); for (var k = 0; k <= NOBJ; k++) { o[3 * k] = off[4 * k]; o[3 * k + 1] = off[4 * k + 1]; o[3 * k + 2] = off[4 * k + 2]; } return o; }
      function uploadOrder(o) {
        var first = !order;
        order = o;
        gl.bindBuffer(gl.ARRAY_BUFFER, gs.idxBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, o);
        say(""); dirty = true;
        if (first && opt.onSplats) opt.onSplats();
      }
      function requestSort(view) {
        var dir = [view[2], view[6], view[10]];
        if (sortBusy) return;
        if (!sortStale && sortedDir && dot(sortedDir, dir) > 0.99999) return;
        sortedDir = dir; sortBusy = true; sortStale = false;
        if (worker) worker.postMessage({ v: dir, id: ++sortId });
        else setTimeout(function () { sortBusy = false; uploadOrder(runLocal(dir)); }, 0);
      }
      function offsetsChanged() {
        uploadOff();
        if (worker) worker.postMessage({ off: sortOff() });
        sortStale = true; dirty = true;
      }

      function resize() {
        var dpr = Math.min(window.devicePixelRatio || 1, 2), w = canvas.clientWidth, h = canvas.clientHeight;
        var s = Math.min(1, 1600 / (w * dpr));
        var W = Math.max(2, Math.round(w * dpr * s)), H = Math.max(2, Math.round(h * dpr * s));
        if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; dirty = true; }
      }

      var badge = root.querySelector("[data-viewer-badge]");
      function draw() {
        if (dead) return;
        requestAnimationFrame(draw);
        resize();
        if (falling.length) stepFall(performance.now());
        if (!dirty) return;
        dirty = false;
        var W = canvas.width, H = canvas.height, B = basis(), e = B.o;
        var view = viewOf(B), proj = perspective(ext ? ext.fovy : FOV, W / H, 0.05, 200);
        var wantGs = STORY ? gsOn : mode === "gs";
        var showGs = wantGs && gsState === "ready" && order, showRgb = !STORY && mode === "rgb" && rgbState === "ready";
        if ((wantGs || (STORY && !order)) && gsState === "ready") requestSort(view);   // story mode: one sort as soon as the Gaussians arrive, so they are ready when the story shows them
        if (badge) badge.hidden = !(showGs || showRgb);
        var changed = false, k, w;
        for (k = 0; k < NOBJ; k++) {
          var hide = 0;
          if (cull && !(drag && drag.id === k)) {
            var c = mesh.objects[k].cen, cx = c[0] + off[4 * k], cy = c[1] + off[4 * k + 1], cz = c[2] + off[4 * k + 2];
            for (w = 0; w < planes.length && !hide; w++) {
              var pw = planes[w], b = pw.box;
              if (!pw.wall || dot(pw.n, sub(e, pw.p)) >= 0) continue;                       // only walls seen from behind
              if (Math.abs((cx - pw.p[0]) * pw.n[0] + (cy - pw.p[1]) * pw.n[1] + (cz - pw.p[2]) * pw.n[2]) < 0.15 && cx > b[0] && cx < b[3] && cy > b[1] && cy < b[4] && cz > b[2] && cz < b[5]) hide = 1;
            }
          }
          if (off[4 * k + 3] !== hide) { off[4 * k + 3] = hide; changed = true; }
        }
        if (changed) uploadOff();
        var fwd = [-B.z[0], -B.z[1], -B.z[2]], L = norm([0.6 * UP[0] - 0.4 * fwd[0], 0.6 * UP[1] - 0.4 * fwd[1], 0.6 * UP[2] - 0.4 * fwd[2]]);
        offscreen(W, H);
        gl.bindFramebuffer(gl.FRAMEBUFFER, off_.ms);
        gl.viewport(0, 0, W, H);
        gl.clearColor(0, 0, 0, 0);
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
        gl.disable(gl.BLEND);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, offTex); gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, fxTex); gl.activeTexture(gl.TEXTURE0);
        // 1. background planes (opaque; planes facing away from the camera are skipped when "cull" is on): gray with the mesh shading, or textured under the Gaussians and the colored meshes
        if (cull) { gl.enable(gl.CULL_FACE); gl.frontFace(gl.CCW); gl.cullFace(gl.BACK); } else gl.disable(gl.CULL_FACE);
        gl.useProgram(pP);
        gl.uniformMatrix4fv(uP.u_view, false, view); gl.uniformMatrix4fv(uP.u_proj, false, proj);
        gl.uniform1i(uP.u_img, 0);
        planes.forEach(function (p) {
          if (!p.tex) return;
          var s = GRAY * (0.6 + 0.4 * Math.abs(dot(p.n, L)));
          gl.uniform4f(uP.u_tint, s, s, s, STORY ? 1 - texMix : (showGs || showRgb ? 0 : 1));
          gl.bindTexture(gl.TEXTURE_2D, p.tex); gl.bindVertexArray(p.vao); gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
        });
        gl.disable(gl.CULL_FACE);
        if (!showGs || STORY) {
          // 2a. instance meshes (story mode: always, cut by the per-object effects; the Gaussians follow)
          gl.useProgram(pO);
          gl.uniformMatrix4fv(uO.u_view, false, view); gl.uniformMatrix4fv(uO.u_proj, false, proj);
          gl.uniform1i(uO.u_off, 1); gl.uniform1i(uO.u_fx, 2); gl.uniform1i(uO.u_sel, sel); gl.uniform3f(uO.u_light, L[0], L[1], L[2]); gl.uniform3f(uO.u_glow, glow[0], glow[1], glow[2]);
          gl.uniform1f(uO.u_shade, showRgb ? 0 : 1);
          gl.bindVertexArray(showRgb ? vaoC : vaoO);
          gl.drawElements(gl.TRIANGLES, mesh.idx.length, gl.UNSIGNED_INT, 0);
        }
        if (showGs) {
          // 2b. Gaussians, back to front, depth-tested against the planes
          gl.depthMask(false);
          gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.useProgram(pS);
          gl.uniformMatrix4fv(uS.u_view, false, view); gl.uniformMatrix4fv(uS.u_proj, false, proj);
          gl.uniform2f(uS.u_focal, proj[0] * W / 2, proj[5] * H / 2); gl.uniform2f(uS.u_viewport, W, H);
          gl.bindTexture(gl.TEXTURE_2D, gs.tex); gl.uniform1i(uS.u_tex, 0); gl.uniform1i(uS.u_off, 1); gl.uniform1i(uS.u_fx, 2); gl.uniform1i(uS.u_useFx, STORY ? 1 : 0);
          gl.bindVertexArray(gs.vao);
          gl.drawArraysInstanced(gl.TRIANGLE_FAN, 0, 4, gs.n);
          gl.depthMask(true);
          gl.disable(gl.BLEND);
        }
        if (lines && lineAlpha > 0) {
          // 3. Structure Graph edges over everything
          gl.disable(gl.DEPTH_TEST);
          gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.useProgram(pL);
          gl.uniformMatrix4fv(uL.u_view, false, view); gl.uniformMatrix4fv(uL.u_proj, false, proj);
          gl.uniform2f(uL.u_viewport, W, H); gl.uniform1f(uL.u_w, 2.2 * Math.max(1, W / Math.max(1, canvas.clientWidth))); gl.uniform1f(uL.u_alpha, lineAlpha);
          gl.bindVertexArray(lines.vao);
          gl.drawArraysInstanced(gl.TRIANGLE_FAN, 0, 4, lines.n);
          gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST);
        }
        // 4. resolve, then fill the gaps and put the scene on the page color
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, off_.ms); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, off_.rf);
        gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
        gl.useProgram(pF);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, off_.tex);
        gl.uniform1i(uF.u_scene, 0); gl.uniform3f(uF.u_clear, CLEAR[0], CLEAR[1], CLEAR[2]); gl.uniform1f(uF.u_r, Math.max(12, 0.018 * Math.max(W, H)));
        gl.bindVertexArray(vaoF); gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.enable(gl.DEPTH_TEST);
        gl.bindVertexArray(null);
        if (wantGs && gsState === "ready" && (sortBusy || sortStale || !order || (sortedDir && dot(sortedDir, [view[2], view[6], view[10]]) <= 0.99999))) dirty = true;   // keep drawing until the order has caught up
      }


      // ---------- simple physics: gravity and collisions (objects only translate; no rotation, no tipping over) ----------
      // gravity: a released object falls straight down onto the highest surface below its lowest points (vertical rays against the other meshes and the floor planes);
      //          objects attached to a wall or the ceiling (fixed in our Structure Graph) never fall, and nothing moves before the user moves something.
      // collisions: surfaces are marked on a 4 cm grid; a dragged object may not sink deeper into another object, a wall or the floor than it was when it was grabbed.
      var grav = true, coll = true, VH = 0.04, falling = [], lastT = 0;   // two switches: falling, and stopping at other things
      var low = [], gap = new Float32Array(NOBJ), held = new Uint8Array(NOBJ), gap0 = null, held0 = null, vel = new Float32Array(NOBJ), tgt = new Float32Array(NOBJ);
      var floors = [], floorMin = Infinity, rayId = -1, supId = -1;
      meta.planes.forEach(function (pl) {
        var c = pl.corners, e1 = sub(c[1], c[0]), e3 = sub(c[3], c[0]), n = norm(cross(e1, e3));
        if (n[2] > 0.85) { floors.push({ c0: c[0], e1: e1, e3: e3, l1: dot(e1, e1), l3: dot(e3, e3), n: n }); floorMin = Math.min(floorMin, c[0][2], c[1][2], c[2][2], c[3][2]); }
      });
      if (!isFinite(floorMin)) floorMin = meta.mesh.lo[2];
      var ceilMax = -Infinity;
      meta.planes.forEach(function (pl) { pl.corners.forEach(function (c) { ceilMax = Math.max(ceilMax, c[2]); }); });
      if (!isFinite(ceilMax)) ceilMax = meta.mesh.hi[2];
      function rayDown(x, y, z, skip) {                 // height of the highest surface below (x, y, z): other objects at their current places, then the floor planes
        var best = -Infinity, pos = mesh.pos, idx = mesh.idx, j, f;
        rayId = -1;                                     // which object the surface belongs to (NOBJ: a floor plane)
        for (j = 0; j < NOBJ; j++) {
          if (j === skip) continue;
          var ob = mesh.objects[j], b = ob.box, tx = off[4 * j], ty = off[4 * j + 1], tz = off[4 * j + 2];
          if (x < b[0] + tx || x > b[3] + tx || y < b[1] + ty || y > b[4] + ty || z < b[2] + tz || b[5] + tz < best) continue;
          var ox = x - tx, oy = y - ty;
          for (f = 3 * ob.f0; f < 3 * (ob.f0 + ob.nf); f += 3) {
            var a = 3 * idx[f], bb = 3 * idx[f + 1], c = 3 * idx[f + 2];
            var ax = pos[a] - ox, ay = pos[a + 1] - oy, bx = pos[bb] - ox, by = pos[bb + 1] - oy, cx = pos[c] - ox, cy = pos[c + 1] - oy;
            var w0 = bx * cy - by * cx, w1 = cx * ay - cy * ax, w2 = ax * by - ay * bx;
            if ((w0 < 0 || w1 < 0 || w2 < 0) && (w0 > 0 || w1 > 0 || w2 > 0)) continue;
            var sw = w0 + w1 + w2;
            if (sw === 0) continue;
            var hz = (w0 * pos[a + 2] + w1 * pos[bb + 2] + w2 * pos[c + 2]) / sw + tz;
            if (hz <= z && hz > best) { best = hz; rayId = j; }
          }
        }
        for (j = 0; j < floors.length; j++) {
          var fl = floors[j], dx = x - fl.c0[0], dy = y - fl.c0[1], hzf = fl.c0[2] - (fl.n[0] * dx + fl.n[1] * dy) / fl.n[2];
          var q = [dx, dy, hzf - fl.c0[2]], u = dot(q, fl.e1) / fl.l1, v = dot(q, fl.e3) / fl.l3;
          if (u >= 0 && u <= 1 && v >= 0 && v <= 1 && hzf <= z && hzf > best) { best = hzf; rayId = NOBJ; }
        }
        return best;
      }
      function lowPoints(k) {                           // up to 12 well spread points among the lowest 2 cm of the object: where it stands
        var ob = mesh.objects[k], pos = mesh.pos, zmin = ob.box[2] + 0.02, cand = [], i, step;
        for (i = ob.v0; i < ob.v0 + ob.nv; i++) if (pos[3 * i + 2] <= zmin) cand.push(i);
        step = Math.max(1, Math.floor(cand.length / 1500));
        var pts = [], dmin = [], pick0 = cand[0], m, t;
        for (i = 0; i < cand.length; i += step) dmin.push(Infinity);
        for (t = 0; t < 12 && pick0 !== undefined; t++) {
          pts.push([pos[3 * pick0], pos[3 * pick0 + 1], pos[3 * pick0 + 2]]);
          var far = -1, fd = 1e-6;
          for (i = 0, m = 0; i < cand.length; i += step, m++) {
            var ddx = pos[3 * cand[i]] - pos[3 * pick0], ddy = pos[3 * cand[i] + 1] - pos[3 * pick0 + 1], dd = ddx * ddx + ddy * ddy;
            if (dd < dmin[m]) dmin[m] = dd;
            if (dmin[m] > fd) { fd = dmin[m]; far = cand[i]; }
          }
          pick0 = far < 0 ? undefined : far;
        }
        return pts;
      }
      function support(k) {                             // height of what object k stands on at its current place (-Infinity: nothing below); supId: which object that is
        var p = low[k], ox = off[4 * k], oy = off[4 * k + 1], oz = off[4 * k + 2], hits = [];
        for (var i = 0; i < p.length; i++) hits.push([rayDown(p[i][0] + ox, p[i][1] + oy, p[i][2] + oz + 0.03, k), rayId]);
        hits.sort(function (a, b) { return b[0] - a[0]; });
        var pickI = Math.min(hits.length - 1, Math.floor(hits.length * 0.25));    // a quarter of the standing points must be carried: one point on a higher surface does not hold the object
        supId = hits.length ? hits[pickI][1] : -1;
        return hits.length ? hits[pickI][0] : -Infinity;
      }
      function ridersOf(k) {                            // free objects that stand on k, directly or on top of each other: they move with k while it is dragged
        var sup = new Int32Array(NOBJ), inSet = new Uint8Array(NOBJ), list = [], j, changed = true;
        for (j = 0; j < NOBJ; j++) { sup[j] = -1; if (!held[j] && j !== k) { support(j); sup[j] = supId; } }
        inSet[k] = 1;
        while (changed) { changed = false; for (j = 0; j < NOBJ; j++) if (!inSet[j] && sup[j] >= 0 && sup[j] < NOBJ && inSet[sup[j]]) { inSet[j] = 1; list.push(j); changed = true; } }
        return list;
      }
      function physInit() {
        for (var k = 0; k < NOBJ; k++) {
          low.push(lowPoints(k));
          if (mesh.objects[k].fixed) { held[k] = 1; continue; }
          var s0 = support(k), g = mesh.objects[k].box[2] - s0;
          if (!isFinite(s0) || g > 0.05) held[k] = 1; else gap[k] = g;   // not resting on anything we can see (hanging, leaning, inside something): stays until the user moves it
        }
        gap0 = gap.slice(); held0 = held.slice();
      }
      function settle() {                               // let every free object that has lost its support fall (never moves anything up)
        if (!grav) return;
        for (var k = 0; k < NOBJ; k++) {
          if (held[k] || (drag && drag.id === k) || falling.indexOf(k) >= 0) continue;
          var s0 = support(k), t = (isFinite(s0) ? s0 : floorMin) + gap[k] - mesh.objects[k].box[2];
          if (t < off[4 * k + 2] - 1e-3) { tgt[k] = t; vel[k] = 0; falling.push(k); }
        }
        if (falling.length) { lastT = 0; dirty = true; }
      }
      function stepFall(now) {
        var dt = lastT ? Math.min(0.05, (now - lastT) / 1000) : 0.016, landed = false;
        lastT = now;
        for (var i = falling.length - 1; i >= 0; i--) {
          var k = falling[i];
          vel[k] += 9.8 * dt; off[4 * k + 2] -= vel[k] * dt;
          if (off[4 * k + 2] <= tgt[k]) { off[4 * k + 2] = tgt[k]; vel[k] = 0; falling.splice(i, 1); landed = true; }
        }
        offsetsChanged();
        if (landed) settle();                           // whatever stood on a fallen object follows
        if (!falling.length) lastT = 0;
      }
      function released(k) {                            // the user let go of object k
        if (!grav) return;
        if (held[k]) { held[k] = 0; gap[k] = 0; }            // once moved by the user an object is free, also one that was attached to a wall or the ceiling
        settle();
      }
      function physReset() { falling.length = 0; gap.set(gap0); held.set(held0); vel.fill(0); lastT = 0; }
      // --- collisions on a grid ---
      var cells = null, shell = null, world = null, grabBase = null, grabPts = null, ptsOf = {}, ridersCache = {}, lastBlock = "", lastWall = -1, walls = null, grabWb = null;
      function key(x, y, z) { return (Math.floor(x / VH) + 2048) + (Math.floor(y / VH) + 2048) * 4096 + (Math.floor(z / VH) + 2048) * 16777216; }
      function buildCells() {                           // per object (at the original place): the grid cells its surface passes through ("shell"), and those plus the cells inside it ("cells")
        cells = []; shell = [];
        var pos = mesh.pos, idx = mesh.idx;
        for (var k = 0; k < NOBJ; k++) {
          var ob = mesh.objects[k], seen = {}, out = [];
          for (var f = 3 * ob.f0; f < 3 * (ob.f0 + ob.nf); f += 3) {
            var a = 3 * idx[f], b = 3 * idx[f + 1], c = 3 * idx[f + 2];
            var e = Math.max(Math.abs(pos[b] - pos[a]) + Math.abs(pos[b + 1] - pos[a + 1]) + Math.abs(pos[b + 2] - pos[a + 2]), Math.abs(pos[c] - pos[a]) + Math.abs(pos[c + 1] - pos[a + 1]) + Math.abs(pos[c + 2] - pos[a + 2]));
            var n = Math.min(60, Math.max(1, Math.ceil(e / (0.7 * VH))));
            for (var i = 0; i <= n; i++) for (var j = 0; j <= n - i; j++) {
              var u = i / n, v = j / n, w = 1 - u - v;
              var x = w * pos[a] + u * pos[b] + v * pos[c], y = w * pos[a + 1] + u * pos[b + 1] + v * pos[c + 1], z = w * pos[a + 2] + u * pos[b + 2] + v * pos[c + 2];
              var kk = key(x, y, z);
              if (!seen[kk]) { seen[kk] = 1; out.push((Math.floor(x / VH) + 0.5) * VH, (Math.floor(y / VH) + 0.5) * VH, (Math.floor(z / VH) + 0.5) * VH); }
            }
          }
          shell.push(new Float32Array(out));
          // inside: per vertical column of the grid, the heights where it crosses the surface; fill between pairs (closed meshes cross an even number of times)
          var cols = {}, ck;
          for (f = 3 * ob.f0; f < 3 * (ob.f0 + ob.nf); f += 3) {
            a = 3 * idx[f]; b = 3 * idx[f + 1]; c = 3 * idx[f + 2];
            var x0 = Math.min(pos[a], pos[b], pos[c]), x1 = Math.max(pos[a], pos[b], pos[c]), y0 = Math.min(pos[a + 1], pos[b + 1], pos[c + 1]), y1 = Math.max(pos[a + 1], pos[b + 1], pos[c + 1]);
            for (var ix = Math.ceil(x0 / VH - 0.5); ix <= Math.floor(x1 / VH - 0.5); ix++) for (var iy = Math.ceil(y0 / VH - 0.5); iy <= Math.floor(y1 / VH - 0.5); iy++) {
              var qx = (ix + 0.5) * VH, qy = (iy + 0.5) * VH;
              var ax = pos[a] - qx, ay = pos[a + 1] - qy, bx = pos[b] - qx, by = pos[b + 1] - qy, cx = pos[c] - qx, cy = pos[c + 1] - qy;
              var w0 = bx * cy - by * cx, w1 = cx * ay - cy * ax, w2 = ax * by - ay * bx;
              if ((w0 < 0 || w1 < 0 || w2 < 0) && (w0 > 0 || w1 > 0 || w2 > 0)) continue;
              var sw = w0 + w1 + w2;
              if (sw === 0) continue;
              ck = ix + "," + iy;
              (cols[ck] = cols[ck] || [ix, iy]).push((w0 * pos[a + 2] + w1 * pos[b + 2] + w2 * pos[c + 2]) / sw);
            }
          }
          for (ck in cols) {
            var col = cols[ck], zs = col.slice(2).sort(function (p1, p2) { return p1 - p2; }), zz = [zs[0]];
            for (i = 1; i < zs.length; i++) if (zs[i] - zz[zz.length - 1] > 1e-4) zz.push(zs[i]);
            if (zz.length % 2) continue;                   // open surface in this column: the shell cells stay as they are
            for (i = 0; i < zz.length; i += 2) for (var iz = Math.floor(zz[i] / VH); iz <= Math.floor(zz[i + 1] / VH); iz++) {
              var k2 = (col[0] + 2048) + (col[1] + 2048) * 4096 + (iz + 2048) * 16777216;
              if (!seen[k2]) { seen[k2] = 1; out.push((col[0] + 0.5) * VH, (col[1] + 0.5) * VH, (iz + 0.5) * VH); }
            }
          }
          cells.push(new Float32Array(out));
        }
        // walls, floor and ceiling are not put on the grid (things that stand at a wall or on the floor would count as sunk in and stop every slide along it).
        // They are kept as planes: an object may not go further behind a plane than it was when it started to move, where the plane's texture is opaque (door openings stay open).
        walls = [];
        var cv = document.createElement("canvas"), cx2 = cv.getContext("2d", { willReadFrequently: true });
        planes.forEach(function (pw, m) {
          var pl = meta.planes[m], c = pl.corners, e1 = sub(c[1], c[0]), e3 = sub(c[3], c[0]), w = { c0: c[0], e1: e1, e3: e3, l1: dot(e1, e1), l3: dot(e3, e3), n: pw.n, uv: pl.uv, mask: null, mw: 0, mh: 0, m1: 0.3 / Math.sqrt(dot(e1, e1)), m3: 0.3 / Math.sqrt(dot(e3, e3)) };
          try {
            if (pw.img && pw.img.naturalWidth) {
              w.mw = cv.width = Math.min(512, Math.max(2, Math.ceil(Math.sqrt(w.l1) / 0.02))); w.mh = cv.height = Math.min(512, Math.max(2, Math.ceil(Math.sqrt(w.l3) / 0.02)));
              cx2.clearRect(0, 0, cv.width, cv.height); cx2.drawImage(pw.img, 0, 0, cv.width, cv.height);
              var px = cx2.getImageData(0, 0, cv.width, cv.height).data;
              w.mask = new Uint8Array(cv.width * cv.height);
              for (var q2 = 0; q2 < w.mask.length; q2++) w.mask[q2] = px[4 * q2 + 3] >= 128 ? 1 : 0;
            }
          } catch (err) { w.mask = null; }
          walls.push(w);
        });
      }
      // how far the points reach behind plane w (most negative distance in front of it, 0 if none). Strict: only where the plane is opaque.
      // Loose (for the starting depth): anywhere on the plane and 0.3 m around it, so that sliding along a plane never brings a "deeper" point into play.
      function behind(pts, ox, oy, oz, w, stop, loose) {
        var n = w.n, c0 = w.c0, worst = 0;
        for (var i = 0; i < pts.length; i += 3) {
          var dx = pts[i] + ox - c0[0], dy = pts[i + 1] + oy - c0[1], dz = pts[i + 2] + oz - c0[2], d = dx * n[0] + dy * n[1] + dz * n[2];
          if (d >= worst || d < -0.5) continue;           // in front, not deeper than what we have, or far behind (another room)
          var u = (dx * w.e1[0] + dy * w.e1[1] + dz * w.e1[2]) / w.l1, v = (dx * w.e3[0] + dy * w.e3[1] + dz * w.e3[2]) / w.l3;
          if (loose) { if (u < -w.m1 || u > 1 + w.m1 || v < -w.m3 || v > 1 + w.m3) continue; worst = d; continue; }
          if (u < 0 || u > 1 || v < 0 || v > 1) continue;
          if (w.mask) {
            var tu = (1 - u) * (1 - v) * w.uv[0][0] + u * (1 - v) * w.uv[1][0] + u * v * w.uv[2][0] + (1 - u) * v * w.uv[3][0], tv = (1 - u) * (1 - v) * w.uv[0][1] + u * (1 - v) * w.uv[1][1] + u * v * w.uv[2][1] + (1 - u) * v * w.uv[3][1];
            if (!w.mask[Math.min(w.mh - 1, Math.max(0, Math.round(tv * (w.mh - 1)))) * w.mw + Math.min(w.mw - 1, Math.max(0, Math.round(tu * (w.mw - 1))))]) continue;
          }
          worst = d;
          if (d < stop) return d;
        }
        return worst;
      }
      function wallBase(pts, x, y, z) { return walls.map(function (w) { return behind(pts, x, y, z, w, -Infinity, true); }); }
      function wallHit(m, sx, sy, sz) {                 // index of a plane the mover would go further behind with this step, or -1
        for (var w = 0; w < walls.length; w++) {
          var n = walls[w].n;
          if (sx * n[0] + sy * n[1] + sz * n[2] >= -1e-9) continue;       // moving along the plane or away from it is always allowed
          if (m.wb[w] < -0.05) continue;                                 // already reaches through this plane (a rug under a door, a cable through a wall): the plane does not hold it
          if (behind(m.pts, m.x + sx, m.y + sy, m.z + sz, walls[w], m.wb[w] - 0.012) < m.wb[w] - 0.012) return w;
        }
        return -1;
      }
      function grabCollide(k, riders) {                 // the world without object k and what rides on it, and how much k overlaps that world right now
        if (!cells) buildCells();
        world = new Map();
        var i, j, out = new Uint8Array(NOBJ);
        out[k] = 1; (riders || []).forEach(function (r) { out[r] = 1; });
        for (j = 0; j < NOBJ; j++) {
          if (out[j]) continue;
          var p = cells[j], ox = off[4 * j], oy = off[4 * j + 1], oz = off[4 * j + 2];
          for (i = 0; i < p.length; i += 3) world.set(key(p[i] + ox, p[i + 1] + oy, p[i + 2] + oz), j);
        }
        ridersCache = {};
        grabPts = testPts(k);
        grabBase = overlapOf(grabPts, off[4 * k], off[4 * k + 1], off[4 * k + 2]);
        grabWb = wallBase(grabPts, off[4 * k], off[4 * k + 1], off[4 * k + 2]);
      }
      function testPts(j) {                             // up to 5000 surface cells of object j, for the overlap test
        if (!ptsOf[j]) {
          var all = shell[j], st = Math.max(1, Math.floor(all.length / 3 / 5000)), out = [];
          for (var i = 0; i < all.length; i += 3 * st) out.push(all[i], all[i + 1], all[i + 2]);
          ptsOf[j] = out;
        }
        return ptsOf[j];
      }
      function worldTake(j) {                           // take object j out of the grid world (only the cells that are its own)
        var p = cells[j], ox = off[4 * j], oy = off[4 * j + 1], oz = off[4 * j + 2];
        for (var i = 0; i < p.length; i += 3) { var kk = key(p[i] + ox, p[i + 1] + oy, p[i + 2] + oz); if (world.get(kk) === j) world.delete(kk); }
      }
      function worldPut(j) {
        var p = cells[j], ox = off[4 * j], oy = off[4 * j + 1], oz = off[4 * j + 2];
        for (var i = 0; i < p.length; i += 3) { var kk = key(p[i] + ox, p[i + 1] + oy, p[i + 2] + oz); if (!world.has(kk)) world.set(kk, j); }
      }
      function overlapOf(pts, ox, oy, oz) {             // number of cells of an object inside each other object (index NOBJ = walls, floor, ceiling)
        var cnt = new Int32Array(NOBJ + 1);
        for (var i = 0; i < pts.length; i += 3) { var w = world.get(key(pts[i] + ox, pts[i + 1] + oy, pts[i + 2] + oz)); if (w !== undefined) cnt[w]++; }
        return cnt;
      }
      function overlap(ox, oy, oz) { return overlapOf(grabPts, ox, oy, oz); }
      function over(c, base) {                          // indices the object has sunk into more than before (a little slack for the grid; things already touching may shift a bit)
        var out = [];
        for (var j = 0; j < NOBJ; j++) if (c[j] > base[j] + Math.max(6, 0.3 * base[j])) out.push(j);
        return out;
      }
      // one small step of the grabbed object k from (cx, cy, cz): free objects in the way are pushed along (and what they push in turn, and what stands on them);
      // the walls, the floor and objects still attached to a wall or the ceiling do not give way. Returns true when the step was made.
      function stepMove(k, cx, cy, cz, sx, sy, sz) {
        var movers = [{ id: k, pts: grabPts, base: grabBase, wb: grabWb, x: cx, y: cy, z: cz, riders: [] }], taken = [], isMover = {}, ok = true, done = false, it, i, j;
        isMover[k] = 1; lastWall = -1;
        for (it = 0; it < 8 && ok && !done; it++) {
          var hit = [];
          for (i = 0; i < movers.length && ok; i++) {
            var m = movers[i], bad = over(overlapOf(m.pts, m.x + sx, m.y + sy, m.z + sz), m.base);
            var wh = wallHit(m, sx, sy, sz);
            if (wh >= 0) { lastWall = wh; lastBlock = "a wall, the floor or the ceiling (while moving " + mesh.objects[m.id].name + ")"; ok = false; break; }
            for (j = 0; j < bad.length; j++) {
              if (held[bad[j]] || movers.length + hit.length > 12) { lastBlock = (held[bad[j]] ? "attached " + mesh.objects[bad[j]].name : "too many") + " (while moving " + mesh.objects[m.id].name + ")"; ok = false; break; }
              if (!isMover[bad[j]]) { isMover[bad[j]] = 1; hit.push(bad[j]); }
            }
          }
          if (!ok) break;
          if (!hit.length) { done = true; break; }
          hit.forEach(function (h) {                      // h starts to move with the others: out of the world, with what stands on it
            var rd = (ridersCache[h] = ridersCache[h] || ridersOf(h)).filter(function (r) { return !isMover[r] && r !== k && drag && drag.riders.indexOf(r) < 0 || (!drag && !isMover[r] && r !== k); });
            worldTake(h); taken.push(h);
            rd.forEach(function (r) { isMover[r] = 1; worldTake(r); taken.push(r); });
            var fi = falling.indexOf(h); if (fi >= 0) falling.splice(fi, 1);
            movers.push({ id: h, pts: testPts(h), base: null, x: off[4 * h], y: off[4 * h + 1], z: off[4 * h + 2], riders: rd });
          });
          movers.forEach(function (m2) { if (!m2.base) { m2.base = overlapOf(m2.pts, m2.x, m2.y, m2.z); m2.wb = wallBase(m2.pts, m2.x, m2.y, m2.z); } });
        }
        if (ok && done) {
          for (i = 1; i < movers.length; i++) {
            var mm = movers[i];
            [mm.id].concat(mm.riders).forEach(function (o) { off[4 * o] += sx; off[4 * o + 1] += sy; off[4 * o + 2] += sz; });
          }
        }
        taken.forEach(worldPut);                          // back into the world, at the new places when the step was made
        return ok && done;
      }
      function limitMove(k, nx, ny, nz) {               // go from the current place towards (nx, ny, nz) in small steps; where something does not give way, slide along one axis or stop
        var cx = off[4 * k], cy = off[4 * k + 1], cz = off[4 * k + 2];
        if (!coll || !world) return [nx, ny, nz];
        nz = Math.max(nz, Math.min(cz, floorMin - mesh.objects[k].box[2]));     // never below the floor
        nz = Math.min(nz, Math.max(cz, ceilMax - mesh.objects[k].box[5]));      // never above the ceiling
        var d = Math.max(Math.abs(nx - cx), Math.abs(ny - cy), Math.abs(nz - cz)), n = Math.min(40, Math.max(1, Math.ceil(d / (0.5 * VH))));
        var sx = (nx - cx) / n, sy = (ny - cy) / n, sz = (nz - cz) / n;
        for (var i = 0; i < n; i++) {
          if (stepMove(k, cx, cy, cz, sx, sy, sz)) { cx += sx; cy += sy; cz += sz; continue; }
          if (lastWall >= 0) {                              // held by a plane: keep the part of the step that runs along it
            var wn = walls[lastWall].n, dn = sx * wn[0] + sy * wn[1] + sz * wn[2], tx = sx - dn * wn[0], ty = sy - dn * wn[1], tz = sz - dn * wn[2];
            if (Math.abs(tx) + Math.abs(ty) + Math.abs(tz) > 1e-5 && stepMove(k, cx, cy, cz, tx, ty, tz)) { cx += tx; cy += ty; cz += tz; continue; }
          }
          if (sx !== 0 && stepMove(k, cx, cy, cz, sx, 0, 0)) cx += sx;
          else if (sy !== 0 && stepMove(k, cx, cy, cz, 0, sy, 0)) cy += sy;
          else if (sz !== 0 && stepMove(k, cx, cy, cz, 0, 0, sz)) cz += sz;
          else break;
        }
        return [cx, cy, cz];
      }
      physInit();
      dbg = { mesh: mesh, off: off, held: held, gap: gap, falling: falling, tgt: tgt, settle: settle, stepFall: stepFall, released: released, support: support, grabCollide: grabCollide, limitMove: limitMove, floorMin: floorMin, reset: physReset, ridersOf: ridersOf, overlap: function (x, y, z) { return overlap(x, y, z); }, base: function () { return grabBase; }, block: function () { return lastBlock; }, wallInfo: function (x, y, z) { return walls.map(function (w, i) { return { n: w.n, base: grabWb[i], now: behind(grabPts, x, y, z, w, -Infinity) }; }); }, info: function () { return { sel: sel, drag: drag ? drag.id : -1, hand: hand }; } };   // for the checks

      // ---------- interaction ----------
      var ptrs = {}, last = null, pinch = 0, drag = null;
      function ray(e) {                                 // world-space ray through the pointer
        var r = canvas.getBoundingClientRect(), nx = 2 * (e.clientX - r.left) / r.width - 1, ny = 1 - 2 * (e.clientY - r.top) / r.height;
        var B = basis(), o = B.o, z = B.z, x = B.x, y = B.y, t = B.t, a = r.width / r.height;
        return { o: o, d: norm([x[0] * nx * t * a + y[0] * ny * t - z[0], x[1] * nx * t * a + y[1] * ny * t - z[1], x[2] * nx * t * a + y[2] * ny * t - z[2]]), z: z };
      }
      function onPlane(r, p, n) {                       // ray ∩ plane through p with normal n
        var den = dot(r.d, n);
        if (Math.abs(den) < 0.12) return null;
        var t = dot(sub(p, r.o), n) / den;
        return t > 0 && t < 80 ? [r.o[0] + t * r.d[0], r.o[1] + t * r.d[1], r.o[2] + t * r.d[2]] : null;
      }
      function grab(e) {                                // start moving the object under the pointer
        var r = ray(e), hit = pick(mesh, off, r.o, r.d);
        if (!hit) { sel = -1; dirty = true; return null; }
        sel = hit.id; dirty = true;
        var fi = falling.indexOf(hit.id);
        if (fi >= 0) falling.splice(fi, 1);
        var riders = grav ? ridersOf(hit.id) : [];
        if (coll) grabCollide(hit.id, riders); else world = null;
        return { riders: riders, id: hit.id, p: [r.o[0] + hit.t * r.d[0], r.o[1] + hit.t * r.d[1], r.o[2] + hit.t * r.d[2]], o0: [off[4 * hit.id], off[4 * hit.id + 1], off[4 * hit.id + 2]], n: r.z };
      }
      function moveObject(e) {
        var r = ray(e), k = drag.id, bx0 = off[4 * k], by0 = off[4 * k + 1], bz0 = off[4 * k + 2];
        // the object follows the pointer in the plane through the grabbed point that faces the camera: up on the screen lifts it, sideways slides it
        var p = onPlane(r, drag.p, drag.n);
        if (!p) return;
        var mv = limitMove(k, drag.o0[0] + p[0] - drag.p[0], drag.o0[1] + p[1] - drag.p[1], drag.o0[2] + p[2] - drag.p[2]);
        off[4 * k] = mv[0]; off[4 * k + 1] = mv[1]; off[4 * k + 2] = mv[2];
        drag.riders.forEach(function (j) { off[4 * j] += off[4 * k] - bx0; off[4 * j + 1] += off[4 * k + 1] - by0; off[4 * j + 2] += off[4 * k + 2] - bz0; });
        offsetsChanged();
      }
      function panBy(dx, dy) {
        extToOrbit();
        var e = eye(), z = norm(sub(e, cam.target)), x = norm(cross(UP, z)), y = cross(z, x);
        var k = 2 * cam.dist * Math.tan(FOV / 2) / canvas.clientHeight;
        for (var i = 0; i < 3; i++) cam.target[i] += (-dx * x[i] + dy * y[i]) * k;
      }
      function rotateBy(dx, dy) {
        extToOrbit();
        cam.az -= dx * 0.006;
        cam.el = Math.max(0.03, Math.min(1.55, cam.el + dy * 0.006));
      }
      function zoomBy(f) { cam.dist = Math.max(0.25, Math.min(40, cam.dist * f)); }
      canvas.addEventListener("contextmenu", function (e) { e.preventDefault(); });
      var live = !STORY;                                // story mode: the scene takes the pointer only when the page says so (the end of the scroll)
      if (STORY) hand = true;
      canvas.addEventListener("pointerdown", function (e) {
        if (!live) return;
        canvas.setPointerCapture(e.pointerId);
        // mouse only: camera = left button turns, right (or middle) button pans, wheel zooms.
        // In "move objects" mode a left-button drag that starts on an object moves it; a drag that starts on the background, and the right button, still move the camera.
        var right = e.button === 2 || e.button === 1;
        ptrs[e.pointerId] = { x: e.clientX, y: e.clientY, pan: false };
        last = null; pinch = 0; canvas.focus();
        drag = hand && !right && Object.keys(ptrs).length === 1 ? grab(e) : null;
        ptrs[e.pointerId].pan = right;
      });
      function drop(e) {
        var was = drag;
        delete ptrs[e.pointerId]; last = null; pinch = 0; drag = null;
        if (was) released(was.id);
      }
      canvas.addEventListener("pointerup", drop); canvas.addEventListener("pointercancel", drop);
      canvas.addEventListener("pointermove", function (e) {
        var p = ptrs[e.pointerId];
        if (!p) return;
        var ids = Object.keys(ptrs);
        if (ids.length === 1) {
          if (drag) { moveObject(e); return; }
          var dx = e.clientX - p.x, dy = e.clientY - p.y;
          if (p.pan) panBy(dx, dy); else rotateBy(dx, dy);
          p.x = e.clientX; p.y = e.clientY;
        } else if (ids.length === 2) {
          if (drag) { var was2 = drag; drag = null; released(was2.id); }
          p.x = e.clientX; p.y = e.clientY;
          var a = ptrs[ids[0]], b = ptrs[ids[1]], d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
          if (pinch > 0 && last) { zoomBy(pinch / Math.max(d, 1)); panBy(mx - last.x, my - last.y); }
          pinch = d; last = { x: mx, y: my };
        }
        dirty = true;
      });
      canvas.addEventListener("wheel", function (e) {
        if (STORY) return;                              // the wheel scrolls the page
        e.preventDefault();
        zoomBy(Math.exp((e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY) * 0.0012));
        dirty = true;
      }, { passive: false });
      canvas.addEventListener("keydown", function (e) {
        if (STORY) return;
        var step = 0.06 * cam.dist, f = [-Math.cos(cam.az), -Math.sin(cam.az)], r = [-f[1], f[0]], m = null;
        if (e.key === "w" || e.key === "ArrowUp") m = [f[0], f[1]];
        else if (e.key === "s" || e.key === "ArrowDown") m = [-f[0], -f[1]];
        else if (e.key === "a" || e.key === "ArrowLeft") m = [-r[0], -r[1]];
        else if (e.key === "d" || e.key === "ArrowRight") m = [r[0], r[1]];
        if (!m) return;
        e.preventDefault();
        cam.target[0] += m[0] * step; cam.target[1] += m[1] * step; dirty = true;
      });

      // ---------- controls ----------
      var q = function (s) { return root.querySelector(s); };
      var bReset = q("[data-viewer-reset]"), bCull = q("[data-viewer-cull]"), bFull = q("[data-viewer-full]"), bHand = q("[data-viewer-hand]"), bPut = q("[data-viewer-putback]");
      if (bReset) bReset.addEventListener("click", resetView);
      if (bCull) bCull.addEventListener("change", function () { cull = bCull.checked; dirty = true; });
      if (bFull) bFull.addEventListener("click", function () {
        var el = q("[data-viewer-stage]") || root;
        if (document.fullscreenElement) document.exitFullscreen(); else if (el.requestFullscreen) el.requestFullscreen();
      });
      if (bHand) bHand.addEventListener("click", function () {
        hand = !hand; sel = -1; dirty = true;
        bHand.classList.toggle("is-on", hand); bHand.setAttribute("aria-pressed", hand ? "true" : "false");
        root.classList.toggle("viewer-hand", hand);
      });
      if (bPut) bPut.addEventListener("click", function () { off.fill(0); sel = -1; drag = null; physReset(); offsetsChanged(); });
      var bGrav = q("[data-viewer-grav]"), bColl = q("[data-viewer-coll]");
      if (bGrav) bGrav.addEventListener("change", function () { grav = bGrav.checked; if (grav) settle(); else falling.length = 0; });
      if (bColl) bColl.addEventListener("change", function () { coll = bColl.checked; if (!coll) world = null; });
      Array.prototype.forEach.call(root.querySelectorAll("[data-viewer-mode]"), function (el) {
        if ((el.value === "gs" && !meta.splats) || (el.value === "rgb" && !meta.vcolor)) { el.parentNode.style.display = "none"; return; }   // this scene does not ship that display
        el.disabled = false;
        el.addEventListener("change", function () {
          if (!el.checked) return;
          mode = el.value; dirty = true;
          if (mode === "gs") loadSplats();
          if (mode === "rgb") loadColors();
          root.classList.toggle("viewer-gs", mode === "gs");
        });
      });
      canvas.addEventListener("webglcontextlost", function (e) { e.preventDefault(); if (!dead) say("The graphics context was lost. Reload the page to restart the viewer."); });
      var redraw = function () { dirty = true; };
      window.addEventListener("resize", redraw);
      document.addEventListener("fullscreenchange", redraw);
      cleanup.push(function () {
        window.removeEventListener("resize", redraw); document.removeEventListener("fullscreenchange", redraw);
        if (worker) worker.terminate();
      });
      say("");
      root.classList.add("viewer-ready");
      var api = null;
      if (STORY) api = {
        objects: mesh.objects, nobj: NOBJ,
        // camera: eye, right / up / backward axes in the world, vertical field of view (radians); orbitDist: distance to the turning point once the user turns
        setCamera: function (c) { ext = { eye: c.eye.slice(), x: c.x, y: c.y, z: c.z, fovy: c.fovy, orbitDist: c.orbitDist }; dirty = true; },
        setFx: function (k, top, gsBelow, g) { fx[4 * k] = top; fx[4 * k + 1] = gsBelow; fx[4 * k + 2] = g; },
        commitFx: function () { uploadFx(); if (gsOn) dirty = true; dirty = true; },
        setPlanes: function (t) { if (t !== texMix) { texMix = t; dirty = true; } },
        setGs: function (on) { if (on !== gsOn) { gsOn = on; dirty = true; } },
        loadSplats: function () { loadSplats(); },
        splatsReady: function () { return gsState === "ready" && !!order; },
        setEdges: function (list, colors) {
          pL = program(gl, VS_LINE, FS_LINE);
          uL = uniforms(gl, pL, ["u_view", "u_proj", "u_viewport", "u_w", "u_alpha"]);
          var n = list.length, A = new Float32Array(n * 3), Bb = new Float32Array(n * 3), C = new Float32Array(n * 3), i;
          for (i = 0; i < n; i++) {
            var c = colors[list[i].rel] || [0.2, 0.2, 0.2];
            A.set(list[i].a, 3 * i); Bb.set(list[i].b, 3 * i); C.set(c, 3 * i);
          }
          var vao = gl.createVertexArray();
          gl.bindVertexArray(vao);
          function inst(data, name, size, dyn) {
            var b = gl.createBuffer(), loc = gl.getAttribLocation(pL, name);
            gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, dyn ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
            gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
            if (name !== "a_quad") gl.vertexAttribDivisor(loc, 1);
            return b;
          }
          inst(new Float32Array([0, -1, 1, -1, 1, 1, 0, 1]), "a_quad", 2, false);
          inst(A, "a_a", 3, false); inst(Bb, "a_b", 3, false); inst(C, "a_col", 3, false);
          var rb = inst(new Float32Array(n), "a_r", 1, true);
          gl.bindVertexArray(null);
          lines = { vao: vao, n: n, rb: rb, r: new Float32Array(n) };
          dirty = true;
        },
        setEdgeReveal: function (r, alpha) {             // r: per edge, how far it is drawn from the child towards the parent (0 - 1); alpha: all edges
          if (!lines) return;
          lines.r.set(r); gl.bindBuffer(gl.ARRAY_BUFFER, lines.rb); gl.bufferSubData(gl.ARRAY_BUFFER, 0, lines.r);
          lineAlpha = alpha; dirty = true;
        },
        setLive: function (on) { live = on; if (!on) { ptrs = {}; drag = null; sel = -1; } dirty = true; },
        resetObjects: function () { off.fill(0); sel = -1; drag = null; physReset(); offsetsChanged(); },
        moved: function () { for (var k = 0; k < NOBJ; k++) if (off[4 * k] || off[4 * k + 1] || off[4 * k + 2]) return true; return false; },
        redraw: function () { dirty = true; }
      };
      if (opt.onReady) opt.onReady(api);
      draw();
    }
    // destroy(): stop drawing and free the GPU memory, so that another scene can be mounted on a fresh copy of the container
    return { _debug: function () { return dbg; }, destroy: function () {
      if (dead) return;
      dead = true; store = {};
      cleanup.forEach(function (f) { f(); });
      var lc = gl.getExtension("WEBGL_lose_context");
      if (lc) lc.loseContext();
    } };
  }

  window.SceneViewer = { mount: mount, _decodeMesh: decodeMesh, _decodeSplats: decodeSplats, _sortSource: sortSource, _pick: pick, _toHalf: toHalf, _lookAt: lookAt, _perspective: perspective };
})();
