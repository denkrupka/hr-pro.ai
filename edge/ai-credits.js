// Кредиты Anthropic: учёт расхода, проверка «кончились ли деньги» и письма админам.
// У Anthropic нет API остатка баланса, поэтому остаток считаем сами:
//   остаток = баланс, который админ ввёл после пополнения − расход наших запросов с того момента.
// Расход берём из usage каждого ответа /v1/messages (обёртка fetch + потоковые ответы через recordUsage).
// Состояние — строка settings id='ai_credits'.

const ROW = 'ai_credits';
const LOW_USD = 5;
const PROBE_EVERY_MS = 30 * 60000;
const DAY_MS = 24 * 3600000;
// $ за 1M токенов: [вход, выход]. Запись в кеш ×1.25 от входа, чтение из кеша ×0.1.
const PRICES = [[/opus/i, 5, 25], [/sonnet/i, 3, 15], [/haiku/i, 1, 5]];

export function isBillingText(msg) {
  return /credit balance is too low|too low to access|Plans ?& ?Billing|insufficient (funds|credit|quota)|billing/i.test(String(msg || ''));
}

export function usageCost(model, u) {
  if (!u) return 0;
  const pr = PRICES.find(p => p[0].test(String(model || ''))) || PRICES[0];
  const inp = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1;
  return (inp * pr[1] + (u.output_tokens || 0) * pr[2]) / 1e6;
}

let ctx = null;                 // { env, S, mailAdmins } — задаётся на каждый запрос
let cache = null, cacheAt = 0;  // состояние в памяти изолята, чтобы не читать базу на каждый вызов ИИ

export function setContext(c) { ctx = c; }

async function load(S) {
  if (cache && Date.now() - cacheAt < 60000) return cache;
  const st = await S.one('settings', ROW).catch(() => null);
  cache = Object.assign({ state: 'ok', spentUsd: 0 }, st || {}); cacheAt = Date.now();
  return cache;
}
async function save(S, st) { cache = st; cacheAt = Date.now(); await S.upsert('settings', { id: ROW, data: st }); }
// Перед записью счётчика перечитываем строку: несколько изолятов пишут параллельно.
async function fresh(S) { cache = null; return load(S); }

export function remainingUsd(st) {
  if (!st || typeof st.balanceUsd !== 'number') return null;
  return Math.round((st.balanceUsd - (st.spentUsd || 0)) * 100) / 100;
}

export async function recordUsage(model, usage) {
  if (!ctx || !usage) return;
  const cost = usageCost(model, usage); if (!cost) return;
  try {
    const st = await fresh(ctx.S);
    st.spentUsd = Math.round(((st.spentUsd || 0) + cost) * 1e6) / 1e6;
    if (st.state === 'out') { st.state = 'ok'; st.recoveredAt = new Date().toISOString(); }
    await save(ctx.S, st);
  } catch (_) {}
}

// Ответ Anthropic с ошибкой оплаты → помечаем «кончились» и сразу пишем админам (один раз на переход).
export async function markOut(errText) {
  if (!ctx) return;
  try {
    const st = await fresh(ctx.S);
    if (st.state === 'out') return;
    st.state = 'out'; st.outSince = new Date().toISOString(); st.lastOutMailAt = st.outSince;
    await save(ctx.S, st);
    await ctx.mailAdmins(...mailOut(errText));
  } catch (_) {}
}

// Успешный ответ после «кончились» — снимаем флаг без лишних записей в базу.
async function markOkIfOut() {
  if (!ctx) return;
  try { const st = await load(ctx.S); if (st.state !== 'out') return; const f = await fresh(ctx.S); if (f.state === 'out') { f.state = 'ok'; f.recoveredAt = new Date().toISOString(); await save(ctx.S, f); } } catch (_) {}
}

export async function isOut(S) { try { return (await load(S)).state === 'out'; } catch (_) { return false; } }

// Обёртка fetch: видит каждый запрос к /v1/messages (кроме потоковых — они зовут recordUsage сами).
export function installMeter() {
  if (globalThis.__aiMeter) return;
  globalThis.__aiMeter = true;
  const orig = globalThis.fetch;
  globalThis.fetch = async function (input, init) {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    if (!u.startsWith('https://api.anthropic.com/v1/messages')) return orig.call(this, input, init);
    let model = '', stream = false;
    try { const b = JSON.parse((init && init.body) || '{}'); model = b.model || ''; stream = !!b.stream; } catch (_) {}
    if (init && init.headers && init.headers['x-hrp-probe']) { const h = { ...init.headers }; delete h['x-hrp-probe']; return orig.call(this, input, { ...init, headers: h }); }
    const r = await orig.call(this, input, init);
    try {
      if (r.ok) {
        if (!stream) { const d = await r.clone().json().catch(() => null); if (d && d.usage) await recordUsage(d.model || model, d.usage); else await markOkIfOut(); }
        else await markOkIfOut();
      } else if (r.status >= 400 && r.status < 500) {
        const t = await r.clone().text().catch(() => '');
        if (isBillingText(t)) await markOut(t);
      }
    } catch (_) {}
    return r;
  };
}

