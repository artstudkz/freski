// Работа с данными: Supabase (боевой режим) или localStorage (демо-режим для пробы без сервера).
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
import { calcArea, printArea } from './parse.js';

export const isConfigured = /^https:\/\/.+\.supabase\.co\/?$/.test(SUPABASE_URL) && !/ВАШ/.test(SUPABASE_ANON_KEY);

const LIST_COLS = 'id, order_no, owner_id, is_shared, client_name, city, work_date, price_fresco, price_handmade, created_at, updated_at, layouts(id, order_id, created_by, room, texture, widths, height, area, is_handmade, created_at)';

// ---------------------------------------------------------------- Supabase
class SupabaseBackend {
  constructor() {
    this.sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    });
    this.demo = false;
  }
  async currentUser() {
    // при слабом интернете не ждём обновления токена — берём последнего пользователя из памяти
    const last = JSON.parse(localStorage.getItem('fm2_last_user') || 'null');
    try {
      const { data } = await Promise.race([this.sb.auth.getSession(), new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 4000))]);
      const u = data.session?.user ? { id: data.session.user.id, email: data.session.user.email } : null;
      if (u) localStorage.setItem('fm2_last_user', JSON.stringify(u));
      else if (navigator.onLine) localStorage.removeItem('fm2_last_user');
      return u || (navigator.onLine ? null : last);
    } catch { return last; }
  }
  onAuthChange(cb) { this.sb.auth.onAuthStateChange((_e, s) => cb(s?.user ? { id: s.user.id, email: s.user.email } : null)); }
  async signIn(email, password) {
    const { error } = await this.sb.auth.signInWithPassword({ email, password });
    if (error) throw new Error(error.message === 'Invalid login credentials' ? 'Неверный email или пароль' : error.message);
  }
  async signOut() { await this.sb.auth.signOut(); }

  async profiles() { return must(await this.sb.from('profiles').select('id, display_name')); }
  async setMyName(name) {
    const u = await this.currentUser();
    must(await this.sb.from('profiles').update({ display_name: name }).eq('id', u.id));
  }
  async listOrders() {
    return must(await this.sb.from('orders').select(LIST_COLS).order('work_date', { ascending: false }).order('created_at', { ascending: false }));
  }
  async getOrder(id) {
    const o = must(await this.sb.from('orders').select('*, layouts(*)').eq('id', id).maybeSingle());
    if (o) o.layouts.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return o;
  }
  async findOrders(orderNo) {
    return must(await this.sb.from('orders').select('id, order_no, owner_id, is_shared').eq('order_no', orderNo));
  }
  async createOrder(fields) {
    const u = await this.currentUser();
    return must(await this.sb.from('orders').insert({ ...fields, owner_id: u.id }).select().single());
  }
  async updateOrder(id, patch) {
    const { is_shared, ...rest } = patch;
    if (is_shared !== undefined) must(await this.sb.rpc('set_order_shared', { p_id: id, p_shared: is_shared }));
    if (Object.keys(rest).length) must(await this.sb.from('orders').update({ ...rest, updated_at: new Date().toISOString() }).eq('id', id));
  }
  async deleteOrder(id) {
    const o = await this.getOrder(id);
    const paths = (o?.layouts || []).map((l) => l.photo_path).filter(Boolean);
    must(await this.sb.from('orders').delete().eq('id', id));
    if (paths.length) await this.sb.storage.from('photos').remove(paths);
  }
  async addLayout(orderId, fields, photo) {
    const u = await this.currentUser();
    let photo_path = null;
    if (photo) {
      photo_path = `${u.id}/${crypto.randomUUID()}.jpg`;
      const { error } = await this.sb.storage.from('photos').upload(photo_path, photo, { contentType: 'image/jpeg' });
      if (error) { console.warn('Фото не загружено', error); photo_path = null; }
    }
    return must(await this.sb.from('layouts').insert({ ...fields, order_id: orderId, created_by: u.id, photo_path }).select().single());
  }
  async updateLayout(id, patch) { must(await this.sb.from('layouts').update(patch).eq('id', id)); }
  async deleteLayout(id, photoPath) {
    must(await this.sb.from('layouts').delete().eq('id', id));
    if (photoPath) await this.sb.storage.from('photos').remove([photoPath]);
  }
  /** Удалить полные фото старше cutoff (миниатюры и данные остаются). Возвращает число удалённых. */
  async cleanupPhotos(cutoffIso) {
    let total = 0;
    for (let round = 0; round < 10; round++) {
      const rows = must(await this.sb.from('layouts').select('id, photo_path').not('photo_path', 'is', null).lt('created_at', cutoffIso).limit(100));
      if (!rows.length) break;
      const { error } = await this.sb.storage.from('photos').remove(rows.map((r) => r.photo_path));
      if (error) throw new Error(error.message);
      must(await this.sb.from('layouts').update({ photo_path: null }).in('id', rows.map((r) => r.id)));
      total += rows.length;
      if (rows.length < 100) break;
    }
    return total;
  }
  async photoUrl(path) {
    if (!path) return null;
    const { data, error } = await this.sb.storage.from('photos').createSignedUrl(path, 3600);
    return error ? null : data.signedUrl;
  }
  async getSettings() { return must(await this.sb.from('settings').select('*').eq('id', 1).maybeSingle()) || {}; }
  async saveSettings(patch) {
    const u = await this.currentUser();
    must(await this.sb.from('settings').update({ ...patch, updated_at: new Date().toISOString(), updated_by: u.id }).eq('id', 1));
  }
  async stats(from, to) { return must(await this.sb.rpc('stats', { p_from: from, p_to: to })); }

  // ---------- печать (видна только тому, кто печатал)
  async listPrints() {
    return must(await this.sb.from('prints').select('*').order('work_date', { ascending: false }).order('created_at', { ascending: true }));
  }
  async addPrints(rows) {
    const u = await this.currentUser();
    return must(await this.sb.from('prints').insert(rows.map((r) => ({ ...r, owner_id: u.id }))).select());
  }
  async updatePrint(id, patch) { must(await this.sb.from('prints').update(patch).eq('id', id)); }

  // ---------- новая цена для всех прошлых заказов (своих и общих) и своей печати
  async repriceOrders(patch) {
    const u = await this.currentUser();
    must(await this.sb.from('orders').update({ ...patch, updated_at: new Date().toISOString() }).or(`owner_id.eq.${u.id},is_shared.is.true`));
  }
  async repricePrints(price) {
    const u = await this.currentUser();
    must(await this.sb.from('prints').update({ price }).eq('owner_id', u.id));
  }
  async deletePrint(id) { must(await this.sb.from('prints').delete().eq('id', id)); }
}

