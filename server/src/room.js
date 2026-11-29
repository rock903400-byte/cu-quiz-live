// 搶答房間：一個房號一個 Durable Object。
// ・講師（大螢幕）用 hostKey 連線，送出題目與正解；玩家（手機）只拿得到題目和三張牌，公布前拿不到正解與法源。
// ・作答秒數以伺服器收到的時間計算（從「開放作答」那一刻起算），手機時鐘不準也不影響排名。
// ・狀態全部存在 storage（'st'），物件休眠或重啟後接得上；手機斷線重連用同一個 pid 接回原本的成績。
// ・排名：答對題數多的在前；一樣多，比答對那幾題的總秒數（少的在前）；再一樣，比較早進場的在前。
// ・只存玩家自己輸入的暱稱，不存任何 LINE 資料；房間結束 1 分鐘、或 24 小時沒動靜就整間刪掉。

const NAME_MAX = 12;
const MAX_PLAYERS = 300;
const READY_MS = 3000;            // 出題後先「預備」3 秒，大家抬頭看題目，才開放作答
const GRACE_MS = 800;             // 倒數結束後再多收 0.8 秒（網路延遲）
const ROOM_TTL_MS = 12 * 3600e3;  // 12 小時沒動靜的房號可以重新開
const KEEP_MS = 24 * 3600e3;      // 24 小時沒動靜就刪掉

const J = o => JSON.stringify(o);
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const int = v => Math.max(0, Math.min(9999, parseInt(v, 10) || 0));

