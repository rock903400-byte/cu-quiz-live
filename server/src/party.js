// 第二版「派對版」房間：一個房號一個 Durable Object。
// ・四種小遊戲：choice 搶答（三選一）、order 排時程順序、spot 找錯（四區選一）、number 猜數字。
// ・講師（大螢幕）用 hostKey 連線，出題時把「題目」和「正解」分開送；正解、重點、法源只留在伺服器，公布時才發給手機。
// ・作答秒數以伺服器收到的時間計算（從「開放作答」那一刻起算），手機時鐘不準也不影響。
// ・計分（每題最多 1000 分）：
//     搶答／找錯：答對 500＋速度分 0～500（越快越多），答錯 0。
//     排時程：全對 500＋速度分；沒全對時，每排對一個位置 100 分。
//     猜數字：猜中 500＋速度分；沒猜中，差距在容許範圍內給 0～400 分（越接近越多）。
// ・排名：總分高的在前；一樣，比有得分那幾題的總秒數（少的在前）；再一樣，比較早進場的在前。
// ・只存玩家自己輸入的暱稱，不存任何 LINE 資料；房間結束 1 分鐘、或 24 小時沒動靜就整間刪掉。

const NAME_MAX = 12;
const MAX_PLAYERS = 300;
const GRACE_MS = 800;             // 倒數結束後再多收 0.8 秒（網路延遲）
const ROOM_TTL_MS = 12 * 3600e3;  // 12 小時沒動靜的房號可以重新開
const KEEP_MS = 24 * 3600e3;      // 24 小時沒動靜就刪掉
const TYPES = ['choice', 'order', 'spot', 'number'];

const J = o => JSON.stringify(o);
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const int = (v, lo, hi) => Math.max(lo, Math.min(hi, parseInt(v, 10) || 0));
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);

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
  return { v: 2, code, hostKey: randHex(16), createdAt: now, lastActive: now, phase: 'lobby',
    players: {}, q: null, secret: null, after: null, rev: null, intro: null, boardTitle: '', seqScored: 0 };
}
function isPerm(a, n) {
  if (!Array.isArray(a) || a.length !== n) return false;
  const seen = new Set();
  for (const x of a) { if (!Number.isInteger(x) || x < 0 || x >= n || seen.has(x)) return false; seen.add(x); }
  return true;
}
// 講師送來的文件（找錯用），只留需要的欄位、限制大小
function cleanDoc(d) {
  if (!d || typeof d !== 'object') return null;
  const lines = v => (Array.isArray(v) ? v : []).slice(0, 8).map(x => str(x, 60));
  const out = { kind: d.kind === 'four' ? 'four' : 'paper', title: str(d.title, 60) };
  if (out.kind === 'four') out.cands = lines(d.cands).slice(0, 8);
  out.zones = (Array.isArray(d.zones) ? d.zones : []).slice(0, 4).map(z => {
    const o = { name: str(z && z.name, 20) };
    if (z && z.lines) o.lines = lines(z.lines);
    if (z && z.cands) o.cands = lines(z.cands);
    if (z && z.stamps) o.stamps = lines(z.stamps).slice(0, 3);
    if (z && z.ballot) {
      const b = z.ballot;
      o.ballot = { marks: (Array.isArray(b.marks) ? b.marks : []).slice(0, 8).map(x => int(x, 0, 3)) };
      if (b.sign) o.ballot.sign = str(b.sign, 12);
      if (b.extra) o.ballot.extra = str(b.extra, 12);
      if (b.pencil) o.ballot.pencil = true;
    }
    return o;
  });
  return out.zones.length === 4 ? out : null;
}

