// 外師表雲端資料庫：課表公開可讀，修改要編輯碼；留檔只能新增和查詢
import { DurableObject } from 'cloudflare:workers';
const SITE = 'https://owl2804.github.io/happy-lion-foreign-timetable/';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,PUT,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Authorization,Content-Type', 'Access-Control-Max-Age': '86400' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const MAX = 1_900_000; // 單筆資料上限 2MB
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async b => hex(await crypto.subtle.digest('SHA-256', b));

// 只收格式正確的課表，避免壞資料讓所有人的畫面出錯
const ID = /^[\w-]{1,60}$/, D = /^\d{4}-\d\d-\d\d$/, T = /^\d\d:\d\d$/, YM = /^20\d\d-(0[1-9]|1[0-2])$/;
const isO = o => !!o && typeof o === 'object' && !Array.isArray(o), S = (s, n = 80) => typeof s === 'string' && s.length <= n;
const okLesson = l => isO(l) && ID.test(l.id) && T.test(l.start) && T.test(l.end) && S(l.cls) && S(l.room) && S(l.teacher) && S(l.tag ?? '') && Number.isFinite(l.hours) && l.hours >= 0;
const days = a => Array.isArray(a) && a.every(n => Number.isInteger(n) && n >= 0 && n <= 6);
export function valid(s) {
  return isO(s) && s.v === 4 && Number.isFinite(s.travel) && isO(s.teachers) && Object.entries(s.teachers).every(([n, c]) => S(n) && /^[0-9A-F]{6}$/i.test(c))
    && Array.isArray(s.rules) && s.rules.every(r => okLesson(r) && days([r.dow]) && days(r.nth) && D.test(r.from) && (!r.to || D.test(r.to)))
    && Array.isArray(s.blocks) && s.blocks.every(b => isO(b) && ID.test(b.id) && S(b.teacher) && days(b.dows) && T.test(b.start) && T.test(b.end) && (!b.from || D.test(b.from)) && (!b.to || D.test(b.to)))
    && isO(s.months) && Object.entries(s.months).every(([k, m]) => YM.test(k) && isO(m) && isO(m.holidays) && Object.entries(m.holidays).every(([d, n]) => D.test(d) && S(n)) && Array.isArray(m.lessons) && m.lessons.every(l => okLesson(l) && D.test(l.date) && (!l.ruleId || ID.test(l.ruleId))));
}

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS doc(rev INTEGER PRIMARY KEY, at TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archive(id INTEGER PRIMARY KEY, ym TEXT NOT NULL, ver INTEGER NOT NULL, at TEXT NOT NULL, hours TEXT NOT NULL, pdf BLOB NOT NULL, png BLOB NOT NULL, pdf_sha TEXT NOT NULL, png_sha TEXT NOT NULL, UNIQUE(ym, ver));
      CREATE TRIGGER IF NOT EXISTS archive_no_update BEFORE UPDATE ON archive BEGIN SELECT RAISE(ABORT, 'archive is read-only'); END;
      CREATE TRIGGER IF NOT EXISTS archive_no_delete BEFORE DELETE ON archive BEGIN SELECT RAISE(ABORT, 'archive is read-only'); END;`);
  }
  get() { const r = this.sql.exec('SELECT rev, body FROM doc ORDER BY rev DESC LIMIT 1').toArray()[0]; return r || { rev: 0, body: 'null' }; }
  state(since) { const r = this.get(); return since === r.rev ? { rev: r.rev } : r; }
  save(base, body) {
    const now = this.get();
    if (now.rev !== base) return { conflict: true, ...now };
    const rev = base + 1;
    this.sql.exec('INSERT INTO doc(rev, at, body) VALUES(?,?,?)', rev, new Date().toISOString(), body);
    this.sql.exec('DELETE FROM doc WHERE rev <= ?', rev - 100); // 保留最近 100 次修改，供誤改時救回
    return { rev };
  }
  add(ym, hours, pdf, png, ps, gs) {
    const ver = this.sql.exec('SELECT COALESCE(MAX(ver),0)+1 AS v FROM archive WHERE ym=?', ym).one().v;
    this.sql.exec('INSERT INTO archive(ym,ver,at,hours,pdf,png,pdf_sha,png_sha) VALUES(?,?,?,?,?,?,?,?)', ym, ver, new Date().toISOString(), hours, pdf, png, ps, gs);
    return { ym, ver };
  }
  list() { return this.sql.exec('SELECT ym,ver,at,hours,pdf_sha,png_sha FROM archive ORDER BY ym DESC, ver DESC').toArray(); }
  file(ym, ver, kind) { return this.sql.exec(`SELECT ${kind === 'pdf' ? 'pdf' : 'png'} AS b FROM archive WHERE ym=? AND ver=?`, ym, ver).toArray()[0]?.b || null; }
}

async function editor(req, env) {
  const got = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
  return !!env.EDIT_CODE && await sha(new TextEncoder().encode(got)) === await sha(new TextEncoder().encode(env.EDIT_CODE));
}
export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url), p = url.pathname, m = req.method, b = env.BOARD.get(env.BOARD.idFromName('erchong'));
    try {
      if (p === '/' && m === 'GET') return Response.redirect(SITE, 302);
      if (p === '/state' && m === 'GET') { const r = await b.state(+(url.searchParams.get('since') || -1)); return json({ rev: r.rev, ...(r.body ? { st: JSON.parse(r.body) } : {}) }); }
      if (p === '/files' && m === 'GET') return json((await b.list()).map(x => ({ ...x, hours: JSON.parse(x.hours) })));
      const f = p.match(/^\/files\/(\d{4}-\d\d)\/(\d+)\.(pdf|png)$/);
      if (f && m === 'GET') {
        const d = await b.file(f[1], +f[2], f[3]); if (!d) return json({ error: '找不到這份檔案' }, 404);
        const [y, mo] = f[1].split('-'), name = encodeURIComponent(`${y} ${+mo}月外師表-留檔v${f[2]}.${f[3]}`);
        return new Response(d, { headers: { ...CORS, 'Content-Type': f[3] === 'pdf' ? 'application/pdf' : 'image/png', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `${url.searchParams.has('dl') ? 'attachment' : 'inline'}; filename*=UTF-8''${name}` } });
      }
      const write = p === '/state' && m === 'PUT' || p === '/files' && m === 'POST' || p === '/login' && m === 'POST';
      if (!write) return json({ error: '沒有這個功能' }, m === 'GET' ? 404 : 405);
      if (!await editor(req, env)) return json({ error: '編輯碼不正確' }, 401);
      if (p === '/login') return json({ ok: true });
      if (+(req.headers.get('Content-Length') || 0) > 2 * MAX + 1e5) return json({ error: '資料太大' }, 413);
      if (p === '/state') {
        const { base, st } = await req.json(), body = JSON.stringify(st);
        if (!Number.isInteger(base) || !valid(st)) return json({ error: '課表格式不正確' }, 400);
        if (new TextEncoder().encode(body).length > MAX) return json({ error: '資料太大' }, 413);
        const r = await b.save(base, body);
        return r.conflict ? json({ rev: r.rev, st: JSON.parse(r.body) }, 409) : json(r);
      }
      const form = await req.formData(), ym = String(form.get('ym')), hours = String(form.get('hours')), pdf = await form.get('pdf')?.arrayBuffer?.(), png = await form.get('png')?.arrayBuffer?.();
      const head = (x, n) => hex(x.slice(0, n));
      if (!YM.test(ym) || !Array.isArray(JSON.parse(hours)) || hours.length > 5000 || !pdf || !png || head(pdf, 5) !== '255044462d' || head(png, 8) !== '89504e470d0a1a0a') return json({ error: '留檔格式不正確' }, 400);
      if (pdf.byteLength > MAX || png.byteLength > MAX) return json({ error: '檔案太大' }, 413);
      return json(await b.add(ym, hours, pdf, png, await sha(pdf), await sha(png)), 201);
    } catch (e) { console.error(e); return e instanceof SyntaxError || e instanceof TypeError ? json({ error: '資料格式不正確' }, 400) : json({ error: '雲端暫時出錯，請稍後再試' }, 500); }
  }
};
