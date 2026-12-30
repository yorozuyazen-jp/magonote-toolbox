'use strict';
/*
 * レシートの切り出し・傾き補正（端末内で処理。外部ライブラリなし）
 *
 * 黒っぽい下敷きの上の白いレシートを、明るさの差で見つける（白い机の上などで見つからなければ、輪郭線で探す）。
 *  1) 縮小した白黒画像を2値化（大津の方法）し、文字の穴を埋めて、つながった白い領域を探す
 *  2) 各領域の外形（凸包）から四隅を求める（最小外接長方形 → 近い外形点で遠近のゆがみも拾う）
 *  3) 元の解像度で四隅を長方形に引き伸ばす（射影変換）
 * detect() は写っているレシートをすべて返す（複数枚の切り出しにそのまま使える）。
 */
(function () {
  const WORK = 640;          // 検出に使う縮小サイズ（長辺）
  const MIN_AREA = 0.01;     // 画面に対するレシートの最小面積
  const MARGIN = 0.012;      // 切り出すときに外側へ足す余白（レシートの大きさに対する割合）

  function grayOf(data, n) {
    const g = new Float32Array(n);
    for (let i = 0; i < n; i++) g[i] = data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114;
    return g;
  }
  // 箱型ぼかし（横→縦）
  function boxBlur(src, w, h, r) {
    const tmp = new Float32Array(w * h); const out = new Float32Array(w * h); const d = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      let s = 0; const row = y * w;
      for (let x = -r; x <= r; x++) s += src[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[row + x] = s / d;
        s += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s / d;
        s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    return out;
  }
  // 大津の方法でしきい値を決める。分離度（0〜1）も返す
  function otsu(g) {
    const hist = new Float64Array(256);
    for (let i = 0; i < g.length; i++) hist[Math.max(0, Math.min(255, g[i] | 0))] += 1;
    const total = g.length; let sumAll = 0;
    for (let i = 0; i < 256; i++) sumAll += i * hist[i];
    let wB = 0; let sumB = 0; let best = 0; let t = 128;
    for (let i = 0; i < 256; i++) {
      wB += hist[i]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += i * hist[i];
      const mB = sumB / wB; const mF = (sumAll - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; t = i; }
    }
    let mean = sumAll / total; let varAll = 0;
    for (let i = 0; i < 256; i++) varAll += hist[i] * (i - mean) * (i - mean);
    return { t, sep: varAll ? best / total / varAll : 0 };
  }
  // 2値画像の膨張(dilate=true)・収縮。正方形の窓、横→縦
  function morph(bin, w, h, r, dilate) {
    const pass = (src, horiz) => {
      const out = new Uint8Array(w * h);
      const L = horiz ? w : h; const M = horiz ? h : w;
      for (let m = 0; m < M; m++) {
        const idx = (k) => (horiz ? m * w + k : k * w + m);
        // 窓の中の1の数を数える
        let c = 0;
        for (let k = 0; k <= Math.min(r, L - 1); k++) c += src[idx(k)];
        for (let k = 0; k < L; k++) {
          const lo = Math.max(0, k - r); const hi = Math.min(L - 1, k + r); const n = hi - lo + 1;
          out[idx(k)] = dilate ? (c > 0 ? 1 : 0) : (c === n ? 1 : 0);
          if (k + r + 1 < L) c += src[idx(k + r + 1)];
          if (k - r >= 0) c -= src[idx(k - r)];
        }
      }
      return out;
    };
    return pass(pass(bin, true), false);
  }
  // つながった白い領域（4近傍）。面積・外接矩形・境界点を返す
  function components(bin, w, h) {
    const label = new Int32Array(w * h); const out = []; const stack = new Int32Array(w * h);
    let next = 0;
    for (let i = 0; i < w * h; i++) {
      if (!bin[i] || label[i]) continue;
      next += 1; let sp = 0; stack[sp++] = i; label[i] = next;
      let area = 0; let minX = w; let minY = h; let maxX = 0; let maxY = 0; const edge = [];
      while (sp) {
        const p = stack[--sp]; const x = p % w; const y = (p - x) / w;
        area += 1;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
        let border = x === 0 || y === 0 || x === w - 1 || y === h - 1;
        const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
        for (const q of nb) {
          if (q < 0) continue;
          if (!bin[q]) { border = true; continue; }
          if (!label[q]) { label[q] = next; stack[sp++] = q; }
        }
        if (border) edge.push([x, y]);
      }
      out.push({ area, minX, minY, maxX, maxY, edge });
    }
    return out;
  }
  function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
  function convexHull(pts) {
    const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (p.length < 3) return p;
    const lower = []; for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
    const upper = []; for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
    upper.pop(); lower.pop();
    return lower.concat(upper);
  }
  function polyArea(q) { let s = 0; for (let i = 0; i < q.length; i++) { const a = q[i]; const b = q[(i + 1) % q.length]; s += a[0] * b[1] - b[0] * a[1]; } return Math.abs(s) / 2; }
  // 凸包の辺の向きごとに外接長方形を作り、面積が最小のものを選ぶ
  function minAreaRect(hull) {
    let best = null;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i]; const b = hull[(i + 1) % hull.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (!len) continue;
      const ux = (b[0] - a[0]) / len; const uy = (b[1] - a[1]) / len; const vx = -uy; const vy = ux;
      let minU = Infinity; let maxU = -Infinity; let minV = Infinity; let maxV = -Infinity;
      for (const p of hull) { const u = p[0] * ux + p[1] * uy; const v = p[0] * vx + p[1] * vy; if (u < minU) minU = u; if (u > maxU) maxU = u; if (v < minV) minV = v; if (v > maxV) maxV = v; }
      const area = (maxU - minU) * (maxV - minV);
      if (!best || area < best.area) {
        const pt = (u, v) => [u * ux + v * vx, u * uy + v * vy];
        best = { area, corners: [pt(minU, minV), pt(maxU, minV), pt(maxU, maxV), pt(minU, maxV)] };
      }
    }
    return best;
  }
  // 四隅を「左上・右上・右下・左下」の順にそろえる（傾き45度未満を想定）
  function orderCorners(q) {
    const cx = q.reduce((s, p) => s + p[0], 0) / 4; const cy = q.reduce((s, p) => s + p[1], 0) / 4;
    const s = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx)); // 時計回り（y下向き）
    let start = 0; let bestSum = Infinity;
    s.forEach((p, i) => { const v = (p[0] - cx) + (p[1] - cy); if (v < bestSum) { bestSum = v; start = i; } }); // 左上 = x+y が最小
    return [0, 1, 2, 3].map((k) => s[(start + k) % 4]);
  }
  function expand(q, ratio) {
    const cx = q.reduce((s, p) => s + p[0], 0) / 4; const cy = q.reduce((s, p) => s + p[1], 0) / 4;
    const size = Math.sqrt(polyArea(q));
    return q.map((p) => { const dx = p[0] - cx; const dy = p[1] - cy; const d = Math.hypot(dx, dy) || 1; const k = (d + size * ratio) / d; return [cx + dx * k, cy + dy * k]; });
  }

  // 輪郭の強さ（Sobel）
  function sobel(g, w, h) {
    const m = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const gx = g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - 1] - g[i + w - 1];
        const gy = g[i + w - 1] + 2 * g[i + w] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - w] - g[i - w + 1];
        m[i] = Math.abs(gx) + Math.abs(gy);
      }
    }
    return m;
  }
  // 白い机など、明るさの差が小さいとき用：輪郭線で囲まれた内側を探す
  function edgeRegions(g, w, h) {
    const mag = sobel(g, w, h);
    const sample = []; for (let i = 0; i < mag.length; i += 7) sample.push(mag[i]);
    sample.sort((a, b) => a - b);
    const med = sample[sample.length >> 1]; const p90 = sample[Math.floor(sample.length * 0.9)];
    const T = Math.max(12, med * 4 + 4, Math.min(p90, 18)); // 机の細かい模様・ノイズは拾わない
    // ヒステリシス：はっきりした輪郭につながっている弱い輪郭も拾う（薄い影しかないレシートの縁）
    const TL = Math.max(7, T * 0.5, med * 2.5);
    let e = new Uint8Array(w * h);
    {
      const st = new Int32Array(w * h); let sp = 0;
      for (let i = 0; i < e.length; i++) if (mag[i] > T) { e[i] = 1; st[sp++] = i; }
      while (sp) {
        const p = st[--sp]; const x = p % w;
        for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < w * (h - 1) ? p + w : -1, p >= w && x > 0 ? p - w - 1 : -1, p >= w && x < w - 1 ? p - w + 1 : -1, p < w * (h - 1) && x > 0 ? p + w - 1 : -1, p < w * (h - 1) && x < w - 1 ? p + w + 1 : -1]) {
          if (q >= 0 && !e[q] && mag[q] > TL) { e[q] = 1; st[sp++] = q; }
        }
      }
    }
    const rc = Math.max(3, Math.round(Math.max(w, h) / 200));
    e = morph(e, w, h, rc, true); // 途切れた輪郭をつなぐ
    // 画面の端から、輪郭を越えずにたどり着ける所は外側
    const out = new Uint8Array(w * h); const st = new Int32Array(w * h); let sp = 0;
    const push = (i) => { if (!e[i] && !out[i]) { out[i] = 1; st[sp++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (sp) {
      const p = st[--sp]; const x = p % w;
      if (x > 0) push(p - 1); if (x < w - 1) push(p + 1); if (p >= w) push(p - w); if (p < w * (h - 1)) push(p + w);
    }
    // 外側からたどり着けない所（輪郭線そのものと、その内側の文字なども含む）＝ 囲まれた物
    let inside = new Uint8Array(w * h);
    for (let i = 0; i < inside.length; i++) inside[i] = out[i] ? 0 : 1;
    inside = morph(inside, w, h, rc, false); // 太らせた輪郭の分を戻す
    const ro = Math.max(3, Math.round(Math.max(w, h) / 100));
    inside = morph(morph(inside, w, h, ro, false), w, h, ro, true); // 机の模様や、近くのレシートとの細いつながりを切る
    return inside;
  }
  // 白い領域の中の穴（外側とつながっていない黒い所）を埋める
  function fillHoles(bin, w, h) {
    const out = new Uint8Array(w * h); const st = new Int32Array(w * h); let sp = 0;
    const push = (i) => { if (!bin[i] && !out[i]) { out[i] = 1; st[sp++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (sp) {
      const p = st[--sp]; const x = p % w;
      if (x > 0) push(p - 1); if (x < w - 1) push(p + 1); if (p >= w) push(p - w); if (p < w * (h - 1)) push(p + w);
    }
    const r = new Uint8Array(w * h);
    for (let i = 0; i < r.length; i++) r[i] = out[i] ? 0 : 1;
    return r;
  }
  // くっついた領域を分ける：大きく削って残った芯ごとに、近い方の芯へ割り当て直す
  function splitRegions(bin, w, h) {
    // 削る量をいくつか試し、十分な大きさの芯がいちばん多く残る量を使う（長方形は削っても割れないので、割れたら別の物）
    const minCore = MIN_AREA * w * h * 0.15;
    let core = null; let bestN = 0;
    for (const div of [60, 40, 28, 20, 16, 13]) {
      const rr = Math.max(3, Math.round(Math.max(w, h) / div));
      const c = morph(bin, w, h, rr, false);
      const nBig = components(c, w, h).filter((k) => k.area >= minCore).length;
      if (nBig > bestN) { bestN = nBig; core = c; }
    }
    if (!core || bestN <= 1) return components(bin, w, h); // 分ける必要なし
    const lab = new Int32Array(w * h); const q = new Int32Array(w * h); let qh = 0; let qt = 0; let n = 0;
    const seen = new Uint8Array(w * h);
    for (let i = 0; i < core.length; i++) {
      if (!core[i] || seen[i]) continue;
      n += 1; const st = [i]; seen[i] = 1;
      while (st.length) { const p = st.pop(); lab[p] = n; q[qt++] = p; const x = p % w;
        for (const r of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < w * (h - 1) ? p + w : -1]) if (r >= 0 && core[r] && !seen[r]) { seen[r] = 1; st.push(r); } }
    }
    while (qh < qt) { // 芯から外へ、元の領域の中だけを広げる
      const p = q[qh++]; const x = p % w;
      for (const r of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < w * (h - 1) ? p + w : -1]) if (r >= 0 && bin[r] && !lab[r]) { lab[r] = lab[p]; q[qt++] = r; }
    }
    const comps = [];
    for (let k = 1; k <= n; k++) comps.push({ area: 0, minX: w, minY: h, maxX: 0, maxY: 0, edge: [] });
    for (let p = 0; p < w * h; p++) {
      const L = lab[p]; if (!L) continue;
      const c = comps[L - 1]; const x = p % w; const y = (p - x) / w;
      c.area += 1; if (x < c.minX) c.minX = x; if (x > c.maxX) c.maxX = x; if (y < c.minY) c.minY = y; if (y > c.maxY) c.maxY = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || lab[p - 1] !== L || lab[p + 1] !== L || lab[p - w] !== L || lab[p + w] !== L) c.edge.push([x, y]);
    }
    return comps;
  }
  // 2値画像から、レシートらしい四角形を集める
  function quadsFrom(comps, w, h, scale, W, H, dbg, minFill) {
    const found = [];
    for (const comp of comps) {
      if (comp.area < MIN_AREA * w * h) continue;
      dbg.comps.push({ area: comp.area, box: [comp.minX, comp.minY, comp.maxX, comp.maxY] });
      // 画面の端に触れている白い領域は、テーブルや服などの背景とみなす（レシートは枠の内側に置いて撮る）
      if (comp.minX <= 1 || comp.minY <= 1 || comp.maxX >= w - 2 || comp.maxY >= h - 2) { dbg.comps[dbg.comps.length - 1].skip = 'edge'; continue; }
      const hull = convexHull(comp.edge);
      if (hull.length < 4) continue;
      const rect = minAreaRect(hull);
      // 長方形の各角に最も近い外形点を角とする（斜めから撮ったときの台形のゆがみを拾う）
      let quad = rect.corners.map((cp) => hull.reduce((b, p) => (Math.hypot(p[0] - cp[0], p[1] - cp[1]) < Math.hypot(b[0] - cp[0], b[1] - cp[1]) ? p : b), hull[0]));
      if (polyArea(quad) < 0.85 * rect.area) quad = rect.corners;
      const fill = comp.area / Math.max(1, polyArea(quad));
      if (fill < minFill) continue; // 長方形らしくない
      quad = expand(orderCorners(quad), MARGIN).map((p) => [Math.min(W, Math.max(0, p[0] / scale)), Math.min(H, Math.max(0, p[1] / scale))]);
      found.push({ quad, score: fill, area: comp.area });
    }
    return found;
  }

  // 写っているレシートを探す。戻り値：[{ quad: [[x,y]×4]（元画像の座標・左上から時計回り）, score }]（大きい順）
  // 1) 明るさの差（黒っぽい下敷きの上の白いレシート）で探す
  // 2) 見つからなければ、輪郭線で囲まれた所を探す（白い机の上など）
  function detect(canvas, work = WORK) {
    const W = canvas.width; const H = canvas.height;
    const scale = Math.min(1, work / Math.max(W, H));
    const w = Math.max(1, Math.round(W * scale)); const h = Math.max(1, Math.round(H * scale));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, w, h);
    const g = boxBlur(grayOf(ctx.getImageData(0, 0, w, h).data, w * h), w, h, 2);
    c.width = 0; c.height = 0;
    const { t, sep } = otsu(g);
    const dbg = { t, sep: +sep.toFixed(3), comps: [], mode: 'brightness' }; window.__cropDebug = dbg; // 調査用の途中経過
    let found = [];
    if (sep >= 0.45) {
      let bin = new Uint8Array(w * h);
      for (let i = 0; i < bin.length; i++) bin[i] = g[i] > t ? 1 : 0;
      const r = Math.max(2, Math.round(Math.max(w, h) / 160));
      bin = morph(morph(bin, w, h, r, true), w, h, r, false);       // 文字の穴を埋める
      bin = morph(morph(bin, w, h, 2, false), w, h, 2, true);       // 細いつながり・小さな点を消す
      found = quadsFrom(components(bin, w, h), w, h, scale, W, H, dbg, 0.6);
    }
    // 輪郭で探すのは、背景が明るいとき（明るさの差が小さい、または画面の端までつながる大きな明るい所＝白い机がある）だけ。
    // 黒い下敷きで手がレシートを隠した瞬間などに、手や影を誤って拾わないようにする
    const brightBg = sep < 0.45 || dbg.comps.some((k) => k.skip === 'edge' && k.area > 0.3 * w * h);
    if (!found.length && brightBg) {
      dbg.mode = 'edges';
      found = quadsFrom(splitRegions(edgeRegions(g, w, h), w, h), w, h, scale, W, H, dbg, 0.75);
    }
    return found.sort((a, b) => b.area - a.area);
  }

  // 連立方程式（ガウスの消去法）
  function solve(A, b) {
    const n = b.length;
    for (let i = 0; i < n; i++) {
      let p = i; for (let k = i + 1; k < n; k++) if (Math.abs(A[k][i]) > Math.abs(A[p][i])) p = k;
      [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
      for (let k = i + 1; k < n; k++) { const f = A[k][i] / A[i][i]; for (let j = i; j < n; j++) A[k][j] -= f * A[i][j]; b[k] -= f * b[i]; }
    }
    const x = new Array(n).fill(0);
    for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let j = i + 1; j < n; j++) s -= A[i][j] * x[j]; x[i] = s / A[i][i]; }
    return x;
  }
  // 出力の長方形の点 → 元画像の四隅 への射影変換
  function homography(from, to) {
    const A = []; const b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = from[i]; const [u, v] = to[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    return solve(A, b);
  }
  // 四隅で囲まれた部分を、まっすぐな長方形に引き伸ばす（最大辺 maxEdge）
  function warpQuad(canvas, quad, maxEdge) {
    const [tl, tr, br, bl] = quad;
    const d = (a, b2) => Math.hypot(a[0] - b2[0], a[1] - b2[1]);
    let ow = Math.max(d(tl, tr), d(bl, br)); let oh = Math.max(d(tl, bl), d(tr, br));
    const s = Math.min(1, maxEdge / Math.max(ow, oh));
    ow = Math.max(1, Math.round(ow * s)); oh = Math.max(1, Math.round(oh * s));
    const Hm = homography([[0, 0], [ow, 0], [ow, oh], [0, oh]], quad);
    // 四隅を囲む範囲だけを読み込む（iPhoneのメモリ上限対策）
    const bx0 = Math.max(0, Math.floor(Math.min(tl[0], tr[0], br[0], bl[0]))); const by0 = Math.max(0, Math.floor(Math.min(tl[1], tr[1], br[1], bl[1])));
    const bx1 = Math.min(canvas.width, Math.ceil(Math.max(tl[0], tr[0], br[0], bl[0])) + 1); const by1 = Math.min(canvas.height, Math.ceil(Math.max(tl[1], tr[1], br[1], bl[1])) + 1);
    const W = Math.max(2, bx1 - bx0); const Hh = Math.max(2, by1 - by0);
    const src = canvas.getContext('2d', { willReadFrequently: true }).getImageData(bx0, by0, W, Hh).data;
    const out = new ImageData(ow, oh); const o = out.data;
    for (let y = 0; y < oh; y++) {
      for (let x = 0; x < ow; x++) {
        const den = Hm[6] * x + Hm[7] * y + 1;
        let sx = (Hm[0] * x + Hm[1] * y + Hm[2]) / den - bx0; let sy = (Hm[3] * x + Hm[4] * y + Hm[5]) / den - by0;
        sx = Math.min(W - 1.001, Math.max(0, sx)); sy = Math.min(Hh - 1.001, Math.max(0, sy));
        const x0 = sx | 0; const y0 = sy | 0; const fx = sx - x0; const fy = sy - y0;
        const i00 = (y0 * W + x0) * 4; const i10 = i00 + 4; const i01 = i00 + W * 4; const i11 = i01 + 4;
        const k = (y * ow + x) * 4;
        for (let c = 0; c < 3; c++) {
          o[k + c] = (src[i00 + c] * (1 - fx) + src[i10 + c] * fx) * (1 - fy) + (src[i01 + c] * (1 - fx) + src[i11 + c] * fx) * fy;
        }
        o[k + 3] = 255;
      }
    }
    const c = document.createElement('canvas'); c.width = ow; c.height = oh;
    c.getContext('2d').putImageData(out, 0, 0);
    return c;
  }
  function downscale(canvas, maxEdge) {
    const s = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
    if (s === 1) return canvas;
    const c = document.createElement('canvas'); c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
    c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
    return c;
  }
  // 一番大きいレシートを切り出す。見つからなければ全体を縮小して返す
  function cropLargest(canvas, maxEdge) {
    const found = detect(canvas);
    if (!found.length) return { canvas: null, ok: false };
    return { canvas: warpQuad(canvas, found[0].quad, maxEdge), ok: true, quad: found[0].quad };
  }
  // 見つかったレシートをすべて切り出す（複数枚モード用）
  function cropAll(canvas, maxEdge) {
    return findAll(canvas).map((f) => ({ canvas: warpQuad(canvas, f.quad, maxEdge), ok: true, quad: f.quad }));
  }
  // 並べて撮った複数枚のレシートを、読む順（上の段から、各段は左から）に並べて返す。
  // 一番大きいレシートに比べて小さすぎるもの（小物・ゴミ）は除く
  const MULTI_MIN_RATIO = 0.12;
  // 小さすぎるもの（小物・ゴミ）を除く
  function pickAll(found) {
    if (found.length <= 1) return found;
    const big = Math.max(...found.map((f) => f.area));
    return found.filter((f) => f.area >= big * MULTI_MIN_RATIO);
  }
  // 切り出すと横長になる（レシートが横向きに写っている）か
  function isSideways(quad) {
    const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const [tl, tr, br, bl] = quad;
    return Math.max(d(tl, tr), d(bl, br)) > 1.1 * Math.max(d(tl, bl), d(tr, br));
  }
  // 写真を rot 度（右回り）回したときの座標
  function rotPoint(p, rot, W, H) {
    if (rot === 90) return [H - p[1], p[0]];
    if (rot === 270) return [p[1], W - p[0]];
    return p;
  }
  function findAll(canvas, work = WORK) { return orderFound(pickAll(detect(canvas, work))); }
  // 読む順（上の段から、各段は左から）に並べる。rot を指定すると、回したあとの向きで並べる
  function orderFound(found, rot = 0, W = 0, H = 0) {
    if (found.length <= 1) return found;
    const list = found.map((f) => {
      const q = f.quad.map((p) => rotPoint(p, rot, W, H));
      const xs = q.map((p) => p[0]); const ys = q.map((p) => p[1]);
      return Object.assign({}, f, { cx: (Math.min(...xs) + Math.max(...xs)) / 2, cy: (Math.min(...ys) + Math.max(...ys)) / 2, top: Math.min(...ys), bottom: Math.max(...ys) });
    });
    // 縦の範囲が重なるものを同じ段とみなす
    list.sort((a, b) => a.top - b.top);
    const rows = [];
    list.forEach((f) => {
      const row = rows.find((r) => f.cy >= r.top && f.cy <= r.bottom);
      if (row) { row.items.push(f); row.top = Math.min(row.top, f.top); row.bottom = Math.max(row.bottom, f.bottom); } else rows.push({ top: f.top, bottom: f.bottom, items: [f] });
    });
    rows.sort((a, b) => a.top - b.top);
    return rows.flatMap((r) => r.items.sort((a, b) => a.cx - b.cx));
  }
  // キャンバスを右回りに 90 / 180 / 270 度回す
  function rotateCanvas(cv, rot) {
    rot = ((rot % 360) + 360) % 360;
    if (!rot) return cv;
    const c = document.createElement('canvas');
    c.width = rot === 180 ? cv.width : cv.height; c.height = rot === 180 ? cv.height : cv.width;
    const x = c.getContext('2d');
    if (rot === 90) { x.translate(c.width, 0); x.rotate(Math.PI / 2); }
    else if (rot === 180) { x.translate(c.width, c.height); x.rotate(Math.PI); }
    else { x.translate(0, c.height); x.rotate(-Math.PI / 2); }
    x.drawImage(cv, 0, 0);
    return c;
  }
  window.ReceiptCrop = { detect, pickAll, isSideways, findAll, orderFound, rotateCanvas, warpQuad, downscale, cropLargest, cropAll };
})();