export class PartyRoom {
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
      return json({ ok: true, code, hostKey: this.st.hostKey, v: 2 });
    }

    if (action === 'info') {
      const ok = this.alive();
      return json({ ok: true, v: 2, exists: ok, phase: ok ? this.st.phase : null, players: ok ? this.onlineJoined().length : 0 });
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

  // ---------- 給大家看的狀態（公布前不含正解、重點、法源）
  publicState() {
    const st = this.st;
    const q = st.q;
    const out = { t: 'state', v: 2, phase: st.phase, code: st.code, now: Date.now(), online: this.onlineJoined().length,
      players: Object.keys(st.players).length };
    if (st.phase === 'intro' && st.intro) out.intro = st.intro;
    if (q && st.phase !== 'lobby' && st.phase !== 'intro') out.q = q;
    if (st.rev && (st.phase === 'reveal' || st.phase === 'board' || st.phase === 'final')) out.rev = st.rev;
    if (st.phase === 'board' || st.phase === 'final') { out.board = this.boardTop(10); out.boardTitle = st.boardTitle || ''; }
    return out;
  }
  ranking() {
    return Object.values(this.st.players).sort((a, b) => (b.pts - a.pts) || (a.ms - b.ms) || (a.joinedAt - b.joinedAt));
  }
  rankMap() {
    const m = new Map();
    this.ranking().forEach((p, i) => m.set(p.pid, i + 1));
    return m;
  }
  boardTop(n) {
    return this.ranking().slice(0, n).map((p, i) => ({ rank: i + 1, name: p.name, pts: p.pts, ok: p.ok, d: p.d || 0 }));
  }
  youOf(pid, rankMap) {
    const st = this.st;
    const p = st.players[pid];
    if (!p) return { t: 'you', joined: false };
    const out = { t: 'you', joined: true, pid, name: p.name, pts: p.pts, ok: p.ok, ms: p.ms, d: p.d || 0,
      rank: rankMap ? rankMap.get(pid) : null, of: Object.keys(st.players).length };
    const q = st.q;
    if (q && p.a[q.seq]) {
      const a = p.a[q.seq];
      out.last = { seq: q.seq, v: a.v, ms: a.ms };
      if (st.rev && st.rev.seq === q.seq) { out.last.pts = a.pts || 0; out.last.full = !!a.full; out.last.hit = a.hit || 0; }
    }
    return out;
  }
  hostInfo(exclude) {
    const on = this.onlinePids(exclude);
    const list = this.ranking().map((p, i) => ({ rank: i + 1, name: p.name, pts: p.pts, on: on.has(p.pid), joinedAt: p.joinedAt }));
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
    if (typeof raw !== 'string' || raw.length > 24000) return;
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

  // 依題型檢查並整理玩家的答案；不合規定回傳 undefined
  cleanAnswer(q, v) {
    if (q.type === 'choice') return (v === 0 || v === 1 || v === 2) ? v : undefined;
    if (q.type === 'spot') return (v === 0 || v === 1 || v === 2 || v === 3) ? v : undefined;
    if (q.type === 'order') return isPerm(v, q.items.length) ? v.slice() : undefined;
    if (q.type === 'number') {
      const x = num(v), r = q.range;
      if (!Number.isFinite(x) || x < r.min - 1e-9 || x > r.max + 1e-9) return undefined;
      return Math.round((x - r.min) / r.step) * r.step + r.min;
    }
    return undefined;
  }

  async onPlayer(ws, pid, m) {
    const st = this.st;
    if (m.t === 'join') {
      let p = st.players[pid];
      if (!p) {
        if (Object.keys(st.players).length >= MAX_PLAYERS) { this.send(ws, { t: 'full' }); return; }
        p = st.players[pid] = { pid, name: cleanName(m.name, pid), joinedAt: Date.now(), pts: 0, ok: 0, ms: 0, d: 0, a: {} };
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
      const now = Date.now();
      if (now < q.openAt - 250) { this.send(ws, { t: 'ack', seq, ok: false, why: 'early' }); return; }
      if (now > q.endsAt + GRACE_MS) { this.send(ws, { t: 'ack', seq, ok: false, why: 'late' }); return; }
      if (p.a[seq]) { this.send(ws, { t: 'ack', seq, ok: true, v: p.a[seq].v, ms: p.a[seq].ms }); return; }
      const v = this.cleanAnswer(q, m.v);
      if (v === undefined) { this.send(ws, { t: 'ack', seq, ok: false, why: 'bad' }); return; }
      p.a[seq] = { v, ms: Math.max(0, now - q.openAt) };
      q.answered = (q.answered || 0) + 1;
      const online = this.onlineJoined();
      const done = online.length > 0 && online.every(id => st.players[id].a[seq]);
      if (done && !q.autoAt) q.autoAt = now + 700;
      await this.save();
      this.send(ws, { t: 'ack', seq, ok: true, v, ms: p.a[seq].ms });
      const s = J({ t: 'answered', seq, n: q.answered, online: online.length });
      this.ctx.getWebSockets('host').forEach(h => this.send(h, s));
      if (done) await this.ctx.storage.setAlarm(q.autoAt);
      return;
    }
  }

  // 講師送來的題目：檢查題型與正解，回傳 { q, secret } 或錯誤字串
  buildQuestion(m) {
    const src = m.q || {};
    const type = src.type;
    if (!TYPES.includes(type)) return 'type';
    const secs = Math.max(5, Math.min(120, Number(m.secs) || 20));
    const readyMs = Math.max(1500, Math.min(15000, Number(m.readyMs) || 3000));
    const q = {
      seq: 0, type, num: int(src.num, 0, 999), total: int(src.total, 0, 999),
      roundName: str(src.roundName, 20), halfName: str(src.halfName, 30), topicName: str(src.topicName, 20),
      text: str(src.text, 120), secs, readyMs, openAt: 0, endsAt: 0, answered: 0, autoAt: 0
    };
    const sec = m.secret || {};
    let secret;
    if (type === 'choice') {
      q.choices = (Array.isArray(src.choices) ? src.choices : []).slice(0, 3).map(c => str(c, 60));
      const a = Number(sec.answer);
      if (q.choices.length !== 3 || !(a === 0 || a === 1 || a === 2)) return 'choice';
      secret = { answer: a };
    } else if (type === 'spot') {
      q.doc = cleanDoc(src.doc);
      const a = Number(sec.answer);
      if (!q.doc || !(a >= 0 && a <= 3 && Number.isInteger(a))) return 'spot';
      secret = { answer: a };
    } else if (type === 'order') {
      q.items = (Array.isArray(src.items) ? src.items : []).slice(0, 6).map(c => str(c, 40));
      if (q.items.length < 3 || !isPerm(sec.answer, q.items.length)) return 'order';
      secret = { answer: sec.answer.slice() };
    } else {
      const r = src.range || {};
      const range = { min: num(r.min), max: num(r.max), step: num(r.step), unit: str(r.unit, 6) };
      const a = num(sec.answer), tol = num(sec.tol);
      if (![range.min, range.max, range.step, a, tol].every(Number.isFinite) || !(range.min < range.max) || !(range.step > 0) ||
          (range.max - range.min) / range.step > 2000 || a < range.min || a > range.max || !(tol > 0)) return 'number';
      q.range = range;
      secret = { answer: a, tol };
    }
    if (J(q).length > 8000) return 'size';
    return { q, secret };
  }

  async onHost(ws, m) {
    const st = this.st;
    if (m.t === 'intro') {
      st.intro = { title: str(m.title, 30), rule: str(m.rule, 60), halfName: str(m.halfName, 30), roundNo: int(m.roundNo, 0, 99),
        rounds: int(m.rounds, 0, 99), nq: int(m.nq, 0, 99), kind: str(m.kind, 12) };
      st.phase = 'intro';
      await this.save();
      this.broadcastWithYou();
      return;
    }
    if (m.t === 'ask') {
      const built = this.buildQuestion(m);
      if (typeof built === 'string') { this.send(ws, { t: 'err', why: 'bad question: ' + built }); return; }
      const { q, secret } = built;
      const now = Date.now();
      q.seq = (st.q ? st.q.seq : st.seqScored || 0) + 1;
      q.openAt = now + q.readyMs;
      q.endsAt = q.openAt + q.secs * 1000;
      st.q = q;
      st.secret = secret;
      st.after = { key: str(m.after && m.after.key, 200), law: str(m.after && m.after.law, 80) };
      st.rev = null;
      st.phase = 'question';
      await this.save();
      await this.ctx.storage.setAlarm(q.endsAt + GRACE_MS);
      this.broadcastWithYou();
      return;
    }
    if (m.t === 'reveal') { if (st.phase === 'question') await this.doReveal(); return; }
    if (m.t === 'board') {
      if (st.phase === 'reveal' || st.phase === 'board' || st.phase === 'intro' || st.phase === 'lobby') {
        st.phase = 'board'; st.boardTitle = str(m.title, 30);
        await this.save(); this.broadcastWithYou();
      }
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
      for (const pid in st.players) { const p = st.players[pid]; p.pts = 0; p.ok = 0; p.ms = 0; p.d = 0; p.a = {}; }
      st.seqScored = st.q ? st.q.seq : st.seqScored;
      st.rev = null; st.after = null; st.secret = null; st.intro = null; st.boardTitle = '';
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

  // 一個答案的得分
  score(q, secret, a) {
    const T = q.secs * 1000;
    const speed = Math.max(0, 1 - a.ms / T);
    const fast = Math.round(500 + 500 * speed);
    if (q.type === 'choice' || q.type === 'spot') return a.v === secret.answer ? { pts: fast, full: true } : { pts: 0, full: false };
    if (q.type === 'order') {
      let hit = 0;
      for (let i = 0; i < secret.answer.length; i++) if (a.v[i] === secret.answer[i]) hit++;
      const full = hit === secret.answer.length;
      return { pts: full ? fast : hit * 100, full, hit };
    }
    const d = Math.abs(a.v - secret.answer);
    if (d < q.range.step / 2) return { pts: fast, full: true, dist: 0 };
    return { pts: Math.round(400 * Math.max(0, 1 - d / secret.tol)), full: false, dist: d };
  }

  async doReveal() {
    const st = this.st;
    const q = st.q, secret = st.secret;
    if (!q || !secret || st.phase !== 'question') return;
    const before = this.rankMap();
    const answers = [];
    for (const pid in st.players) {
      const p = st.players[pid];
      const a = p.a[q.seq];
      if (a) answers.push({ p, a });
    }
    if (st.seqScored !== q.seq) {
      for (const { p, a } of answers) {
        const r = this.score(q, secret, a);
        a.pts = r.pts; a.full = r.full; if (r.hit != null) a.hit = r.hit;
        p.pts += r.pts;
        if (r.pts > 0) p.ms += a.ms;
        if (r.full) p.ok += 1;
      }
      st.seqScored = q.seq;
      const after = this.rankMap();
      for (const pid in st.players) {
        const p = st.players[pid];
        p.d = before.has(pid) && after.has(pid) ? before.get(pid) - after.get(pid) : 0;
      }
    }
    // 給大螢幕看的統計
    const rev = { seq: q.seq, type: q.type, answer: secret.answer, after: st.after, answered: answers.length,
      online: this.onlineJoined().length };
    const byFast = (x, y) => x.a.ms - y.a.ms;
    if (q.type === 'choice' || q.type === 'spot') {
      const n = q.type === 'choice' ? 3 : 4;
      rev.dist = Array.from({ length: n }, () => 0);
      answers.forEach(({ a }) => { rev.dist[a.v]++; });
      rev.top = answers.filter(x => x.a.full).sort(byFast).slice(0, 5).map(x => ({ name: x.p.name, ms: x.a.ms, pts: x.a.pts }));
      rev.right = answers.filter(x => x.a.full).length;
    } else if (q.type === 'order') {
      rev.right = answers.filter(x => x.a.full).length;
      rev.hits = Array.from({ length: q.items.length + 1 }, () => 0);
      answers.forEach(({ a }) => { rev.hits[a.hit || 0]++; });
      rev.top = answers.filter(x => x.a.full).sort(byFast).slice(0, 5).map(x => ({ name: x.p.name, ms: x.a.ms, pts: x.a.pts }));
    } else {
      rev.tol = secret.tol;
      rev.right = answers.filter(x => x.a.full).length;
      const B = 12, r = q.range;
      rev.bins = Array.from({ length: B }, () => 0);
      answers.forEach(({ a }) => { const k = Math.min(B - 1, Math.floor((a.v - r.min) / (r.max - r.min) * B)); rev.bins[Math.max(0, k)]++; });
      rev.top = answers.slice().sort((x, y) => (Math.abs(x.a.v - secret.answer) - Math.abs(y.a.v - secret.answer)) || byFast(x, y))
        .slice(0, 5).map(x => ({ name: x.p.name, v: x.a.v, ms: x.a.ms, pts: x.a.pts }));
      rev.avg = answers.length ? Math.round(answers.reduce((s, x) => s + x.a.v, 0) / answers.length * 10) / 10 : null;
    }
    st.rev = rev;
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
