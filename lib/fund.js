'use strict';
// Quỹ CLB & phạt vi phạm: mỗi người đóng quỹ đầu kỳ, vi phạm bị trừ dần; hết tiền (hoặc chưa đóng) thì không đăng ký lịch được.
// Mọi khoản được ghi thành sổ (không tính lại theo mức phạt mới), nên đổi mức phạt chỉ ảnh hưởng các lần sau.
const crypto = require('crypto');

const BUILTIN = [
  { id: 'late', label: 'Đăng ký lịch nhưng không đi, báo muộn', amount: 10000, auto: true },
  { id: 'noshow', label: 'Đăng ký lịch nhưng không đi, không báo', amount: 30000, auto: true },
  { id: 'outfit', label: 'Mặc sai trang phục (có đi giày)', amount: 20000, auto: false },
  { id: 'nocheckin', label: 'Đi tập nhưng không điểm danh (có người làm chứng)', amount: 5000, auto: false },
  { id: 'unreg', label: 'Không đăng ký sân mà đến', amount: 20000, auto: true },
];
// khoản CHI của CLB nằm chung sổ nhưng không thuộc thành viên nào ('#' không dùng được trong tên đăng nhập)
const CLUB = '#club';
const DEFAULT = { contribution: 200000, startDate: '2027-01-01', rules: BUILTIN, forced: [], waived: [] };
const isDate = x => /^\d{4}-\d{2}-\d{2}$/.test(x || '') && !Number.isNaN(Date.parse(x));
const addDays = (key, d) => new Date(Date.parse(key + 'T00:00:00Z') + d * 86400000).toISOString().slice(0, 10);
const refOf = (week, day, username) => `auto|${week}|${day}|${username}`;
const money = n => String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + 'đ';

