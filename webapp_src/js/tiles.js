// 地面のドット絵タイル（16×16）
// どのタイルも上下左右の端がつながるように作っている。
// 同じ地面のマスが隣り合うと、継ぎ目のない1つの土地に見える。
(function () {
  'use strict';
  const N = 16;

  function blank(c) { return new Array(N * N).fill(c); }
  function wrap(v) { return ((v % N) + N) % N; }
  function set(t, x, y, c) { t[wrap(y) * N + wrap(x)] = c; }
  // 文字で描いた小さな絵を貼る（'.' は透明）
  function stamp(t, x, y, rows, pal) {
    rows.forEach((row, j) => {
      [...row].forEach((ch, i) => { if (ch !== '.') set(t, x + i, y + j, pal[ch]); });
    });
  }

  // ---- 各タイル（v: マスごとの変化、f: アニメーションのコマ 0/1） ----

  function stone() {
    const M = '#77716b', S = '#a39e97', H = '#c6c1ba', D = '#8a847e';
    const t = blank(M);
    // 大きさの違う石を互い違いに並べる（端をまたぐ石は反対側につながる）
    [[0, 0, 9, 7], [10, 0, 5, 7], [13, 8, 8, 7], [6, 8, 6, 7]].forEach(([x0, y0, w, h]) => {
      for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++) {
          const ex = i === 0 || i === w - 1, ey = j === 0 || j === h - 1;
          if (ex && ey) continue; // 角を落として丸く見せる
          let c = S;
          if (j === 0 || (i === 0 && j < h - 1)) c = H;
          if (j === h - 1 || i === w - 1) c = D;
          set(t, x0 + i, y0 + j, c);
        }
      }
    });
    [[4, 3], [12, 4], [9, 11], [1, 12]].forEach(([x, y]) => set(t, x, y, D));
    return t;
  }

  function gravel() {
    const B = '#b2aea8';
    const P = { L: '#dcd8d2', M: '#918d88', D: '#6f6b67' };
    const t = blank(B);
    const big = ['.LM.', 'LMMM', 'MMMD', '.DD.'];
    const small = ['LM', 'MD'];
    [[1, 1], [9, 4], [3, 10], [11, 11]].forEach(([x, y]) => stamp(t, x, y, big, P));
    [[13, 0], [6, 6], [0, 7], [8, 14], [15, 8]].forEach(([x, y]) => stamp(t, x, y, small, P));
    [[6, 2], [12, 2], [9, 9], [14, 6], [1, 14]].forEach(([x, y]) => set(t, x, y, P.D));
    return t;
  }

  function wood() {
    const L = '#c4884f', B = '#a86e3e', G = '#8f5a32', D = '#6b4226';
    const t = blank(B);
    const joints = [4, 12, 8, 1];
    for (let p = 0; p < 4; p++) {
      const y0 = p * 4;
      for (let x = 0; x < N; x++) { set(t, x, y0, L); set(t, x, y0 + 3, D); }
      for (let y = y0; y < y0 + 3; y++) set(t, joints[p], y, D);
    }
    [[1, 1], [2, 1], [9, 2], [10, 2], [6, 5], [7, 5], [14, 6], [3, 9], [11, 9], [12, 9], [5, 13], [6, 13], [14, 14]]
      .forEach(([x, y]) => set(t, x, y, G));
    return t;
  }

  function grassBase(f) {
    const B = '#72c04c', D = '#4f9a36', L = '#9ad86a';
    const t = blank(B);
    [[1, 2], [6, 1], [13, 4], [9, 12], [3, 14], [15, 9]].forEach(([x, y]) => set(t, x, y, L));
    // 草の房（コマごとに先端が左右に揺れる）
    [[3, 5], [11, 3], [7, 10], [14, 13], [1, 11], [10, 15]].forEach(([x, y], k) => {
      set(t, x, y, D); set(t, x - 1, y - 1, D); set(t, x + 1, y - 1, D);
      if ((f + k) % 2) set(t, x + 1, y - 2, L); else set(t, x - 1, y - 2, L);
    });
    return t;
  }

  function wetGrass(v, f) {
    const t = grassBase(f);
    const P = { W: '#5aa7e0', R: '#4a90c8' };
    const spots = [[5, 6], [3, 9], [8, 5], [6, 8]];
    const [px, py] = spots[v % spots.length];
    stamp(t, px, py, ['.WWWW.', 'WWWWWW', '.RWWR.'], P);
    set(t, px + 1 + f * 2, py, '#c4e8ff'); // 水面のきらめき
    return t;
  }

  function flowers(v, f) {
    const t = grassBase(f);
    const C = '#ffe17a';
    [[3, 3, '#f4a3c0'], [11, 7, '#fbfaf6'], [6, 12, '#f4a3c0'], [14, 14, '#fbfaf6']].forEach(([x, y, p]) => {
      set(t, x, y, C); set(t, x - 1, y, p); set(t, x + 1, y, p); set(t, x, y - 1, p); set(t, x, y + 1, p);
    });
    return t;
  }

  function sand() {
    const B = '#ead7a0', L = '#f6e8c0', D = '#d2bb7f';
    const t = blank(B);
    [[2, 2], [9, 4], [5, 8], [12, 10], [1, 13], [10, 14]].forEach(([x, y]) => {
      set(t, x, y, D); set(t, x + 1, y, D); set(t, x + 2, y - 1, D); set(t, x, y - 1, L);
    });
    [[7, 1], [14, 7], [3, 11], [8, 12]].forEach(([x, y]) => set(t, x, y, L));
    return t;
  }

  function dirt() {
    const B = '#8b603d', D = '#6c4729', L = '#a77a50';
    const t = blank(B);
    [[2, 1], [9, 3], [5, 7], [13, 8], [1, 12], [10, 13], [6, 15]].forEach(([x, y]) => { set(t, x, y, D); set(t, x + 1, y, D); });
    [[6, 2], [14, 4], [3, 9], [11, 11], [15, 15]].forEach(([x, y]) => set(t, x, y, L));
    return t;
  }

  function snow(v, f) {
    const B = '#eef3f7', S = '#d6e2eb', W = '#ffffff';
    const t = blank(B);
    [[1, 3], [8, 2], [4, 9], [12, 7], [9, 13], [14, 14]].forEach(([x, y]) => {
      set(t, x, y, S); set(t, x + 1, y, S); set(t, x + 2, y, S);
    });
    (f ? [[5, 5], [13, 11], [2, 14]] : [[11, 2], [6, 12], [15, 8]]).forEach(([x, y]) => set(t, x, y, W));
    return t;
  }

  function water(v, f) {
    const B = '#4f9fdc', L = '#86c3f2', D = '#3d84bf';
    const t = blank(B);
    [[1, 3], [9, 6], [4, 11], [12, 13]].forEach(([x, y]) => {
      const s = f ? 1 : 0;
      set(t, x + s, y, L); set(t, x + 1 + s, y, L); set(t, x + 2 + s, y - 1, L); set(t, x + 3 + s, y - 1, L);
    });
    [[6, 1], [14, 9], [2, 15]].forEach(([x, y]) => set(t, x, y, D));
    return t;
  }

  function empty() {
    const t = blank('#f2ece2');
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        if ((x % 8 === 2 && y % 8 === 2) || (x % 8 === 6 && y % 8 === 6)) set(t, x, y, '#e4dbcc');
      }
    }
    return t;
  }

  // 一覧（ここに足せば「地面の編集」の絵柄の候補に出る）
  const DEFS = {
    stone:    { name: '石畳',     fn: stone,    accent: '#c6c1ba' },
    gravel:   { name: '砂利',     fn: gravel,   accent: '#918d88' },
    wood:     { name: '木の板',   fn: wood,     accent: '#c4884f' },
    wetgrass: { name: '濡れた草', fn: wetGrass, accent: '#9ad86a' },
    flowers:  { name: '花畑',     fn: flowers,  accent: '#f4a3c0' },
    sand:     { name: '砂',       fn: sand,     accent: '#d2bb7f' },
    dirt:     { name: '土',       fn: dirt,     accent: '#a77a50' },
    snow:     { name: '雪',       fn: snow,     accent: '#d6e2eb' },
    water:    { name: '水',       fn: water,    accent: '#86c3f2' },
    empty:    { name: 'なし',     fn: empty,    accent: '#e4dbcc' },
  };

  function hexToRgb(h) {
    return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  }

  const cache = new Map();
  // [r,g,b] が 256 個並んだ配列を返す
  function get(id, v = 0, f = 0) {
    const def = DEFS[id] || DEFS.empty;
    const key = `${id}:${v % 4}:${f}`;
    if (!cache.has(key)) cache.set(key, def.fn(v % 4, f).map(hexToRgb));
    return cache.get(key);
  }

  const urlCache = new Map();
  // 画像（data URL）にする。パレットや一覧の見本に使う
  function dataURL(id, v = 0) {
    const key = `${id}:${v}`;
    if (urlCache.has(key)) return urlCache.get(key);
    const c = document.createElement('canvas');
    c.width = N; c.height = N;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(N, N);
    get(id, v, 0).forEach(([r, g, b], i) => {
      img.data[i * 4] = r; img.data[i * 4 + 1] = g; img.data[i * 4 + 2] = b; img.data[i * 4 + 3] = 255;
    });
    ctx.putImageData(img, 0, 0);
    const url = c.toDataURL();
    urlCache.set(key, url);
    return url;
  }

  window.Tiles = {
    SIZE: N,
    get,
    dataURL,
    accent: id => (DEFS[id] || DEFS.empty).accent,
    // 絵柄の候補（なし は除く）
    choices: Object.keys(DEFS).filter(k => k !== 'empty').map(k => ({ id: k, name: DEFS[k].name })),
  };
})();
