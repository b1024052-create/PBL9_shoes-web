// あしおとバイオーム（仮）
  // マップを地面で塗り、靴に送る。左下を[0,0]とし、カードにマスの位置（[x,y]）を書き込んでおく。
(function () {
  'use strict';

  const $ = sel => document.querySelector(sel);
  const STORE = 'ashioto-biome-v1';
  const T = Tiles.SIZE;

  // ---------------------------------------------------------------
  // データ
  // ---------------------------------------------------------------
  function defaultState() {
    return {
      rev: 0,
      cols: 3, rows: 3,
      entrance: 'bottom',
      volume: 25,
      grounds: [
        { id: 'g1', name: '石',       tile: 'stone',    start: 1,  count: 6 },
        { id: 'g2', name: '砂利',     tile: 'gravel',   start: 7,  count: 4 },
        { id: 'g3', name: '木',       tile: 'wood',     start: 11, count: 6 },
        { id: 'g4', name: '濡れた草', tile: 'wetgrass', start: 17, count: 5 },
      ],
      // 靴ごとに別のマップを持つ。hw はつながったときに靴から届くID
      shoes: [{
        id: 's1', name: '靴1', hw: null,
        cells: { '0,0': 'g1', '1,0': 'g1', '2,0': 'g2', '0,1': 'g4', '2,1': 'g3', '0,2': 'g4', '1,2': 'g4', '2,2': 'g3' },
      }],
      currentShoe: 's1',
    };
  }

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE));
      if (s && Array.isArray(s.grounds) && Array.isArray(s.shoes)) return s;
    } catch (e) { /* 読めなければ初期状態 */ }
    return defaultState();
  }
  function save() {
    try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* 保存できない環境でも動かす */ }
  }

  let S = load();

  // 画面だけで使う一時的な状態
  const ui = {
    selected: S.grounds[0] ? S.grounds[0].id : 'erase',
    frame: 0,
    cell: 0,             // 1マスの表示サイズ(px)
    press: null,         // 指で押している最中の情報
    stepMode: false,     // デモ：タップで踏む
    savedRev: -1,        // 靴が保存済みと返した rev
    connectedHw: null,   // いまつながっている靴のID
    stepTimer: null,
  };

  const key = (x, y) => `${x},${y}`;
  const label = k => `[${k}]`;  // カードに書く文字と同じ形
  const shoe = () => S.shoes.find(s => s.id === S.currentShoe) || S.shoes[0];
  const ground = id => S.grounds.find(g => g.id === id);
  const tileOf = gid => { const g = ground(gid); return g ? g.tile : 'empty'; };

  function hash(x, y, s) {
    let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(s, 1442695041);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  }

  // データを変えたら必ず呼ぶ（保存して、靴に送る）
  let syncTimer = null;
  function changed() {
    S.rev++;
    save();
    clearTimeout(syncTimer);
    syncTimer = setTimeout(sync, 250);
    renderStatus();
  }

  function sync() {
    const sh = S.shoes.find(s => s.hw && s.hw === ui.connectedHw);
    if (!sh) return;
    const cells = {};
    Object.entries(sh.cells).forEach(([k, gid]) => {
      const g = ground(gid);
      if (g) cells[k] = [g.start, g.count];
    });
    Link.sendConfig({ rev: S.rev, volume: S.volume, cells, app: S });
  }

  // ---------------------------------------------------------------
  // マップの描画
  // ---------------------------------------------------------------
  const canvas = $('#terrain');
  const ctx = canvas.getContext('2d');

  function layout() {
    const stage = $('#stage').getBoundingClientRect();
    const side = S.entrance === 'left' || S.entrance === 'right' ? 26 : 0;
    const vert = S.entrance === 'top' || S.entrance === 'bottom' ? 26 : 0;
    const availW = stage.width - 24 - 18 - side;
    const availH = stage.height - 12 - 18 - vert;
    ui.cell = Math.max(24, Math.floor(Math.min(availW / S.cols, availH / S.rows)));

    const w = ui.cell * S.cols, h = ui.cell * S.rows;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    $('#map').style.width = w + 'px';
    $('#map').style.height = h + 'px';

    const ax = $('#axisX'), ay = $('#axisY');
    ax.innerHTML = ''; ay.innerHTML = '';
    for (let x = 0; x < S.cols; x++) ax.append(el('span', { style: `width:${ui.cell}px` }, String(x)));
    for (let y = S.rows - 1; y >= 0; y--) ay.append(el('span', { style: `height:${ui.cell}px` }, String(y)));

    const ent = $('#entrance');
    const areas = { top: 'et', bottom: 'eb', left: 'el', right: 'er' };
    const texts = { top: '▲入口', bottom: '▼入口', left: '◀入口', right: '入口▶' };
    ent.style.gridArea = areas[S.entrance];
    ent.textContent = texts[S.entrance];
    ent.classList.toggle('side', !!side);

    renderTerrain();
  }

  // 境目のずれ（-1, 0, +1）。2ドットごとに変わるギザギザの線になる
  // 境目の両側のマスから同じ値が出るよう、境目の位置だけで決める
  function edgeShift(bx, by, along, vertical) {
    const v = hash(bx, by, (vertical ? 100 : 200) + Math.floor(along / 2));
    return v < 0.3 ? -1 : v < 0.7 ? 0 : 1;
  }

  // ドット絵の地形を描く。違う地面との境目は1ドットだけ食い込ませてなじませる
  function renderTerrain() {
    const W = S.cols * T, H = S.rows * T;
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    const img = ctx.createImageData(W, H);
    const cells = shoe().cells;
    const gidAt = (x, y) => (x < 0 || y < 0 || x >= S.cols || y >= S.rows) ? undefined : (cells[key(x, y)] || null);
    const tileAt = (x, y) => Tiles.get(tileOf(gidAt(x, y)), Math.floor(hash(x, y, 7) * 4), ui.frame);

    for (let cy = 0; cy < S.rows; cy++) {
      for (let cx = 0; cx < S.cols; cx++) {
        const me = gidAt(cx, cy);
        const own = tileAt(cx, cy);
        // 表示上の上側は、座標上では y + 1
        const nb = [[-1, 0], [1, 0], [0, 1], [0, -1]].map(([dx, dy]) => {
          const g = gidAt(cx + dx, cy + dy);
          return g === undefined || g === me ? null : tileAt(cx + dx, cy + dy);
        });
        for (let ly = 0; ly < T; ly++) {
          for (let lx = 0; lx < T; lx++) {
            const px = cx * T + lx, py = (S.rows - 1 - cy) * T + ly;
            let src = own;
            // 左・右・上・下の境目。ずれが自分側に入り込んでいたら、隣の絵を使う
            if (nb[0] && lx === 0 && edgeShift(cx, cy, ly, true) === 1) src = nb[0];
            else if (nb[1] && lx === T - 1 && edgeShift(cx + 1, cy, ly, true) === -1) src = nb[1];
            else if (nb[2] && ly === 0 && edgeShift(cx, cy + 1, lx, false) === 1) src = nb[2];
            else if (nb[3] && ly === T - 1 && edgeShift(cx, cy, lx, false) === -1) src = nb[3];
            const [r, g, b] = src[ly * T + lx];
            const i = (py * W + px) * 4;
            img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  function place(node, k) {
    const [x, y] = k.split(',').map(Number);
    node.style.left = x * ui.cell + 'px';
    node.style.top = (S.rows - 1 - y) * ui.cell + 'px';
    node.style.width = ui.cell + 'px';
    node.style.height = ui.cell + 'px';
    return node;
  }

  // 置いた瞬間：タイルが弾み、粒が散る
  function pop(k, gid) {
    const fx = $('#fx');
    const tile = tileOf(gid);
    const p = place(el('div', { class: 'fx pop' }), k);
    p.style.backgroundImage = `url(${Tiles.dataURL(tile, 0)})`;
    fx.append(p);
    setTimeout(() => p.remove(), 300);

    const [x, y] = k.split(',').map(Number);
    const size = Math.max(4, Math.round(ui.cell / 10));
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + hash(i, x, y) * 0.6;
      const r = ui.cell * (0.45 + hash(x, y, i) * 0.25);
      const b = el('div', { class: 'bit' });
      Object.assign(b.style, {
        left: (x + 0.5) * ui.cell - size / 2 + 'px',
        top: (y + 0.5) * ui.cell - size / 2 + 'px',
        width: size + 'px', height: size + 'px',
        background: Tiles.accent(tile),
      });
      b.style.setProperty('--dx', Math.cos(a) * r + 'px');
      b.style.setProperty('--dy', Math.sin(a) * r + 'px');
      fx.append(b);
      setTimeout(() => b.remove(), 520);
    }
  }

  // 踏んだマスを光らせる
  const FOOT = ['.X.X.X..', '........', '.XXXXX..', 'XXXXXXX.', 'XXXXXXX.', '.XXXXXX.', '..XXXXX.', '..XXXX..', '..XXXX..', '..XXXX..', '...XX...'];
  function footSVG() {
    const rects = [];
    FOOT.forEach((row, y) => [...row].forEach((c, x) => { if (c === 'X') rects.push(`<rect x="${x}" y="${y}" width="1" height="1"/>`); }));
    return `<svg viewBox="0 0 8 11" shape-rendering="crispEdges" fill="#FFFFFF">${rects.join('')}</svg>`;
  }
  function showStep(k) {
    const old = $('#fx .step');
    if (old) old.remove();
    const s = place(el('div', { class: 'fx step' }), k);
    s.innerHTML = footSVG();
    $('#fx').append(s);
    setTimeout(() => s.remove(), 1800);
  }

  // ---------------------------------------------------------------
  // 塗る
  // ---------------------------------------------------------------
  const mapEl = $('#map');
  const ghost = $('#ghost');

  function cellAt(e) {
    const r = mapEl.getBoundingClientRect();
    const x = Math.floor((e.clientX - r.left) / ui.cell);
    const screenY = Math.floor((e.clientY - r.top) / ui.cell);
    const y = S.rows - 1 - screenY;
    if (x < 0 || screenY < 0 || x >= S.cols || screenY >= S.rows) return null;
    return key(x, y);
  }

  function paint(k) {
    const cells = shoe().cells;
    const next = ui.selected === 'erase' ? null : ui.selected;
    if ((cells[k] || null) === next) return;
    if (next) cells[k] = next; else delete cells[k];
    renderTerrain();
    pop(k, next);
    changed();
  }

  function moveGhost(e) {
    ghost.style.left = e.clientX + 'px';
    ghost.style.top = e.clientY + 'px';
  }

  mapEl.addEventListener('contextmenu', e => e.preventDefault());

  mapEl.addEventListener('pointerdown', e => {
    const k = cellAt(e);
    if (!k) return;
    // デモ：タップで踏む
    if (ui.stepMode) { demoStep(k); return; }

    try { mapEl.setPointerCapture(e.pointerId); } catch (err) { /* 取れなくても塗れる */ }
    ui.press = { id: e.pointerId, start: k, last: k, painting: false };
    ui.press.timer = setTimeout(() => {
      if (ui.press && !ui.press.painting) {
        ghost.hidden = true;
        openCellSheet(ui.press.start);
        ui.press = null;
      }
    }, 450);
    ghost.style.backgroundImage = `url(${Tiles.dataURL(ui.selected === 'erase' ? 'empty' : tileOf(ui.selected), 0)})`;
    moveGhost(e);
    ghost.hidden = false;
  });

  mapEl.addEventListener('pointermove', e => {
    const p = ui.press;
    if (!p || p.id !== e.pointerId) return;
    moveGhost(e);
    const k = cellAt(e);
    if (k && k !== p.last) {
      if (!p.painting) { p.painting = true; clearTimeout(p.timer); paint(p.start); }
      paint(k);
      p.last = k;
    }
  });

  function endPress(e, apply) {
    const p = ui.press;
    if (!p || p.id !== e.pointerId) return;
    clearTimeout(p.timer);
    if (apply && !p.painting) paint(p.start);
    ui.press = null;
    ghost.hidden = true;
  }
  mapEl.addEventListener('pointerup', e => endPress(e, true));
  mapEl.addEventListener('pointercancel', e => endPress(e, false));

  // ---------------------------------------------------------------
  // パレット
  // ---------------------------------------------------------------
  const ERASER = '<svg viewBox="0 0 12 12" shape-rendering="crispEdges"><path fill="#E89AA8" d="M6 1h2v1h1v1h1v1h1v2h-1v1H9v1H8V7H7V6H6V5H5V4H4V3h1V2h1z"/><path fill="#F7F3EC" d="M4 4h1v1h1v1h1v1h1v1H7v1H6v1H3V9H2V8H1V6h1V5h1V4z"/><path fill="#8A847D" d="M3 10h6v1H3z"/></svg>';

  function renderPalette() {
    const p = $('#palette');
    p.innerHTML = '';
    S.grounds.forEach(g => {
      const sw = el('span', { class: 'sw' });
      sw.style.backgroundImage = `url(${Tiles.dataURL(g.tile, 0)})`;
      p.append(palButton(g.id, sw, g.name));
    });
    const er = el('span', { class: 'sw' });
    er.style.backgroundImage = `url(${Tiles.dataURL('empty', 0)})`;
    er.innerHTML = ERASER;
    p.append(palButton('erase', er, '無音'));

    const add = el('button', { class: 'pal add', type: 'button', 'aria-label': '地面を追加' }, el('span', { class: 'sw' }, '+'), ' ');
    add.addEventListener('click', () => openEdit(null, 'main'));
    p.append(add);
  }

  function palButton(id, sw, name) {
    const b = el('button', { class: 'pal' + (ui.selected === id ? ' on' : ''), type: 'button' }, sw, el('span', {}, name));
    b.addEventListener('click', () => { ui.selected = id; renderPalette(); });
    return b;
  }

  // ---------------------------------------------------------------
  // カードを踏んだとき
  // ---------------------------------------------------------------
  function onCardStep(m) {
    if (!m.cell) { toast(`位置が読めないカードです（書かれていた文字：${m.text || 'なし'}）`); return; }
    const [x, y] = String(m.cell).split(',').map(Number);
    if (x < 0 || y < 0 || x >= S.cols || y >= S.rows) { toast(`マップの外のカード ${label(m.cell)} です`); return; }
    showStep(key(x, y));
  }

  // マスを長押し：このマスのカードに書き込む文字
  function openCellSheet(k) {
    const g = ground(shoe().cells[k]);
    const sw = el('span', { class: 'sw' });
    sw.style.backgroundImage = `url(${Tiles.dataURL(g ? g.tile : 'empty', 0)})`;
    openSheet([
      el('div', { class: 'handle' }),
      el('div', { class: 'cell-head' }, sw, el('div', {}, el('b', {}, label(k)), el('p', { class: 'sheet-sub' }, g ? g.name : '無音'))),
      el('p', { class: 'sheet-sub' }, 'このマスのカーペットのカードには、全部この文字をテキストで書き込みます'),
      el('p', { class: 'write-text' }, label(k)),
    ], true);
  }

  // ---------------------------------------------------------------
  // シート・メニュー・ページ
  // ---------------------------------------------------------------
  function openSheet(children, modal) {
    const sh = $('#sheet');
    sh.innerHTML = '';
    children.forEach(c => sh.append(c));
    sh.hidden = false;
    $('#backdrop').hidden = !modal;
  }
  function closeSheet() {
    $('#sheet').hidden = true;
    $('#backdrop').hidden = true;
  }
  $('#backdrop').addEventListener('click', () => {
    closeSheet();
    $('#shoeMenu').hidden = true;
  });

  function openShoeMenu() {
    const m = $('#shoeMenu');
    m.innerHTML = '';
    S.shoes.forEach(s => {
      const on = s.hw && s.hw === ui.connectedHw;
      const b = el('button', { type: 'button' },
        el('span', {}, s.id === S.currentShoe ? '✓' : '　'),
        el('span', {}, s.name),
        el('small', {}, Link.mode === 'demo' ? '' : on ? 'つながっています' : '未接続'));
      b.addEventListener('click', () => {
        S.currentShoe = s.id;
        save();
        m.hidden = true;
        $('#backdrop').hidden = true;
        renderAll();
      });
      m.append(b);
    });
    m.append(el('hr'));
    const add = el('button', { type: 'button' }, '＋ 靴を追加');
    add.addEventListener('click', () => {
      const name = prompt('新しい靴の名前', `靴${S.shoes.length + 1}`);
      if (!name) return;
      const s = { id: 's' + Date.now(), name: name.slice(0, 12), hw: null, cells: {} };
      S.shoes.push(s);
      S.currentShoe = s.id;
      changed();
      m.hidden = true;
      $('#backdrop').hidden = true;
      renderAll();
    });
    m.append(add);

    const r = $('#shoeChip').getBoundingClientRect();
    m.style.top = r.bottom + 6 + 'px';
    m.style.right = Math.max(8, innerWidth - r.right) + 'px';
    m.hidden = false;
    $('#backdrop').hidden = false;
  }
  $('#shoeChip').addEventListener('click', openShoeMenu);

  const pageStack = [];
  function openPage(id) {
    document.querySelectorAll('.page').forEach(p => { p.hidden = true; });
    $(id).hidden = false;
    $(id).scrollTop = 0;
    pageStack.push(id);
  }
  function back() {
    pageStack.pop();
    document.querySelectorAll('.page').forEach(p => { p.hidden = true; });
    const prev = pageStack[pageStack.length - 1];
    if (prev) { renderPage(prev); $(prev).hidden = false; }
    else renderAll();
  }
  document.querySelectorAll('[data-back]').forEach(b => b.addEventListener('click', back));

  function renderPage(id) {
    if (id === '#pageSettings') renderSettings();
    if (id === '#pageGrounds') renderGrounds();
    if (id === '#pageDev') renderDev();
  }

  // ---- 設定 ----
  $('#gearBtn').addEventListener('click', () => { renderSettings(); openPage('#pageSettings'); });
  $('#toGrounds').addEventListener('click', () => { renderGrounds(); openPage('#pageGrounds'); });
  $('#toDev').addEventListener('click', () => { renderDev(); openPage('#pageDev'); });

  function renderSettings() {
    $('#groundCount').textContent = S.grounds.length;
    $('#colsVal').textContent = S.cols;
    $('#rowsVal').textContent = S.rows;
    $('#volume').value = S.volume;
    $('#shoeNameInput').value = shoe().name;
    document.querySelectorAll('#entrancePick [data-ent]').forEach(b => b.classList.toggle('on', b.dataset.ent === S.entrance));
  }

  const LIMITS = { cols: [1, 12], rows: [1, 12] };
  document.querySelectorAll('[data-step]').forEach(b => b.addEventListener('click', () => {
    const [prop, d] = b.dataset.step.split(':');
    const [lo, hi] = LIMITS[prop];
    const v = Math.min(hi, Math.max(lo, S[prop] + Number(d)));
    if (v === S[prop]) return;
    if (prop === 'cols' || prop === 'rows') {
      const cols = prop === 'cols' ? v : S.cols, rows = prop === 'rows' ? v : S.rows;
      if (!resizeMap(cols, rows)) return;
    } else {
      S[prop] = v;
    }
    changed();
    renderSettings();
  }));

  // はみ出すマスの塗りを消す。消えるものがあれば確認する
  function resizeMap(cols, rows) {
    const out = k => { const [x, y] = k.split(',').map(Number); return x >= cols || y >= rows; };
    const lostCells = S.shoes.reduce((n, s) => n + Object.keys(s.cells).filter(out).length, 0);
    if (lostCells && !confirm(`はみ出すマスの塗り ${lostCells} か所が消えます。よろしいですか？`)) return false;
    S.shoes.forEach(s => Object.keys(s.cells).filter(out).forEach(k => delete s.cells[k]));
    S.cols = cols;
    S.rows = rows;
    return true;
  }

  document.querySelectorAll('#entrancePick [data-ent]').forEach(b => b.addEventListener('click', () => {
    S.entrance = b.dataset.ent;
    changed();
    renderSettings();
  }));
  $('#volume').addEventListener('change', e => { S.volume = Number(e.target.value); changed(); });
  $('#shoeNameInput').addEventListener('change', e => {
    const v = e.target.value.trim();
    if (!v) { e.target.value = shoe().name; return; }
    shoe().name = v;
    changed();
  });
  $('#resetBtn').addEventListener('click', () => {
    if (!confirm('塗り・地面の種類をすべて消して、はじめの状態に戻します。よろしいですか？')) return;
    const hw = ui.connectedHw;
    S = defaultState();
    if (hw) S.shoes[0].hw = hw;
    ui.selected = S.grounds[0].id;
    changed();
    renderSettings();
  });

  // ---- 地面の種類 ----
  function renderGrounds() {
    const list = $('#groundList');
    list.innerHTML = '';
    S.grounds.forEach(g => {
      const sw = el('span', { class: 'sw' });
      sw.style.backgroundImage = `url(${Tiles.dataURL(g.tile, 0)})`;
      const name = el('button', { class: 'name', type: 'button' },
        el('b', {}, g.name), el('small', {}, `曲 ${g.start}〜${g.start + g.count - 1}（${g.count}曲）`));
      name.addEventListener('click', () => openEdit(g.id, 'grounds'));
      const play = el('button', { class: 'play', type: 'button', 'aria-label': `${g.name}を靴で試し鳴らし` }, '▶');
      play.addEventListener('click', () => testPlay(g.start, g.count));
      list.append(el('li', {}, sw, name, play));
    });
  }
  $('#newGroundBtn').addEventListener('click', () => openEdit(null, 'grounds'));

  function testPlay(start, count) {
    const track = start + Math.floor(Math.random() * count);
    if (Link.play(track)) toast(`靴で ${track} 番を鳴らしています`);
    else toast('靴につながると、靴のスピーカーで鳴ります');
  }

  // ---- 地面の編集 ----
  let draft = null;
  function openEdit(id, from) {
    const g = ground(id);
    const last = S.grounds.reduce((m, x) => Math.max(m, x.start + x.count - 1), 0);
    draft = g ? Object.assign({}, g) : { id: null, name: '', tile: 'sand', start: last + 1, count: 4 };
    draft.from = from;
    $('#editTitle').textContent = g ? '地面の編集' : '新しい地面';
    $('#gName').value = draft.name;
    $('#gStart').value = draft.start;
    $('#gCount').value = draft.count;
    $('#gDelete').hidden = !g;
    renderTilePick();
    renderRange();
    if (from === 'main') pageStack.length = 0;
    openPage('#pageEdit');
  }

  function renderTilePick() {
    const box = $('#tilePick');
    box.innerHTML = '';
    Tiles.choices.forEach(t => {
      const b = el('button', { type: 'button', 'aria-label': t.name, title: t.name, class: draft.tile === t.id ? 'on' : '' });
      b.style.backgroundImage = `url(${Tiles.dataURL(t.id, 0)})`;
      b.addEventListener('click', () => { draft.tile = t.id; renderTilePick(); });
      box.append(b);
    });
  }

  const pad4 = n => String(n).padStart(4, '0');
  function readNums() {
    draft.start = Math.max(1, parseInt($('#gStart').value, 10) || 1);
    draft.count = Math.max(1, parseInt($('#gCount').value, 10) || 1);
  }
  function renderRange() {
    readNums();
    const end = draft.start + draft.count - 1;
    $('#gRange').textContent = draft.count === 1 ? `${draft.start}番を鳴らします` : `${draft.start}〜${end}番からランダムに鳴らします`;
    $('#gHint').textContent = `microSD に ${pad4(draft.start)}.mp3${draft.count > 1 ? '〜' + pad4(end) + '.mp3' : ''} を入れてください`;
    const hit = S.grounds.filter(g => g.id !== draft.id && g.start <= end && draft.start <= g.start + g.count - 1);
    $('#gOverlap').hidden = !hit.length;
    $('#gOverlap').textContent = hit.length ? `「${hit.map(g => g.name).join('」「')}」と曲番号が重なっています` : '';
  }
  $('#gStart').addEventListener('input', renderRange);
  $('#gCount').addEventListener('input', renderRange);
  $('#gTest').addEventListener('click', () => { readNums(); testPlay(draft.start, draft.count); });

  $('#gSave').addEventListener('click', () => {
    readNums();
    const name = $('#gName').value.trim();
    if (!name) { toast('名前を入れてください'); $('#gName').focus(); return; }
    const data = { name, tile: draft.tile, start: draft.start, count: draft.count };
    if (draft.id) Object.assign(ground(draft.id), data);
    else {
      const g = Object.assign({ id: 'g' + Date.now() }, data);
      S.grounds.push(g);
      ui.selected = g.id;
    }
    changed();
    back();
  });

  $('#gDelete').addEventListener('click', () => {
    const g = ground(draft.id);
    if (!g || !confirm(`「${g.name}」を削除します。この地面で塗ったマスは無音になります。よろしいですか？`)) return;
    S.grounds = S.grounds.filter(x => x.id !== g.id);
    S.shoes.forEach(s => Object.keys(s.cells).forEach(k => { if (s.cells[k] === g.id) delete s.cells[k]; }));
    if (ui.selected === g.id) ui.selected = S.grounds[0] ? S.grounds[0].id : 'erase';
    changed();
    back();
  });

  // ---------------------------------------------------------------
  // 状態の表示
  // ---------------------------------------------------------------
  function renderStatus() {
    const st = $('#status');
    const chip = $('#shoeChip');
    const sh = shoe();
    const here = Link.connected && sh.hw && sh.hw === ui.connectedHw;
    $('#shoeName').textContent = sh.name;
    chip.classList.toggle('on', !!here);

    let cls = '', text;
    if (Link.mode === 'demo') text = 'デモ表示 ・ 靴にはつながっていません';
    else if (!Link.connected) { cls = 'warn'; text = '● 未反映 ・ 靴のWi-Fiにつながったら自動で送ります'; }
    else if (!here) text = 'いまつながっているのは別の靴です';
    else if (ui.savedRev >= S.rev) { cls = 'ok'; text = '✓ 靴に反映済み'; }
    else { cls = 'warn'; text = '● 送信中…'; }
    st.className = 'status ' + cls;
    st.textContent = text;
  }

  function renderAll() {
    renderPalette();
    layout();
    renderStatus();
  }

  // ---------------------------------------------------------------
  // 靴とのやりとり
  // ---------------------------------------------------------------
  Link.on('status', renderStatus);
  Link.on('hello', m => {
    // 靴に保存されている状態のほうが新しければ、それを使う
    if (m.app && Array.isArray(m.app.shoes) && m.app.rev > S.rev) S = m.app;
    let sh = S.shoes.find(s => s.hw === m.shoe);
    if (!sh) {
      sh = shoe().hw ? null : shoe(); // まだどの靴ともつながっていない靴なら、それをこの靴にする
      if (sh) sh.hw = m.shoe;
      else {
        sh = { id: 's' + Date.now(), name: `靴${S.shoes.length + 1}`, hw: m.shoe, cells: {} };
        S.shoes.push(sh);
      }
    }
    S.currentShoe = sh.id;
    ui.connectedHw = m.shoe;
    ui.savedRev = -1;
    save();
    renderAll();
    sync();
  });
  Link.on('saved', m => { ui.savedRev = m.rev; renderStatus(); });
  Link.on('step', onCardStep);

  // ---- デモ（靴なし） ----
  function demoStep(k) {
    onCardStep({ cell: k });
  }
  if (Link.mode === 'demo') {
    $('#demoBar').hidden = false;
    $('#stepModeBtn').addEventListener('click', e => {
      ui.stepMode = !ui.stepMode;
      e.currentTarget.setAttribute('aria-pressed', String(ui.stepMode));
      toast(ui.stepMode ? 'マスをタップすると、そのマスを踏みます' : '塗るモードに戻りました');
    });
    $('#unknownBtn').addEventListener('click', () => onCardStep({ cell: null, text: 'stone' }));
  }

  // ---------------------------------------------------------------
  // 開発者用ツール（設定の一番下）：靴Rと靴Lのつながり・入力・出力を1画面で見る
  // ---------------------------------------------------------------
  const devLog = [];        // 新しいものが先頭
  const DEV_LOG_MAX = 300;
  let devState = null;      // 親の靴が返す2足の状態（/leaf/state）

  const two = n => String(n).padStart(2, '0');
  const clock = d => `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;

  function devFormat(dir, m) {
    if (dir === 'sys') return m.text;
    const who = m.side ? `靴${m.side}` : '';
    if (dir === 'in') {
      if (m.type === 'step') {
        const sensor = m.raw != null ? `  圧力 ${m.raw}/${m.base}` : '';
        if (!m.cell) return `${who} 位置が読めないカード "${m.text || ''}"${sensor}`;
        const out = m.track == null ? '' : m.track > 0 ? ` → ${m.track}番を再生` : ' → 無音';
        return `${who} 踏んだ [${m.cell}]${out}${sensor}`;
      }
      if (m.type === 'hello') return `親の靴から hello（ID ${m.shoe}）`;
      if (m.type === 'saved') return `親の靴が保存しました（rev ${m.rev}）`;
      return JSON.stringify(m);
    }
    if (m.type === 'config') return `設定を送信（rev ${m.rev} / 塗ったマス ${Object.keys(m.cells || {}).length} / 音量 ${m.volume}）`;
    if (m.type === 'play') return `試し鳴らし ${m.track}番`;
    return JSON.stringify(m);
  }

  Link.onLog((dir, m) => {
    devLog.unshift({ t: new Date(), dir, text: devFormat(dir, m), side: m.side || '' });
    if (devLog.length > DEV_LOG_MAX) devLog.pop();
    if (!$('#pageDev').hidden) renderDevLog();
  });

  function devLine(e) {
    const arrow = e.dir === 'in' ? '↑' : e.dir === 'out' ? '↓' : '・';
    return el('div', { class: 'dev-line ' + e.dir }, el('span', { class: 'dev-t' }, clock(e.t)), el('span', { class: 'dev-a' }, arrow), el('span', {}, e.text));
  }

  function renderDevLog() {
    const box = $('#devLog');
    box.replaceChildren(...(devLog.length ? devLog.map(devLine) : [el('div', { class: 'dev-line sys' }, 'まだ何もありません')]));
  }

  function agoText(ms) {
    if (ms == null || ms < 0) return 'まだ無し';
    return ms < 1500 ? 'いま' : `${Math.round(ms / 1000)}秒前`;
  }

  function devCard(title, ok, rows) {
    const card = el('div', { class: 'dev-card' },
      el('div', { class: 'dev-name' }, el('span', { class: 'dev-dot ' + (ok === true ? 'ok' : ok === false ? 'ng' : '') }), title));
    rows.forEach(([k, v]) => card.append(el('div', { class: 'dev-kv' }, el('span', {}, k), el('b', {}, v))));
    return card;
  }

  function renderDevShoes() {
    const box = $('#devShoes');
    const d = devState;
    if (!d) {
      box.replaceChildren(el('p', { class: 'note' },
        Link.mode === 'demo' ? 'デモ表示のため、靴の状態は見られません。靴のWi-Fiにつないで開いてください' : '親の靴から状態を読めていません…'));
      return;
    }
    const yn = v => (v ? 'OK' : '✕ 動いていません');
    const step = s => (s.ago < 0 ? 'まだ無し' : `[${s.step}]${s.track > 0 ? ` → ${s.track}番` : ' → 無音'}（${agoText(s.ago)}）`);
    const h = d.hub, l = d.leaf;
    const hub = devCard(`靴${h.side}（親）`, Link.connected, [
      ['アプリとの接続', Link.connected ? '接続済み' : '未接続'],
      ['NFC（PN532）', yn(h.nfc)],
      ['音（DFPlayer）', yn(h.df)],
      ['最後の踏み', step(h)],
      ['対応表', `${h.cells}マス / rev ${h.rev}`],
    ]);
    const leaf = devCard(`靴${l.side || '?'}（子）`, l.seen ? l.connected : null, [
      ['親との接続', l.connected ? '接続済み' : l.seen ? '切断（5秒以上連絡なし）' : 'まだつながっていません'],
      ['最後の連絡', l.seen ? agoText(l.last) : '-'],
      ['稼働時間 / 再起動', l.seen ? `${l.up}秒 / ${l.boots}回` : '-'],
      ['電波 / 空きメモリ', l.seen ? `${l.rssi} dBm / ${Math.round(l.heap / 1024)} KB` : '-'],
      ['NFC（PN532）', l.seen ? yn(l.nfc) : '-'],
      ['音（DFPlayer）', l.seen ? yn(l.df) : '-'],
      ['最後の踏み', step(l)],
      ['対応表', l.connected ? (l.rev === h.rev ? `親と同じ（rev ${l.rev}）` : `更新待ち（rev ${l.rev} → ${h.rev}）`) : '-'],
    ]);
    box.replaceChildren(hub, leaf);
  }

  function renderDev() {
    let t;
    if (Link.mode === 'demo') t = 'デモ表示 ・ 靴にはつながっていません';
    else t = Link.connected ? '● このスマホ ⇄ 親の靴：接続済み' : '○ このスマホ ⇄ 親の靴：未接続';
    $('#devLink').textContent = t;
    renderDevShoes();
    renderDevLog();
  }

  function pollDev() {
    if ($('#pageDev').hidden || document.hidden) return;
    $('#devLink').textContent = Link.mode === 'demo' ? 'デモ表示 ・ 靴にはつながっていません'
      : Link.connected ? '● このスマホ ⇄ 親の靴：接続済み' : '○ このスマホ ⇄ 親の靴：未接続';
    Link.fetchState().then(d => { devState = d; renderDevShoes(); }).catch(() => { devState = null; renderDevShoes(); });
  }
  setInterval(pollDev, 1000);

  $('#devClear').addEventListener('click', () => { devLog.length = 0; renderDevLog(); });
  $('#devCopy').addEventListener('click', () => {
    const text = devLog.slice().reverse().map(e => `${clock(e.t)} ${e.dir === 'in' ? '↑' : e.dir === 'out' ? '↓' : '・'} ${e.text}`).join('\n');
    const done = () => toast('ログをコピーしました');
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => toast('コピーできませんでした'));
    else toast('この環境ではコピーできません');
  });

  // ---------------------------------------------------------------
  // 小物
  // ---------------------------------------------------------------
  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => n.setAttribute(k, v));
    children.forEach(c => n.append(c));
    return n;
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
  }

  // 草のゆれ・水のきらめき
  setInterval(() => {
    if (document.hidden) return;
    ui.frame ^= 1;
    renderTerrain();
  }, 700);

  addEventListener('resize', layout);
  renderAll();
  Link.start();
})();
