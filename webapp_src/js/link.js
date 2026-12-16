// 靴（XIAO ESP32C3）との通信
//
// アプリが靴のXIAOから配信されているとき（http:// で開いたとき）だけ、
// WebSocket（ws://<靴>/ws）で靴につながる。
// GitHub Pages などの https:// で開いたとき、PC で直接開いたときはデモ表示になる。
// （https のページから暗号化なしの ws には接続できないため）
// 開発用：URL に ?shoe=192.168.4.1 を付けると、その靴につなぎにいく。
//
// ---- やりとりするメッセージ（JSON） ----
// 靴 → アプリ
//   {type:"hello", shoe:"<靴固有のID>", app:<保存してあるアプリの状態 or null>}  つながった直後
//   {type:"step",  cell:"2,3"}          カードを踏んだ（カードに書かれたマスの位置）
//        2足構成では side:"R"/"L"（どちらの靴か）、track:7（鳴らした曲番号。0 は無音）、
//        raw:3920, base:4090（踏んだ瞬間と無負荷のセンサ値）も付く。付いていなくてもよい
//   {type:"step",  cell:null, text:"…"}  位置として読めない文字のカードを踏んだ
//   {type:"saved", rev:12}              config を保存した
// アプリ → 靴
//   {type:"config", rev, volume,
//      cells: {"x,y": [はじめの曲番号, 曲数]},   塗られたマスだけ。無いマスは無音
//      app:   <アプリの状態まるごと>}            次につないだとき hello で返してもらう
//   {type:"play", track:9}                     試し鳴らし（9番の曲。置き方は靴側の USE_MP3_FOLDER による）
(function () {
  'use strict';

  const params = new URLSearchParams(location.search);
  const forced = params.get('shoe');
  const local = ['localhost', '127.0.0.1', ''].includes(location.hostname);
  const mode = forced || (location.protocol === 'http:' && !local) ? 'shoe' : 'demo';

  const handlers = {};
  const logHandlers = [];
  function log(dir, msg) { logHandlers.forEach(fn => fn(dir, msg)); }
  let ws = null;
  let connected = false;

  function emit(type, msg) { (handlers[type] || []).forEach(fn => fn(msg)); }

  function connect() {
    const host = forced || location.host;
    try {
      ws = new WebSocket(`ws://${host}/ws`);
    } catch (e) {
      setTimeout(connect, 2000);
      return;
    }
    ws.onopen = () => { connected = true; log('sys', { text: '親の靴につながりました' }); emit('status'); };
    ws.onmessage = e => {
      let msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (msg && msg.type) { log('in', msg); emit(msg.type, msg); }
    };
    ws.onclose = () => {
      if (connected) log('sys', { text: '親の靴との接続が切れました' });
      connected = false;
      emit('status');
      setTimeout(connect, 2000);
    };
  }

  function send(obj) {
    if (!connected) return false;
    log('out', obj);
    ws.send(JSON.stringify(obj));
    return true;
  }

  window.Link = {
    mode,
    get connected() { return connected; },
    on(type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    start() { if (mode === 'shoe') connect(); emit('status'); },
    sendConfig: payload => send(Object.assign({ type: 'config' }, payload)),
    play: track => send({ type: 'play', track }),
    // 開発者用ツール：送受信のログと、親の靴がつかんでいる2足の状態
    onLog(fn) { logHandlers.push(fn); },
    fetchState() {
      if (mode !== 'shoe') return Promise.resolve(null);
      const host = forced || location.host;
      return fetch(`http://${host}/leaf/state`, { cache: 'no-store' }).then(r => r.json());
    },
  };
})();
