// Бонусные тесты новых аккаунтов + лимит регистраций с одного IP.
// Бонус живёт отдельно от баланса (user.bonusTests = { total, used: { result: 1, … }, grantedAt })
// и тратится только на прохождение тестов: по одному каждого вида + «лишние» (total − 4) на любой.
export const BONUS_TYPES = ['result', 'tools', 'logic', 'sales'];
export const REG_PER_IP = 1; // сколько подтверждённых аккаунтов можно создать с одного IP

export const newBonus = (total, at) => ({ total: Math.max(0, total || 0), used: {}, grantedAt: at || new Date().toISOString() });

export function canUseBonus(u, type) {
  const b = u && u.bonusTests;
  if (!b || !BONUS_TYPES.includes(type)) return false;
  const n = t => b.used[t] || 0;
  if (BONUS_TYPES.reduce((s, t) => s + n(t), 0) >= b.total) return false;
  if (!n(type)) return true;
  const extraUsed = BONUS_TYPES.reduce((s, t) => s + Math.max(0, n(t) - 1), 0);
  return extraUsed < b.total - BONUS_TYPES.length;
}
export function spendBonus(u, type) {
  if (!canUseBonus(u, type)) return false;
  u.bonusTests.used[type] = (u.bonusTests.used[type] || 0) + 1;
  return true;
}
// Вид для клиента: сколько осталось и на какие тесты ещё можно потратить
export function bonusView(u) {
  const b = u && u.bonusTests;
  if (!b || !b.total) return null;
  const used = BONUS_TYPES.reduce((s, t) => s + (b.used[t] || 0), 0);
  return { total: b.total, left: Math.max(0, b.total - used),
    types: BONUS_TYPES.map(type => ({ type, used: b.used[type] || 0, available: canUseBonus(u, type) })) };
}
// Старые аккаунты: неистраченный остаток стартового бонуса переносим из баланса в бонусные тесты.
// Чистая идемпотентная функция над объектом — сохранится при ближайшей записи пользователя.
export function migrateBonus(u) {
  if (!u || u.bonusTests || !Array.isArray(u.balanceLots)) return u;
  const lot = u.balanceLots.find(l => l.source === 'signup_bonus');
  if (!lot || lot.qty > 5 || new Date(lot.expiresAt).getTime() < Date.now()) return u;
  const r2 = x => Math.round(x * 100) / 100;
  const rest = r2(Math.min(lot.remaining || 0, u.balanceTotal || 0));
  if (rest <= 0) return u;
  u.bonusTests = newBonus(Math.ceil(rest), lot.createdAt);
  u.balanceTotal = r2(u.balanceTotal - rest);
  lot.remaining = 0;
  return u;
}

// ── IP ──
// IPv6 сводим к /64: провайдер выдаёт клиенту целую подсеть, адрес внутри неё меняется сам.
export function ipBucket(ip) {
  ip = String(ip || '').trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  const v4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) return v4[1];
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return full.slice(0, 4).map(x => parseInt(x, 16).toString(16)).join(':') + '::/64';
}
// Сам адрес не храним — только HMAC, его достаточно для сравнения.
export async function ipHash(secret, ip) {
  const v = ipBucket(ip);
  if (!v || !secret) return '';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('reg-ip:' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(v));
  return Array.from(new Uint8Array(mac), x => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
// Занят ли IP другим подтверждённым аккаунтом. Неподтверждённые не считаем: опечатка в email не должна блокировать.
export async function ipTaken(S, hash, exceptId) {
  if (!hash) return false;
  const rows = (await S.select('users', `data->>regIp=eq.${hash}&select=data`)).map(r => r.data);
  return rows.filter(r => r.id !== exceptId && r.emailVerified !== false).length >= REG_PER_IP;
}
