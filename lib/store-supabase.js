'use strict';
// Lưu trong Supabase (Postgres). Chỉ gọi từ server bằng service-role key.
const { createClient } = require('@supabase/supabase-js');

module.exports = function supabaseStore(url, key) {
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const ok = ({ data, error }) => { if (error) { const e = new Error('Lỗi cơ sở dữ liệu: ' + error.message); e.isInternal = true; throw e; } return data; };
  const user = r => r && { username: r.username, name: r.name, salt: r.salt, hash: r.hash, role: r.role, status: r.status, createdAt: r.created_at };
  // cột "at" (text) chứa mốc đăng ký; nếu có mốc theo từng ngày thì lưu dạng JSON {a, t} (không cần đổi cấu trúc bảng)
  const packAt = r => r.dayTimes ? JSON.stringify({ a: r.at, t: r.dayTimes }) : r.at;
  const unpackAt = v => { if (typeof v === 'string' && v[0] === '{') { try { const o = JSON.parse(v); return { at: o.a, dayTimes: o.t }; } catch {} } return { at: v }; };
  const reg = r => r && { name: r.name, days: r.days, minSessions: r.min_sessions, username: r.username, ...unpackAt(r.at) };
  // Bảng điểm danh / cột venue được thêm bằng supabase/attendance.sql: chưa chạy file đó thì đọc trả rỗng, ghi báo lỗi dễ hiểu
  const missing = e => /does not exist|schema cache|could not find|42P01|PGRST20/i.test(String(e && e.message || e));
  const needSql = () => new Error('Chưa tạo bảng điểm danh trên Supabase. Quản trị viên hãy chạy file supabase/attendance.sql trong SQL Editor.');
  const att = r => r && { week: r.week_key, day: r.day, name: r.name, username: r.username, at: r.at, lat: r.lat, lng: r.lng, dist: r.dist, late: !!r.late, method: r.method };
  const attRead = async q => { const { data, error } = await q; if (error) { if (missing(error)) return []; ok({ error }); } return data.map(att); };
  // Supabase chỉ trả tối đa 1000 dòng mỗi lần: đọc theo trang cho đủ (query() tạo truy vấn mới, có sắp xếp ổn định)
  const PAGE = 1000;
  const allRows = async query => {
    const out = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await query().range(from, from + PAGE - 1);
      if (error) return { data: null, error };
      out.push(...data);
      if (data.length < PAGE) return { data: out, error: null };
    }
  };
  return {
    async getVenue() { const { data, error } = await sb.from('settings').select('venue').eq('id', 1).maybeSingle(); if (error) { if (missing(error)) return null; ok({ error }); } return data && data.venue || null; },
    async setVenue(v) { const { error } = await sb.from('settings').upsert({ id: 1, venue: v }); if (error) { if (missing(error)) throw needSql(); ok({ error }); } },
    async listAttendance(wk) { return attRead(sb.from('attendance').select('*').eq('week_key', wk)); },
    async listAllAttendance() { return attRead(allRows(() => sb.from('attendance').select('*').order('week_key').order('day').order('name'))); },
    async getAttendanceRec(wk, day, name) { return (await attRead(sb.from('attendance').select('*').eq('week_key', wk).eq('day', day).eq('name', name)))[0] || null; },
    async putAttendance(r) {
      const { error } = await sb.from('attendance').upsert({ week_key: r.week, day: r.day, name: r.name, username: r.username || null, at: r.at, lat: r.lat ?? null, lng: r.lng ?? null, dist: r.dist ?? null, late: !!r.late, method: r.method || 'qr' });
      if (error) { if (missing(error)) throw needSql(); ok({ error }); }
    },
    async delAttendance(wk, day, name) { const { error } = await sb.from('attendance').delete().eq('week_key', wk).eq('day', day).eq('name', name); if (error && !missing(error)) ok({ error }); },
    async renameAttendance(oldName, newName) { const { error } = await sb.from('attendance').update({ name: newName }).eq('name', oldName); if (error && !missing(error)) ok({ error }); },
    async getDefaultCourts() { return ok(await sb.from('settings').select('default_courts').eq('id', 1).maybeSingle())?.default_courts || null; },
    async setDefaultCourts(c) { ok(await sb.from('settings').upsert({ id: 1, default_courts: c })); },
    async getWeek(k) { return ok(await sb.from('weeks').select('courts,schedule').eq('key', k).maybeSingle()); },
    async saveWeek(k, { courts, schedule }) { ok(await sb.from('weeks').upsert({ key: k, courts, schedule })); },
    async listScheduledWeeks() { return ok(await allRows(() => sb.from('weeks').select('key,schedule').not('schedule', 'is', null).order('key'))); },
    async listRegs(k) { return ok(await sb.from('registrations').select('*').eq('week_key', k).order('at')).map(reg); },
    async listAllRegs() { return ok(await allRows(() => sb.from('registrations').select('*').order('week_key').order('name'))).map(r => ({ week: r.week_key, ...reg(r) })); },
    async clearWeek(k) {
      ok(await sb.from('registrations').delete().eq('week_key', k));
      ok(await sb.from('weeks').update({ schedule: null }).eq('key', k));
    },
    async getReg(k, n) { return reg(ok(await sb.from('registrations').select('*').eq('week_key', k).eq('name', n).maybeSingle())); },
    async putReg(k, r) { ok(await sb.from('registrations').upsert({ week_key: k, name: r.name, username: r.username, days: r.days, min_sessions: r.minSessions, at: packAt(r) })); },
    async delReg(k, n) { ok(await sb.from('registrations').delete().eq('week_key', k).eq('name', n)); },
    async countUsers() { const { count, error } = await sb.from('app_users').select('*', { count: 'exact', head: true }); ok({ error }); return count; },
    async listUsers() { return ok(await sb.from('app_users').select('*')).map(user); },
    async getUser(u) { return user(ok(await sb.from('app_users').select('*').eq('username', u).maybeSingle())); },
    async putUser(x) { ok(await sb.from('app_users').upsert({ username: x.username, name: x.name, salt: x.salt, hash: x.hash, role: x.role, status: x.status, created_at: x.createdAt })); },
    async delUser(u) { ok(await sb.from('app_users').delete().eq('username', u)); },
    async renameRegistrations(oldName, newName) { ok(await sb.from('registrations').update({ name: newName }).eq('name', oldName)); },
    async renameUser(oldName, newName) {
      // Đổi khóa chính tại chỗ (không chèn dòng mới: sẽ vướng ràng buộc duy nhất của họ tên)
      ok(await sb.from('app_users').update({ username: newName }).eq('username', oldName));
      ok(await sb.from('registrations').update({ username: newName }).eq('username', oldName));
      { const { error } = await sb.from('attendance').update({ username: newName }).eq('username', oldName); if (error && !missing(error)) ok({ error }); }
    },
    async putSession(h, s) { ok(await sb.from('sessions').insert({ token_hash: h, username: s.username, exp: s.exp })); },
    async getSession(h) { const r = ok(await sb.from('sessions').select('*').eq('token_hash', h).maybeSingle()); return r && { username: r.username, exp: Number(r.exp) }; },
    async delSession(h) { ok(await sb.from('sessions').delete().eq('token_hash', h)); },
    async delSessionsOf(u) { ok(await sb.from('sessions').delete().eq('username', u)); },
    async getFail(k) { const r = ok(await sb.from('login_fails').select('*').eq('key', k).maybeSingle()); return r && { n: r.n, t: Number(r.t) }; },
    async setFail(k, v) { ok(await sb.from('login_fails').upsert({ key: k, n: v.n, t: v.t })); },
    async delFail(k) { ok(await sb.from('login_fails').delete().eq('key', k)); },
  };
};