function json(obj, status) {
  return new Response(J(obj), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}
function randHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
function cleanName(name, pid) {
  const s = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f<>&"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  return s || ('玩家' + String(pid || '').slice(-3));
}
function freshState(code) {
  const now = Date.now();
  return { v: 1, code, hostKey: randHex(16), createdAt: now, lastActive: now, phase: 'lobby',
    players: {}, q: null, correct: -1, after: null, rev: null, seqScored: 0 };
}
function cleanAfter(a) {
  a = a || {};
  const arr = (v, n, max) => (Array.isArray(v) ? v : []).slice(0, n).map(x => str(x, max));
  return { laws: arr(a.laws, 3, 80), whys: arr(a.whys, 3, 240), keys: arr(a.keys, 8, 200), bigLine: str(a.bigLine, 40) };
}

export class QuizRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.st = null;
    ctx.blockConcurrencyWhile(async () => { this.st = (await ctx.storage.get('st')) || null; });
    try {
      // 手機每 20 秒送一次 ping，由系統直接回 pong，不用叫醒房間
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    } catch (e) {}
  }

  alive() {
    const st = this.st;
    return !!(st && st.phase !== 'closed' && Date.now() - st.lastActive < ROOM_TTL_MS);
  }
  touch() { if (this.st) this.st.lastActive = Date.now(); }
  async save() { if (this.st) await this.ctx.storage.put('st', this.st); }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/'); // ['', 'api', 'room', code, action]
    const code = parts[3];
    const action = parts[4];

    if (action === 'create') {
      if (request.method !== 'POST') return json({ error: 'method' }, 405);
      if (this.alive()) return json({ error: 'busy' }, 409);
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1000, 'reset'); } catch (e) {} }
      await this.ctx.storage.deleteAll();
      this.st = freshState(code);
      await this.save();
      await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
      return json({ ok: true, code, hostKey: this.st.hostKey });
    }

    if (action === 'info') {
      const ok = this.alive();
      return json({ ok: true, exists: ok, phase: ok ? this.st.phase : null, players: ok ? this.onlineJoined().length : 0 });
    }

    if (action === 'ws') {
      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return json({ error: 'upgrade' }, 426);
      if (!this.alive()) return json({ error: 'gone' }, 404);
      const isHost = url.searchParams.get('role') === 'host';
      let pid = url.searchParams.get('pid') || '';
      if (isHost) {
        if (url.searchParams.get('key') !== this.st.hostKey) return json({ error: 'key' }, 403);
        pid = 'host';
      } else if (!/^[A-Za-z0-9_-]{8,40}$/.test(pid)) {
        return json({ error: 'pid' }, 400);
      }
      const pair = new WebSocketPair();
      const client = pair[0], server = pair[1];
      const att = { role: isHost ? 'host' : 'player', pid };
      this.ctx.acceptWebSocket(server, [att.role, 'p:' + pid]);
      server.serializeAttachment(att);
      this.touch();
      this.sendSnapshot(server, att);
      if (!isHost) this.pushHost();
      return new Response(null, { status: 101, webSocket: client });
    }

    return json({ error: 'not found' }, 404);
  }

  // ---------- 誰在線上
  onlinePids(exclude) {
    const set = new Set();
    for (const ws of this.ctx.getWebSockets('player')) {
      if (ws === exclude) continue;
      const a = ws.deserializeAttachment();
      if (a && a.pid) set.add(a.pid);
    }
    return set;
  }
  onlineJoined(exclude) {
    if (!this.st) return [];
    const on = this.onlinePids(exclude);
    return Object.keys(this.st.players).filter(pid => on.has(pid));
  }

  // ---------- 給大家看的狀態（公布前不含正解、法源、提醒）
  publicState() {
    const st = this.st;
    const q = st.q;
    const out = { t: 'state', phase: st.phase, code: st.code, now: Date.now(), online: this.onlineJoined().length,
      players: Object.keys(st.players).length };
    if (q && st.phase !== 'lobby') {
      out.q = { seq: q.seq, num: q.num, total: q.total, stage: q.stage, boss: q.boss, img: q.img, short: q.short,
        cards: q.cards, openAt: q.openAt, endsAt: q.endsAt, secs: q.secs, lastOfStage: q.lastOfStage,
        stageLeft: q.stageLeft, answered: q.answered || 0 };
    }
    if (st.rev && (st.phase === 'reveal' || st.phase === 'board' || st.phase === 'final')) out.rev = st.rev;
    if (st.phase === 'board' || st.phase === 'final') out.board = this.boardTop(10);
    return out;
  }
  ranking() {
    return Object.values(this.st.players).sort((a, b) => (b.ok - a.ok) || (a.ms - b.ms) || (a.joinedAt - b.joinedAt));
  }
  boardTop(n) {
    return this.ranking().slice(0, n).map((p, i) => ({ rank: i + 1, name: p.name, ok: p.ok, ms: p.ms }));
  }
  youOf(pid, rankMap) {
    const st = this.st;
    const p = st.players[pid];
    if (!p) return { t: 'you', joined: false };
    const out = { t: 'you', joined: true, pid, name: p.name, ok: p.ok, ms: p.ms,
      rank: rankMap ? rankMap.get(pid) : null, of: Object.keys(st.players).length };
    const q = st.q;
    if (q && p.a[q.seq]) {
      const a = p.a[q.seq];
      out.last = { seq: q.seq, c: a.c, ms: a.ms };
      if (st.rev && st.rev.seq === q.seq) out.last.right = a.c === st.rev.correct;
    }
    return out;
  }
  rankMap() {
    const m = new Map();
    this.ranking().forEach((p, i) => m.set(p.pid, i + 1));
    return m;
  }
  hostInfo(exclude) {
    const on = this.onlinePids(exclude);
    const list = this.ranking().map((p, i) => ({ rank: i + 1, name: p.name, ok: p.ok, ms: p.ms, on: on.has(p.pid), joinedAt: p.joinedAt }));
    return { t: 'host', players: list, online: list.filter(x => x.on).length };
  }

  // ---------- 傳送
  send(ws, obj) { try { ws.send(typeof obj === 'string' ? obj : J(obj)); } catch (e) {} }
  broadcast(obj) {
    const s = J(obj);
    for (const ws of this.ctx.getWebSockets()) this.send(ws, s);
  }
  broadcastWithYou() {
    this.broadcast(this.publicState());
    const rm = this.rankMap();
    for (const ws of this.ctx.getWebSockets('player')) {
      const a = ws.deserializeAttachment();
      if (a && a.pid) this.send(ws, this.youOf(a.pid, rm));
    }
    this.pushHost();
  }
  pushHost(exclude) {
    const hosts = this.ctx.getWebSockets('host');
    if (!hosts.length) return;
    const s = J(this.hostInfo(exclude));
    hosts.forEach(ws => this.send(ws, s));
  }
  sendCount(exclude) {
    const s = J({ t: 'count', online: this.onlineJoined(exclude).length, players: Object.keys(this.st.players).length });
    for (const ws of this.ctx.getWebSockets()) if (ws !== exclude) this.send(ws, s);
  }
  sendSnapshot(ws, att) {
    this.send(ws, this.publicState());
    if (att.role === 'host') this.send(ws, this.hostInfo());
    else this.send(ws, this.youOf(att.pid, this.rankMap()));
  }

  // ---------- 收訊息
  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 16000) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'ping') { this.send(ws, { t: 'pong' }); return; }
    if (!this.alive()) { this.send(ws, { t: 'gone' }); return; }
    const att = ws.deserializeAttachment() || {};
    this.touch();
    if (att.role === 'host') await this.onHost(ws, m);
    else await this.onPlayer(ws, att.pid, m);
  }

  async onPlayer(ws, pid, m) {
    const st = this.st;
    if (m.t === 'join') {
      let p = st.players[pid];
      if (!p) {
        if (Object.keys(st.players).length >= MAX_PLAYERS) { this.send(ws, { t: 'full' }); return; }
        p = st.players[pid] = { pid, name: cleanName(m.name, pid), joinedAt: Date.now(), ok: 0, ms: 0, a: {} };
      } else if (m.name) {
        p.name = cleanName(m.name, pid);
      }
      await this.save();
      this.send(ws, this.youOf(pid, this.rankMap()));
      this.pushHost();
      this.sendCount();
      return;
    }
    if (m.t === 'answer') {
      const p = st.players[pid];
      const q = st.q;
      const seq = Number(m.seq);
      if (!p || !q || st.phase !== 'question' || seq !== q.seq) { this.send(ws, { t: 'ack', seq, ok: false, why: 'closed' }); return; }
      const c = Number(m.c);
      if (!(c === 0 || c === 1 || c === 2)) return;
      const now = Date.now();
      if (now < q.openAt - 250) { this.send(ws, { t: 'ack', seq, ok: false, why: 'early' }); return; }
      if (now > q.endsAt + GRACE_MS) { this.send(ws, { t: 'ack', seq, ok: false, why: 'late' }); return; }
      if (p.a[seq]) { this.send(ws, { t: 'ack', seq, ok: true, c: p.a[seq].c, ms: p.a[seq].ms }); return; }
      p.a[seq] = { c, ms: Math.max(0, now - q.openAt) };
      q.answered = (q.answered || 0) + 1;
      const online = this.onlineJoined();
      const done = online.length > 0 && online.every(id => st.players[id].a[seq]);
      if (done && !q.autoAt) q.autoAt = now + 700;
      await this.save();
      this.send(ws, { t: 'ack', seq, ok: true, c, ms: p.a[seq].ms });
      const s = J({ t: 'answered', seq, n: q.answered, online: online.length });
      this.ctx.getWebSockets('host').forEach(h => this.send(h, s));
      if (done) await this.ctx.storage.setAlarm(q.autoAt);
      return;
    }
  }

  async onHost(ws, m) {
    const st = this.st;
    if (m.t === 'ask') {
      const q = m.q || {};
      const cards = (Array.isArray(q.cards) ? q.cards : []).slice(0, 3).map(c => ({ name: str(c && c.name, 60), desc: str(c && c.desc, 80) }));
      const correct = Number(m.correct);
      if (cards.length !== 3 || !(correct === 0 || correct === 1 || correct === 2)) { this.send(ws, { t: 'err', why: 'bad question' }); return; }
      const secs = Math.max(5, Math.min(120, Number(m.secs) || 30));
      const now = Date.now();
      st.q = {
        seq: (st.q ? st.q.seq : st.seqScored || 0) + 1,
        num: int(q.num), total: int(q.total), stage: str(q.stage, 60), boss: str(q.boss, 60), img: str(q.img, 160),
        short: str(q.short, 120), cards, lastOfStage: !!q.lastOfStage, stageLeft: int(q.stageLeft),
        openAt: now + READY_MS, endsAt: now + READY_MS + secs * 1000, secs, answered: 0, autoAt: 0
      };
      st.correct = correct;
      st.after = cleanAfter(m.after);
      st.rev = null;
      st.phase = 'question';
      await this.save();
      await this.ctx.storage.setAlarm(st.q.endsAt + GRACE_MS);
      this.broadcastWithYou();
      return;
    }
    if (m.t === 'reveal') { if (st.phase === 'question') await this.doReveal(); return; }
    if (m.t === 'board') {
      if (st.phase === 'reveal') { st.phase = 'board'; await this.save(); this.broadcastWithYou(); }
      return;
    }
    if (m.t === 'final') {
      if (st.phase === 'question') await this.doReveal();
      st.phase = 'final';
      await this.save();
      this.broadcastWithYou();
      return;
    }
    if (m.t === 'lobby') {
      // 同一批人再玩一次：成績歸零、回到大廳（題號繼續往上加，舊的答案不會算進新的一輪）
      for (const pid in st.players) { const p = st.players[pid]; p.ok = 0; p.ms = 0; p.a = {}; }
      st.seqScored = st.q ? st.q.seq : st.seqScored;
      st.rev = null; st.after = null; st.correct = -1;
      st.phase = 'lobby';
      await this.save();
      this.broadcastWithYou();
      return;
    }
    if (m.t === 'close') {
      st.phase = 'closed';
      await this.save();
      this.broadcast({ t: 'closed' });
      await this.ctx.storage.setAlarm(Date.now() + 60e3);
      return;
    }
    if (m.t === 'sync') { this.sendSnapshot(ws, { role: 'host', pid: 'host' }); return; }
  }

  async doReveal() {
    const st = this.st;
    const q = st.q;
    if (!q || st.phase !== 'question') return;
    const dist = [0, 0, 0];
    const fast = [];
    for (const pid in st.players) {
      const p = st.players[pid];
      const a = p.a[q.seq];
      if (!a) continue;
      dist[a.c]++;
      if (a.c === st.correct) fast.push({ name: p.name, ms: a.ms });
    }
    if (st.seqScored !== q.seq) {
      for (const pid in st.players) {
        const p = st.players[pid];
        const a = p.a[q.seq];
        if (a && a.c === st.correct) { p.ok += 1; p.ms += a.ms; }
      }
      st.seqScored = q.seq;
    }
    fast.sort((x, y) => x.ms - y.ms);
    st.rev = { seq: q.seq, correct: st.correct, dist, fastest: fast.slice(0, 5), after: st.after,
      answered: dist[0] + dist[1] + dist[2], online: this.onlineJoined().length };
    st.phase = 'reveal';
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
    this.broadcastWithYou();
  }

  async alarm() {
    const st = this.st;
    if (!st) { await this.ctx.storage.deleteAll(); return; }
    const now = Date.now();
    if (st.phase === 'question' && st.q) {
      const due = Math.min(st.q.autoAt || Infinity, st.q.endsAt + GRACE_MS);
      if (now >= due - 30) { await this.doReveal(); return; }
      await this.ctx.storage.setAlarm(due);
      return;
    }
    if (st.phase === 'closed' || now - st.lastActive >= KEEP_MS - 1000) {
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1000, 'bye'); } catch (e) {} }
      await this.ctx.storage.deleteAll();
      this.st = null;
      return;
    }
    await this.ctx.storage.setAlarm(st.lastActive + KEEP_MS);
  }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closing'); } catch (e) {}
    this.afterLeave(ws);
  }
  async webSocketError(ws) { this.afterLeave(ws); }
  afterLeave(ws) {
    if (!this.st) return;
    const a = ws.deserializeAttachment() || {};
    if (a.role !== 'player') return;
    this.pushHost(ws);
    this.sendCount(ws);
  }
}