module.exports = function createFund({ store, HttpError, vnToday, sessionWindow, weekOf, cleanName }) {
  const today = () => { const t = vnToday(); return { ...t, date: addDays(t.week, t.day) }; };

  async function config() {
    const c = (await store.getFundConfig()) || {};
    const saved = c.rules || [];
    const rules = [...BUILTIN.map(b => ({ ...b, ...(saved.find(r => r.id === b.id) || {}), auto: b.auto, builtin: true })),
      ...saved.filter(r => !BUILTIN.some(b => b.id === r.id)).map(r => ({ ...r, auto: false, builtin: false }))];
    return { ...DEFAULT, ...c, rules };
  }
  const saveConfig = c => store.setFundConfig({ contribution: c.contribution, startDate: c.startDate, forced: c.forced, waived: c.waived,
    rules: c.rules.map(r => ({ id: r.id, label: r.label, amount: r.amount })) });

  function balances(entries) {
    const out = {};
    for (const e of entries) {
      if (e.voided || e.type === 'expense') continue;
      const b = (out[e.username] ||= { paid: 0, fined: 0, balance: 0 });
      if (e.amount > 0) b.paid += e.amount; else b.fined -= e.amount;
      b.balance += e.amount;
    }
    return out;
  }

  // ---------- Tự động trừ tiền cho các buổi ĐÃ QUA ----------
  let lastSettle = 0;
  const dirty = () => { lastSettle = 0; };
  async function settle() {
    if (Date.now() - lastSettle < 30000) return;
    const cfg = await config(), now = today();
    const entries = await store.listFund();
    if (entries === null) return;                       // chưa tạo bảng quỹ: tính năng chưa bật
    const [weeks, att, abs, users, regs] = await Promise.all([store.listScheduledWeeks(), store.listAllAttendance(), store.listAbsences(), store.listUsers(), store.listAllRegs()]);
    const userByName = Object.fromEntries(users.map(u => [u.name, u]));
    const rule = id => cfg.rules.find(r => r.id === id);
    const autos = Object.fromEntries(entries.filter(e => e.ref).map(e => [e.ref, e]));
    const desired = new Map(), pending = [];
    for (const w of weeks) {
      for (const [dk, sess] of Object.entries(w.schedule.sessions)) {
        const day = Number(dk), date = addDays(w.key, day), key = w.key + '|' + day;
        if (date < cfg.startDate || date >= now.date) continue;          // chỉ xét buổi đã qua, từ ngày áp dụng
        if (cfg.waived.includes(key)) continue;
        const at = att.filter(a => a.week === w.key && a.day === day);
        // Cả buổi không ai điểm danh (hỏng mã, nghỉ mưa...): KHÔNG tự phạt vắng, chờ quản trị viên quyết định
        const hasData = at.length > 0 || cfg.forced.includes(key);
        if (!hasData && sess.players.length) pending.push({ week: w.key, day, date, players: sess.players.length });
        const put = (u, name, type) => desired.set(refOf(w.key, day, u.username), { type, week: w.key, day, date, username: u.username, name });
        for (const name of sess.players) {
          const u = userByName[name]; if (!u) continue;                 // người không có tài khoản thì không có quỹ
          const rec = at.find(a => a.name === name);
          const note = abs.find(a => a.week === w.key && a.day === day && a.username === u.username);
          if (rec) { if (rec.method === 'witness') put(u, name, 'nocheckin'); }
          else if (note) { if (note.late) put(u, name, 'late'); }       // báo trước ≥ 1 ngày: miễn phạt
          else if (hasData) put(u, name, 'noshow');
        }
        for (const rec of at) {                                         // đến mà không đăng ký
          if (sess.players.includes(rec.name)) continue;
          const u = userByName[rec.name]; if (!u) continue;
          const reg = regs.find(r => r.week === w.key && r.name === rec.name);
          if (!reg || !reg.days.includes(day)) put(u, rec.name, 'unreg');
        }
      }
    }
    const inserts = [];
    for (const [ref, d] of desired) {
      const r = rule(d.type), old = autos[ref];
      if (!old) {
        if (r && r.amount > 0) inserts.push({ id: crypto.randomUUID(), ref, username: d.username, name: d.name, type: d.type, label: r.label, amount: -r.amount,
          date: d.date, week: d.week, day: d.day, note: '', at: new Date(Date.now()).toISOString(), voided: false, voidedBy: null, by: 'hệ thống' });
      } else if (old.voided && old.voidedBy !== 'auto') continue;       // quản trị viên đã xóa phạt: giữ nguyên
      else if (old.type !== d.type) {
        await store.updateFund(old.id, { type: d.type, label: r.label, amount: -r.amount, voided: !(r.amount > 0), voidedBy: r.amount > 0 ? null : 'auto' });
      } else if (old.voided) await store.updateFund(old.id, { voided: false, voidedBy: null });
    }
    // lý do phạt không còn (được điểm danh hộ, miễn cả buổi, sửa lịch...): tự hủy khoản đã trừ
    for (const [ref, e] of Object.entries(autos)) if (!desired.has(ref) && !e.voided) await store.updateFund(e.id, { voided: true, voidedBy: 'auto' });
    if (inserts.length) await store.addFund(inserts);
    lastSettle = Date.now();
    return pending;
  }

  async function pendingSessions(cfg) {
    const now = today(), [weeks, att] = await Promise.all([store.listScheduledWeeks(), store.listAllAttendance()]);
    return weeks.flatMap(w => Object.entries(w.schedule.sessions).map(([d, s]) => ({ week: w.key, day: Number(d), date: addDays(w.key, Number(d)), players: s.players.length })))
      .filter(x => x.date >= cfg.startDate && x.date < now.date && x.players && !cfg.waived.includes(x.week + '|' + x.day) && !cfg.forced.includes(x.week + '|' + x.day) && !att.some(a => a.week === x.week && a.day === x.day))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  // Thành viên tự đăng ký: tuần có ngày thuộc kỳ áp dụng thì phải còn tiền quỹ. Trả về câu báo lỗi, hoặc null nếu được.
  async function blockReason(username, weeks) {
    const cfg = await config();
    if (!weeks.some(w => addDays(w, 6) >= cfg.startDate)) return null;
    await settle();
    const entries = await store.listFund();
    if (entries === null) return null;                    // chưa bật tính năng quỹ thì không chặn ai
    const b = balances(entries)[username] || { paid: 0, balance: 0 };
    if (!b.paid) return 'Bạn chưa đóng quỹ CLB (' + money(cfg.contribution) + ') nên chưa đăng ký lịch được. Vui lòng liên hệ quản trị viên.';
    if (b.balance <= 0) return 'Quỹ của bạn đã hết (còn ' + (b.balance < 0 ? '-' : '') + money(b.balance) + ') nên không đăng ký lịch được. Vui lòng đóng thêm quỹ.';
    return null;
  }

  async function summaryFor(u) {
    await settle();
    const cfg = await config(), entries = await store.listFund(), now = today();
    if (entries === null) return { ready: false, startDate: cfg.startDate, rules: cfg.rules, contribution: cfg.contribution };
    const mine = entries.filter(e => e.username === u.username).sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at));
    const b = balances(mine)[u.username] || { paid: 0, fined: 0, balance: 0 };
    return { ready: true, active: now.date >= cfg.startDate, startDate: cfg.startDate, contribution: cfg.contribution, rules: cfg.rules, ...b,
      entries: mine.filter(e => !e.voided).map(({ date, label, amount, note }) => ({ date, label, amount, note })) };
  }

  const findUser = async username => { const u = await store.getUser(username); if (!u) throw new Error('Không tìm thấy tài khoản ' + username); return u; };
  const intIn = (x, lo, hi, what) => { const n = Number(x); if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(what + ' không hợp lệ'); return n; };
  const entry = (u, o) => ({ id: crypto.randomUUID(), ref: null, username: u.username, name: u.name, week: null, day: null, note: '', at: new Date(Date.now()).toISOString(), voided: false, voidedBy: null, ...o });

  const sumOf = (list, f) => list.filter(f).reduce((a, e) => a + e.amount, 0);

  const routes = {
    'GET /api/fund/me': { auth: 'user', fn: async (q, b, u) => summaryFor(u) },

    // thủ quỹ được XEM, TRỪ TIỀN phạt và hủy khoản phạt do chính mình ghi; các thao tác ghi khác chỉ dành cho quản trị viên
    'GET /api/fund': { auth: 'finance', fn: async () => {
      dirty(); await settle();
      const cfg = await config(), entries = await store.listFund(), users = await store.listUsers();
      if (entries === null) return { ready: false, config: cfg };
      const bal = balances(entries), alive = entries.filter(e => !e.voided);
      return { ready: true, config: cfg, today: today().date, pending: await pendingSessions(cfg),
        members: users.map(u => ({ username: u.username, name: u.name, ...(bal[u.username] || { paid: 0, fined: 0, balance: 0 }) })).sort((a, b) => a.name.localeCompare(b.name, 'vi')),
        entries: entries.slice().sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at)),
        totals: { paid: sumOf(alive, e => e.amount > 0), fined: -sumOf(alive, e => e.amount < 0 && e.type !== 'expense'), spent: -sumOf(alive, e => e.type === 'expense') } };
    } },

    'PUT /api/fund/config': { auth: 'admin', fn: async (q, b) => {
      const cfg = await config();
      if (b.startDate !== undefined) { if (!isDate(b.startDate)) throw new Error('Ngày áp dụng không hợp lệ'); cfg.startDate = b.startDate; }
      if (b.contribution !== undefined) cfg.contribution = intIn(b.contribution, 0, 100000000, 'Mức đóng quỹ');
      if (b.rules !== undefined) {
        if (!Array.isArray(b.rules) || b.rules.length > 30) throw new Error('Danh sách mức phạt không hợp lệ');
        cfg.rules = b.rules.map(r => {
          const label = String(r.label || '').replace(/\s+/g, ' ').trim().slice(0, 120);
          if (!label) throw new Error('Mỗi mức phạt cần có tên');
          return { id: /^[a-z0-9-]{1,40}$/.test(r.id || '') ? r.id : 'r-' + crypto.randomBytes(5).toString('hex'), label, amount: intIn(r.amount, 0, 10000000, 'Số tiền phạt') };
        });
      }
      await saveConfig(cfg); dirty();
      return { config: await config() };
    } },

    // thu quỹ cho một hay nhiều người
    'POST /api/fund/pay': { auth: 'admin', fn: async (q, b, admin) => {
      const cfg = await config(), amount = intIn(b.amount ?? cfg.contribution, 1000, 100000000, 'Số tiền thu');
      const names = [...new Set(Array.isArray(b.usernames) ? b.usernames : [b.username])];
      if (!names.length || names.length > 200) throw new Error('Chưa chọn người đóng quỹ');
      const rows = [];
      for (const n of names) rows.push(entry(await findUser(n), { type: 'pay', label: 'Đóng quỹ', amount, date: today().date, note: String(b.note || '').slice(0, 200), by: admin.name }));
      await store.addFund(rows); dirty();
      return { ok: true, count: rows.length };
    } },

    // phạt tay (sai trang phục, quên điểm danh, mức tự thêm...)
    'POST /api/fund/fine': { auth: 'finance', fn: async (q, b, admin) => {
      const cfg = await config(), r = cfg.rules.find(x => x.id === b.ruleId);
      if (!r) throw new Error('Chọn mức phạt');
      if (!(r.amount > 0)) throw new Error('Mức phạt này đang để 0đ');
      const date = isDate(b.date) ? b.date : today().date;
      await store.addFund([entry(await findUser(b.username), { type: r.id, label: r.label, amount: -r.amount, date, note: String(b.note || '').slice(0, 200), by: admin.name })]);
      dirty(); return { ok: true };
    } },

    // ghi một khoản chi từ quỹ (liên hoan, thuê sân...)
    'POST /api/fund/expense': { auth: 'admin', fn: async (q, b, admin) => {
      const label = String(b.label || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!label) throw new Error('Nhập nội dung chi');
      const amount = intIn(b.amount, 1000, 100000000, 'Số tiền chi'), date = isDate(b.date) ? b.date : today().date;
      await store.addFund([entry({ username: CLUB, name: 'Quỹ CLB' }, { type: 'expense', label, amount: -amount, date, note: String(b.note || '').slice(0, 200), by: admin.name })]);
      dirty(); return { ok: true };
    } },

    // xóa phạt / khôi phục; khoản nhập tay có thể xóa hẳn
    'POST /api/fund/void': { auth: 'finance', fn: async (q, b, admin) => {
      const e = ((await store.listFund()) || []).find(x => x.id === b.id);
      if (!e) throw new Error('Không tìm thấy khoản này');
      if (admin.role !== 'admin' && (e.ref || e.type === 'pay' || e.type === 'expense' || e.by !== admin.name || (e.voidedBy && e.voidedBy !== admin.name)))
        throw new HttpError(403, 'Thủ quỹ chỉ hủy được khoản phạt do chính mình ghi');
      await store.updateFund(e.id, { voided: !!b.voided, voidedBy: b.voided ? admin.name : null });
      dirty(); return { ok: true };
    } },

    // buổi không có dữ liệu điểm danh: 'force' = vẫn tính phạt vắng; 'waive' = miễn cả buổi; 'reset' = bỏ chọn
    'POST /api/fund/session': { auth: 'admin', fn: async (q, b) => {
      const cfg = await config(), key = b.week + '|' + intIn(b.day, 0, 6, 'Ngày');
      cfg.forced = cfg.forced.filter(x => x !== key); cfg.waived = cfg.waived.filter(x => x !== key);
      if (b.action === 'force') cfg.forced.push(key); else if (b.action === 'waive') cfg.waived.push(key);
      await saveConfig(cfg); dirty(); await settle();
      return { ok: true };
    } },

    // người chơi báo nghỉ một buổi đã được xếp: trước ngày chơi = miễn phạt; trong ngày, trước giờ chơi = báo muộn
    'POST /api/absence': { auth: 'user', fn: async (q, b, u) => {
      const day = intIn(b.day, 0, 6, 'Ngày'), w = await weekOf(b.week), sess = w.schedule && w.schedule.sessions[day];
      if (!sess || !sess.players.includes(u.name)) throw new Error('Bạn không có trong lịch buổi này.');
      const now = today(), date = addDays(b.week, day), win = sessionWindow(w, day);
      if (date < now.date || (date === now.date && win && now.mins >= win.start)) throw new Error('Buổi chơi đã bắt đầu hoặc đã qua, không báo nghỉ được nữa. Hãy liên hệ quản trị viên.');
      if (b.cancel) await store.delAbsence(b.week, day, u.username);
      else {
        const old = (await store.listAbsences()).find(a => a.week === b.week && a.day === day && a.username === u.username);
        if (!old) await store.putAbsence({ week: b.week, day, username: u.username, name: u.name, at: new Date(Date.now()).toISOString(), late: date === now.date });
      }
      dirty(); return { ok: true, late: date === now.date };
    } },
  };

  return { routes, settle, dirty, blockReason, config, money };
};