// Раз в 30 минут (из cron-тика): пробный запрос на 1 токен + письма по правилам.
export async function tick(env, S, mailAdmins, force) {
  const st = await fresh(S);
  const now = Date.now();
  if (!force && st.lastProbeAt && now - new Date(st.lastProbeAt).getTime() < PROBE_EVERY_MS) return { skipped: true };
  st.lastProbeAt = new Date(now).toISOString();
  const key = env.ANTHROPIC_API_KEY;
  if (!key) { await save(S, st); return { noKey: true }; }
  let ok = false, err = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'x-hrp-probe': '1' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }) });
    const t = await r.text();
    if (r.ok) { ok = true; try { const d = JSON.parse(t); st.spentUsd = (st.spentUsd || 0) + usageCost('haiku', d.usage); } catch (_) {} }
    else err = t.slice(0, 300);
  } catch (e) { err = 'network: ' + (e.message || e); }
  const out = !ok && isBillingText(err);
  const mails = [];
  if (out) {
    if (st.state !== 'out') { st.state = 'out'; st.outSince = st.lastProbeAt; }
    if (!st.lastOutMailAt || now - new Date(st.lastOutMailAt).getTime() >= DAY_MS || st.lastOutMailAt < st.outSince) { st.lastOutMailAt = st.lastProbeAt; mails.push(mailOut(err)); }
  } else if (ok) {
    if (st.state === 'out') {
      st.state = 'ok'; st.recoveredAt = st.lastProbeAt;
      const rem = remainingUsd(st);
      if (rem !== null && rem <= 0) { delete st.balanceUsd; st.spentUsd = 0; }  // старая оценка неверна — ждём новый баланс
      mails.push(mailRecovered(remainingUsd(st)));
    }
    const rem = remainingUsd(st);
    if (rem !== null && rem < LOW_USD) {
      if (!st.lastLowMailAt || now - new Date(st.lastLowMailAt).getTime() >= DAY_MS) { st.lastLowMailAt = st.lastProbeAt; mails.push(mailLow(rem)); }
    } else st.lastLowMailAt = null;
  }
  st.lastProbe = ok ? 'ok' : (out ? 'out' : 'error');
  await save(S, st);
  for (const m of mails) { try { await mailAdmins(...m); } catch (_) {} }
  return { ok, out, state: st.state, remaining: remainingUsd(st), mailed: mails.length };
}

// Админ ввёл текущий баланс после пополнения → счётчик расхода с нуля.
export async function setBalance(S, usd) {
  const st = await fresh(S);
  st.balanceUsd = Math.max(0, Math.round(Number(usd) * 100) / 100);
  st.spentUsd = 0; st.balanceSetAt = new Date().toISOString(); st.lastLowMailAt = null;
  await save(S, st);
  return view(st);
}
export async function getView(S) { return view(await fresh(S)); }
function view(st) {
  return { state: st.state || 'ok', balanceUsd: typeof st.balanceUsd === 'number' ? st.balanceUsd : null, spentUsd: Math.round((st.spentUsd || 0) * 100) / 100,
    remainingUsd: remainingUsd(st), balanceSetAt: st.balanceSetAt || null, lastProbeAt: st.lastProbeAt || null, lastProbe: st.lastProbe || null,
    outSince: st.state === 'out' ? st.outSince || null : null, lowUsd: LOW_USD };
}

const BILL = '<a href="https://platform.claude.com/settings/billing">platform.claude.com → Billing</a>';
const AFTER = 'После пополнения впишите новый баланс в админке (Интеграции → Баланс Anthropic), чтобы система считала остаток.';
function mailOut(err) {
  return ['🚨 HR PRO AI: закончились кредиты Anthropic',
    `<b>Кредиты Anthropic закончились.</b> Расшифровки, ИИ-анализ и генерация объявлений сейчас не работают. Клиенты видят сообщение о технических работах.<br><br>Пополните баланс: ${BILL}.<br>${AFTER}<br><br>Пока кредитов нет, письмо будет приходить раз в сутки.` + (err ? `<br><br><span style="font-size:12px;color:#7b84a3">${String(err).slice(0, 200).replace(/</g, '&lt;')}</span>` : '')];
}
export function sampleLowMail(rem) { return mailLow(rem); }
function mailLow(rem) {
  return [`⚠️ HR PRO AI: на Anthropic осталось ~$${rem.toFixed(2)}`,
    `По расчёту портала на балансе Anthropic осталось около <b>$${rem.toFixed(2)}</b> (меньше $${LOW_USD}).<br><br>Пополните баланс: ${BILL}.<br>${AFTER}<br><br>Письмо приходит раз в сутки, пока остаток меньше $${LOW_USD}.`];
}
function mailRecovered(rem) {
  return ['✅ HR PRO AI: кредиты Anthropic снова доступны',
    'ИИ-функции снова работают.' + (rem === null ? `<br><br>Впишите текущий баланс в админке (Интеграции → Баланс Anthropic), чтобы получать предупреждение, когда останется меньше $${LOW_USD}.` : '')];
}