function must({ data, error }) {
  if (error) throw new Error(error.message || String(error));
  return data;
}

// ---------------------------------------------------------------- Демо (localStorage)
const DEMO_KEY = 'fm2_demo_db';
const ME = { id: 'demo-me', email: 'я@демо' };
const FRIEND = { id: 'demo-friend', email: 'друг@демо' };

class DemoBackend {
  constructor() { this.demo = true; this.cbs = []; }
  load() {
    const raw = localStorage.getItem(DEMO_KEY);
    if (raw) return JSON.parse(raw);
    return {
      user: null,
      profiles: [{ id: ME.id, display_name: 'Я' }, { id: FRIEND.id, display_name: 'Друг' }],
      settings: { id: 1, price_fresco: null, price_handmade: null },
      orders: [], layouts: [], photos: {}, prints: [],
    };
  }
  save(db) { localStorage.setItem(DEMO_KEY, JSON.stringify(db)); }
  async currentUser() { return this.load().user; }
  onAuthChange(cb) { this.cbs.push(cb); }
  async signIn(email) {
    const db = this.load();
    db.user = /друг|friend/i.test(email) ? FRIEND : ME;
    this.save(db); this.cbs.forEach((cb) => cb(db.user));
  }
  async signOut() { const db = this.load(); db.user = null; this.save(db); this.cbs.forEach((cb) => cb(null)); }
  async profiles() { return this.load().profiles; }
  async setMyName(name) { const db = this.load(); db.profiles.find((p) => p.id === db.user.id).display_name = name; this.save(db); }
  visible(db) { return db.orders.filter((o) => o.owner_id === db.user.id || o.is_shared); }
  async listOrders() {
    const db = this.load();
    return this.visible(db).map((o) => ({ ...o, layouts: db.layouts.filter((l) => l.order_id === o.id).map(({ thumb, ...l }) => l) }))
      .sort((a, b) => b.work_date.localeCompare(a.work_date) || b.created_at.localeCompare(a.created_at));
  }
  async getOrder(id) {
    const db = this.load();
    const o = this.visible(db).find((x) => x.id === id);
    return o ? { ...o, layouts: db.layouts.filter((l) => l.order_id === id) } : null;
  }
  async findOrders(orderNo) { return this.visible(this.load()).filter((o) => o.order_no === orderNo); }
  async createOrder(fields) {
    const db = this.load();
    if (db.orders.some((o) => o.owner_id === db.user.id && o.order_no === fields.order_no)) throw new Error('duplicate key value violates unique constraint');
    const o = { id: crypto.randomUUID(), owner_id: db.user.id, is_shared: false, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...fields };
    db.orders.push(o); this.save(db); return o;
  }
  async updateOrder(id, patch) { const db = this.load(); Object.assign(db.orders.find((o) => o.id === id), patch); this.save(db); }
  async deleteOrder(id) {
    const db = this.load();
    db.orders = db.orders.filter((o) => o.id !== id);
    db.layouts = db.layouts.filter((l) => l.order_id !== id);
    this.save(db);
  }
  async addLayout(orderId, fields) {
    const db = this.load();
    const l = { id: crypto.randomUUID(), order_id: orderId, created_by: db.user.id, created_at: new Date().toISOString(), photo_path: null, ...fields };
    l.area = calcArea(l.widths, l.height);
    db.layouts.push(l); this.save(db); return l;
  }
  async updateLayout(id, patch) {
    const db = this.load(); const l = db.layouts.find((x) => x.id === id);
    Object.assign(l, patch); l.area = calcArea(l.widths, l.height); this.save(db);
  }
  async deleteLayout(id) { const db = this.load(); db.layouts = db.layouts.filter((l) => l.id !== id); this.save(db); }
  async photoUrl() { return null; }
  async cleanupPhotos() { return 0; }
  async getSettings() { return this.load().settings; }
  async listPrints() {
    const db = this.load();
    return (db.prints || []).filter((p) => p.owner_id === db.user.id)
      .sort((a, b) => b.work_date.localeCompare(a.work_date) || a.created_at.localeCompare(b.created_at));
  }
  async addPrints(rows) {
    const db = this.load(); db.prints = db.prints || [];
    const now = new Date().toISOString();
    const added = rows.map((r) => ({ ...r, id: crypto.randomUUID(), owner_id: db.user.id, created_at: now, area: printArea(r.width, r.height) }));
    db.prints.push(...added); this.save(db); return added;
  }
  async updatePrint(id, patch) {
    const db = this.load(); const p = db.prints.find((x) => x.id === id);
    Object.assign(p, patch); p.area = printArea(p.width, p.height); this.save(db);
  }
  async deletePrint(id) { const db = this.load(); db.prints = db.prints.filter((p) => p.id !== id); this.save(db); }
  async repriceOrders(patch) { const db = this.load(); this.visible(db).forEach((o) => Object.assign(o, patch)); this.save(db); }
  async repricePrints(price) { const db = this.load(); (db.prints || []).filter((p) => p.owner_id === db.user.id).forEach((p) => { p.price = price; }); this.save(db); }
  async saveSettings(patch) { const db = this.load(); Object.assign(db.settings, patch); this.save(db); }
  async stats(from, to) {
    // та же логика, что и SQL-функция stats() — по ВСЕМ заказам
    const db = this.load();
    const groups = new Map();
    for (const l of db.layouts) {
      const o = db.orders.find((x) => x.id === l.order_id);
      if (!o || o.work_date < from || o.work_date > to) continue;
      const owner = o.is_shared ? null : o.owner_id;
      const key = `${owner}|${o.is_shared}|${l.is_handmade}`;
      const g = groups.get(key) || { owner_id: owner, display_name: owner ? db.profiles.find((p) => p.id === owner)?.display_name : null, is_shared: o.is_shared, is_handmade: l.is_handmade, area: 0, money: null, priced_area: 0, layouts_count: 0, orders: new Set() };
      const price = l.is_handmade ? o.price_handmade : o.price_fresco;
      g.area = Math.round((g.area + l.area) * 100) / 100;
      if (price != null) { g.money = (g.money || 0) + l.area * price; g.priced_area += l.area; }
      g.layouts_count++; g.orders.add(o.id);
      groups.set(key, g);
    }
    return [...groups.values()].map(({ orders, ...g }) => ({ ...g, orders_count: orders.size }));
  }
}

export const db = isConfigured ? new SupabaseBackend() : new DemoBackend();
