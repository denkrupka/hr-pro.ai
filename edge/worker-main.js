// Cloudflare Pages advanced-mode worker: статика через ASSETS + edge-API на Supabase.
// Первый рабочий срез (auth + конфиг); маршруты наращиваются итеративно, переиспользуя
// чистые модули портала (scoring/ai/recruitment) по мере портирования.
import { hashPassword, verifyPassword } from './auth-edge.js';
import { computeResult, testQuestionsFor, resultHintFor, localizeResult } from './tests-edge.js';
import { notifyCandidate, wrapEmailEdge, unsubToken, resetToken, verifyResetToken, emailVerifyToken } from './notify-edge.js';
import { MAIL_DEF_STATUS } from './mail-defaults-edge.js';
import { buildWorkflow, buildBoard, vacFull, processOf, knowledgeTestsOf, kanbanColTitle, KANBAN_COLS, recruit, ai, air, aiCallEnabled, AI_CALL_KINDS } from './workflow-edge.js';
import makeStripe from './stripe-edge.js';
import { handleAdmin } from './admin-edge.js';
import { newBonus, spendBonus, bonusView, migrateBonus, ipHash, ipTaken } from './bonus.js';
import * as credits from './ai-credits.js';
credits.installMeter();
import { guideCheck, productCheck } from './guide-check.js';
import { parseCV, cvSummary } from './cv-parse.js';
import { enrichWorkflowAI, aiHintForTest } from './ai-analysis.js';
import { generateAd as genAdAI, sanitizeAdHtml as sanitizeAdHtmlEdge } from './ai-ad-edge.js';
import { finalAssessment as finalAssessAI } from './ai-final-edge.js';
import * as aidec from './ai-decode-edge.js';
import { generateVideoLink, videoIntegrationStatus, authorizeUrl as vidAuthorizeUrl, exchangeCode as vidExchangeCode, makeVState as vidMakeState, readVState as vidReadState } from './video-integrations-edge.js';
import { normalizeCfg as normAiCall, resolveAiCall as resolveAiCallCfg, DEFAULTS as AICALL_DEFAULTS } from './call-settings-edge.js';
import * as callLog from './ai-call-log-edge.js';
import * as callSched from './call-scheduler-edge.js';
import * as salesSched from './sales-scheduler-edge.js';
import { vapiConfigured, startCall as vapiStartCall, getCall as vapiGetCall } from './integrations-edge.js';
import * as aiCallPrompts from '../src/ai-call-prompts.js';
import { buildInboundAssistant, parseEndReport as inboundParseEndReport } from './inbound-call.js';
import * as salesAgent from '../src/sales-agent.js';
import { pushNotif, defaultNotifPrefs, notifCatalog, NOTIF_TYPES } from './notifications-edge.js';
import { buildRefInterview } from '../src/references-ai.js';
import * as goog from './google-oauth.js';
import { buildJobPosting, employmentType as jobEmploymentType, localityOf as jobLocality } from './job-posting-ld.js';
import { EDU_TOPICS, EDU_CONTENT } from './education-data.js';
import * as learn from '../src/learning.js';
import { PORTALS as JOB_PORTALS, connectionsOf as jpConns, isConnected as jpIsConnected } from './job-portals-data.js';

const JSON_H = { 'content-type': 'application/json; charset=utf-8' };
const j = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { ...JSON_H, ...extra } });

// Best-effort IP rate-limit (per-isolate in-memory) для публичных эндпоинтов: N обращений за windowMs.
const _rlMap = new Map();
function ipAllow(key, limit, windowMs) {
  const nowMs = Date.now();
  const arr = (_rlMap.get(key) || []).filter(t => nowMs - t < windowMs);
  if (arr.length >= limit) { _rlMap.set(key, arr); return false; }
  arr.push(nowMs); _rlMap.set(key, arr);
  if (_rlMap.size > 5000) { for (const k of _rlMap.keys()) { if (_rlMap.size <= 4000) break; _rlMap.delete(k); } }
  return true;
}
const clientIp = (req) => (req.headers.get('cf-connecting-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0] || '').trim();
// Константное по времени сравнение секретов (защита от timing-side-channel).
function safeEqual(a, b) { a = String(a || ''); b = String(b || ''); if (!a || !b) return false; let r = a.length ^ b.length; const n = Math.max(a.length, b.length); for (let i = 0; i < n; i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return r === 0; }

// ── Supabase REST helper (service key, обходит RLS) ─────────────────────────────
function supa(env) {
  const base = env.SUPABASE_URL.replace(/\/$/, '');
  const key = env.SUPABASE_SECRET_KEY;
  const h = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  return {
    async select(table, query = '') {
      const r = await fetch(`${base}/rest/v1/${table}?${query}`, { headers: h });
      if (!r.ok) throw new Error(`${table}: ${r.status}`);
      return r.json();
    },
    async upsert(table, rows) {
      const r = await fetch(`${base}/rest/v1/${table}`, {
        method: 'POST', headers: { ...h, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(Array.isArray(rows) ? rows : [rows]),
      });
      if (!r.ok) throw new Error(`${table} upsert: ${r.status} ${(await r.text()).slice(0, 200)}`);
    },
    async del(table, query) {
      const r = await fetch(`${base}/rest/v1/${table}?${query}`, { method: 'DELETE', headers: { ...h, Prefer: 'return=minimal' } });
      if (!r.ok) throw new Error(`${table} del: ${r.status}`);
    },
    async one(table, id) { const r = await this.select(table, `id=eq.${id}&select=data`); return r[0] ? r[0].data : null; },
  };
}
const LANGS = [{ code: 'ru' }, { code: 'uk' }, { code: 'pl' }, { code: 'en' }];
const TEST_TYPES = { tools: 'Тулс', result: 'Резалт', logic: 'Логис', sales: 'Сэйлс' };
const testTitleOf = t => TEST_TYPES[t] || (t === 'knowledge' ? 'Проверка знаний' : t);
function defaultSettings() {
  return { surname: '', employees: '', phone: '', timezone: 'GMT+1 Europe/Warsaw', linkDays: 3, uiLang: 'ru', logo: '',
    notifySms: false, notifyComment: true, searchAllAccounts: true, askPersonalData: true,
    emailTemplates: {}, smsTemplates: {}, anketaFields: [], testOrder: ['result', 'tools', 'logic', 'sales'] };
}

// ── подписанные cookie (HMAC-SHA256, замена cookie-parser signed) ───────────────
async function signCookie(env, val) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(val));
  const sig = btoa(String.fromCharCode(...new Uint8Array(mac))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `s:${val}.${sig}`;
}
async function readSigned(env, raw) {
  if (!raw || !raw.startsWith('s:')) return null;
  const body = raw.slice(2);
  const dot = body.lastIndexOf('.');
  if (dot < 0) return null;
  const val = body.slice(0, dot), sig = body.slice(dot + 1);
  const expect = (await signCookie(env, val)).split('.').pop();
  return sig === expect ? val : null;
}
function parseCookies(header) {
  const out = {};
  (header || '').split(/;\s*/).forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i)] = decodeURIComponent(p.slice(i + 1)); });
  return out;
}
async function currentUser(env, req) {
  const c = parseCookies(req.headers.get('cookie'));
  const uid = await readSigned(env, c.uid);
  if (!uid) return null;
  const rows = await supa(env).select('users', `id=eq.${uid}&select=data`);
  const u = rows[0] ? rows[0].data : null;
  // Имперсонация: админ с cookie impersonate_uid видит кабинет клиента (кроме админ-маршрутов — там остаётся админом).
  if (u && u.role === 'admin' && c.impersonate_uid) {
    const path = (() => { try { return new URL(req.url).pathname; } catch (_) { return ''; } })();
    if (!path.startsWith('/api/admin/')) {
      const impId = await readSigned(env, c.impersonate_uid);
      if (impId) {
        const ir = await supa(env).select('users', `id=eq.${impId}&select=data`);
        const client = ir[0] ? ir[0].data : null;
        if (client && client.role !== 'admin') return migrateBonus(client);
      }
    }
  }
  return migrateBonus(u);
}
function publicUser(u) {
  migrateBonus(u);
  const s = u.settings || {};
  return { id: u.id, email: u.email, name: u.name, surname: s.surname || '', company: u.company,
    role: u.role === 'admin' ? 'admin' : 'user',
    balanceTotal: u.balanceTotal, balancePending: 0, lockedCount: u.lockedCount || 0,
    balanceAvailable: u.balanceTotal || 0, balanceExpiresAt: balanceExpiresAt(u), bonus: bonusView(u), settings: s,
    onboarded: u.onboarded === true };
}
const uid = (n = 12) => { const b = new Uint8Array(16); crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/[+/=]/g, '').slice(0, n); };
// Срок действия тестов — ровно 1 год с момента пополнения (лоты + FIFO-списание).
const BALANCE_TTL_DAYS = 365;
function _ensureLots(u) { if (Array.isArray(u.balanceLots)) return; u.balanceLots = [];
  if ((u.balanceTotal || 0) > 0) u.balanceLots.push({ id: uid(10), qty: u.balanceTotal, remaining: u.balanceTotal, source: 'legacy', createdAt: u.createdAt || new Date().toISOString(), expiresAt: new Date(Date.now() + BALANCE_TTL_DAYS * 864e5).toISOString() }); }
function addBalanceLot(u, qty, source) { if (!(qty > 0)) return; _ensureLots(u); u.balanceLots.push({ id: uid(10), qty, remaining: qty, source: source || 'credit', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + BALANCE_TTL_DAYS * 864e5).toISOString() }); }
function spendLots(u, n) { _ensureLots(u); let need = n; const now = Date.now(); u.balanceLots.slice().sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '')).forEach(l => { if (need <= 0) return; if (new Date(l.expiresAt).getTime() < now) return; const take = Math.min(l.remaining || 0, need); l.remaining = (l.remaining || 0) - take; need -= take; }); }
function expireBalance(u) { _ensureLots(u); const now = Date.now(); let expired = 0; u.balanceLots.forEach(l => { if ((l.remaining || 0) > 0 && new Date(l.expiresAt).getTime() < now) { expired += l.remaining; l.remaining = 0; } }); if (expired > 0) { u.balanceTotal = Math.max(0, (u.balanceTotal || 0) - expired); if ((u.balancePending || 0) > u.balanceTotal) u.balancePending = u.balanceTotal; } return expired; }
function balanceExpiresAt(u) { if (!Array.isArray(u.balanceLots)) return null; const act = u.balanceLots.filter(l => (l.remaining || 0) > 0).map(l => l.expiresAt).filter(Boolean).sort(); return act[0] || null; }

// ── API-роутер ──────────────────────────────────────────────────────────────────
// Звонок ИИ кандидату на настроенном шаге (edge). Размещает через журнал; part мутируется, вызывающий делает upsert.
async function aiCallForEdge(env, S, owner, part, vac, kind, fopts) {
  try {
    const proc = processOf(vac);
    if (!aiCallEnabled(part, proc, kind) || !part.tel || !vapiConfigured(env)) return false;
    // «Первый контакт» не дублируем: если звонок уже назначен/идёт — считаем поставленным; если уже был — не повторяем.
    // При force (кнопка «Позвонить сейчас») дедупликацию по журналу пропускаем — рекрутёр явно просит повторный звонок.
    if (kind === 'first' && !(fopts && fopts.force)) {
      const wfp = part.workflow || {};
      if ((wfp.callQueue || []).some(it => it.kind === 'first' && !['done', 'failed', 'stopped'].includes(it.status))) return true;
      if ((wfp.aiCallLog || []).some(e => e.kind === 'first')) return false;
    }
    const lang = vac.lang || 'ru';
    const nm = ((part.name || '') + ' ' + (part.surname || '')).trim() || 'кандидат';
    const allV = (await S.select('vacancies', `user_id=eq.${owner.id}&select=data`)).map(r => r.data);
    const cfg = resolveAiCallCfg(allV, owner.id, vac);
    const vars = {
      candidate: nm, position: vac.name, company: owner.company || '', language: lang,
      recruiter: [owner.name, owner.surname].filter(Boolean).join(' '),
      company_mission: (vac.mission || cfg.companyMission || ''),
      agent_name: cfg.agentName || aiCallPrompts.agentName(lang),
    };
    const task = aiCallPrompts.candidatePrompt(kind, vars);
    const first = aiCallPrompts.firstMessage('candidate', lang === 'de' ? 'en' : lang, { candidate: nm, company: owner.company || '', agent_name: vars.agent_name });
    // В очередь планировщика: разместит в рабочее окно, при неответе — перезвонит (тик по cron).
    await callSched.enqueue(env, part, { kind, cfg, force: !!(fopts && fopts.force), opts: { to: part.tel, lang, task, firstMessage: first, vars } });
    return true;
  } catch (e) { return false; }
}
// Объявление: ИИ по методологии (Claude через env), фолбэк — шаблон air.generateAd.
async function buildAdEdge(env, { form, lang, company, target, vacancyName }, S) {
  try {
    const gen = await genAdAI(env, { form, lang, company, target, vacancyName });
    if (gen && gen.variants && gen.variants.length) {
      return { ai: true, comment: gen.comment || '', variants: gen.variants, adText: gen.variants[0].html };
    }
  } catch (e) { if (S && isBillingError(e && e.message)) { try { await alertAdminsBilling(env, S, String(e.message || e)); } catch (_) {} } /* фолбэк ниже */ }
  const fb = sanitizeAdHtmlEdge(air.generateAd(form || { position: vacancyName }, lang, { company, target }));
  return { ai: false, comment: '', variants: [{ title: '', html: fb }], adText: fb };
}
// Письмо подтверждения email (best-effort через Resend env). ru/pl/en.
async function sendVerifyEmailEdge(env, url, u, lang) {
  try {
    if (!env.RESEND_API_KEY) return;
    const lg = ['ru', 'pl', 'en'].includes(lang) ? lang : 'ru';
    const base = (env.BASE_URL || url.origin).replace(/\/+$/, '');
    const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
    const link = `${base}/api/verify-email?e=${btoa(u.email)}&t=${await emailVerifyToken(env.SECRET, u.email, exp)}&exp=${exp}&lang=${lg}`;
    const V = {
      ru: { subj: 'Подтвердите email — HR PRO AI', eyebrow: 'Подтверждение почты', head: `Здравствуйте, ${u.name}!`,
        body: 'Спасибо за регистрацию в HR PRO AI. Остался один шаг — подтвердите ваш email, и мы сразу перейдём к настройке портала.', cta: 'Подтвердить email' },
      pl: { subj: 'Potwierdź email — HR PRO AI', eyebrow: 'Potwierdzenie poczty', head: `Dzień dobry, ${u.name}!`,
        body: 'Dziękujemy za rejestrację w HR PRO AI. Został jeden krok — potwierdź swój email, a od razu przejdziemy do konfiguracji portalu.', cta: 'Potwierdź email' },
      en: { subj: 'Confirm your email — HR PRO AI', eyebrow: 'Email confirmation', head: `Hello, ${u.name}!`,
        body: 'Thanks for signing up for HR PRO AI. One step left — confirm your email and we’ll go straight to setting up your portal.', cta: 'Confirm email' },
    }[lg];
    const html = wrapEmailEdge({ lang: lg, baseUrl: base, subject: V.subj, eyebrow: V.eyebrow, headline: V.head, bodyHtml: V.body, ctaUrl: link, ctaLabel: V.cta });
    await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [u.email], subject: V.subj, html }) });
  } catch (e) {}
}

// Контекст вакансии кандидата для расшифровки (ручной ввод → вакансия → заявка).
async function decodeVacCtx(env, S, test) {
  const dc = test.decodeContext || {};
  const part = test.participantId ? await S.one('participants', test.participantId) : null;
  const vac = part && part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
  let rq = null;
  if (vac && vac.requisitionId) rq = await S.one('requisitions', vac.requisitionId);
  const candidate = part ? (((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || '') : '';
  let duties = dc.duties || (vac && vac.duties) || '';
  if (!duties && rq && rq.form) { const ents = Object.entries(rq.form).filter(([, v]) => typeof v === 'string' && v.trim());
    const dk = ents.find(([k]) => /обязан|дут|dut|responsib|zadan|obowi/i.test(k)); duties = dk ? dk[1].trim() : ents.filter(([, v]) => v.trim().length > 25).map(([, v]) => v.trim()).join('; '); }
  return { candidate, vacName: (dc.vacName || (vac && vac.name) || (rq && rq.form && rq.form.position) || '').trim(), roleType: dc.roleType || (vac && vac.roleType) || '', duties: (duties || '').trim() };
}
function decodeKindsForType(type) { return type === 'tools' ? ['full', 'manual', 'presentation'] : type === 'result' ? ['productivity'] : []; }
function salesResultTextEdge(r) {
  const lines = (r.order || []).map(k => { const pt = r.points[k]; return `${k}. ${pt.name}: ${pt.value}/100 (${pt.label})`; });
  let out = 'РЕЗУЛЬТАТ ТЕСТА «СЕЙЛС» (12 показателей продаж, шкала 0–100):\n' + lines.join('\n');
  if (r.types && r.types.length) out += '\n\nТип(ы) продажника: ' + r.types.map(tp => `${tp.title} — ${tp.text}`).join('\n• ');
  return out;
}
// Полное досье кандидата для чата «Узнать о кандидате»: все тесты + заявка + вакансия + объявление + резюме.
async function buildCandidateDossier(env, S, test, ctx, lang) {
  const part = test.participantId ? await S.one('participants', test.participantId) : null;
  const vac = part && part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
  const rq = vac && vac.requisitionId ? await S.one('requisitions', vac.requisitionId) : null;
  const parts = [];
  const demo = part ? [part.age ? 'возраст ' + part.age : '', part.city ? 'город ' + part.city : '', part.sex ? 'пол ' + part.sex : ''].filter(Boolean).join(', ') : '';
  parts.push('КАНДИДАТ: ' + (ctx.candidate || '—') + (demo ? ` (${demo})` : ''));
  parts.push(aidec.jobContextText(ctx));
  if (vac && vac.adText) parts.push('ТЕКСТ ОБЪЯВЛЕНИЯ О ВАКАНСИИ:\n' + String(vac.adText).trim().slice(0, 4000));
  if (rq && rq.form) {
    const rf = Object.entries(rq.form).filter(([, v]) => (typeof v === 'string' && v.trim()) || (Array.isArray(v) && v.length))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`).join('\n');
    if (rf) parts.push('ЗАЯВКА НА НАЙМ (требования должности):\n' + rf);
  }
  if (part && part.cv && part.cv.name) parts.push('РЕЗЮМЕ (CV): прикреплён файл «' + part.cv.name + '»' + (part.cvText ? ':\n' + String(part.cvText).slice(0, 4000) : ' (текст резюме недоступен для чтения ИИ — учитывай, что он есть у рекрутёра).'));
  let allTests = [];
  try { allTests = (await S.select('tests', `participant_id=eq.${test.participantId}&select=data`)).map(r => r.data).filter(t => t && t.status === 'done'); } catch (_) { allTests = [test]; }
  const blocks = [];
  for (const x of allTests) {
    try {
      const pr = (x.participantId === test.participantId) ? part : await S.one('participants', x.participantId);
      const r = computeResult(x, pr);
      if (x.type === 'tools') blocks.push(aidec.toolsResultText(r));
      else if (x.type === 'sales') blocks.push(salesResultTextEdge(r));
      else if (x.type === 'logic') blocks.push(`РЕЗУЛЬТАТ ТЕСТА «ЛОГИС» (интеллект): IQ ${r.iq} — ${r.level}. Верных ответов: ${r.correct}/${r.total}.`);
      else if (x.type === 'result') { let h = null; try { h = resultHintFor(x, localizeResult(computeResult(x, pr), 'result', lang), lang); } catch (_) {} blocks.push('РЕЗУЛЬТАТ ТЕСТА «РЕЗАЛТ» (продуктивность, Виннер/Дуер/Вейтер):\n' + (h ? h.verdict + '\n' + (h.notes || []).map(n => '• ' + n).join('\n') : 'тест пройден')); }
      else if (x.type === 'knowledge') { const sc = r.score != null ? r.score : (r.correct != null ? r.correct : null); blocks.push(`РЕЗУЛЬТАТ ТЕСТА «ПРОВЕРКА ЗНАНИЙ»: ${sc != null ? sc : '—'}${r.total ? '/' + r.total : ''}${r.percent != null ? ` (${r.percent}%)` : ''}.`); }
    } catch (_) {}
  }
  parts.push('РЕЗУЛЬТАТЫ ВСЕХ ПРОЙДЕННЫХ ТЕСТОВ КАНДИДАТА:\n\n' + (blocks.join('\n\n─────────\n\n') || 'нет завершённых тестов'));
  return 'ДОСЬЕ КАНДИДАТА (полный контекст, не меняется в течение беседы):\n\n' + parts.join('\n\n');
}
const DECODE_LABELS = {
  productivity: { title: 'HR PRO AI · Анализ продуктивности', eyebrow: 'Анализ теста на продуктивность', heroTitle: 'Анализ продуктивности кандидата', heroSub: 'Тип сотрудника (Виннер/Дуер/Вейтер), уровень продуктивности и мотивации, драйверы и соответствие должности — по методике и ответам теста «Резалт».' },
  full: { title: 'HR PRO AI · Полная расшифровка', eyebrow: 'Полная расшифровка · отчёт', heroTitle: 'Расшифровка теста личностных качеств', heroSub: 'Разбор каждой из 10 точек, проверка компульсивности и синдромов.' },
  manual: { title: 'HR PRO AI · Инструкция по эксплуатации кандидата', eyebrow: 'Инструкция по эксплуатации кандидата', heroTitle: 'Как работать с этим человеком', heroSub: 'Практическое руководство для руководителя: стиль управления, мотивация, контроль, обратная связь, конфликты и типичные ошибки — выведены из профиля теста.' },
  presentation: { title: 'HR PRO AI · Повышение эффективности кандидата', eyebrow: 'Повышение эффективности кандидата', heroTitle: 'Как подать сотруднику результат теста', heroSub: 'Пошаговый сценарий встречи: как открыть разговор, разобрать сильные стороны и зоны развития, поговорить о синдромах и завершить.' },
};
// Платные AI-функции: цены (в тестах) и последовательность покупки.
const AI_FEATURE_PRICES = { full: 0.5, manual: 1, presentation: 0.5, chat: 1, productivity: 0.5 };
const AI_FEATURE_SEQ = ['full', 'manual', 'presentation'];
function featureOwnedT(test, f) { return !!(test.purchases && test.purchases[f]); }
// Фоновая генерация расшифровки: пишет статус/контент в test.decodes[kind] (Supabase).
// Ошибка биллинга Anthropic (кончились кредиты). Проверяется по тексту ошибки.
function isBillingError(msg) { return /credit balance is too low|too low to access|Plans ?& ?Billing|insufficient (funds|credit|quota)|billing/i.test(String(msg || '')); }
// Санитайз сигналов честности прохождения (детектор читинга).
function sanitizeIntegrity(x) {
  if (!x || typeof x !== 'object') return null;
  const n = (v, max) => Math.max(0, Math.min(max, Math.round(+v || 0)));
  const tabByQ = {};
  if (x.tabByQ && typeof x.tabByQ === 'object') { for (const k of Object.keys(x.tabByQ).slice(0, 300)) tabByQ[String(k).slice(0, 40)] = n(x.tabByQ[k], 9999); }
  const out = {
    tabSwitches: n(x.tabSwitches, 99999), copyCount: n(x.copyCount, 99999), pasteCount: n(x.pasteCount, 99999),
    focusLostMs: n(x.focusLostMs, 100 * 3600 * 1000), tabByQ,
    copied: Array.isArray(x.copied) ? x.copied.slice(0, 25).map(s => String(s == null ? '' : s).slice(0, 200)).filter(Boolean) : [],
  };
  if (!out.tabSwitches && !out.copyCount && !out.pasteCount && !out.copied.length) return null;
  return out;
}
// Письмо (и Telegram, если подключён) всем администраторам портала.
async function mailAdmins(env, S, subject, html) {
  const pr = await S.select('settings', 'id=eq.portal&select=data').catch(() => []);
  const pt = (pr[0] && pr[0].data) || {};
  const botToken = env.TELEGRAM_BOT_TOKEN || pt.telegramBotToken || '';
  const admins = (await S.select('users', 'select=data')).map(r => r.data).filter(u => u && u.role === 'admin' && !u.blocked);
  const tg = '<b>' + subject.replace(/</g, '&lt;') + '</b>\n' + String(html).replace(/<br\s*\/?>/g, '\n').replace(/<(?!\/?(b|i|a)[ >])[^>]*>/g, '');
  for (const adm of admins) {
    const chatId = adm.settings && adm.settings.telegram && adm.settings.telegram.chatId;
    if (botToken && chatId) { try { await fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text: tg.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true }) }); } catch (_) {} }
    if (env.RESEND_API_KEY && adm.email) {
      try {
        const body = wrapEmailEdge({ lang: 'ru', baseUrl: env.BASE_URL || 'https://hr-pro.ai', subject, eyebrow: 'Админ-уведомление', headline: subject, bodyHtml: html, ctaUrl: (env.BASE_URL || 'https://hr-pro.ai') + '/admin', ctaLabel: 'Открыть админку' });
        await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [adm.email], subject, html: body }) });
      } catch (_) {}
    }
  }
}
// Админу: письмо о новой регистрации (имя, email, телефон, IP и где находится по данным Cloudflare).
async function notifyAdminsSignup(env, S, req, u, via, pre = '') {
  try {
    const cf = req.cf || {};
    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    let country = cf.country || '';
    try { if (country) country = new Intl.DisplayNames(['ru'], { type: 'region' }).of(country) + ' (' + cf.country + ')'; } catch (_) {}
    const place = [cf.city, cf.region, country].filter(Boolean).join(', ') || 'не определено';
    const fullName = [u.name, u.settings && u.settings.surname].filter(Boolean).join(' ') || '—';
    const phone = (u.settings && (u.settings.phone || u.settings.tel)) || u.phone || '';
    const rows = [['Имя', fullName], ['Email', u.email], ['Телефон', phone || 'не указан при регистрации'], ['Компания', u.company || '—'],
      ['Способ', via], ['IP-адрес', clientIp(req) || '—'], ['Местоположение', place], ['Провайдер', cf.asOrganization || '—'],
      ['Часовой пояс', (u.settings && u.settings.timezone) || cf.timezone || '—'], ['Язык', (u.settings && u.settings.uiLang) || '—']];
    const html = rows.map(([k, v]) => `<b>${k}:</b> ${esc(v)}`).join('<br>') + (u.emailVerified === false ? '<br><br>Почта ещё не подтверждена: аккаунт заработает после перехода по ссылке из письма.' : '');
    await mailAdmins(env, S, pre + '🆕 Новая регистрация: ' + (fullName !== '—' ? fullName : u.email), html);
  } catch (_) {}
}
// Админу: письмо об оплате пакета.
async function notifyAdminsPayment(env, S, user, plan, purchase, currency, pre = '') {
  try {
    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const cur = String(currency || 'eur').toUpperCase();
    const METHOD = { stripe: 'Stripe (карта), оплата прошла', demo: 'демо-режим, без реального платежа' };
    const fullName = [user.name, user.settings && user.settings.surname].filter(Boolean).join(' ') || '—';
    const rows = [['Клиент', fullName], ['Email', user.email], ['Компания', user.company || '—'], ['Пакет', `${plan.qty} тестов («${plan.id}»)`],
      ['Сумма', `${plan.price} ${cur}`], ['Оплата', METHOD[purchase.method] || purchase.method], ['Баланс клиента теперь', `${user.balanceTotal || 0} тестов`],
      ['Stripe сессия', purchase.sessionId || '—'], ['Дата', new Date(purchase.createdAt).toLocaleString('ru-RU', { timeZone: 'Europe/Warsaw' })]];
    await mailAdmins(env, S, pre + `💳 Оплата: ${plan.qty} тестов за ${plan.price} ${cur} — ${user.email}`, rows.map(([k, v]) => `<b>${k}:</b> ${esc(v)}`).join('<br>'));
  } catch (_) {}
}
// Сбой оплаты Anthropic: письмо админам шлёт ai-credits (один раз на переход в «кончились», потом раз в сутки из cron).
async function alertAdminsBilling(env, S, errText) { try { await credits.markOut(errText); } catch (_) {} }
// Текст для клиента вместо внутренних ошибок ИИ (про деньги клиентам знать не нужно).
const AI_BUSY_TEXT = 'Ведутся технические работы. Попробуйте, пожалуйста, позже.';
async function runDecodeBackground(env, S, testId, kind, lang) {
  try {
    const test = await S.one('tests', testId); if (!test) return;
    const ctx = await decodeVacCtx(env, S, test);
    let out;
    if (test.type === 'result') {
      const part = await S.one('participants', test.participantId);
      const result = localizeResult(computeResult(test, part), test.type, lang);
      let plashka = ''; try { const h = resultHintFor(test, result, lang); if (h) plashka = `Вердикт: ${h.verdict}\n` + (h.notes || []).map(n => '• ' + n).join('\n'); } catch (_) {}
      const answersText = (result.items || []).map(it => `${it.id}. ${it.text}\nОтвет: ${it.answer || '—'}`).join('\n\n');
      out = await aidec.runProductivity(env, { ctx, answersText, plashka, lang });
    } else {
      const part = await S.one('participants', test.participantId);
      const result = computeResult(test, part);
      out = await aidec.runTools(env, { kind, ctx, result, lang });
    }
    const fresh = await S.one('tests', testId) || test;
    fresh.decodes = fresh.decodes || {};
    fresh.decodes[kind] = { status: 'done', doneAt: new Date().toISOString(), lang, content: out.contentHtml, truncated: out.stopReason === 'max_tokens' };
    await S.upsert('tests', { id: fresh.id, data: fresh });
  } catch (e) {
    const msg = String(e.message || e);
    const billing = isBillingError(msg);
    if (billing) { try { await alertAdminsBilling(env, S, msg); } catch (_) {} }
    try { const fresh = await S.one('tests', testId); if (fresh) { fresh.decodes = fresh.decodes || {}; fresh.decodes[kind] = billing ? { status: 'error', code: 'ai_unavailable', error: AI_BUSY_TEXT, doneAt: new Date().toISOString(), lang } : { status: 'error', error: msg.slice(0, 300), doneAt: new Date().toISOString(), lang }; await S.upsert('tests', { id: fresh.id, data: fresh }); } } catch (_) {}
  }
}
// Рендер страницы готовой расшифровки (GET /decode/:id/:kind).
// Собирает HTML страницы расшифровки (спектр + синдромы + page). opts: { publicView } — публичный просмотр по ссылке (без тулбара портала/шаринга).
async function renderDecodeHtml(env, S, url, test, kind, langHint, opts = {}) {
  const st = test.decodes && test.decodes[kind];
  if (!st || st.status !== 'done' || !st.content) return null;
  const lang = ['ru', 'pl', 'en'].includes(st.lang) ? st.lang : (['ru', 'pl', 'en'].includes(langHint) ? langHint : 'ru');
  const ctx = await decodeVacCtx(env, S, test);
  const L = DECODE_LABELS[kind] || DECODE_LABELS.productivity;
  const base = (env.BASE_URL || url.origin).replace(/\/+$/, '');
  let spectrumHtml = '', syndromesHtml = '';
  if (test.type === 'tools') {
    const part = await S.one('participants', test.participantId);
    const result = localizeResult(computeResult(test, part), 'tools', lang);
    spectrumHtml = aidec.spectrum(result.points, result.order, lang);
    syndromesHtml = kind === 'full' ? aidec.syndromesBlock(result, lang) : '';
  }
  return aidec.page({ lang, title: L.title, eyebrow: L.eyebrow, heroTitle: L.heroTitle, heroSub: L.heroSub,
    candidate: ctx.candidate, vacancy: ctx.vacName, roleWordKey: kind === 'manual' ? 'employee' : 'candidate',
    spectrumHtml, syndromesHtml, isLead: ctx.roleType === 'lead', bodyHtml: st.content,
    publicView: !!opts.publicView,
    backUrl: opts.publicView ? '' : `${base}/result/${test.id}`,
    share: opts.publicView ? null : { testId: test.id, kind } });
}
async function decodePage(req, env, url, testId, kind) {
  const S = supa(env);
  const u = await currentUser(env, req);
  if (!u) return new Response('Не авторизовано', { status: 401 });
  const test = await S.one('tests', testId);
  if (!test || test.userId !== u.id) return new Response('Не найдено', { status: 404 });
  if (!decodeKindsForType(test.type).includes(kind)) return new Response('Не найдено', { status: 404 });
  const html = await renderDecodeHtml(env, S, url, test, kind, url.searchParams.get('lang'));
  if (!html) return new Response('Расшифровка ещё не готова', { status: 409 });
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

async function api(req, env, url, exec) {
  const p = url.pathname, m = req.method;
  const isWebhook = p === '/api/stripe/webhook';
  const rawBody = (isWebhook && m === 'POST') ? await req.text() : null;
  const body = (!isWebhook && (m === 'POST' || m === 'PUT')) ? await req.json().catch(() => ({})) : {};
  const S = supa(env);
  credits.setContext({ env, S, mailAdmins: (subj, html) => mailAdmins(env, S, subj, html) });

  let _portal = null;
  async function settings() { const r = await S.select('settings', 'id=eq.portal&select=data'); const d = (r[0] && r[0].data) || {}; _portal = d; return d; }
  // env + токен Telegram-бота (лежит в настройках портала, т.к. Cloudflare env недоступен по API).
  async function nenv() { const pt = _portal || await settings(); return { ...env, TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN || pt.telegramBotToken || '', BASE_URL: env.BASE_URL || url.origin }; }

  // ── АВТОВОРОНКА (edge) ──────────────────────────────────────────────────────
  // Письмо кандидату по статусу решения (rejected/accepted) — для авто-решений воронки.
  async function sendStatusMail(part, statusKey, owner, vac) {
    try {
      const resendKey = env.RESEND_API_KEY;
      const unsubbed = Array.isArray(env.__unsub) && env.__unsub.includes(String(part.email || '').toLowerCase());
      if (!statusKey || !part.email || !resendKey || unsubbed) return;
      vac = vac || (part.vacancyId ? await S.one('vacancies', part.vacancyId) : null);
      const mailLang = (vac && vac.lang) || 'ru';
      const gsCol = await settings();
      const pick = (mt) => mt && mt.status && mt.status[statusKey] && (mt.status[statusKey][mailLang] || mt.status[statusKey].ru);
      const defStatus = MAIL_DEF_STATUS[statusKey] && (MAIL_DEF_STATUS[statusKey][mailLang] || MAIL_DEF_STATUS[statusKey].ru);
      const tpl = pick(owner.settings && owner.settings.mailTemplates) || pick(gsCol.defaultMailTemplates) || defStatus;
      if (!tpl || (!tpl.subject && !tpl.body)) return;
      const name = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email;
      const iv = ((part.workflow && part.workflow.interviews) || [])[0];
      const vars = { name, candidate: name, client: owner.name || '', company: owner.company || '',
        vac: vac ? vac.name : '', vacancy: vac ? vac.name : '', phone: part.tel || '',
        date_interview: (iv && (iv.at || iv.date)) || '', id_part: part.id, link: '', button_link: '' };
      const fill = str => String(str || '').replace(/\$(\w+)\$/g, (m2, k) => (vars[k] != null ? vars[k] : m2)).replace(/\{(\w+)\}/g, (m2, k) => (vars[k] != null ? vars[k] : m2));
      const base = (env.BASE_URL || 'https://hr-pro.ai').replace(/\/+$/, '');
      const tok = await unsubToken(env.SECRET, part.email);
      const unsubUrl = `${base}/unsubscribe?e=${btoa(String(part.email).toLowerCase())}&t=${tok}&lang=${mailLang}`;
      const subject = fill(tpl.subject) || (owner.company || 'HR PRO AI');
      const html = wrapEmailEdge({ lang: mailLang, baseUrl: base, unsubUrl, subject, bodyHtml: fill(tpl.body).replace(/\n/g, '<br>') });
      await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [part.email], subject, html }) });
    } catch (_) {}
  }
  // Создать и отправить кандидату очередной тест процесса (авто).
  async function autoSendTestEdge(owner, part, vac, type, kt) {
    try {
      if (!owner || owner.blocked === true) return null;
      // баланс не бронируется: списание при прохождении (нет баланса → результат закрыт до пополнения)
      const BASE = env.PORTAL_BASE_URL || url.origin;
      const code = (() => { const a = 'abcdefghijkmnpqrstuvwxyz23456789'; const b = new Uint8Array(10); crypto.getRandomValues(b); return Array.from(b, x => a[x % a.length]).join(''); })();
      const test = { id: uid(), participantId: part.id, userId: owner.id, type, status: 'sent', code,
        lang: partLangOf(part, [], vac), sentAt: new Date().toISOString(), startedAt: null, finishedAt: null,
        durationSec: null, answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false };
      if (type === 'knowledge' && kt) test.knowledge = { ktId: kt.id, name: kt.name, questions: kt.questions, passScore: kt.passScore };
      await S.upsert('tests', { id: test.id, data: test });
      try { await notifyCandidate(env, owner, part, test, vac, `${BASE}/t/${code}`, testTitleOf(type)); } catch (_) {}
      return test;
    } catch (_) { return null; }
  }
  // Единый прогон воронки: авто-решение (отказ/найм с письмом+уведомлением) → реф-звонки → следующий тест.
  async function runFunnelEdge(part, vac, owner) {
    try {
      if (!part || !vac || !owner || (!part.email && !part.tel)) return;
      const proc = processOf(vac);
      if (!proc || !proc.auto) return;
      part.workflow = part.workflow || {};
      const lang = (vac.lang) || 'ru';
      const allTests = (await S.select('tests', `participant_id=eq.${part.id}&select=data`)).map(r => r.data);
      const wf = buildWorkflow(part, lang, vac, allTests);
      const cand = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || part.tel || 'кандидат';
      const cbody = (part.tel ? '📞 ' + part.tel + '\n' : '') + (part.email ? '✉️ ' + part.email + '\n' : '') + (vac.name ? 'Вакансия: ' + vac.name : '');
      // 1) АВТО-ОТКАЗ по критериям отбора (провал критичного этапа)
      if (wf.column === 'rejected' && !part.workflow.decision) {
        part.workflow.decision = 'rejected'; part.workflow.column = 'rejected';
        await S.upsert('participants', { id: part.id, data: part });
        await sendStatusMail(part, 'rejected', owner, vac);
        try { await pushNotif(await nenv(), S, owner, 'decision', { title: '❌ Автоотказ по критериям: ' + cand, body: cbody, pid: part.id }); } catch (_) {}
        return;
      }
      // 2) ВСЕ ЭТАПЫ ПРОЙДЕНЫ → решение принимает РЕКРУТЁР (найм или доп. собеседование).
      // Воронка НЕ нанимает сама и НЕ шлёт кандидату письмо — только уведомляет (один раз).
      if (wf.column === 'hired' && !part.workflow.decision) {
        if (!part.workflow._hireNotified) {
          part.workflow._hireNotified = true;
          await S.upsert('participants', { id: part.id, data: part });
          try { await pushNotif(await nenv(), S, owner, 'decision', { title: '✅ Кандидат прошёл все этапы — примите решение: ' + cand, body: cbody + '\nРекомендован к найму. Примите решение или назначьте доп. собеседование.', pid: part.id }); } catch (_) {}
        }
        return;
      }
      if (wf.decision) return; // решение уже принято (вручную) — воронка стоит
      // 2.5) ПЕРВЫЙ КОНТАКТ (звонок ИИ) — первый шаг воронки: пока звонок не состоялся или не пропущен,
      // первый тест не отправляем. Недозвон НЕ ретраим — это ЕДИНСТВЕННЫЙ пропускаемый шаг:
      // не взял трубку → шаг skip, тест уходит сразу, воронка идёт дальше.
      if (!allTests.length && part.tel && aiCallEnabled(part, proc, 'first') && vapiConfigured(env)
          && !part.workflow.aiFirstDone && !part.workflow.aiFirstSkipped) {
        const fq = (part.workflow.callQueue || []).filter(it => it.kind === 'first');
        const fe = (part.workflow.aiCallLog || []).filter(e => e.kind === 'first');
        const fLast = fe[fe.length - 1];
        const qActive = fq.some(it => !['done', 'failed', 'stopped'].includes(it.status));
        if (!fe.length && !fq.length) {
          const called = await aiCallForEdge(env, S, owner, part, vac, 'first');
          if (called) { await S.upsert('participants', { id: part.id, data: part }); return; } // ждём исхода звонка
          part.workflow.aiFirstSkipped = true; // поставить звонок не удалось — воронку не блокируем
          await S.upsert('participants', { id: part.id, data: part });
        } else if (qActive || (fLast && !['done', 'failed'].includes(fLast.status))) {
          return; // звонок назначен или идёт — следующий шаг после его завершения
        } else if (fe.some(e => callLog.entryAnswered(e))) {
          part.workflow.aiFirstDone = true;
          await S.upsert('participants', { id: part.id, data: part });
        } else {
          part.workflow.aiFirstSkipped = true; // недозвон/сбой — пропускаем шаг и продолжаем
          await S.upsert('participants', { id: part.id, data: part });
        }
      }
      // 3) РЕФЕРЕНС-ЗВОНКИ: этап активен, есть контакты руководителей, ИИ настроен, ещё не запускали
      const refStage = (wf.stages || []).find(s => s.key === 'references');
      const resultDone = allTests.some(t => t.type === 'result' && t.status === 'done');
      if (refStage && !refStage.skipped && refStage.refs && refStage.refs.length) {
        if (refStage.aiCall && !refStage.done && resultDone && !part.workflow._refsAiStarted && vapiConfigured(env)) {
          let started = 0;
          const allV = (await S.select('vacancies', `user_id=eq.${owner.id}&select=data`)).map(r => r.data);
          const cfg = resolveAiCallCfg(allV, owner.id, vac);
          part.workflow.references = part.workflow.references || {}; part.workflow.references.multi = part.workflow.references.multi || {};
          for (const rf of refStage.refs) {
            const c = rf && rf.contact; const ri = rf.i != null ? rf.i : refStage.refs.indexOf(rf);
            if (rf.done || !(c && c.phone)) continue;
            const iv = buildRefInterview({ candidateName: cand, vacancyName: vac.name, contact: c, lang, company: owner.company || '',
              recruiter: [owner.name, owner.surname].filter(Boolean).join(' '), agentName: cfg.agentName || '' });
            const supervisor = [c.name, c.surname].filter(Boolean).join(' ').trim();
            const vars = { candidate: cand, supervisor, company: owner.company || '', language: lang, agent_name: cfg.agentName || aiCallPrompts.agentName(lang) };
            try {
              const r = await callLog.startCall(env, part, { kind: 'references', refIndex: ri, to: c.phone, lang, task: iv.systemPrompt,
                firstMessage: iv.firstMessage, structuredDataSchema: iv.structuredDataSchema, summaryPrompt: iv.summaryPrompt, vars, maxDurationMin: cfg.maxDurationMin });
              if (r && !r.skipped) { part.workflow.references.multi[ri] = Object.assign({}, part.workflow.references.multi[ri], { aiCall: { callId: r.callId, status: 'calling', startedAt: new Date().toISOString(), entryId: r.entry.id } }); started++; }
            } catch (_) {}
          }
          if (started) { part.workflow._refsAiStarted = true; part.callsActive = true; await S.upsert('participants', { id: part.id, data: part }); return; }
        }
        // Референсы ещё не завершены (звонки идут / ждём результат) — не гоним следующие тесты после Резалта.
        if (!refStage.done && resultDone) return;
      }
      // 4) СЛЕДУЮЩИЙ ТЕСТ процесса (предыдущий пройден)
      const skipped = part.workflow.skipped || {};
      const seq = [];
      (proc.order || ['result', 'tools', 'logic', 'sales', 'knowledge']).forEach(key => {
        if (key === 'result' || key === 'tools') { if (proc.stages[key] !== false) seq.push({ type: key }); }
        else if (key === 'logic' || key === 'sales') { if (proc.optional && proc.optional[key]) seq.push({ type: key, opt: true }); }
        else if (key === 'knowledge' && proc.stages.knowledge !== false) { (knowledgeTestsOf(vac) || []).filter(k => k.questions && k.questions.length).forEach(kt => seq.push({ type: 'knowledge', kt })); }
      });
      for (const step of seq) {
        if (skipped[step.type] || (step.opt && skipped['opt:' + step.type])) continue;
        if (step.type === 'knowledge') {
          const t = allTests.find(x => x.type === 'knowledge' && ((x.knowledge && x.knowledge.ktId) === step.kt.id));
          if (t) { if (t.status !== 'done') return; continue; }
          await autoSendTestEdge(owner, part, vac, 'knowledge', step.kt); return;
        }
        const pending = allTests.some(t => t.type === step.type && t.status !== 'done');
        if (pending) return;
        if (allTests.some(t => t.type === step.type && t.status === 'done')) continue;
        await autoSendTestEdge(owner, part, vac, step.type); return;
      }
    } catch (_) { /* воронка не критична для ответа */ }
  }

  if (p === '/api/health') return j({ ok: true, edge: true, ts: Date.now() });

  // Telegram-вебхук: /start <connectToken> привязывает чат к рекрутёру. Защита секретом (secret_token в заголовке).
  if (p === '/api/telegram/webhook' && m === 'POST') {
    try {
      const pt = await settings();
      const sec = pt.telegramWebhookSecret || '';
      // Fail-closed: без настроенного секрета вебхук не обрабатываем (иначе кто угодно привяжет чужой чат).
      if (!sec || !safeEqual(req.headers.get('x-telegram-bot-api-secret-token'), sec)) return j({ ok: true });
      const msg = body.message || body.edited_message || {};
      const text = String(msg.text || '');
      const chatId = msg.chat && msg.chat.id;
      const mStart = text.match(/^\/start\s+([A-Za-z0-9_-]{6,})/);
      const botToken = env.TELEGRAM_BOT_TOKEN || pt.telegramBotToken || '';
      if (mStart && chatId && botToken) {
        const token = mStart[1];
        const rows = (await S.select('users', `data->settings->telegram->>connectToken=eq.${encodeURIComponent(token)}&select=data`)).map(r => r.data);
        const u = rows[0];
        if (u) {
          u.settings = u.settings || {}; u.settings.telegram = u.settings.telegram || {};
          u.settings.telegram.chatId = String(chatId); u.settings.telegram.connected = true; u.settings.telegram.connectToken = null;
          u.settings.telegram.username = (msg.from && msg.from.username) || '';
          await S.upsert('users', { id: u.id, data: u });
          await fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text: '✅ Telegram подключён к HR PRO AI. Сюда будут приходить уведомления.' }) });
        } else if (botToken) {
          await fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text: 'Код привязки не найден. Откройте «Подключить Telegram» в портале HR PRO AI ещё раз.' }) });
        }
      }
    } catch (_) {}
    return j({ ok: true });
  }

  // Входящий ИИ-звонок: Vapi assistant-request → отдаём динамического ассистента по номеру звонящего (публичный, защищён секретом).
  if (p === '/api/vapi/inbound' && m === 'POST') {
    let secret = env.VAPI_INBOUND_SECRET || '';
    if (!secret) { try { secret = (await settings()).vapiInboundSecret || ''; } catch (_) {} }
    const provided = req.headers.get('x-vapi-secret') || url.searchParams.get('key') || '';
    if (!secret || provided !== secret) return j({ error: 'forbidden' }, 403);
    const msg = body.message || {};
    // Отчёт по завершении входящего → если кандидат просил рекрутёра, уведомляем рекрутёра письмом (один раз на звонок).
    if (msg.type === 'end-of-call-report' || (msg.type === 'status-update' && msg.status === 'ended')) {
      try {
        const info = await inboundParseEndReport(env, S, msg);
        if (info && info.owner) {
          const owner = info.owner;
          owner.inboundNotified = Array.isArray(owner.inboundNotified) ? owner.inboundNotified : [];
          if (info.callId && !owner.inboundNotified.includes(info.callId)) {
            owner.inboundNotified.push(info.callId); owner.inboundNotified = owner.inboundNotified.slice(-500);
            if (env.RESEND_API_KEY && info.recruiterEmail) {
              const lang = ['ru', 'pl', 'en'].includes(info.lang) ? info.lang : 'ru';
              const T = { ru: { subj: 'Кандидат просит связаться — входящий звонок', head: 'Кандидат просит, чтобы вы перезвонили' },
                pl: { subj: 'Kandydat prosi o kontakt — rozmowa przychodząca', head: 'Kandydat prosi o oddzwonienie' },
                en: { subj: 'Candidate asks to be contacted — inbound call', head: 'Candidate requests a callback' } }[lang];
              const L = { ru: { cand: 'Кандидат', phone: 'Телефон', pos: 'Вакансия', reason: 'Причина обращения', said: 'Что ассистент разъяснил', could: 'Что осталось нерешённым', sum: 'Кратко о разговоре' },
                pl: { cand: 'Kandydat', phone: 'Telefon', pos: 'Stanowisko', reason: 'Powód', said: 'Co asystent wyjaśnił', could: 'Co pozostało', sum: 'Podsumowanie' },
                en: { cand: 'Candidate', phone: 'Phone', pos: 'Position', reason: 'Reason', said: 'What the assistant explained', could: 'What remained', sum: 'Call summary' } }[lang];
              const row = (k, v) => v ? `<b>${k}:</b> ${String(v).replace(/</g, '&lt;')}<br>` : '';
              const bodyHtml = `${row(L.cand, info.candidateName)}${row(L.phone, info.candidatePhone)}${row('Email', info.candidateEmail)}${info.company ? row('Компания', info.company) : ''}${row(L.pos, info.position)}${row(L.reason, info.reason)}${row(L.said, info.aiAnswered)}${row(L.could, info.aiCouldNot)}${info.summary ? '<br><b>' + L.sum + ':</b><br>' + String(info.summary).slice(0, 900).replace(/\n/g, '<br>') : ''}`;
              const cardUrlE = info.pid ? ((env.BASE_URL || url.origin).replace(/\/+$/, '') + '/app?openc=' + info.pid) : '';
              const html = wrapEmailEdge({ lang, baseUrl: (env.BASE_URL || url.origin), subject: T.subj, eyebrow: T.subj, headline: T.head, bodyHtml, ctaUrl: cardUrlE, ctaLabel: cardUrlE ? 'Открыть карточку кандидата' : '' });
              try {
                await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [info.recruiterEmail], subject: T.subj, html }) });
              } catch (e) {}
            }
            // Уведомление в портал + Telegram
            owner.notifs = Array.isArray(owner.notifs) ? owner.notifs : [];
            const contact = ['📞 ' + info.candidatePhone, info.candidateEmail && ('✉️ ' + info.candidateEmail)].filter(Boolean).join('\n');
            const cardUrl = info.pid ? ((env.BASE_URL || url.origin).replace(/\/+$/, '') + '/app?openc=' + info.pid) : '';
            owner.notifs.unshift({ id: ('cr-' + (info.callId || Date.now())).slice(0, 40), type: 'call_recruiter', cat: 'calls', title: 'Кандидат просит связаться: ' + info.candidateName, body: [contact, info.position && ('Вакансия: ' + info.position), info.reason && ('Причина: ' + info.reason)].filter(Boolean).join('\n'), link: cardUrl, pid: info.pid || '', ts: new Date().toISOString(), read: false });
            if (owner.notifs.length > 100) owner.notifs = owner.notifs.slice(0, 100);
            const nn = await nenv();
            if (nn.TELEGRAM_BOT_TOKEN && owner.settings && owner.settings.telegram && owner.settings.telegram.chatId) {
              const tmsg = { chat_id: owner.settings.telegram.chatId, text: '📞 <b>Кандидат просит связаться</b>\n' + info.candidateName + '\n📞 ' + info.candidatePhone + (info.candidateEmail ? '\n✉️ ' + info.candidateEmail : '') + (info.position ? '\nВакансия: ' + info.position : '') + (info.reason ? '\nПричина: ' + info.reason : ''), parse_mode: 'HTML' };
              if (cardUrl) tmsg.reply_markup = { inline_keyboard: [[{ text: '👤 Открыть карточку кандидата', url: cardUrl }]] };
              try { await fetch('https://api.telegram.org/bot' + nn.TELEGRAM_BOT_TOKEN + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tmsg) }); } catch (_) {}
            }
            await S.upsert('users', { id: owner.id, data: owner });
          }
        }
      } catch (e) {}
      return j({ ok: true });
    }
    const call = msg.call || body.call || {};
    const caller = (call.customer && call.customer.number) || (msg.customer && msg.customer.number) || url.searchParams.get('caller') || '';
    if (!caller) return j({ error: 'no caller number' }, 400);
    try { return j(await buildInboundAssistant(env, S, caller)); }
    catch (e) { return j({ error: String(e && (e.message || e)) }, 500); }
  }

  // ── ОТДЕЛ ПРОДАЖ: лиды с лендинга («Перезвоним за 20 секунд») + входящие на номер продаж ──
  const leadByPhone = async (phone) => {
    const key = salesAgent.phoneKey(phone);
    if (!key || key.length < 7) return null;
    const rows = await S.select('leads', `phone_key=eq.${key}&select=data`);
    return rows[0] ? rows[0].data : null;
  };
  const saveLead = (lead) => S.upsert('leads', { id: lead.id, phone_key: salesAgent.phoneKey(lead.phone), data: lead });
  // Разместить исходящий звонок Софии лиду (перезвон/ретрай планировщика). Мутирует lead (журнал + расписание).
  const placeSalesLeadCall = async (lead, opts = {}) => {
    if (!env.VAPI_API_KEY) return { ok: false, reason: 'no vapi key' };
    if (salesSched.isTerminal(lead)) return { ok: false, reason: 'terminal status' };
    const pt = await settings();
    const salesPhoneId = env.VAPI_SALES_PHONE_ID || pt.vapiSalesPhoneId || '';
    if (!salesPhoneId) return { ok: false, reason: 'no sales phone' };
    // Глобальный часовой потолок исходящих продаж-звонков (тот же, что для лендинга).
    const hourKey = Math.floor(Date.now() / 3600000);
    const guard = (pt.salesCallGuard && pt.salesCallGuard.hour === hourKey) ? pt.salesCallGuard : { hour: hourKey, count: 0 };
    const CALL_CAP = Number(env.SALES_CALL_HOURLY_CAP || pt.salesCallHourlyCap || 40);
    if (guard.count >= CALL_CAP) return { ok: false, reason: 'hourly cap' };   // оставляем pending — следующий тик попробует
    const lg = lead.lang || 'ru';
    const secret = env.VAPI_INBOUND_SECRET || pt.vapiInboundSecret || '';
    let leadBlock = salesAgent.leadContext(lead);
    const hist = salesAgent.historyBlock(lead); if (hist) leadBlock += '\n\n' + hist;
    if (opts.resumePrompt) leadBlock += '\n\n' + opts.resumePrompt;
    const assistant = salesAgent.buildAssistant({ mode: 'lead', lang: lg, name: lead.name || '', leadBlock, plans: pt.plans, currency: pt.currency, inbound: false, elevenKey: env.ELEVENLABS_API_KEY,
      toolServerUrl: url.origin + '/api/vapi/sales-inbound', toolSecret: secret });
    if (secret) assistant.server = { url: url.origin + '/api/vapi/sales-inbound', secret };
    let callId = '';
    try {
      const r = await fetch('https://api.vapi.ai/call', { method: 'POST', headers: { Authorization: 'Bearer ' + env.VAPI_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumberId: salesPhoneId, customer: { number: salesAgent.toE164(lead.phone) }, assistant }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.id) { callId = d.id; guard.count += 1; pt.salesCallGuard = guard; try { await S.upsert('settings', { id: 'portal', data: pt }); } catch (_) {} }
      else { lead.lastCallError = (d && d.message ? String(Array.isArray(d.message) ? d.message.join('; ') : d.message) : 'HTTP ' + r.status).slice(0, 300); }
    } catch (e) { return { ok: false, reason: (e && e.message) || 'vapi error' }; }
    if (!callId) return { ok: false, reason: lead.lastCallError || 'vapi failed' };
    lead.aiCallLog = Array.isArray(lead.aiCallLog) ? lead.aiCallLog : [];
    lead.aiCallLog.push({ callId, kind: opts.kind || 'callback', dir: 'out', createdAt: new Date().toISOString(), status: 'calling', lang: lg });
    if (lead.aiCallLog.length > 50) lead.aiCallLog = lead.aiCallLog.slice(-50);
    const sch = lead.callSchedule = lead.callSchedule || { status: 'calling', attempts: 0, callbacks: 0 };
    sch.status = 'calling'; sch.callId = callId; sch.startedAt = new Date().toISOString(); sch.attempts = (sch.attempts || 0) + 1;
    lead.callActive = true;
    return { ok: true, callId };
  };
  // Разместить исходящий звонок Софии КЛИЕНТУ (перезвон/ретрай планировщика). Мутирует user (salesCalls + расписание).
  const placeSalesClientCall = async (user, opts = {}) => {
    if (!env.VAPI_API_KEY) return { ok: false, reason: 'no vapi key' };
    if (user.blocked || user.salesDoNotCall) return { ok: false, reason: 'do not call' };
    const phone = (user.settings && user.settings.phone) || '';
    if (!phone) return { ok: false, reason: 'no phone' };
    const pt = await settings();
    const salesPhoneId = env.VAPI_SALES_PHONE_ID || pt.vapiSalesPhoneId || '';
    if (!salesPhoneId) return { ok: false, reason: 'no sales phone' };
    const hourKey = Math.floor(Date.now() / 3600000);
    const guard = (pt.salesCallGuard && pt.salesCallGuard.hour === hourKey) ? pt.salesCallGuard : { hour: hourKey, count: 0 };
    const CALL_CAP = Number(env.SALES_CALL_HOURLY_CAP || pt.salesCallHourlyCap || 40);
    if (guard.count >= CALL_CAP) return { ok: false, reason: 'hourly cap' };
    // Продолжаем на языке прошлых разговоров (salesLang), фолбэк — язык интерфейса, затем русский.
    const lang = user.salesLang || (['ru', 'pl', 'en'].includes(user.settings && user.settings.uiLang) ? user.settings.uiLang : 'ru');
    const secret = env.VAPI_INBOUND_SECRET || pt.vapiInboundSecret || '';
    migrateBonus(user);
    let block = [`Компания: ${user.company || '—'}.`, `Баланс тестов: ${Math.max(0, (user.balanceTotal || 0) - (user.balancePending || 0))} доступно, бонусных: ${(bonusView(user) || { left: 0 }).left}.`, `Зарегистрирован: ${String(user.createdAt || '').slice(0, 10)}.`].join('\n');
    const hist = salesAgent.historyBlock({ aiCallLog: user.salesCalls || [] }); if (hist) block += '\n\n' + hist;
    if (opts.resumePrompt) block += '\n\n' + opts.resumePrompt;
    const assistant = salesAgent.buildAssistant({ mode: 'client', lang, name: user.name || '', company: user.company || '', leadBlock: block,
      plans: pt.plans, currency: pt.currency, inbound: false, elevenKey: env.ELEVENLABS_API_KEY, toolServerUrl: url.origin + '/api/vapi/sales-inbound', toolSecret: secret });
    if (opts.firstMessage || ['ru', 'pl', 'en'].includes(lang)) {
      assistant.firstMessage = opts.firstMessage || (lang === 'pl' ? `Dzień dobry${user.name ? ', ' + user.name : ''}! Tu Zofia z HR-PRO.AI. Dzwonię w sprawie naszego portalu — ma Pan chwilę?`
        : lang === 'en' ? `Hello${user.name ? ', ' + user.name : ''}! This is Sofia from HR-PRO.AI. I'm calling about our portal — do you have a minute?`
        : `Здравствуйте${user.name ? ', ' + user.name : ''}! Это София из HR-PRO.AI. Звоню по поводу нашего портала — есть минутка?`);
    }
    if (secret) assistant.server = { url: url.origin + '/api/vapi/sales-inbound', secret };
    let callId = '';
    try {
      const r = await fetch('https://api.vapi.ai/call', { method: 'POST', headers: { Authorization: 'Bearer ' + env.VAPI_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumberId: salesPhoneId, customer: { number: salesAgent.toE164(phone) }, assistant, metadata: { kind: 'client', userId: user.id } }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.id) { callId = d.id; guard.count += 1; pt.salesCallGuard = guard; try { await S.upsert('settings', { id: 'portal', data: pt }); } catch (_) {} }
    } catch (e) { return { ok: false, reason: (e && e.message) || 'vapi error' }; }
    if (!callId) return { ok: false, reason: 'vapi failed' };
    user.salesCalls = Array.isArray(user.salesCalls) ? user.salesCalls : [];
    user.salesCalls.push({ callId, kind: opts.kind || 'callback', dir: 'out', goal: opts.goal || 'upsell', createdAt: new Date().toISOString(), status: 'calling', lang });
    if (user.salesCalls.length > 50) user.salesCalls = user.salesCalls.slice(-50);
    const sch = user.callSchedule = user.callSchedule || { status: 'calling', attempts: 0, callbacks: 0 };
    sch.status = 'calling'; sch.callId = callId; sch.startedAt = new Date().toISOString(); sch.attempts = (sch.attempts || 0) + 1;
    user.callActive = true;
    return { ok: true, callId };
  };
  // Авто-конверсия лид → клиент: при регистрации пользователя ищем лид с тем же email (Соня записала в звонке).
  const convertLeadsForUser = async (u) => {
    try {
      const rows = await S.select('leads', 'select=data');
      const em = String(u.email || '').toLowerCase();
      const uph = (u.settings && u.settings.phone) ? salesAgent.phoneKey(u.settings.phone) : '';
      let changed = false, userChanged = false;
      for (const r of (rows || [])) {
        const l = r.data;
        if (!l || l.userId) continue;
        if ((l.email && l.email.toLowerCase() === em) || (uph && salesAgent.phoneKey(l.phone) === uph)) {
          // переносим историю звонков лида в аккаунт (дедуп по callId) — вкладка «Звонки ИИ» покажет всё
          u.salesCalls = Array.isArray(u.salesCalls) ? u.salesCalls : [];
          const seen = new Set(u.salesCalls.map(e => e.callId).filter(Boolean));
          (l.aiCallLog || []).forEach(e => { if (!e.callId || !seen.has(e.callId)) u.salesCalls.push(e); });
          if (!u.settings) u.settings = {};
          if (!u.settings.phone && l.phone) u.settings.phone = l.phone;
          if (!u.salesLang && l.lang) u.salesLang = l.lang; // продолжаем с клиентом на языке разговоров лида
          l.userId = u.id; l.status = 'converted'; l.convertedAt = new Date().toISOString();
          await saveLead(l); changed = true; userChanged = true;
        }
      }
      if (userChanged) { try { await saveUser(u); } catch (_) {} }
      return changed;
    } catch (_) { return false; }
  };
  // Клиент портала по номеру: телефон из настроек профиля или сконвертированный лид.
  const clientByPhone = async (phone) => {
    const key = salesAgent.phoneKey(phone);
    if (!key || key.length < 7) return null;
    const lead = await leadByPhone(phone);
    if (lead && lead.userId) { const u = await S.one('users', lead.userId); if (u) return u; }
    const rows = await S.select('users', 'select=data');
    return (rows || []).map(r => r.data).find(u => u && u.settings && u.settings.phone && salesAgent.phoneKey(u.settings.phone) === key) || null;
  };

  // Заявка «Перезвоните мне» с лендинга (публичный). Сразу запускаем исходящий ИИ-звонок Софии.
  if (p === '/api/leads/callback' && m === 'POST') {
    const name = String((body && body.name) || '').trim().slice(0, 80);
    const phone = String((body && body.phone) || '').trim().slice(0, 30);
    const lang = ['ru', 'pl', 'en'].includes(body && body.lang) ? body.lang : 'ru';
    if (body && body.website) return j({ ok: true }); // honeypot: боты заполняют скрытое поле
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) return j({ error: 'Укажите корректный номер телефона', code: 'bad_phone' }, 400);
    // Антифрод: IP-лимит (защита от «звонков на чужие номера» с ротацией номера).
    if (!ipAllow('leadcb:' + clientIp(req), 5, 3600000)) return j({ error: 'Слишком много заявок. Попробуйте позже.', code: 'rate_limit' }, 429);
    const pt = await settings();
    const salesPhoneId = env.VAPI_SALES_PHONE_ID || pt.vapiSalesPhoneId || '';
    let lead = await leadByPhone(phone);
    const now = new Date().toISOString();
    if (!lead) lead = { id: uid(12), name, phone, lang, source: 'callback', status: 'new', createdAt: now, aiCallLog: [], requests: [] };
    else { if (name) lead.name = name; if (!lead.lang) lead.lang = lang; } // НЕ сбрасываем do_not_call автоматически (жертва просила не звонить)
    // Существующий лид с историей разговоров → продолжаем на языке ПРОШЛЫХ разговоров; новый/без истории → на языке лендинга.
    const hadTalk = Array.isArray(lead.aiCallLog) && lead.aiCallLog.some(e => e.summary || e.transcript);
    const callLang = hadTalk ? (lead.lang || lang) : lang;
    if (!hadTalk) lead.lang = lang;
    // Антиспам: не чаще 3 заявок в час с одного номера.
    lead.requests = (lead.requests || []).filter(t => Date.now() - new Date(t).getTime() < 3600000);
    if (lead.requests.length >= 3) return j({ error: 'Слишком много заявок. Мы уже набираем ваш номер — подождите звонка.', code: 'rate_limit' }, 429);
    lead.requests.push(now);
    // Уважаем отказ: если ранее просил не звонить — заявку принимаем, но авто-звонок не ставим (перезвонит менеджер).
    const optedOut = lead.status === 'do_not_call';
    // Глобальный потолок исходящих продаж-звонков в час (антифрод/защита от истощения баланса телефонии).
    const hourKey = Math.floor(Date.now() / 3600000);
    const guard = (pt.salesCallGuard && pt.salesCallGuard.hour === hourKey) ? pt.salesCallGuard : { hour: hourKey, count: 0 };
    const CALL_CAP = Number(env.SALES_CALL_HOURLY_CAP || pt.salesCallHourlyCap || 40);
    let callId = '';
    if (env.VAPI_API_KEY && salesPhoneId && !optedOut && guard.count < CALL_CAP) {
      try {
        let secret = env.VAPI_INBOUND_SECRET || pt.vapiInboundSecret || '';
        const assistant = salesAgent.buildAssistant({ mode: 'lead', lang: callLang, name: lead.name || '', leadBlock: salesAgent.leadContext(lead), plans: pt.plans, currency: pt.currency, inbound: false, elevenKey: env.ELEVENLABS_API_KEY,
          toolServerUrl: url.origin + '/api/vapi/sales-inbound', toolSecret: secret });
        if (secret) assistant.server = { url: url.origin + '/api/vapi/sales-inbound', secret };
        const r = await fetch('https://api.vapi.ai/call', { method: 'POST', headers: { Authorization: 'Bearer ' + env.VAPI_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ phoneNumberId: salesPhoneId, customer: { number: salesAgent.toE164(phone) }, assistant }) });
        const d = await r.json().catch(() => ({}));
        if (r.ok && d.id) { callId = d.id; guard.count += 1; pt.salesCallGuard = guard; try { await S.upsert('settings', { id: 'portal', data: pt }); } catch (_) {} }
        else { lead.lastCallError = (d && d.message ? String(Array.isArray(d.message) ? d.message.join('; ') : d.message) : 'HTTP ' + r.status).slice(0, 300); }
      } catch (e) { console.log('sales call err', e && e.message); }
    }
    lead.aiCallLog = Array.isArray(lead.aiCallLog) ? lead.aiCallLog : [];
    lead.aiCallLog.push({ callId, kind: 'callback', dir: 'out', createdAt: now, status: callId ? 'calling' : 'failed', lang: callLang });
    if (lead.aiCallLog.length > 50) lead.aiCallLog = lead.aiCallLog.slice(-50);
    // Расписание планировщика: дозвон состоялся — ждём отчёт (перезвон/ретрай решится в sales-inbound).
    if (callId) { lead.callSchedule = { status: 'calling', attempts: 1, callbacks: 0, callId, startedAt: now }; lead.callActive = true; }
    await saveLead(lead);
    return j({ ok: true, calling: !!callId });
  }

  // Vapi webhook отдела продаж: assistant-request (входящие на номер продаж) + end-of-call-report (все звонки Софии).
  if (p === '/api/vapi/sales-inbound' && m === 'POST') {
    let secret = env.VAPI_INBOUND_SECRET || '';
    if (!secret) { try { secret = (await settings()).vapiInboundSecret || ''; } catch (_) {} }
    const provided = req.headers.get('x-vapi-secret') || url.searchParams.get('key') || '';
    if (!secret || !safeEqual(provided, secret)) return j({ error: 'forbidden' }, 403);
    const msg = body.message || {};
    const call = msg.call || body.call || {};
    // Номер собеседника берём ТОЛЬКО из тела реального звонка Vapi (не из query — иначе поддельный вебхук слал бы SMS на любой номер).
    const caller = (call.customer && call.customer.number) || (msg.customer && msg.customer.number) || '';
    // Вызов функции из звонка: send_registration_email — реально шлём письмо со ссылкой на регистрацию.
    if (msg.type === 'tool-calls') {
      const results = [];
      const list = msg.toolCallList || msg.toolCalls || [];
      for (const tc of list) {
        const fn = (tc.function && tc.function.name) || tc.name || '';
        let args = (tc.function && tc.function.arguments) || tc.arguments || {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { args = {}; } }
        const tcId = tc.id || tc.toolCallId || '';
        if (fn === 'send_registration_sms') {
          // SMS на номер собеседника (caller/лид) — диктовать ничего не нужно
          let sent = false;
          try {
            const lead0 = caller ? await leadByPhone(caller) : null;
            const to = salesAgent.toE164(caller || (lead0 && lead0.phone) || '');
            const lg = ['ru', 'pl', 'en'].includes(lead0 && lead0.lang) ? lead0.lang : 'ru';
            if (env.SMSAPI_TOKEN && to.replace(/\D/g, '').length >= 9) {
              const pr = new URLSearchParams({ to: to.replace(/[^\d+]/g, ''), message: salesAgent.REG_SMS[lg], format: 'json', encoding: 'utf-8', from: env.SMSAPI_FROM || 'HR-PRO.AI' });
              const rr = await fetch(((env.SMSAPI_ENDPOINT || 'https://api.smsapi.pl').replace(/\/+$/, '')) + '/sms.do', { method: 'POST', headers: { Authorization: 'Bearer ' + env.SMSAPI_TOKEN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: pr.toString() });
              const rd = await rr.json().catch(() => ({}));
              sent = rr.ok && !rd.error;
            }
          } catch (_) {}
          results.push({ toolCallId: tcId, result: sent ? 'SMS со ссылкой на регистрацию отправлено на номер собеседника.' : 'ОШИБКА отправки SMS. Извинись и предложи отправить письмо на email.' });
          continue;
        }
        if (fn !== 'send_registration_email') { results.push({ toolCallId: tcId, result: 'Неизвестная функция' }); continue; }
        const em = String(args.email || '').trim().toLowerCase();
        if (!salesAgent.isValidEmail(em)) { results.push({ toolCallId: tcId, result: 'ОШИБКА: адрес «' + em + '» некорректен (нет @ или домена). Переспроси email по буквам и вызови функцию снова.' }); continue; }
        let sent = false;
        try {
          if (env.RESEND_API_KEY) {
            let lead = caller ? await leadByPhone(caller) : null;
            const lg = ['ru', 'pl', 'en'].includes(lead && lead.lang) ? lead.lang : 'ru';
            const T = salesAgent.REG_EMAIL[lg];
            const html = wrapEmailEdge({ lang: lg, baseUrl: (env.BASE_URL || url.origin), subject: T.subject, eyebrow: 'HR-PRO.AI', headline: T.headline, bodyHtml: T.body, ctaUrl: salesAgent.REG_URL, ctaLabel: T.cta });
            const rr = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
              body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [em], subject: T.subject, html }) });
            sent = rr.ok;
            if (lead) { lead.email = em; if (args.name && !lead.name) lead.name = String(args.name).slice(0, 80); await saveLead(lead); }
          }
        } catch (_) {}
        results.push({ toolCallId: tcId, result: sent ? ('Письмо со ссылкой на регистрацию отправлено на ' + em + '. Скажи собеседнику проверить почту (возможно, папку Спам).') : 'ОШИБКА отправки письма. Извинись и скажи, что вышлем ссылку чуть позже вручную.' });
      }
      return j({ results });
    }
    // Отчёт по завершении: транскрипт, запись, итог → в журнал лида ИЛИ клиента (по metadata звонка).
    if (msg.type === 'end-of-call-report' || (msg.type === 'status-update' && msg.status === 'ended')) {
      try {
        const callMeta = (call && call.metadata) || {};
        // Клиент: либо ручной звонок с metadata.userId, либо входящий с номера зарегистрированного клиента.
        const cu = callMeta.userId ? await S.one('users', callMeta.userId) : (caller ? await clientByPhone(caller) : null);
        if (cu) {
          {
            // Журнал звонка КЛИЕНТА → на аккаунте, НЕ в лиды.
            const art = msg.artifact || {}; const rec = art.recording || {}; const a = msg.analysis || {};
            const callId = call.id || msg.callId || '';
            cu.salesCalls = Array.isArray(cu.salesCalls) ? cu.salesCalls : [];
            let entry = callId ? cu.salesCalls.find(e => e.callId === callId) : null;
            if (!entry) { entry = { callId, kind: callMeta.kind || (callMeta.userId ? 'manual' : 'inbound'), dir: callMeta.userId ? 'out' : 'in', createdAt: new Date().toISOString() }; cu.salesCalls.push(entry); }
            entry.status = 'done'; entry.endedAt = new Date().toISOString();
            entry.transcript = msg.transcript || art.transcript || entry.transcript || '';
            entry.recordingUrl = art.presignedStereoUrl || art.presignedMonoUrl || msg.recordingUrl || art.recordingUrl || (rec.mono && rec.mono.combinedUrl) || rec.stereoUrl || art.stereoRecordingUrl || entry.recordingUrl || null;
            entry.durationSec = (call.startedAt && (msg.endedAt || call.endedAt)) ? Math.max(0, Math.round((new Date(msg.endedAt || call.endedAt) - new Date(call.startedAt)) / 1000)) : entry.durationSec || null;
            // Гард от галлюцинаций Vapi: при пустом/мгновенном звонке анализатор выдумывает сводку — не сохраняем её.
            const realTalk = salesAgent.hadRealConversation({ transcript: entry.transcript, durationSec: entry.durationSec });
            entry.summary = realTalk ? (a.summary || msg.summary || entry.summary || '') : 'Разговор не состоялся: звонок слишком короткий (собеседник сразу завершил или автоответчик).';
            entry.answers = realTalk ? (a.structuredData || entry.answers || null) : null;
            if (cu.salesCalls.length > 50) cu.salesCalls = cu.salesCalls.slice(-50);
            const endedReason = msg.endedReason || (msg.call && msg.call.endedReason) || call.endedReason || '';
            entry.endedReason = endedReason;
            // Клиент прямо просил не звонить — фиксируем и больше не перезваниваем.
            if (entry.answers && entry.answers.do_not_call === true) cu.salesDoNotCall = true;
            // Фактический язык разговора → запоминаем, чтобы следующий звонок продолжить на нём же.
            { const sl = salesAgent.normSpokenLang(entry.answers && entry.answers.spoken_language); if (sl) cu.salesLang = sl; }
            // Технический обрыв разговора → немедленный перезвон (1 раз на звонок; оборвавшийся редиал повторно не редиалим — иначе бесконечная цепочка redial→redial).
            if (!entry._redialed && entry.kind !== 'redial' && !cu.salesDoNotCall && !cu.blocked
              && salesAgent.wasInterrupted({ endedReason, transcript: entry.transcript, durationSec: entry.durationSec, sd: entry.answers })) {
              entry._redialed = true;
              try {
                const lgc = cu.salesLang || (['ru', 'pl', 'en'].includes(cu.settings && cu.settings.uiLang) ? cu.settings.uiLang : 'ru');
                const apology = lgc === 'pl' ? 'WAŻNE: poprzednia rozmowa właśnie się urwała technicznie. Dzwonisz ponownie — przeproś za zerwane połączenie i kontynuuj od miejsca, gdzie skończyliście.'
                  : lgc === 'en' ? 'IMPORTANT: the previous call just dropped technically. You are calling back — apologize for the drop and continue from where you left off.'
                  : 'ВАЖНО: предыдущий разговор ТОЛЬКО ЧТО прервался по технической причине. Ты перезваниваешь: извинись за обрыв связи и продолжи с того места, где остановились (см. итог выше).';
                const fm = lgc === 'pl' ? `Dzień dobry${cu.name ? ', ' + cu.name : ''}! Przepraszam, połączenie się urwało. Możemy kontynuować?`
                  : lgc === 'en' ? `Hello${cu.name ? ', ' + cu.name : ''}! Sorry, the call dropped. May we continue?`
                  : `Здравствуйте${cu.name ? ', ' + cu.name : ''}! Извините, связь оборвалась. Можем продолжить?`;
                await placeSalesClientCall(cu, { kind: 'redial', resumePrompt: apology, firstMessage: fm });
              } catch (_) {}
            }
            // Планировщик перезвонов/недозвонов (как у Евы): перезвон по просьбе / ретрай при недозвоне.
            try {
              const lastCall = cu.salesCalls[cu.salesCalls.length - 1] || {};
              const redialed = !!(lastCall.kind === 'redial' && lastCall.status === 'calling');
              await salesSched.scheduleAfterReport(env, cu, {
                now: new Date(), cfg: salesSched.salesCfg(await settings()),
                transcript: entry.transcript, endedReason, lang: cu.salesLang || (cu.settings && cu.settings.uiLang) || 'ru', redialed,
                terminal: !!cu.salesDoNotCall || !!cu.blocked,
              });
            } catch (_) {}
            await saveUser(cu);
          }
        } else if (caller) {
          let lead = await leadByPhone(caller);
          if (!lead) { lead = { id: uid(12), name: '', phone: caller, lang: 'ru', source: 'inbound', status: 'new', createdAt: new Date().toISOString(), aiCallLog: [] }; }
          const art = msg.artifact || {};
          const rec = art.recording || {};
          const a = msg.analysis || {};
          const callId = call.id || msg.callId || '';
          lead.aiCallLog = Array.isArray(lead.aiCallLog) ? lead.aiCallLog : [];
          let entry = callId ? lead.aiCallLog.find(e => e.callId === callId) : null;
          if (!entry) { entry = { callId, kind: 'inbound', dir: 'in', createdAt: new Date().toISOString() }; lead.aiCallLog.push(entry); }
          entry.status = 'done';
          entry.endedAt = new Date().toISOString();
          entry.transcript = msg.transcript || art.transcript || entry.transcript || '';
          entry.recordingUrl = art.presignedStereoUrl || art.presignedMonoUrl || msg.recordingUrl || art.recordingUrl || (rec.mono && rec.mono.combinedUrl) || rec.stereoUrl || art.stereoRecordingUrl || entry.recordingUrl || null;
          entry.durationSec = (call.startedAt && (msg.endedAt || call.endedAt)) ? Math.max(0, Math.round((new Date(msg.endedAt || call.endedAt) - new Date(call.startedAt)) / 1000)) : entry.durationSec || null;
          // Гард от галлюцинаций Vapi: при пустом/мгновенном звонке анализатор выдумывает сводку — не сохраняем её и не применяем данные.
          const realTalk = salesAgent.hadRealConversation({ transcript: entry.transcript, durationSec: entry.durationSec });
          entry.summary = realTalk ? (a.summary || msg.summary || entry.summary || '') : 'Разговор не состоялся: звонок слишком короткий (собеседник сразу завершил или автоответчик).';
          entry.answers = realTalk ? (a.structuredData || entry.answers || null) : null;
          salesAgent.applyCallResult(lead, { summary: entry.summary, sd: entry.answers, transcript: entry.transcript });
          // Email прозвучал → попробуем сразу привязать к клиенту (если уже зарегистрирован).
          if (lead.email && !lead.userId) {
            try { const ur = await S.select('users', `email=eq.${encodeURIComponent(lead.email)}&select=data`); if (ur[0] && ur[0].data) { lead.userId = ur[0].data.id; lead.status = 'converted'; lead.convertedAt = new Date().toISOString(); } } catch (_) {}
          }
          const endedReason = msg.endedReason || (msg.call && msg.call.endedReason) || call.endedReason || '';
          entry.endedReason = endedReason;
          // Просил живого менеджера → уведомляем админов портала (email + Telegram)
          if (salesAgent.wantsManager(entry.answers, entry.transcript) && !entry._mgrNotified) {
            entry._mgrNotified = true;
            try {
              const admins = (await S.select('users', 'select=data')).map(r => r.data).filter(u => u && u.role === 'admin' && !u.blocked);
              const reason = (entry.answers && entry.answers.manager_reason) || '';
              const bodyHtml = `<b>Лид:</b> ${(lead.name || '—')}<br><b>Телефон:</b> ${lead.phone}<br>${lead.email ? '<b>Email:</b> ' + lead.email + '<br>' : ''}${lead.company ? '<b>Компания:</b> ' + lead.company + '<br>' : ''}${reason ? '<b>Вопрос:</b> ' + String(reason).replace(/</g, '&lt;') + '<br>' : ''}${entry.summary ? '<br><b>Итог разговора:</b><br>' + String(entry.summary).slice(0, 800).replace(/</g, '&lt;').replace(/\n/g, '<br>') : ''}`;
              const nn = await nenv();
              for (const adm of admins) {
                if (env.RESEND_API_KEY && adm.email) {
                  const html = wrapEmailEdge({ lang: 'ru', baseUrl: (env.BASE_URL || url.origin), subject: 'Лид просит менеджера — отдел продаж', eyebrow: 'Отдел продаж', headline: 'Лид просит живого менеджера', bodyHtml });
                  try { await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [adm.email], subject: 'Лид просит менеджера: ' + (lead.name || lead.phone), html }) }); } catch (_) {}
                }
                if (nn.TELEGRAM_BOT_TOKEN && adm.settings && adm.settings.telegram && adm.settings.telegram.chatId) {
                  try { await fetch('https://api.telegram.org/bot' + nn.TELEGRAM_BOT_TOKEN + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: adm.settings.telegram.chatId, text: '📞 <b>Лид просит менеджера</b>\n' + (lead.name || '') + '\n📞 ' + lead.phone + (reason ? '\nВопрос: ' + reason : ''), parse_mode: 'HTML' }) }); } catch (_) {}
                }
              }
            } catch (_) {}
          }
          // Технический обрыв разговора → автоматически перезваниваем (1 раз на звонок; и для входящих тоже).
          // Оборвавшийся редиал НЕ редиалим повторно (иначе цепочка redial→redial без конца);
          // размещение — через placeSalesLeadCall: там часовой потолок звонков и лимит журнала.
          if (!entry._redialed && entry.kind !== 'redial' && !['refused', 'do_not_call', 'registered', 'converted'].includes(lead.status)
            && salesAgent.wasInterrupted({ endedReason, transcript: entry.transcript, durationSec: entry.durationSec, sd: entry.answers })) {
            entry._redialed = true;
            try {
              await placeSalesLeadCall(lead, { kind: 'redial',
                resumePrompt: 'ВАЖНО: ваш предыдущий разговор ТОЛЬКО ЧТО ПРЕРВАЛСЯ по технической причине (связь оборвалась). Ты перезваниваешь. Начни с короткого извинения за обрыв связи и ПРОДОЛЖИ разговор с того места, где остановились (см. итог выше) — не начинай сначала.' });
            } catch (_) {}
          }
          // Планировщик перезвонов/недозвонов (как у Евы): назначить перезвон по просьбе или ретрай при недозвоне.
          try {
            const lastLog = lead.aiCallLog[lead.aiCallLog.length - 1] || {};
            const redialed = !!(lastLog.kind === 'redial' && lastLog.status === 'calling');
            await salesSched.scheduleAfterReport(env, lead, {
              now: new Date(), cfg: salesSched.salesCfg(await settings()),
              transcript: entry.transcript, endedReason, lang: lead.lang, redialed,
              terminal: ['do_not_call', 'refused', 'registered', 'converted'].includes(lead.status),
            });
          } catch (_) {}
          await saveLead(lead);
        }
      } catch (e) { console.log('sales report err', e && e.message); }
      return j({ ok: true });
    }
    // Входящий на номер продаж: клиент → поддержка по имени; лид/незнакомый → продажа по скрипту.
    if (!caller) return j({ error: 'no caller number' }, 400);
    try {
      const pt = await settings();
      const u = await clientByPhone(caller);
      if (u) {
        const lang = u.salesLang || (['ru', 'pl', 'en'].includes(u.settings && u.settings.uiLang) ? u.settings.uiLang : 'ru');
        const bits = [];
        if (u.company) bits.push(`Компания: ${u.company}.`);
        bits.push(`Баланс тестов: ${Math.max(0, (u.balanceTotal || 0) - (u.balancePending || 0))} доступно, бонусных: ${(bonusView(u) || { left: 0 }).left}.`);
        bits.push(`Зарегистрирован: ${String(u.createdAt || '').slice(0, 10)}.`);
        const assistant = salesAgent.buildAssistant({ mode: 'client', lang, name: u.name || '', company: u.company || '', leadBlock: bits.join('\n'), plans: pt.plans, currency: pt.currency, inbound: true, elevenKey: env.ELEVENLABS_API_KEY });
        return j({ assistant });
      }
      let lead = await leadByPhone(caller);
      const unknown = !lead;
      if (!lead) {
        // Незнакомый входящий: стартовый язык по стране номера (ПЛ→pl, СНГ→ru, иначе→en); София спросит и подстроится.
        lead = { id: uid(12), name: '', phone: caller, lang: salesAgent.langByPhone(caller), source: 'inbound', status: 'new', createdAt: new Date().toISOString(), aiCallLog: [] };
        await saveLead(lead);
      }
      // Незнакомого без имени — приветствуем на языке по номеру и спрашиваем язык; известного лида — на языке прошлых разговоров.
      const askLanguage = unknown && !lead.name;
      const assistant = salesAgent.buildAssistant({ mode: 'lead', lang: lead.lang || 'ru', baseLang: salesAgent.langByPhone(caller), askLanguage, name: lead.name || '', leadBlock: salesAgent.leadContext(lead), plans: pt.plans, currency: pt.currency, inbound: true, elevenKey: env.ELEVENLABS_API_KEY,
        toolServerUrl: url.origin + '/api/vapi/sales-inbound', toolSecret: secret });
      return j({ assistant });
    } catch (e) { return j({ error: String(e && (e.message || e)) }, 500); }
  }

  // Публичная ИИ-проверка чек-листа гайда (без авторизации) — IP-лимит от cost-abuse.
  if (p === '/api/guide-check' && m === 'POST') {
    if (!ipAllow('guidecheck:' + clientIp(req), 20, 3600000)) return j({ error: 'rate_limit' }, 429);
    try { return j(await guideCheck(env, body)); }
    catch (e) { return j({ error: 'server' }, 500); }
  }

  // Проверка формулировки «Ожидаемого продукта» в заявке на подбор (публичная форма /new-req и портал).
  // В отличие от гайда — с подсказкой готового варианта.
  if (p === '/api/req-product-check' && m === 'POST') {
    if (!ipAllow('reqprod:' + clientIp(req), 30, 3600000)) return j({ error: 'rate_limit' }, 429);
    try { return j(await productCheck(env, body)); }
    catch (e) { return j({ error: 'server' }, 500); }
  }

  // Лид-магнит с лендинга: письмо со ссылкой на гайд (без авторизации) — IP-лимит от email-бомбинга.
  if (p === '/api/lead' && m === 'POST') {
    if (!ipAllow('lead:' + clientIp(req), 5, 3600000)) return j({ error: 'rate_limit' }, 429);
    const email = String(body.email || '').trim().toLowerCase();
    const lang = ['ru', 'pl', 'en'].includes(body.lang) ? body.lang : 'ru';
    if (!/.+@.+\..+/.test(email)) return j({ error: 'bad_email' }, 400);
    const base = (env.BASE_URL || 'https://hr-pro.ai').replace(/\/+$/, '');
    const guideUrl = base + '/storage/guide/hiring-by-data';
    try { await S.upsert('leads', { id: uid(12), data: { email, lang, source: 'landing_popup', createdAt: new Date().toISOString() } }); } catch (e) {}
    const LEAD = {
      ru: { subj: 'Ваш гайд по найму — HR PRO AI', eyebrow: 'Бесплатный гайд', head: 'Как нанимать по данным, а не по интуиции',
        body: 'Спасибо за интерес! Ваш практический гайд готов: 4 теста, чтение спектр-профиля и 12 ошибок найма, которые стоят компаниям зарплат. Откройте по кнопке ниже.', cta: 'Открыть гайд' },
      pl: { subj: 'Twój przewodnik rekrutacyjny — HR PRO AI', eyebrow: 'Bezpłatny przewodnik', head: 'Jak zatrudniać na danych, a nie na przeczuciu',
        body: 'Dziękujemy za zainteresowanie! Twój praktyczny przewodnik jest gotowy: 4 testy, czytanie profilu-spektrum i 12 błędów rekrutacji. Otwórz go poniżej.', cta: 'Otwórz przewodnik' },
      en: { subj: 'Your hiring guide — HR PRO AI', eyebrow: 'Free guide', head: 'How to hire on data, not gut feeling',
        body: 'Thanks for your interest! Your practical guide is ready: the 4 tests, reading a spectrum profile, and 12 hiring mistakes that cost companies salaries. Open it below.', cta: 'Open the guide' },
    }[lang];
    // демо-режим: welcome-письмо со «шагами» (как онбординг-макет) — для проверки дизайна
    const WELCOME = {
      ru: { subj: 'Ваш кабинет HR PRO AI готов', eyebrow: 'Добро пожаловать', head: 'Ваш кабинет HR PRO AI готов',
        body: 'Здравствуйте, Денис!<br><br>Аккаунт создан — теперь вы можете отправлять кандидатам оценки и получать спектр-профили с рекомендацией ИИ. Вот три шага, чтобы начать за пару минут.',
        cta: 'Открыть кабинет', note: 'Вам доступно 5 бонусных тестов',
        steps: [{ title: 'Попробуйте бонусные тесты', sub: 'По одному каждого вида и ещё один на выбор.' },
          { title: 'Отправьте первую оценку', sub: 'Введите email кандидата, выберите тесты и нажмите «Отправить».' },
          { title: 'Читайте спектр-профиль', sub: 'Как только кандидат пройдёт, ИИ соберёт отчёт с рекомендацией.' }] },
    }[lang] || null;
    const resendKey = env.RESEND_API_KEY;
    if (resendKey) {
      try {
        const tok = await unsubToken(env.SECRET, email);
        const unsubUrl = `${base}/unsubscribe?e=${btoa(email)}&t=${tok}&lang=${lang}`;
        const W = body.demo === 'welcome' && WELCOME ? WELCOME : null;
        const html = W
          ? wrapEmailEdge({ lang, baseUrl: base, unsubUrl, subject: W.subj, eyebrow: W.eyebrow, headline: W.head,
              bodyHtml: W.body, steps: W.steps, ctaUrl: base + '/app', ctaLabel: W.cta, ctaNote: W.note })
          : wrapEmailEdge({ lang, baseUrl: base, unsubUrl, subject: LEAD.subj, eyebrow: LEAD.eyebrow,
              headline: LEAD.head, bodyHtml: LEAD.body, ctaUrl: guideUrl, ctaLabel: LEAD.cta });
        await fetch('https://api.resend.com/emails', { method: 'POST',
          headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [email], subject: (W ? W.subj : LEAD.subj), html }) });
      } catch (e) {}
    }
    return j({ ok: true });
  }

  // ── Google OAuth (Authorization Code, server-side) ──
  const redir = (to) => new Response(null, { status: 302, headers: { Location: url.origin + to } });
  if (p === '/api/auth/google' && m === 'GET') {
    const clientId = env.GOOGLE_CLIENT_ID;
    if (!clientId) return redir('/login?err=google_off');
    const next = url.searchParams.get('next') || '/app';
    const state = await goog.makeState(env.SECRET, next);
    const cUrl = goog.consentUrl({ clientId, redirectUri: url.origin + '/api/auth/google/callback', state });
    return new Response(null, { status: 302, headers: { Location: cUrl,
      'set-cookie': `goauth=${encodeURIComponent(state)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600` } });
  }
  if (p === '/api/auth/google/callback' && m === 'GET') {
    if (url.searchParams.get('error')) return redir('/login?err=google_cancel');
    const code = url.searchParams.get('code'), state = url.searchParams.get('state');
    const st = await goog.readState(env.SECRET, state);
    const cookies = parseCookies(req.headers.get('cookie'));
    if (!code || !st || cookies.goauth !== state) return redir('/login?err=google_state');
    const ex = await goog.exchangeCode({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
      code, redirectUri: url.origin + '/api/auth/google/callback' });
    if (ex.error || !ex.token || !ex.token.access_token) return redir('/login?err=google_token');
    const pr = await goog.fetchProfile(ex.token.access_token);
    if (pr.error || !pr.profile || !pr.profile.email) return redir('/login?err=google_profile');
    const prof = pr.profile;
    if (prof.email_verified === false) return redir('/login?err=google_unverified');
    const email = String(prof.email).trim();
    const rows = await S.select('users', `email=eq.${encodeURIComponent(email.toLowerCase())}&select=data`);
    let u = rows[0] && rows[0].data;
    let isNew = false;
    if (u) {
      if (u.blocked === true) return redir('/login?err=blocked');
      if (u.emailVerified === false) { // Google подтверждает почту — те же правила, что и для ссылки из письма
        if (await ipTaken(S, u.regIp, u.id)) return redir('/login?err=ip_limit');
        u.emailVerified = true;
      }
      u.googleId = prof.sub; if (!u.avatar && prof.picture) u.avatar = prof.picture;
      u.lastLoginAt = new Date().toISOString();
      await S.upsert('users', { id: u.id, data: u });
    } else {
      const gs = await settings();
      if (gs.registrationOpen === false) return redir('/login?err=reg_closed');
      const regIp = await ipHash(env.SECRET, clientIp(req));
      if (await ipTaken(S, regIp)) return redir('/login?err=ip_limit');
      const bonus = Math.max(0, parseInt(gs.signupBonus, 10) || 0);
      const parts = String(prof.name || '').trim().split(/\s+/);
      const gname = prof.given_name || parts[0] || email.split('@')[0];
      const gsurname = prof.family_name || parts.slice(1).join(' ') || '';
      u = { id: uid(12), email, password: '', googleId: prof.sub, avatar: prof.picture || '',
        name: gname, company: '', balanceTotal: 0, balancePending: 0, balanceLots: [], bonusTests: newBonus(bonus), regIp,
        settings: { uiLang: 'ru', surname: gsurname }, role: 'user', blocked: false, adminNote: '', provider: 'google',
        onboarded: false, emailVerified: true, createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
      await S.upsert('users', { id: u.id, data: u });
      try { await convertLeadsForUser(u); } catch (_) {}
      isNew = true;
      await notifyAdminsSignup(env, S, req, u, 'Google');
    }
    // новых пользователей ведём на онбординг, существующих — по next/на портал
    const dest = isNew ? '/onboarding?reg=google' : (st.next && st.next.startsWith('/') ? st.next : '/app');
    const headers = new Headers({ Location: url.origin + dest });
    headers.append('set-cookie', `uid=${encodeURIComponent(await signCookie(env, u.id))}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
    headers.append('set-cookie', 'goauth=; Path=/; Max-Age=0');
    return new Response(null, { status: 302, headers });
  }

  if (p === '/sitemap.xml') { // авто-sitemap: статические страницы + опубликованные посты блога
    const base = (env.BASE_URL || 'https://hr-pro.ai').replace(/\/+$/, '');
    const gs = await settings();
    const staticU = ['/', '/blog', '/privacy', '/terms', '/support']; // /login закрыт в robots.txt — в sitemap ему не место
    const posts = (gs.blogPosts || []).filter(x => x && x.published && x.slug);
    const rows = [
      ...staticU.map(u => `  <url><loc>${base}${u}</loc></url>`),
      ...posts.map(pp => `  <url><loc>${base}/blog/${pp.slug}</loc>${pp.date ? `<lastmod>${String(pp.date).slice(0, 10)}</lastmod>` : ''}</url>`),
    ];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}\n</urlset>`;
    return new Response(xml, { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
  }

  if (p === '/api/meta') {
    const gs = await settings();
    return j({ langs: [{ code: 'ru', name: 'Русский' }, { code: 'uk', name: 'Украи́нский' }, { code: 'pl', name: 'Польский' }, { code: 'en', name: 'Английский' }],
      registrationOpen: gs.registrationOpen !== false, portalName: gs.portalName || 'HR PRO AI' });
  }

  if (p === '/api/plans') {
    const gs = await settings();
    const plans = (gs.plans || []).filter(x => x.active !== false).sort((a, b) => (a.order || 0) - (b.order || 0));
    return j({ plans, currency: gs.currency || 'eur', stripe: !!(gs.stripe && gs.stripe.secretKey) });
  }

  // ── Публичный блог (SEO): опубликованные посты из gs.blogPosts ──
  if (p === '/api/blog' && m === 'GET') {
    const gs = await settings();
    const langQ = url.searchParams.get('lang');
    let posts = (gs.blogPosts || []).filter(x => x && x.published);
    if (langQ && ['ru', 'pl', 'en'].includes(langQ)) posts = posts.filter(x => (x.lang || 'ru') === langQ);
    posts = posts.slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''))
      .map(x => ({ slug: x.slug, title: x.title, excerpt: x.excerpt || '', cover: x.cover || '', lang: x.lang || 'ru', tags: x.tags || [], date: x.date }));
    return j({ posts });
  }
  let mBlogPost = p.match(/^\/api\/blog\/([\w-]+)$/);
  if (mBlogPost && m === 'GET') {
    const gs = await settings();
    const post = (gs.blogPosts || []).find(x => x && x.published && x.slug === mBlogPost[1]);
    if (!post) return j({ error: 'not_found' }, 404);
    return j({ post: { slug: post.slug, title: post.title, excerpt: post.excerpt || '', contentHtml: post.contentHtml || '',
      cover: post.cover || '', lang: post.lang || 'ru', tags: post.tags || [], date: post.date } });
  }

  if (p === '/api/login' && m === 'POST') {
    const rows = await S.select('users', `email=eq.${encodeURIComponent(String(body.email || '').toLowerCase())}&select=data`);
    const u = rows[0] && rows[0].data;
    if (!u || !(await verifyPassword(body.password || '', u.password))) return j({ error: 'Неверный email или пароль' }, 401);
    if (u.blocked === true) return j({ error: 'Аккаунт заблокирован. Свяжитесь с поддержкой.' }, 403);
    // email не подтверждён — не пускаем, повторно шлём письмо (existing без флага считаем подтверждёнными)
    if (u.emailVerified === false) {
      await sendVerifyEmailEdge(env, url, u, (u.settings && u.settings.uiLang) || 'ru');
      return j({ error: 'Подтвердите email — мы отправили ссылку на вашу почту.', needVerify: true, email: u.email }, 403);
    }
    u.lastLoginAt = new Date().toISOString();
    await S.upsert('users', { id: u.id, data: u });
    const cookie = `uid=${encodeURIComponent(await signCookie(env, u.id))}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`;
    return j({ user: publicUser(u) }, 200, { 'set-cookie': cookie });
  }

  if (p === '/api/logout' && m === 'POST') {
    const hh = new Headers({ 'content-type': 'application/json' });
    hh.append('set-cookie', 'uid=; Path=/; Max-Age=0');
    hh.append('set-cookie', 'impersonate_uid=; Path=/; Max-Age=0');
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: hh });
  }

  if (p === '/api/me') {
    const u = await currentUser(env, req);
    if (!u) return j({ error: 'Не авторизован' }, 401);
    if (expireBalance(u) > 0) await S.upsert('users', { id: u.id, data: u });
    // Имперсонация: сообщаем фронту, кто «настоящий» админ (для баннера выхода)
    let impBy;
    try {
      const cc = parseCookies(req.headers.get('cookie'));
      if (cc.impersonate_uid) {
        const realId = await readSigned(env, cc.uid);
        if (realId && realId !== u.id) { const admin = await S.one('users', realId); if (admin && admin.role === 'admin') impBy = admin.email; }
      }
    } catch (_) {}
    return j({ user: publicUser(u), impersonatedBy: impBy });
  }

  if (p === '/api/onboarding' && m === 'POST') {
    const u = await currentUser(env, req);
    if (!u) return j({ error: 'Не авторизован' }, 401);
    const f = (body && body.form) || {};
    const cut = (v, n) => String(v == null ? '' : v).slice(0, n);
    if (!u.settings) u.settings = {};
    u.settings.onboarding = {
      company: cut(f.company, 200), industry: cut(f.industry, 80), size: cut(f.size, 20),
      myrole: cut(f.myrole, 120), goal: cut(f.goal, 20), timePer: cut(f.timePer, 12),
      perHire: cut(f.perHire, 12), badHire: cut(f.badHire, 12), at: new Date().toISOString() };
    if (f.company && !u.company) u.company = u.settings.onboarding.company;
    u.onboarded = true;
    await S.upsert('users', { id: u.id, data: u });
    return j({ ok: true, user: publicUser(u) });
  }

  if (p === '/api/register' && m === 'POST') {
    const gs = await settings();
    if (gs.registrationOpen === false) return j({ error: 'Регистрация временно закрыта' }, 403);
    const email = String(body.email || '').trim();
    if (!email || !body.password) return j({ error: 'Укажите email и пароль' }, 400);
    const exists = await S.select('users', `email=eq.${encodeURIComponent(email.toLowerCase())}&select=id`);
    if (exists.length) return j({ error: 'Пользователь с таким email уже существует' }, 409);
    const regIp = await ipHash(env.SECRET, clientIp(req));
    if (await ipTaken(S, regIp)) return j({ error: 'С этого IP-адреса уже зарегистрирован аккаунт', code: 'ip_limit' }, 403);
    const bonus = Math.max(0, parseInt(gs.signupBonus, 10) || 0);
    const accLang = String(req.headers.get('accept-language') || '').slice(0, 2).toLowerCase();
    const uiLang = ['ru', 'pl', 'en'].includes(String(body.uiLang || '')) ? body.uiLang
      : (['ru', 'pl', 'en'].includes(accLang) ? accLang : 'ru');
    const u = { id: uid(12), email, password: await hashPassword(body.password), name: body.name || email.split('@')[0],
      company: body.company || '', balanceTotal: 0, balancePending: 0, balanceLots: [], bonusTests: newBonus(bonus), regIp,
      settings: { uiLang, timezone: body.timezone || '' }, role: 'user', blocked: false, adminNote: '', onboarded: false, createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
    u.emailVerified = false;
    await S.upsert('users', { id: u.id, data: u });
    try { await convertLeadsForUser(u); } catch (_) {}
    // Письмо подтверждения email. Сессию НЕ выдаём: вход — только после подтверждения по ссылке.
    await sendVerifyEmailEdge(env, url, u, uiLang);
    await notifyAdminsSignup(env, S, req, u, 'email и пароль');
    return j({ needVerify: true, email: u.email }, 200);
  }

  // Подтверждение email по ссылке из письма → логиним и ведём на онбординг.
  if (p === '/api/verify-email' && m === 'GET') {
    const email = (() => { try { return atob(url.searchParams.get('e') || ''); } catch (_) { return ''; } })();
    const exp = parseInt(url.searchParams.get('exp'), 10) || 0;
    const t = url.searchParams.get('t') || '';
    const back = (to) => new Response(null, { status: 302, headers: { Location: url.origin + to } });
    if (!email || !exp || exp * 1000 < Date.now() || t !== await emailVerifyToken(env.SECRET, email, exp)) return back('/login?err=verify_failed');
    const rows = await S.select('users', `email=eq.${encodeURIComponent(email.toLowerCase())}&select=data`);
    const u = rows[0] && rows[0].data;
    if (!u) return back('/login?err=verify_failed');
    if (u.blocked === true) return back('/login?err=blocked');
    // Несколько заявок с одного IP: подтвердить можно только первую
    if (u.emailVerified === false && await ipTaken(S, u.regIp, u.id)) return back('/login?err=ip_limit');
    u.emailVerified = true; u.lastLoginAt = new Date().toISOString();
    await S.upsert('users', { id: u.id, data: u });
    const headers = new Headers({ Location: url.origin + (u.onboarded ? '/app' : '/onboarding.html') });
    headers.append('set-cookie', `uid=${encodeURIComponent(await signCookie(env, u.id))}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
    return new Response(null, { status: 302, headers });
  }

  // Повторная отправка письма подтверждения
  if (p === '/api/verify-email/resend' && m === 'POST') {
    const email = String(body.email || '').trim().toLowerCase();
    const rows = await S.select('users', `email=eq.${encodeURIComponent(email)}&select=data`);
    const u = rows[0] && rows[0].data;
    if (u && u.emailVerified === false) await sendVerifyEmailEdge(env, url, u, (u.settings && u.settings.uiLang) || 'ru');
    return j({ ok: true });
  }

  // ── Восстановление пароля: запрос ссылки ──
  // Всегда отвечаем {ok:true} — не раскрываем, существует ли email. Токен живёт 1 час.
  if (p === '/api/forgot' && m === 'POST') {
    const email = String(body.email || '').trim().toLowerCase();
    const lang = ['ru', 'pl', 'en', 'uk'].includes(body.lang) ? body.lang : 'ru';
    if (!/.+@.+\..+/.test(email)) return j({ ok: true });
    try {
      const rows = await S.select('users', `email=eq.${encodeURIComponent(email)}&select=data`);
      const u = rows[0] && rows[0].data;
      const resendKey = env.RESEND_API_KEY;
      if (u && !u.blocked && resendKey) {
        const base = (env.BASE_URL || url.origin).replace(/\/+$/, '');
        const exp = Math.floor(Date.now() / 1000) + 3600; // +1 час
        const sig = await resetToken(env.SECRET, email, exp);
        const resetUrl = `${base}/reset?e=${btoa(email)}&t=${sig}&exp=${exp}&lang=${lang}`;
        const FORGOT = {
          ru: { subj: 'Сброс пароля — HR PRO AI', eyebrow: 'Безопасность', head: 'Сброс пароля',
            body: 'Мы получили запрос на сброс пароля для вашего аккаунта HR PRO AI. Нажмите кнопку ниже, чтобы задать новый пароль. Ссылка действует 1 час.', cta: 'Сбросить пароль',
            note: 'Если вы не запрашивали сброс — просто проигнорируйте это письмо, ваш пароль останется прежним.' },
          pl: { subj: 'Reset hasła — HR PRO AI', eyebrow: 'Bezpieczeństwo', head: 'Reset hasła',
            body: 'Otrzymaliśmy prośbę o zresetowanie hasła do Twojego konta HR PRO AI. Kliknij przycisk poniżej, aby ustawić nowe hasło. Link jest ważny 1 godzinę.', cta: 'Zresetuj hasło',
            note: 'Jeśli nie prosiłeś o reset — zignoruj tę wiadomość, Twoje hasło pozostanie bez zmian.' },
          en: { subj: 'Password reset — HR PRO AI', eyebrow: 'Security', head: 'Password reset',
            body: 'We received a request to reset the password for your HR PRO AI account. Click the button below to set a new password. This link is valid for 1 hour.', cta: 'Reset password',
            note: 'If you did not request this — just ignore this email, your password will stay the same.' },
          uk: { subj: 'Скидання пароля — HR PRO AI', eyebrow: 'Безпека', head: 'Скидання пароля',
            body: 'Ми отримали запит на скидання пароля для вашого акаунта HR PRO AI. Натисніть кнопку нижче, щоб задати новий пароль. Посилання дійсне 1 годину.', cta: 'Скинути пароль',
            note: 'Якщо ви не запитували скидання — просто проігноруйте цей лист, ваш пароль залишиться незмінним.' },
        }[lang] || {};
        const tok = await unsubToken(env.SECRET, email);
        const unsubUrl = `${base}/unsubscribe?e=${btoa(email)}&t=${tok}&lang=${lang}`;
        const html = wrapEmailEdge({ lang, baseUrl: base, unsubUrl, subject: FORGOT.subj, eyebrow: FORGOT.eyebrow,
          headline: FORGOT.head, bodyHtml: FORGOT.body, ctaUrl: resetUrl, ctaLabel: FORGOT.cta, ctaNote: FORGOT.note });
        await fetch('https://api.resend.com/emails', { method: 'POST',
          headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [email], subject: FORGOT.subj, html }) });
      }
    } catch (e) {}
    return j({ ok: true });
  }

  // ── Восстановление пароля: установка нового ──
  if (p === '/api/reset' && m === 'POST') {
    let email = '';
    try { email = atob(String(body.e || '')).trim().toLowerCase(); } catch (_) { return j({ error: 'invalid_token' }, 400); }
    const password = String(body.password || '');
    const ok = await verifyResetToken(env.SECRET, email, body.exp, String(body.t || ''));
    if (!ok) return j({ error: 'invalid_token' }, 400);
    if (password.length < 6) return j({ error: 'weak_password' }, 400);
    const rows = await S.select('users', `email=eq.${encodeURIComponent(email)}&select=data`);
    const u = rows[0] && rows[0].data;
    if (!u) return j({ error: 'invalid_token' }, 400);
    u.password = await hashPassword(password);
    u.passwordResetAt = new Date().toISOString();
    await S.upsert('users', { id: u.id, data: u });
    return j({ ok: true });
  }

  // ── дальше — только для авторизованных ──
  const me = await currentUser(env, req);
  const needAuth = () => j({ error: 'Не авторизован' }, 401);
  const saveUser = async (u) => S.upsert('users', { id: u.id, data: u });
  const BASE = env.PORTAL_BASE_URL || url.origin;
  const lang = ['ru', 'pl', 'en'].includes(url.searchParams.get('lang')) ? url.searchParams.get('lang') : 'ru';
  const shortCode = (n = 10) => { const a = 'abcdefghijkmnpqrstuvwxyz23456789'; const b = new Uint8Array(n); crypto.getRandomValues(b);
    return Array.from(b, x => a[x % a.length]).join(''); };
  const findByCode = async (code) => { const r = await S.select('tests', `code=eq.${encodeURIComponent(code)}&select=data`); return r[0] ? r[0].data : null; };
  const logBalance = async (u, delta, kind, extra) => S.upsert('balance_log', { id: uid(12),
    data: { id: uid(12), userId: u.id, delta, kind, comment: '', adminId: null, purchaseId: null, testId: null,
      balanceAfter: u.balanceTotal, createdAt: new Date().toISOString(), ...(extra || {}) } });
  // ── ОПЛАТА ЗА ПРОЙДЕННЫЙ ТЕСТ ──
  // Отправка тестов не бронирует баланс. Списание — при прохождении. Нет баланса → тест «закрыт»
  // (status 'locked'): кандидат прошёл, но рекрутёр увидит результат только после пополнения.
  // Сначала бонусные тесты (если вид ещё доступен), затем баланс. false — платить нечем.
  const payForTest = async (test, owner) => {
    migrateBonus(owner);
    if (spendBonus(owner, test.type)) {
      test.balancePending = true; test.bonus = true;
      await logBalance(owner, -1, 'bonus_spend', { testId: test.id, comment: `Бонусный тест «${testTitleOf(test.type)}»` });
      return true;
    }
    if ((owner.balanceTotal || 0) < 1) return false;
    await chargeTest(test, owner);
    return true;
  };
  const chargeTest = async (test, owner) => {
    _ensureLots(owner);
    owner.balanceTotal = Math.max(0, (owner.balanceTotal || 0) - 1);
    spendLots(owner, 1);
    test.balancePending = true; // маркер «оплачен/бесплатный» — повторно не списываем
    await logBalance(owner, -1, 'test_spend', { testId: test.id, comment: `Пройден тест «${testTitleOf(test.type)}»` });
  };
  // Пост-обработка пройденного теста: ИИ-звонки, уведомления, автоворонка (только для открытых результатов)
  async function afterTestDone(test, owner) {
    try {
      const part = await S.one('participants', test.participantId);
      const vac = part && part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
      if (!(part && owner && vac)) return;
      let called = false;
      if (test.type === 'result') called = await aiCallForEdge(env, S, owner, part, vac, 'afterResult') || called;
      if (test.type === 'tools') { called = await aiCallForEdge(env, S, owner, part, vac, 'afterTools') || called; called = await aiCallForEdge(env, S, owner, part, vac, 'motivation') || called; }
      if (called) await S.upsert('participants', { id: part.id, data: part });
      try {
        const cand = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || part.tel || 'кандидат';
        let failed = false;
        try {
          const allTests = (await S.select('tests', `participant_id=eq.${part.id}&select=data`)).map(r => r.data);
          const wf = buildWorkflow(part, (vac.lang || 'ru'), vac, allTests);
          const st = ([...(wf.stages || []), ...(wf.optional || [])]).find(x => x.key === test.type);
          if (st && st.passed === false) failed = true;
        } catch (_) {}
        const contacts = (part.tel ? '📞 ' + part.tel + '\n' : '') + (part.email ? '✉️ ' + part.email + '\n' : '');
        if (failed) await pushNotif(await nenv(), S, owner, 'test_failed', { title: 'Кандидат НЕ прошёл тест: ' + cand, body: contacts + 'Тест: ' + testTitleOf(test.type) + (vac.name ? '\nВакансия: ' + vac.name : ''), pid: part.id });
        else await pushNotif(await nenv(), S, owner, 'test_done', { title: 'Кандидат прошёл тест: ' + cand, body: contacts + 'Тест: ' + testTitleOf(test.type) + (vac.name ? '\nВакансия: ' + vac.name : ''), pid: part.id });
      } catch (_) {}
      try { await runFunnelEdge(part, vac, owner); } catch (_) {}
    } catch (_) {}
  }
  // Открыть закрытые тесты (старые первыми), пока хватает баланса. Вызывается лениво при запросах владельца.
  async function unlockLocked(owner, onlyId) {
    if (!owner || (owner.balanceTotal || 0) < 1) return [];
    const rows = (await S.select('tests', `user_id=eq.${owner.id}&status=eq.locked&select=data`)).map(r => r.data)
      .filter(t => !onlyId || t.id === onlyId).sort((a, b) => String(a.finishedAt || '').localeCompare(String(b.finishedAt || '')));
    const opened = [];
    for (const t of rows) {
      if ((owner.balanceTotal || 0) < 1) break;
      await chargeTest(t, owner);
      t.status = 'done'; delete t.locked;
      await S.upsert('tests', { id: t.id, data: t });
      opened.push(t);
    }
    if (onlyId == null) owner.lockedCount = Math.max(0, rows.length - opened.length);
    else owner.lockedCount = Math.max(0, (owner.lockedCount || 0) - opened.length);
    await S.upsert('users', { id: owner.id, data: owner });
    for (const t of opened) await afterTestDone(t, owner);
    return opened;
  }
  // Пополнили баланс (покупка/админ/бонус) — закрытые тесты открываются автоматически
  if (me && (me.lockedCount || 0) > 0 && (me.balanceTotal || 0) >= 1 && m === 'GET') { try { await unlockLocked(me); } catch (_) {} }

  // ── АДМИН-API ──
  if (p.startsWith('/api/admin/')) {
    if (!me) return needAuth();
    if (me.role !== 'admin') return j({ error: 'Доступ запрещён' }, 403);
    // Баланс Anthropic: показать оценку / записать баланс после пополнения / проверить сейчас.
    if (p === '/api/admin/ai-credits' && m === 'GET') return j(await credits.getView(S));
    if (p === '/api/admin/ai-credits' && m === 'PUT') {
      const v = Number(body && body.balanceUsd);
      if (!isFinite(v) || v < 0 || v > 100000) return j({ error: 'Укажите баланс в долларах' }, 400);
      return j(await credits.setBalance(S, v));
    }
    // Тестовые письма админам: регистрация (IP и место — из этого запроса), оплата, «мало кредитов».
    if (p === '/api/admin/test-alerts' && m === 'POST') {
      const pre = '[ТЕСТ] ';
      const demo = { name: 'Анна', email: 'anna.test@example.com', company: 'Test Sp. z o.o.', emailVerified: true, balanceTotal: 25,
        settings: { surname: 'Ковальская', phone: '+48 600 000 000', timezone: 'Europe/Warsaw', uiLang: 'ru' } };
      await notifyAdminsSignup(env, S, req, demo, 'email и пароль', pre);
      const pr = await S.select('settings', 'id=eq.portal&select=data').catch(() => []);
      const pt = (pr[0] && pr[0].data) || {};
      const plan = (pt.plans || []).filter(x => x.active !== false)[0] || { id: 'start', qty: 25, price: 99 };
      await notifyAdminsPayment(env, S, demo, plan, { method: 'stripe', sessionId: 'cs_test_example', createdAt: new Date().toISOString() }, pt.currency, pre);
      const [ls, lh] = credits.sampleLowMail(4.37);
      await mailAdmins(env, S, pre + ls, lh);
      return j({ ok: true, sent: 3 });
    }
    if (p === '/api/admin/ai-credits/check' && m === 'POST') {
      const r = await credits.tick(env, S, (subj, html) => mailAdmins(env, S, subj, html), true);
      return j({ ...(await credits.getView(S)), probe: r });
    }
    const gsAdmin = await settings();
    const res = await handleAdmin(p, m, { S, j, url, body, me, uid, publicUser, hashPassword,
      gs: gsAdmin, saveSettings: (s) => S.upsert('settings', { id: 'portal', data: s }),
      saveUser: (u) => S.upsert('users', { id: u.id, data: u }),
      testTitleOf, env, makeStripe, signCookie: (v) => signCookie(env, v) });
    if (res) return res;
    return j({ error: 'edge: admin маршрут в разработке', path: p }, 501);
  }

  if (p === '/api/settings' && m === 'GET') {
    if (!me) return needAuth();
    return j({ user: publicUser(me), langs: [{ code: 'ru', name: 'Русский' }, { code: 'uk', name: 'Украи́нский' }, { code: 'pl', name: 'Польский' }, { code: 'en', name: 'Английский' }] });
  }

  if (p === '/api/balance' && m === 'GET') {
    if (!me) return needAuth();
    if (expireBalance(me) > 0) await S.upsert('users', { id: me.id, data: me });
    return j({ balance: publicUser(me), ttlDays: BALANCE_TTL_DAYS });
  }

  if (p === '/api/sections' && m === 'GET') {
    if (!me) return needAuth();
    const rows = await S.select('sections', `user_id=eq.${me.id}&select=data`);
    return j({ sections: rows.map(r => r.data).sort((a, b) => (a.order || 0) - (b.order || 0)) });
  }

  if (p === '/api/vacancies' && m === 'GET') {
    if (!me) return needAuth();
    const rows = await S.select('vacancies', `user_id=eq.${me.id}&select=data`);
    let list = rows.map(r => r.data);
    const sec = url.searchParams.get('sectionId');
    if (sec && sec !== 'all') list = list.filter(v => (v.sectionId || '') === sec);
    list.sort((a, b) => (a.order || 0) - (b.order || 0));
    return j({ vacancies: list });
  }

  if (p === '/api/purchases' && m === 'GET') {
    if (!me) return needAuth();
    const rows = await S.select('purchases', `user_id=eq.${me.id}&select=data`);
    return j({ purchases: rows.map(r => r.data).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')) });
  }
  // Полная история движений баланса: начисления и списания.
  if (p === '/api/balance/history' && m === 'GET') {
    if (!me) return needAuth();
    const [lr, pr, tr, pur] = await Promise.all([
      S.select('balance_log', `data->>userId=eq.${me.id}&select=data`).then(r => r.map(x => x.data)).catch(() => []),
      S.select('participants', `user_id=eq.${me.id}&select=data`).then(r => r.map(x => x.data)).catch(() => []),
      S.select('tests', `user_id=eq.${me.id}&select=data`).then(r => r.map(x => x.data)).catch(() => []),
      S.select('purchases', `user_id=eq.${me.id}&select=data`).then(r => r.map(x => x.data)).catch(() => []),
    ]);
    const out = lr.map(e => {
      const item = { delta: e.delta, kind: e.kind, comment: e.comment || '', createdAt: e.createdAt, balanceAfter: e.balanceAfter };
      // Покупка через Stripe с выставленной фактурой — клиент может скачать PDF
      if (e.kind === 'purchase' && e.purchaseId) {
        const pu = pur.find(x => x.id === e.purchaseId);
        if (pu && (pu.invoiceId || pu.invoicePdf)) { item.purchaseId = e.purchaseId; item.invoice = true; }
      }
      if (e.testId) {
        const test = tr.find(t => t.id === e.testId);
        if (test) { item.testType = test.type; const part = pr.find(x => x.id === test.participantId); if (part) { item.candidate = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email; item.vacancy = part.vacancyName || ''; item.participantId = part.id; item.vacancyId = part.vacancyId || ''; } }
      }
      if (e.kind === 'ai_feature') item.feature = e.feature || (String(e.comment || '').match(/«([a-z]+)»/) || [])[1] || '';
      return item;
    });
    // Стартовый бонус: если записи нет в логе — синтезируем из лота.
    if (!lr.some(e => e.kind === 'signup_bonus')) {
      const lots = (me.balanceLots) || [];
      const sb = lots.find(l => l.source === 'signup_bonus') || lots.find(l => l.source === 'legacy');
      if (!sb && me.bonusTests && me.bonusTests.total > 0) out.push({ delta: me.bonusTests.total, kind: 'signup_bonus', comment: '', createdAt: me.bonusTests.grantedAt || me.createdAt });
      if (sb && sb.qty > 0) out.push({ delta: sb.qty, kind: 'signup_bonus', comment: '', createdAt: sb.createdAt || me.createdAt });
    }
    out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return j({ log: out });
  }

  if (p === '/api/dashboard' && m === 'GET') {
    if (!me) return needAuth();
    if (expireBalance(me) > 0) await S.upsert('users', { id: me.id, data: me });
    const [pr, tr, vr, ar] = await Promise.all([
      S.select('participants', `user_id=eq.${me.id}&select=data`),
      S.select('tests', `user_id=eq.${me.id}&select=data`),
      S.select('vacancies', `user_id=eq.${me.id}&select=data`),
      S.select('anketas', `user_id=eq.${me.id}&select=data`),
    ]);
    const parts = pr.map(r => r.data), tests = tr.map(r => r.data), vacs = vr.map(r => r.data), anketas = ar.map(r => r.data);
    const done = tests.filter(t => t.status === 'done');
    const byStage = {}; parts.forEach(x => { const s = x.stage || 'Без этапа'; byStage[s] = (byStage[s] || 0) + 1; });
    const byType = { tools: 0, result: 0, logic: 0, sales: 0 }; tests.forEach(t => { if (byType[t.type] != null) byType[t.type]++; });
    const doneByType = { tools: 0, result: 0, logic: 0, sales: 0 }; done.forEach(t => { if (doneByType[t.type] != null) doneByType[t.type]++; });
    const testedSet = new Set(done.map(t => t.participantId));
    const applied = parts.length, tested = testedSet.size;
    const _finalStages = new Set(['Принят', 'Отказ', 'Отказано']);
    const awaitingDecision = parts.filter(pp => testedSet.has(pp.id) && !_finalStages.has(pp.stage)).length;
    const funnel = [
      { key: 'applied', label: 'Кандидаты', value: applied },
      { key: 'tested', label: 'Прошли тест', value: tested },
      { key: 'interview', label: 'Собеседование', value: byStage['Собеседование'] || 0 },
      { key: 'reserve', label: 'Резерв', value: byStage['Резерв'] || 0 },
      { key: 'hired', label: 'Приняты', value: byStage['Принят'] || 0 },
    ];
    const days = []; const now = new Date();
    for (let i = 13; i >= 0; i--) { const d = new Date(now); d.setDate(d.getDate() - i); days.push({ date: d.toISOString().slice(0, 10), count: 0 }); }
    parts.forEach(x => { const day = days.find(d => d.date === (x.createdAt || '').slice(0, 10)); if (day) day.count++; });
    const vacCounts = vacs.map(v => ({ name: v.name, count: parts.filter(x => x.vacancyId === v.id).length })).sort((a, b) => b.count - a.count).slice(0, 5);
    const recent = parts.slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).slice(0, 6).map(x => {
      const vac = vacs.find(v => v.id === x.vacancyId);
      return { id: x.id, name: ((x.name || '') + ' ' + (x.surname || '')).trim() || x.email, email: x.email, stage: x.stage || 'Без этапа', createdAt: x.createdAt, vacancyName: vac ? vac.name : '' };
    });
    return j({
      totals: { candidates: parts.length, testsSent: tests.length, testsDone: done.length, testsPending: tests.length - done.length,
        balance: (me.balanceTotal || 0) - (me.balancePending || 0), vacancies: vacs.length, anketas: anketas.length,
        applications: parts.filter(x => x.anketaId).length,
        conversion: applied ? Math.round(100 * (byStage['Принят'] || 0) / applied) : 0 },
      byStage, byType, doneByType, funnel, days, vacCounts, recent, awaitingDecision,
    });
  }

  // Платный ИИ-звонок: 0.1 теста за состоявшийся разговор (списывается при финализации звонка). Списываем один раз на запись.
  const billCandidateCalls = async (part) => {
    if (!part || !part.workflow || !Array.isArray(part.workflow.aiCallLog)) return false;
    let owner = null, changed = false;
    for (const e of part.workflow.aiCallLog) {
      if (callLog.isFinal(e) && callLog.entryAnswered(e) && !e.billed) {
        if (!owner) owner = await S.one('users', part.userId);
        if (!owner) break;
        migrateBonus(owner); expireBalance(owner);
        owner.balanceTotal = Math.max(0, (owner.balanceTotal || 0) - 0.1);
        spendLots(owner, 0.1);
        e.billed = true; changed = true;
        try { await logBalance(owner, -0.1, 'ai_call', { comment: `ИИ-звонок (${e.kind})` }); } catch (_) {}
      }
    }
    if (owner && changed) await saveUser(owner);
    return changed;
  };
  const orderTypes = (types, u, vac) => {
    const ord = vac ? (processOf(vac).order || ['result', 'tools', 'logic', 'sales'])
      : ((u.settings && Array.isArray(u.settings.testOrder)) ? u.settings.testOrder : ['result', 'tools', 'logic', 'sales']);
    return types.slice().sort((a, b) => { const ia = ord.indexOf(a), ib = ord.indexOf(b); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib); });
  };
  // Загрузка файла (base64 dataUrl) в Supabase Storage (bucket media, публичный)
  const storeMedia = async (dataUrl, name, maxMb = 40) => {
    const mm = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
    if (!mm) return null;
    const bin = atob(mm[2]);
    if (bin.length > maxMb * 1024 * 1024) return null;
    const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm',
      'application/pdf': 'pdf', 'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx' };
    const ext = extMap[mm[1]] || (String(name || '').split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
    const path2 = 'uploads/' + uid(16) + '.' + ext;
    const base = env.SUPABASE_URL.replace(/\/$/, ''); const key = env.SUPABASE_SECRET_KEY;
    const r = await fetch(`${base}/storage/v1/object/media/${path2}`, { method: 'POST',
      headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': mm[1], 'x-upsert': 'true' }, body: bytes });
    if (!r.ok) return null;
    return `${base}/storage/v1/object/public/media/${path2}`;
  };
  async function participantView(x) {
    const tr = await S.select('tests', `participant_id=eq.${x.id}&select=data`);
    const tests = tr.map(r => r.data).map(t => ({ id: t.id, type: t.type, title: testTitleOf(t.type), status: t.status,
      code: t.code, sentAt: t.sentAt, startedAt: t.startedAt, finishedAt: t.finishedAt, durationSec: t.durationSec,
      link: `${BASE}/t/${t.code}`, rate: t.overallRate || null }));
    const vac = x.vacancyId ? await S.one('vacancies', x.vacancyId) : null;
    // Старые импортированные кандидаты: cv записан строкой-URL — нормализуем в {name,url}, иначе скачивание ломается
    const cv = x.cv ? (typeof x.cv === 'string' ? { name: 'CV', url: x.cv } : x.cv) : null;
    return { ...x, cv, vacancyName: vac ? vac.name : '', tests, langEff: partLangOf(x, tr.map(r => r.data), vac) };
  }
  // Язык кандидата: выбранный в карточке → язык последнего отправленного теста → язык вакансии → ru
  function partLangOf(part, tests, vac) {
    const L = ['ru', 'pl', 'en'];
    if (part && L.includes(part.lang)) return part.lang;
    const last = (tests || []).filter(t => L.includes(t.lang)).sort((a, b) => String(b.sentAt || '').localeCompare(String(a.sentAt || '')))[0];
    if (last) return last.lang;
    return vac && L.includes(vac.lang) ? vac.lang : 'ru';
  }

  // ── SECTIONS CRUD ──
  if (p === '/api/sections' && m === 'POST') {
    if (!me) return needAuth();
    if (!body.name) return j({ error: 'Укажите название раздела' }, 400);
    const cnt = (await S.select('sections', `user_id=eq.${me.id}&select=id`)).length;
    const s = { id: uid(10), userId: me.id, name: body.name, order: cnt, createdAt: new Date().toISOString() };
    await S.upsert('sections', { id: s.id, data: s });
    return j({ section: s });
  }
  let mS = p.match(/^\/api\/sections\/([\w-]+)$/);
  if (mS && me) {
    const cur = await S.one('sections', mS[1]);
    if (!cur || cur.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (m === 'PUT') { if (body.name != null) cur.name = String(body.name); if (body.order != null) cur.order = body.order;
      await S.upsert('sections', { id: cur.id, data: cur }); return j({ section: cur }); }
    if (m === 'DELETE') { await S.del('sections', `id=eq.${cur.id}`); return j({ ok: true }); }
  }

  // ── VACANCIES CRUD ──
  if (p === '/api/vacancies' && m === 'POST') {
    if (!me) return needAuth();
    if (!body.name) return j({ error: 'Укажите название вакансии' }, 400);
    const cnt = (await S.select('vacancies', `user_id=eq.${me.id}&select=id`)).length;
    const v = { id: uid(10), userId: me.id, sectionId: body.sectionId || null, name: body.name,
      lang: LANGS.some(l => l.code === body.lang) ? body.lang : 'ru', order: cnt, createdAt: new Date().toISOString() };
    await S.upsert('vacancies', { id: v.id, data: v });
    return j({ vacancy: v });
  }
  let mV = p.match(/^\/api\/vacancies\/([\w-]+)$/);
  if (mV && me) {
    const cur = await S.one('vacancies', mV[1]);
    if (!cur || cur.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (m === 'PUT') { ['name', 'sectionId', 'lang', 'order', 'adText', 'adMode', 'published'].forEach(f => { if (body[f] !== undefined) cur[f] = body[f]; });
      await S.upsert('vacancies', { id: cur.id, data: cur }); return j({ vacancy: cur }); }
    if (m === 'DELETE') { await S.del('vacancies', `id=eq.${cur.id}`); return j({ ok: true }); }
  }
  let mVF = p.match(/^\/api\/vacancies\/([\w-]+)\/full$/);
  if (mVF && m === 'GET') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVF[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    return j({ vacancy: vacFull(v) });
  }
  let mVProc = p.match(/^\/api\/vacancies\/([\w-]+)\/process$/);
  if (mVProc && m === 'PUT') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVProc[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const proc = processOf(v);
    if (typeof body.auto === 'boolean') proc.auto = body.auto;
    if (body.target === 'performer' || body.target === 'executor') proc.target = body.target;
    if (body.linkDays !== undefined) proc.linkDays = Math.max(1, Math.min(365, parseInt(body.linkDays, 10) || 3));
    if (Array.isArray(body.order)) {
      const def = ['result', 'motivation', 'tools', 'logic', 'sales', 'knowledge'];
      const clean = body.order.filter(k => def.includes(k));
      if (clean.length === def.length && new Set(clean).size === def.length) proc.order = clean;
    }
    ['stages', 'optional', 'aiCalls', 'critical'].forEach(g => {
      if (body[g] && typeof body[g] === 'object') Object.keys(proc[g]).forEach(k => { if (typeof body[g][k] === 'boolean') proc[g][k] = body[g][k]; });
    });
    if (proc.stages.result === false) proc.aiCalls.afterResult = false;
    if (proc.stages.tools === false) proc.aiCalls.afterTools = false;
    if (proc.stages.motivation === false) proc.aiCalls.motivation = false;
    if (body.aiCall && typeof body.aiCall === 'object') proc.aiCall = normAiCall(body.aiCall);
    v.process = proc;
    await S.upsert('vacancies', { id: v.id, data: v });
    const allV = (await S.select('vacancies', `user_id=eq.${me.id}&select=data`)).map(r => r.data);
    return j({ process: proc, aiCall: resolveAiCallCfg(allV, me.id, v), aiCallOwn: !!proc.aiCall });
  }
  // Настройки ИИ-звонков вакансии (для предзаполнения модалки)
  let mVAiCall = p.match(/^\/api\/vacancies\/([\w-]+)\/ai-call$/);
  if (mVAiCall && m === 'GET') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVAiCall[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const allV = (await S.select('vacancies', `user_id=eq.${me.id}&select=data`)).map(r => r.data);
    return j({ aiCall: resolveAiCallCfg(allV, me.id, v), aiCallOwn: !!(v.process && v.process.aiCall), defaults: AICALL_DEFAULTS });
  }
  // Применить настройки ИИ-звонков ко всем вакансиям пользователя
  if (p === '/api/vacancies/ai-call/apply-all' && m === 'POST') {
    if (!me) return needAuth();
    const cfg = normAiCall(body.aiCall || {});
    const allV = (await S.select('vacancies', `user_id=eq.${me.id}&select=data`)).map(r => r.data);
    for (const v of allV) { const proc = processOf(v); proc.aiCall = Object.assign({}, cfg); v.process = proc; await S.upsert('vacancies', { id: v.id, data: v }); }
    return j({ ok: true, count: allV.length, aiCall: cfg });
  }
  // Тик планировщика звонков (дёргается Cron Worker'ом; авторизация по CRON_SECRET)
  if (p === '/api/cron/tick' && m === 'POST') {
    const auth = req.headers.get('authorization') || '';
    if (!env.CRON_SECRET || auth !== 'Bearer ' + env.CRON_SECRET) return j({ error: 'forbidden' }, 403);
    // Тянем только кандидатов с активными звонками (фильтр по JSON-полю) — не всю таблицу.
    const parts = (await S.select('participants', 'data->>callsActive=eq.true&select=data')).map(r => r.data);
    let processed = 0, updated = 0;
    for (const part of parts) {
      if (!callSched.hasPending(part)) { if (part.callsActive) { part.callsActive = false; await S.upsert('participants', { id: part.id, data: part }); } continue; }
      processed++;
      try { const touched = await callSched.tickParticipant(env, part); if (touched) { await S.upsert('participants', { id: part.id, data: part }); updated++;
          // после завершения реф-звонка — продвинуть автоворонку (следующий тест / решение)
          try { const ovac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null; const oown = await S.one('users', part.userId);
            if (ovac && oown) await runFunnelEdge(part, ovac, oown);
            // кандидат отказался в звонке → одно уведомление рекрутёру (кандидат уже переведён в «Отказ»)
            if (oown && part.workflow && part.workflow._refusalNotify && !part.workflow._refusalNotified) {
              part.workflow._refusalNotified = true; delete part.workflow._refusalNotify;
              await S.upsert('participants', { id: part.id, data: part });
              const rnm = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || part.tel || 'кандидат';
              const rsn = (part.workflow.refusal && part.workflow.refusal.reason) || '';
              try { await pushNotif(await nenv(), S, oown, 'decision', { title: '🚫 Кандидат отказался в ИИ-звонке: ' + rnm, body: (rsn ? 'Причина: ' + rsn + '\n' : '') + (ovac ? 'Вакансия: ' + ovac.name + '\n' : '') + 'Кандидат переведён в «Отказ».', pid: part.id }); } catch (_) {}
            }
          } catch (_) {} } }
      catch (e) { /* пропускаем проблемного кандидата */ }
    }
    // Планировщик перезвонов Софии: лиды с активным расписанием (перезвон по просьбе / ретрай недозвона).
    let leadsPlaced = 0;
    try {
      const scfg = salesSched.salesCfg(await settings());
      const now2 = new Date();
      const lrows = await S.select('leads', 'data->>callActive=eq.true&select=data');
      for (const row of lrows) {
        const lead = row.data;
        if (!lead || !lead.callSchedule) { if (lead) { lead.callActive = false; await saveLead(lead); } continue; }
        const sch = lead.callSchedule;
        if (['done', 'stopped'].includes(sch.status)) { lead.callActive = false; await saveLead(lead); continue; }
        if (sch.status === 'calling') { if (salesSched.releaseIfStuck(lead, now2, 20)) await saveLead(lead); continue; }
        const due = salesSched.dueForCall(lead, scfg, now2);
        if (due.deferred) { await saveLead(lead); continue; }
        if (!due.due) continue;
        const resume = (sch.callbacks || 0) > 0 ? salesAgent.CALL_GOALS.callback.prompt : '';
        await placeSalesLeadCall(lead, { kind: (sch.callbacks || 0) > 0 ? 'callback' : 'retry', resumePrompt: resume });
        await saveLead(lead); leadsPlaced++;
      }
    } catch (e) { /* пропускаем ошибку планировщика лидов */ }
    // Планировщик перезвонов Софии: клиенты с активным расписанием (перезвон/ретрай на аккаунте).
    let clientsPlaced = 0;
    try {
      const scfg = salesSched.salesCfg(await settings());
      const now3 = new Date();
      const urows = await S.select('users', 'data->>callActive=eq.true&select=data');
      for (const row of urows) {
        const cu = row.data;
        if (!cu || !cu.callSchedule) { if (cu) { cu.callActive = false; await saveUser(cu); } continue; }
        const sch = cu.callSchedule;
        if (['done', 'stopped'].includes(sch.status)) { cu.callActive = false; await saveUser(cu); continue; }
        if (sch.status === 'calling') { if (salesSched.releaseIfStuck(cu, now3, 20)) await saveUser(cu); continue; }
        const due = salesSched.dueForCall(cu, scfg, now3);
        if (due.deferred) { await saveUser(cu); continue; }
        if (!due.due) continue;
        const resume = (sch.callbacks || 0) > 0 ? salesAgent.CALL_GOALS.callback.prompt : '';
        await placeSalesClientCall(cu, { kind: (sch.callbacks || 0) > 0 ? 'callback' : 'retry', resumePrompt: resume });
        await saveUser(cu); clientsPlaced++;
      }
    } catch (e) { /* пропускаем ошибку планировщика клиентов */ }
    // Кредиты Anthropic: раз в 30 минут пробный запрос + письма админам (кончились / осталось меньше $5).
    let aiCredits = null;
    try { aiCredits = await credits.tick(env, S, (subj, html) => mailAdmins(env, S, subj, html)); } catch (e) { aiCredits = { error: String(e.message || e) }; }
    return j({ ok: true, processed, updated, leadsPlaced, clientsPlaced, aiCredits });
  }
  // Журнал ИИ-звонков кандидата (список + обновление с оркестрацией)
  let mAiCalls = p.match(/^\/api\/participants\/([\w-]+)\/ai-calls(\/refresh)?$/);
  if (mAiCalls && (m === 'GET' || m === 'POST')) {
    if (!me) return needAuth();
    const part = await S.one('participants', mAiCalls[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const vac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
    // Язык интерфейса рекрутёра (?lang=) — заголовки, подписи и резюме в нём; фолбэк — язык вакансии
    const qlang = url.searchParams.get('lang');
    const clang = ['ru', 'pl', 'en'].includes(qlang) ? qlang : ((vac && vac.lang) || 'ru');
    if (mAiCalls[2] === '/refresh' && m === 'POST') {
      try { await callLog.refreshAll(env, part); await billCandidateCalls(part); await S.upsert('participants', { id: part.id, data: part }); }
      catch (e) { return j({ error: e.message }, 502); }
      try {
        const cand = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.tel || 'кандидат';
        let changed = false;
        for (const e of (part.workflow.aiCallLog || [])) {
          if (!callLog.isFinal(e) || e._notifiedCall || e.kind === 'references') continue;
          e._notifiedCall = true; changed = true;
          const att = (e.attempts || [])[(e.attempts || []).length - 1] || {};
          const answered = String(att.transcript || '').trim().length >= 20;
          if (answered) await pushNotif(await nenv(), S, me, 'call_done', { title: 'ИИ-звонок завершён: ' + cand, body: e.summary ? String(e.summary).slice(0, 200) : '', pid: part.id });
          else await pushNotif(await nenv(), S, me, 'call_noanswer', { title: 'ИИ не дозвонился: ' + cand, body: '', pid: part.id });
        }
        if (changed) await S.upsert('participants', { id: part.id, data: part });
      } catch (_) {}
    }
    // Резюме — на язык интерфейса (перевод кэшируется на записи, повторные показы бесплатны)
    try { if (await callLog.localizeSummaries(env, part, clang)) await S.upsert('participants', { id: part.id, data: part }); } catch (_) {}
    return j({ calls: callLog.publicView(part, clang), queue: callLog.queueView(part, clang), motivation: (part.workflow && part.workflow.aiMotivation) || null });
  }
  // ИИ-референс: ИИ звонит бывшему руководителю (контакты из «Резалта», вопрос 13)
  let mRefAi = p.match(/^\/api\/participants\/([\w-]+)\/references\/ai-call(?:\/(\d+))?$/);
  if (mRefAi) {
    if (!me) return needAuth();
    const part = await S.one('participants', mRefAi[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const vac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
    const rlang = (vac && vac.lang) || 'ru';
    // контакты руководителей из пройденного «Резалта» (вопрос 13)
    const tRows = (await S.select('tests', `participant_id=eq.${part.id}&select=data`)).map(r => r.data);
    const doneResult = tRows.filter(x => x.type === 'result' && x.status === 'done').sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''))[0];
    const raw = doneResult && doneResult.answers && (doneResult.answers['13'] != null ? doneResult.answers['13'] : doneResult.answers[13]);
    const contacts = Array.isArray(raw) ? raw.filter(c => c && (c.name || c.surname || c.phone)) : [];
    if (m === 'POST') {
      const refIndex = body && body.refIndex;
      const contact = contacts[refIndex];
      if (!contact) return j({ error: 'Контакт руководителя не найден в ответах «Резалта»' }, 400);
      if (!contact.phone) return j({ error: 'У контакта руководителя не указан телефон' }, 400);
      if (!vapiConfigured(env)) return j({ error: 'ИИ-звонки не настроены (Vapi)' }, 503);
      const allV = (await S.select('vacancies', `user_id=eq.${me.id}&select=data`)).map(r => r.data);
      const cfg = resolveAiCallCfg(allV, me.id, vac);
      const iv = buildRefInterview({ candidateName: ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || 'кандидат',
        vacancyName: vac && vac.name, contact, lang: rlang, company: me.company || '',
        recruiter: [me.name, me.surname].filter(Boolean).join(' '), agentName: cfg.agentName || '' });
      const supervisor = [contact.name, contact.surname].filter(Boolean).join(' ').trim();
      const vars = { candidate: ((part.name || '') + ' ' + (part.surname || '')).trim() || 'кандидат', supervisor, company: me.company || '', language: rlang, agent_name: cfg.agentName || aiCallPrompts.agentName(rlang) };
      try {
        const r = await callLog.startCall(env, part, { kind: 'references', refIndex, to: contact.phone, lang: rlang,
          task: iv.systemPrompt, firstMessage: iv.firstMessage, structuredDataSchema: iv.structuredDataSchema, summaryPrompt: iv.summaryPrompt, vars, maxDurationMin: cfg.maxDurationMin });
        if (r.skipped) return j({ error: r.reason || 'ИИ-звонки не настроены' }, 503);
        part.workflow = part.workflow || {}; part.workflow.references = part.workflow.references || {}; part.workflow.references.multi = part.workflow.references.multi || {};
        part.workflow.references.multi[refIndex] = Object.assign({}, part.workflow.references.multi[refIndex], { aiCall: { callId: r.callId, status: 'calling', startedAt: new Date().toISOString(), entryId: r.entry.id } });
        part.callsActive = true;   // чтобы cron-тик подхватил и довёл референс-звонок
        await S.upsert('participants', { id: part.id, data: part });
        return j({ status: 'calling', callId: r.callId });
      } catch (e) { return j({ error: 'Vapi: ' + (e.message || 'ошибка звонка') }, 502); }
    }
    if (m === 'GET') {
      const refIndex = String(mRefAi[2]);
      const log = (part.workflow && part.workflow.aiCallLog) || [];
      const entry = log.filter(e => e.kind === 'references' && String(e.refIndex) === refIndex).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0];
      if (!entry) return j({ status: 'none' });
      try {
        if (!callLog.isFinal(entry)) { await callLog.refreshEntry(env, part, entry); await billCandidateCalls(part); await S.upsert('participants', { id: part.id, data: part }); }
        if (entry.status === 'done' && !entry._notified) {
          entry._notified = true;
          try { const cand = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || 'кандидат'; await pushNotif(await nenv(), S, me, 'ref_done', { title: 'Получен референс: ' + cand, body: entry.summary ? String(entry.summary).slice(0, 200) : '', pid: part.id }); } catch (_) {}
          await S.upsert('participants', { id: part.id, data: part });
        }
        const cur = part.workflow.references && part.workflow.references.multi && part.workflow.references.multi[refIndex];
        const filled = cur && cur.answers ? Object.keys(cur.answers).length : (entry.filled || 0);
        const st = entry.status === 'done' ? 'done' : (entry.status === 'failed' ? 'error' : 'calling');
        return j({ status: st, summary: entry.summary || '', filled, attempts: (entry.attempts || []).length });
      } catch (e) { return j({ status: (entry && entry.status) || 'calling', error: e.message }); }
    }
  }
  let mVBoard = p.match(/^\/api\/vacancies\/([\w-]+)\/board$/);
  if (mVBoard && m === 'GET') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVBoard[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const [pr, tr] = await Promise.all([
      S.select('participants', `user_id=eq.${me.id}&select=data`),
      S.select('tests', `user_id=eq.${me.id}&select=data`),
    ]);
    const parts = pr.map(r => r.data).filter(x => x.vacancyId === v.id);
    const tests = tr.map(r => r.data);
    return j(buildBoard(v, parts, tests, lang));
  }
  let mVConf = p.match(/^\/api\/vacancies\/([\w-]+)\/config$/);
  if (mVConf && m === 'PUT') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVConf[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (body.adText != null) v.adText = sanitizeAdHtmlEdge(String(body.adText).slice(0, 40000));
    if (Array.isArray(body.adVariants)) v.adVariants = body.adVariants.slice(0, 6).map(x => ({ title: String((x && x.title) || '').slice(0, 120), html: sanitizeAdHtmlEdge(String((x && x.html) || '').slice(0, 40000)) }));
    if (body.adComment != null) v.adComment = String(body.adComment).slice(0, 8000);
    if (body.adMode && ['ai', 'manual'].includes(body.adMode)) v.adMode = body.adMode;
    if (typeof body.published === 'boolean') v.published = body.published;
    if (Array.isArray(body.workflow)) v.workflow = body.workflow.filter(k => recruit.STAGE_KEYS.includes(k));
    await S.upsert('vacancies', { id: v.id, data: v });
    return j({ vacancy: vacFull(v) });
  }
  const cleanKnowledge = (input) => {
    const passScore = Math.max(0, Math.min(100, parseInt(input && input.passScore, 10) || 60));
    const questions = (Array.isArray(input && input.questions) ? input.questions : []).slice(0, 100).map(q => {
      const type = q && q.type === 'multi' ? 'multi' : 'single';
      const options = (Array.isArray(q && q.options) ? q.options : []).slice(0, 12).map(o => ({ text: String((o && o.text) || '').slice(0, 500), correct: !!(o && o.correct) }));
      return { id: String((q && q.id) || uid(6)).slice(0, 24), text: String((q && q.text) || '').slice(0, 2000),
        image: String((q && q.image) || '').slice(0, 100000), video: String((q && q.video) || '').slice(0, 2000), type, options };
    }).filter(q => q.text && q.options.length);
    return { questions, passScore };
  };
  let mVKn = p.match(/^\/api\/vacancies\/([\w-]+)\/knowledge$/);
  if (mVKn && m === 'PUT') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVKn[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const kts = knowledgeTestsOf(v);
    const clean = cleanKnowledge(body);
    const name = String(body.name || '').slice(0, 120);
    let kt = body.ktId ? kts.find(k => k.id === body.ktId) : null;
    if (!kt) { kt = { id: uid(8), name: name || ('Тест ' + (kts.length + 1)), questions: [], passScore: 60 }; kts.push(kt); }
    if (name) kt.name = name;
    kt.questions = clean.questions; kt.passScore = clean.passScore;
    v.knowledge = kts[0] ? { questions: kts[0].questions, passScore: kts[0].passScore } : { questions: [], passScore: 60 };
    await S.upsert('vacancies', { id: v.id, data: v });
    return j({ knowledgeTests: kts, ktId: kt.id });
  }
  let mVKnAi = p.match(/^\/api\/vacancies\/([\w-]+)\/knowledge-ai$/);
  if (mVKnAi && m === 'POST') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVKnAi[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const r = v.requisitionId ? await S.one('requisitions', v.requisitionId) : null;
    const questions = air.generateKnowledgeTest((r && r.form) || { position: v.name }, v.adText || '', v.lang || 'ru');
    if (!questions.length) return j({ error: 'Недостаточно данных в заявке — заполните продукт, обязанности и компетенции' }, 400);
    const kts = knowledgeTestsOf(v);
    let kt = body.ktId ? kts.find(k => k.id === body.ktId) : null;
    if (!kt) { kt = { id: uid(8), name: 'Тест по вакансии (ИИ)', questions: [], passScore: 60 }; kts.push(kt); }
    kt.questions = questions;
    v.knowledge = kts[0] ? { questions: kts[0].questions, passScore: kts[0].passScore } : v.knowledge;
    await S.upsert('vacancies', { id: v.id, data: v });
    return j({ knowledgeTests: kts, ktId: kt.id });
  }
  let mVKnDel = p.match(/^\/api\/vacancies\/([\w-]+)\/knowledge\/([\w-]+)$/);
  if (mVKnDel && m === 'DELETE') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVKnDel[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    v.knowledgeTests = knowledgeTestsOf(v).filter(k => k.id !== mVKnDel[2]);
    v.knowledge = v.knowledgeTests[0] ? { questions: v.knowledgeTests[0].questions, passScore: v.knowledgeTests[0].passScore } : { questions: [], passScore: 60 };
    await S.upsert('vacancies', { id: v.id, data: v });
    return j({ knowledgeTests: v.knowledgeTests });
  }
  let mVMot = p.match(/^\/api\/vacancies\/([\w-]+)\/motivation$/);
  if (mVMot && m === 'PUT') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVMot[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    v.motivationQuestions = (Array.isArray(body.questions) ? body.questions : []).slice(0, 20)
      .map(q => ({ id: String((q && q.id) || uid(6)).slice(0, 24), text: String((q && q.text) || '').slice(0, 1000) })).filter(q => q.text);
    await S.upsert('vacancies', { id: v.id, data: v });
    return j({ motivationQuestions: v.motivationQuestions });
  }

  // ── PARTICIPANTS ──
  if (p === '/api/participants' && m === 'GET') {
    if (!me) return needAuth();
    const vId = url.searchParams.get('vacancyId');
    let filter = `data->>userId=eq.${me.id}`;
    if (vId && vId !== 'all') filter += `&data->>vacancyId=eq.${encodeURIComponent(vId)}`;
    const rows = await S.select('participants', `${filter}&select=data`);
    const list = rows.map(r => r.data).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const parts = [];
    for (const x of list) parts.push(await participantView(x));
    return j({ participants: parts });
  }
  // Проверка владения вакансией: чужой vacancyId нельзя привязать к своему кандидату/анкете (IDOR).
  const ownVacId = async (vid) => { if (!vid) return null; const v = await S.one('vacancies', vid); return (v && v.userId === me.id) ? vid : null; };
  if (p === '/api/participants' && m === 'POST') {
    if (!me) return needAuth();
    const x = { id: uid(12), userId: me.id, vacancyId: await ownVacId(body.vacancyId),
      name: String(body.name || ''), surname: String(body.surname || ''), email: String(body.email || ''),
      sex: '', age: null, tel: String(body.tel || ''), city: String(body.city || ''), stage: 'Без этапа',
      comment: String(body.comment || ''), color: '#FFFFFF', starred: false, createdAt: new Date().toISOString() };
    await S.upsert('participants', { id: x.id, data: x });
    // Автоворонка: кандидат добавлен вручную на вакансию с включённой автоворонкой → intro-звонок + первый тест
    try {
      const avac = x.vacancyId ? await S.one('vacancies', x.vacancyId) : null;
      if (avac && processOf(avac).auto && (x.email || x.tel)) {
        try { if (x.tel) { const called = await aiCallForEdge(env, S, me, x, avac, 'first'); if (called) await S.upsert('participants', { id: x.id, data: x }); } } catch (_) {}
        await runFunnelEdge(x, avac, me);
      }
    } catch (_) {}
    return j({ participant: await participantView(x) });
  }
  // Импорт CV: файлы (PDF/фото, base64 dataUrl) → Claude vision → карточки кандидатов
  if (p === '/api/candidates/import-cv' && m === 'POST') {
    if (!me) return needAuth();
    const files = Array.isArray(body.files) ? body.files.slice(0, 20) : [];
    if (!files.length) return j({ error: 'no_files' }, 400);
    if (!env.ANTHROPIC_API_KEY) return j({ error: 'no_ai' }, 400);
    const created = [], failed = [];
    for (const f of files) {
      const mm = /^data:([^;]+);base64,(.+)$/.exec(String(f.dataUrl || ''));
      if (!mm) { failed.push({ name: f.name, error: 'bad_file' }); continue; }
      const mime = mm[1].toLowerCase(), b64 = mm[2];
      if (b64.length > 16 * 1024 * 1024) { failed.push({ name: f.name, error: 'too_big' }); continue; }
      let block;
      if (mime === 'application/pdf') block = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } };
      else if (/^image\/(png|jpe?g|webp|gif)$/.test(mime)) block = { type: 'image', source: { type: 'base64', media_type: mime === 'image/jpg' ? 'image/jpeg' : mime, data: b64 } };
      else { failed.push({ name: f.name, error: 'unsupported' }); continue; }
      const res = await parseCV(env, block);
      if (res.error) { failed.push({ name: f.name, error: res.error }); continue; }
      const d = res.data || {};
      // cv храним объектом {name,url} — клиент качает по p.cv.url (строка ломала скачивание: href=undefined → HTML)
      let cvObj = null; try { const u = await storeMedia(f.dataUrl, f.name, 15); if (u) cvObj = { name: String(f.name || 'CV').slice(0, 120), url: u }; } catch (e) {}
      const x = { id: uid(12), userId: me.id, vacancyId: await ownVacId(body.vacancyId),
        name: String(d.name || '').slice(0, 60), surname: String(d.surname || '').slice(0, 60),
        email: String(d.email || '').slice(0, 120), sex: '', age: d.age ? (Number(d.age) || null) : null,
        tel: String(d.phone || '').slice(0, 40), city: String(d.city || '').slice(0, 60), stage: 'Без этапа',
        comment: cvSummary(d, lang), color: '#FFFFFF', starred: false, cv: cvObj, cvData: d, source: 'cv_import',
        createdAt: new Date().toISOString() };
      await S.upsert('participants', { id: x.id, data: x });
      created.push(await participantView(x));
      // Автоворонка: импортированный кандидат на вакансию с автоворонкой → intro-звонок + первый тест
      try {
        const avac = x.vacancyId ? await S.one('vacancies', x.vacancyId) : null;
        if (avac && processOf(avac).auto && (x.email || x.tel)) {
          try { if (x.tel) { const called = await aiCallForEdge(env, S, me, x, avac, 'first'); if (called) await S.upsert('participants', { id: x.id, data: x }); } } catch (_) {}
          await runFunnelEdge(x, avac, me);
        }
      } catch (_) {}
    }
    return j({ created, failed });
  }
  let mP = p.match(/^\/api\/participants\/([\w-]+)$/);
  if (mP && me) {
    const cur = await S.one('participants', mP[1]);
    if (!cur || cur.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (m === 'GET') return j({ participant: await participantView(cur) });
    if (m === 'PUT') { ['name', 'surname', 'email', 'sex', 'age', 'tel', 'city', 'stage', 'comment', 'color', 'starred'].forEach(f => { if (body[f] !== undefined) cur[f] = body[f]; });
      // Смена вакансии = реальное изменение значения (клиент шлёт vacancyId при каждом сохранении карточки)
      const vacChanged = body.vacancyId !== undefined && String(body.vacancyId || '') !== String(cur.vacancyId || '');
      if (vacChanged) cur.vacancyId = await ownVacId(body.vacancyId); // только своя вакансия
      // Смена вакансии: преднастройки шагов подтягиваются из НОВОЙ вакансии — пер-кандидатные
      // оверрайды (пропуски шагов, тумблеры ИИ-звонков, флаги первого контакта) сбрасываем.
      if (vacChanged && cur.workflow) { cur.workflow.skipped = {}; cur.workflow.aiCallsOff = {}; delete cur.workflow.aiFirstDone; delete cur.workflow.aiFirstSkipped; }
      await S.upsert('participants', { id: cur.id, data: cur });
      // Автоворонка: прогоняем при КАЖДОМ сохранении с вакансией (ручной кандидат создаётся пустым —
      // контакты появляются на первом «Сохранить»); первый звонок дедуплицируется в aiCallForEdge.
      if (cur.vacancyId) { try {
        const avac = await S.one('vacancies', cur.vacancyId);
        // первый звонок ставит сам runFunnelEdge (только пока у кандидата нет ни одного теста)
        if (avac && processOf(avac).auto && (cur.email || cur.tel)) await runFunnelEdge(cur, avac, me);
      } catch (_) {} }
      return j({ participant: await participantView(cur) }); }
    if (m === 'DELETE') { await S.del('tests', `participant_id=eq.${cur.id}`); await S.del('participants', `id=eq.${cur.id}`); return j({ ok: true }); }
  }
  // Импорт CV в СУЩЕСТВУЮЩУЮ карточку: один файл → Claude vision → подстановка данных в форму кандидата
  let mPcv = p.match(/^\/api\/participants\/([\w-]+)\/import-cv$/);
  if (mPcv && m === 'POST') {
    if (!me) return needAuth();
    const cur = await S.one('participants', mPcv[1]);
    if (!cur || cur.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (!env.ANTHROPIC_API_KEY) return j({ error: 'no_ai' }, 400);
    const f = body.file || (Array.isArray(body.files) ? body.files[0] : null);
    const mm2 = /^data:([^;]+);base64,(.+)$/.exec(String((f && f.dataUrl) || ''));
    if (!mm2) return j({ error: 'bad_file' }, 400);
    const mime = mm2[1].toLowerCase(), b64 = mm2[2];
    if (b64.length > 16 * 1024 * 1024) return j({ error: 'too_big' }, 400);
    let block;
    if (mime === 'application/pdf') block = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } };
    else if (/^image\/(png|jpe?g|webp|gif)$/.test(mime)) block = { type: 'image', source: { type: 'base64', media_type: mime === 'image/jpg' ? 'image/jpeg' : mime, data: b64 } };
    else return j({ error: 'unsupported' }, 400);
    const res = await parseCV(env, block);
    if (res.error) return j({ error: res.error }, 400);
    const d = res.data || {};
    // Распознанные непустые поля подставляем в форму; CV прикрепляем к карточке
    if (d.name) cur.name = String(d.name).slice(0, 60);
    if (d.surname) cur.surname = String(d.surname).slice(0, 60);
    if (d.email) cur.email = String(d.email).slice(0, 120);
    if (d.phone) cur.tel = String(d.phone).slice(0, 40);
    if (d.city) cur.city = String(d.city).slice(0, 60);
    if (d.age && Number(d.age)) cur.age = Number(d.age);
    if (!String(cur.comment || '').trim()) cur.comment = cvSummary(d, lang);
    cur.cvData = d;
    try { const u2 = await storeMedia(f.dataUrl, f.name, 15); if (u2) cur.cv = { name: String(f.name || 'CV').slice(0, 120), url: u2 }; } catch (e) {}
    await S.upsert('participants', { id: cur.id, data: cur });
    return j({ participant: await participantView(cur) });
  }

  // ── АНКЕТЫ (мини-сайт отклика) ──
  const TRANSLIT = { а: 'a', б: 'b', в: 'v', г: 'g', ґ: 'g', д: 'd', е: 'e', ё: 'e', є: 'ie', ж: 'zh', з: 'z', и: 'i', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'iu', я: 'ia' };
  const slugify = s => String(s || '').toLowerCase().trim().replace(/[а-яёіїєґ]/g, ch => TRANSLIT[ch] != null ? TRANSLIT[ch] : ch).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  const companyPrefix = u => slugify(String((u && u.company) || '').trim().split(/\s+/)[0] || '').slice(0, 20);
  const anketaView = async (a, vacs, parts) => {
    const vac = (vacs || []).find(v => v.id === a.vacancyId) || (a.vacancyId ? await S.one('vacancies', a.vacancyId) : null);
    const applied = parts ? parts.filter(x => x.anketaId === a.id).length : (await S.select('participants', `data->>anketaId=eq.${a.id}&select=id`)).length;
    return { ...a, vacancyName: vac ? vac.name : '', url: `${BASE}/a/${a.slug}`, applied };
  };
  const applyAnketaFields = async (a, b) => {
    if (b.title != null) a.title = String(b.title);
    if (b.vacancyId !== undefined) a.vacancyId = await ownVacId(b.vacancyId);
    if (Array.isArray(b.tests)) a.tests = b.tests.filter(t => ['result', 'tools', 'logic', 'sales'].includes(t));
    ['btnText', 'pageTitle', 'msgApply', 'msgDone'].forEach(f => { if (b[f] != null) a[f] = String(b[f]); });
    if (b.description != null) a.description = sanitizeAdHtmlEdge(String(b.description).slice(0, 40000));
    ['noCaptcha', 'sendEmail'].forEach(f => { if (b[f] != null) a[f] = !!b[f]; });
  };
  const uniqueSlug = async (base, exceptId) => {
    const existing = (await S.select('anketas', `select=data`)).map(r => r.data);
    let slug = slugify(base) || ('anketa-' + shortCode(5).toLowerCase()); let s = slug, i = 1;
    while (existing.find(a => a.slug === s && a.id !== exceptId)) s = slug + '-' + (++i);
    return s;
  };
  const prefixedSlug = async (u, base, exceptId) => {
    const pfx = companyPrefix(u); let raw = slugify(base) || 'anketa';
    if (pfx && raw !== pfx && !raw.startsWith(pfx + '-')) raw = pfx + '-' + raw;
    return uniqueSlug(raw, exceptId);
  };
  if (p === '/api/anketas' && m === 'GET') {
    if (!me) return needAuth();
    const [ar, vr, pr] = await Promise.all([
      S.select('anketas', `user_id=eq.${me.id}&select=data`),
      S.select('vacancies', `user_id=eq.${me.id}&select=data`),
      S.select('participants', `user_id=eq.${me.id}&select=data`),
    ]);
    const vacs = vr.map(r => r.data), parts = pr.map(r => r.data);
    const list = ar.map(r => r.data).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return j({ anketas: await Promise.all(list.map(a => anketaView(a, vacs, parts))), prefix: companyPrefix(me) });
  }
  if (p === '/api/anketas' && m === 'POST') {
    if (!me) return needAuth();
    if (body.vacancyId) {
      const ex = (await S.select('anketas', `user_id=eq.${me.id}&data->>vacancyId=eq.${body.vacancyId}&select=data`)).map(r => r.data)[0];
      if (ex) { await applyAnketaFields(ex, body); await S.upsert('anketas', { id: ex.id, data: ex }); return j({ anketa: await anketaView(ex) }); }
    }
    const slug = await prefixedSlug(me, body.slug || body.title || 'anketa');
    const a = { id: uid(12), userId: me.id, slug, title: body.title || 'Новая анкета', vacancyId: null, tests: [],
      btnText: 'Откликнуться', pageTitle: '', msgApply: 'Спасибо! Ваш отклик получен.',
      msgDone: 'Отлично! Вы ответили на все вопросы. HR-менеджер свяжется с вами после рассмотрения результатов.',
      noCaptcha: false, sendEmail: true, description: '', createdAt: new Date().toISOString() };
    await applyAnketaFields(a, body);
    await S.upsert('anketas', { id: a.id, data: a });
    return j({ anketa: await anketaView(a) });
  }
  let mAnk = p.match(/^\/api\/anketas\/([\w-]+)$/);
  if (mAnk && me) {
    const a = await S.one('anketas', mAnk[1]);
    if (!a || a.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (m === 'GET') return j({ anketa: await anketaView(a) });
    if (m === 'PUT') {
      if (body.slug != null && slugify(body.slug) && (await prefixedSlug(me, body.slug, a.id)) !== a.slug) a.slug = await prefixedSlug(me, body.slug, a.id);
      await applyAnketaFields(a, body); await S.upsert('anketas', { id: a.id, data: a });
      return j({ anketa: await anketaView(a) });
    }
    if (m === 'DELETE') { await S.del('anketas', `id=eq.${a.id}`); return j({ ok: true }); }
  }
  // Публичная анкета + отклик
  let mAPub = p.match(/^\/api\/a\/([\w-]+)$/);
  if (mAPub && m === 'GET') {
    const a = (await S.select('anketas', `data->>slug=eq.${encodeURIComponent(mAPub[1])}&select=data`)).map(r => r.data)[0];
    if (!a) return j({ error: 'Анкета не найдена' }, 404);
    const owner = await S.one('users', a.userId);
    if (owner && owner.blocked === true) return j({ error: 'Ссылка недоступна' }, 404);
    const avac = a.vacancyId ? await S.one('vacancies', a.vacancyId) : null;
    const alang = avac && ['ru', 'pl', 'en'].includes(avac.lang) ? avac.lang : 'ru';
    return j({ anketa: { slug: a.slug, title: a.title, pageTitle: a.pageTitle || a.title, btnText: a.btnText || 'Откликнуться',
      description: a.description || '', noCaptcha: a.noCaptcha, hasTests: (a.tests || []).length > 0, lang: alang,
      company: owner ? owner.company : '', logo: owner && owner.settings ? owner.settings.logo : '' } });
  }
  let mApply = p.match(/^\/api\/a\/([\w-]+)\/apply$/);
  if (mApply && m === 'POST') {
    const a = (await S.select('anketas', `data->>slug=eq.${encodeURIComponent(mApply[1])}&select=data`)).map(r => r.data)[0];
    if (!a) return j({ error: 'Анкета не найдена' }, 404);
    const owner = await S.one('users', a.userId);
    if (owner && owner.blocked === true) return j({ error: 'Ссылка недоступна' }, 404);
    const email = String(body.email || '').trim();
    if (!email || !/.+@.+\..+/.test(email)) return j({ error: 'Укажите корректный email' }, 400);
    const avac = a.vacancyId ? await S.one('vacancies', a.vacancyId) : null;
    let cv = null;
    if (body.cvData) { const cvUrl = await storeMedia(body.cvData, body.cvName, 12); if (cvUrl) cv = { name: String(body.cvName || 'resume').slice(0, 120), url: cvUrl }; }
    const part = { id: uid(12), userId: a.userId, vacancyId: a.vacancyId || null, anketaId: a.id, src: String(body.src || '').slice(0, 60),
      name: String(body.name || '').trim(), surname: String(body.surname || '').trim(), email,
      sex: body.sex || '', age: body.age ? parseInt(body.age, 10) : null, tel: String(body.tel || '').trim(), city: String(body.city || '').trim(),
      stage: 'Новый', comment: 'Отклик через анкету «' + a.title + '»', color: '#FFFFFF', starred: false, cv, createdAt: new Date().toISOString() };
    await S.upsert('participants', { id: part.id, data: part });
    const links = [];
    const alang = avac ? (avac.lang || 'ru') : 'ru';
    // Тесты определяет ПРОЦЕСС найма вакансии. После отклика уходит только ПЕРВЫЙ тест;
    // остальные — автоворонкой (если включена), либо не уходят (если выключена).
    let seqTypes = [];
    if (avac) { const proc = processOf(avac);
      (proc.order || ['result', 'tools', 'logic', 'sales']).forEach(key => {
        if (key === 'result' || key === 'tools') { if (proc.stages[key] !== false) seqTypes.push(key); }
        else if (key === 'logic' || key === 'sales') { if (proc.optional && proc.optional[key]) seqTypes.push(key); }
      });
    }
    if (!seqTypes.length) seqTypes = orderTypes((a.tests || []).filter(t => ['result', 'tools', 'logic', 'sales'].includes(t)), owner || me, avac);
    const firstType = seqTypes[0];
    if (firstType) {
      { // баланс не бронируется — оплата при прохождении
        const code = shortCode(10);
        const test = { id: uid(12), participantId: part.id, userId: a.userId, type: firstType, status: 'sent', code, lang: alang,
          sentAt: new Date().toISOString(), startedAt: null, finishedAt: null, durationSec: null, answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false };
        await S.upsert('tests', { id: test.id, data: test });
        links.push({ type: firstType, title: testTitleOf(firstType), link: `${BASE}/t/${code}` });
      }
    }
    if (owner) await S.upsert('users', { id: owner.id, data: owner });
    try { if (owner) { const cand = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || 'кандидат'; await pushNotif(await nenv(), S, owner, 'cand_new', { title: 'Новый кандидат: ' + cand, body: (part.tel ? '📞 ' + part.tel + '\n' : '') + (part.email ? '✉️ ' + part.email + '\n' : '') + 'Отклик через анкету «' + a.title + '»' + (avac && avac.name ? '\nВакансия: ' + avac.name : ''), pid: part.id }); } } catch (_) {}
    // Автоворонка: звонок «первый контакт» при входе кандидата (если тумблер вкл + телефон + Vapi)
    try { if (owner && avac && part.tel) { const called = await aiCallForEdge(env, S, owner, part, avac, 'first'); if (called) await S.upsert('participants', { id: part.id, data: part }); } } catch (e) {}
    return j({ ok: true, links, msgApply: a.msgApply, msgDone: a.msgDone });
  }

  // ── УПРАВЛЕНИЕ ТЕСТАМИ (по кандидату / по тесту) ──
  // Язык кандидата (карточка): сохраняем и переводим ещё не начатые тесты — ссылка откроется на новом языке
  let mPLang = p.match(/^\/api\/participants\/([\w-]+)\/lang$/);
  if (mPLang && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mPLang[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Кандидат не найден' }, 404);
    if (!['ru', 'pl', 'en'].includes(body.lang)) return j({ error: 'Неверный язык' }, 400);
    part.lang = body.lang;
    await S.upsert('participants', { id: part.id, data: part });
    let updated = 0;
    for (const r of await S.select('tests', `participant_id=eq.${part.id}&select=data`)) {
      const t = r.data;
      if (t.type === 'knowledge' || t.startedAt || !['sent', 'queued'].includes(t.status) || t.lang === body.lang) continue;
      t.lang = body.lang; await S.upsert('tests', { id: t.id, data: t }); updated++;
    }
    return j({ ok: true, lang: part.lang, updated });
  }
  let mSendT = p.match(/^\/api\/participants\/([\w-]+)\/send-test$/);
  if (mSendT && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mSendT[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Кандидат не найден' }, 404);
    const type = body.type;
    if (!type || !['result', 'tools', 'logic', 'sales'].includes(type)) return j({ error: 'Неверный тип теста' }, 400);
    const code = shortCode(10);
    const pvac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
    // Язык: явно переданный → язык кандидата (карточка) → последнего теста → вакансии → ru
    const sLang = ['ru', 'pl', 'en'].includes(body.lang) ? body.lang
      : partLangOf(part, (await S.select('tests', `participant_id=eq.${part.id}&select=data`)).map(r => r.data), pvac);
    const test = { id: uid(12), participantId: part.id, userId: me.id, type, status: 'sent', code,
      lang: sLang, sentAt: new Date().toISOString(), startedAt: null, finishedAt: null, durationSec: null,
      answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false };
    await S.upsert('tests', { id: test.id, data: test });
    const link = `${BASE}/t/${code}`;
    const delivery = await notifyCandidate(env, me, part, test, pvac, link, testTitleOf(type));
    return j({ test: { id: test.id, type, title: testTitleOf(type), status: 'sent', code }, link, delivery, balance: publicUser(me) });
  }
  let mResend = p.match(/^\/api\/tests\/([\w-]+)\/resend$/);
  if (mResend && m === 'POST') {
    if (!me) return needAuth();
    const test = await S.one('tests', mResend[1]);
    if (!test || test.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (test.startedAt || test.status === 'done') return j({ error: 'Тест уже начат — повторная отправка не нужна' }, 400);
    test.sentAt = new Date().toISOString();
    await S.upsert('tests', { id: test.id, data: test });
    const rp = await S.one('participants', test.participantId);
    const rvac = rp && rp.vacancyId ? await S.one('vacancies', rp.vacancyId) : null;
    let delivery = null;
    if (rp) delivery = await notifyCandidate(env, me, rp, test, rvac, `${BASE}/t/${test.code}`, testTitleOf(test.type));
    return j({ ok: true, link: `${BASE}/t/${test.code}`, delivery });
  }
  let mDelT = p.match(/^\/api\/tests\/([\w-]+)$/);
  if (mDelT && m === 'DELETE') {
    if (!me) return needAuth();
    const test = await S.one('tests', mDelT[1]);
    if (!test || test.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (test.status === 'locked') { me.lockedCount = Math.max(0, (me.lockedCount || 0) - 1); await saveUser(me); }
    await S.del('tests', `id=eq.${test.id}`);
    return j({ ok: true, balance: publicUser(me) });
  }

  // ── ЗАЯВКИ НА ВАКАНСИЮ (requisitions) ──
  const reqView = async (r) => { const vac = r.vacancyId ? await S.one('vacancies', r.vacancyId) : null;
    return { id: r.id, code: r.code, status: r.status, lang: r.lang, form: r.form || {}, createdBy: r.createdBy,
      vacancyId: r.vacancyId || null, vacancyName: vac ? vac.name : null, position: (r.form && r.form.position) || '',
      createdAt: r.createdAt, submittedAt: r.submittedAt, approvedAt: r.approvedAt }; };
  if (p === '/api/requisitions' && m === 'GET') {
    if (!me) return needAuth();
    const rows = (await S.select('requisitions', `user_id=eq.${me.id}&select=data`)).map(r => r.data)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return j({ requisitions: await Promise.all(rows.map(reqView)) });
  }
  if (p === '/api/requisitions' && m === 'POST') {
    if (!me) return needAuth();
    const rlang = ['ru', 'pl', 'en'].includes(body.lang) ? body.lang : 'ru';
    const r = { id: uid(10), userId: me.id, code: shortCode(10), status: 'draft', lang: rlang,
      form: (typeof body.form === 'object' && body.form) ? body.form : {}, vacancyId: null,
      createdBy: 'hr', createdAt: new Date().toISOString(), submittedAt: null, approvedAt: null };
    await S.upsert('requisitions', { id: r.id, data: r });
    return j({ requisition: await reqView(r), link: `${BASE}/req/${r.code}` });
  }
  let mReq = p.match(/^\/api\/requisitions\/([\w-]+)$/);
  if (mReq && me) {
    const r = await S.one('requisitions', mReq[1]);
    if (!r || r.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (m === 'GET') {
      let analysis = null; try { analysis = air.requisitionAnalysis(r.form, lang); } catch (e) {}
      return j({ requisition: await reqView(r), link: `${BASE}/req/${r.code}`, analysis });
    }
    if (m === 'PUT') {
      if (body.form && typeof body.form === 'object') r.form = body.form;
      if (body.lang && ['ru', 'pl', 'en'].includes(body.lang)) r.lang = body.lang;
      if (body.status && ['draft', 'submitted', 'approved', 'rejected'].includes(body.status)) { r.status = body.status; if (r.status === 'approved') r.approvedAt = new Date().toISOString(); }
      await S.upsert('requisitions', { id: r.id, data: r });
      return j({ requisition: await reqView(r) });
    }
    if (m === 'DELETE') { await S.del('requisitions', `id=eq.${r.id}`); return j({ ok: true }); }
  }
  let mReqAppr = p.match(/^\/api\/requisitions\/([\w-]+)\/approve$/);
  if (mReqAppr && m === 'POST') {
    if (!me) return needAuth();
    const r = await S.one('requisitions', mReqAppr[1]);
    if (!r || r.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    r.status = 'approved'; r.approvedAt = new Date().toISOString();
    let sectionId = null;
    const secName = String((r.form && r.form.section) || '').trim();
    if (secName) {
      const secs = (await S.select('sections', `user_id=eq.${me.id}&select=data`)).map(x => x.data);
      let sec = secs.find(s => s.name.toLowerCase() === secName.toLowerCase());
      if (!sec) { sec = { id: uid(10), userId: me.id, name: secName, order: secs.length, createdAt: new Date().toISOString() }; await S.upsert('sections', { id: sec.id, data: sec }); }
      sectionId = sec.id;
    }
    let vac = r.vacancyId ? await S.one('vacancies', r.vacancyId) : null;
    if (!vac) {
      const cnt = (await S.select('vacancies', `user_id=eq.${me.id}&select=id`)).length;
      vac = { id: uid(10), userId: me.id, sectionId, name: (r.form && r.form.position) || 'Вакансия', lang: r.lang, order: cnt,
        createdAt: new Date().toISOString(), requisitionId: r.id, adText: '', adMode: 'manual', published: false,
        workflow: recruit.STAGE_KEYS.slice(), knowledge: { questions: [], passScore: 60 }, motivationQuestions: [] };
      await S.upsert('vacancies', { id: vac.id, data: vac }); r.vacancyId = vac.id;
    } else if (sectionId) { vac.sectionId = sectionId; await S.upsert('vacancies', { id: vac.id, data: vac }); }
    await S.upsert('requisitions', { id: r.id, data: r });
    return j({ requisition: await reqView(r), vacancyId: vac.id });
  }
  let mReqAd = p.match(/^\/api\/requisitions\/([\w-]+)\/generate-ad$/);
  if (mReqAd && m === 'POST') {
    if (!me) return needAuth();
    const r = await S.one('requisitions', mReqAd[1]);
    if (!r || r.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const adLang = ['ru', 'pl', 'en'].includes(body.lang) ? body.lang : r.lang;
    return j(await buildAdEdge(env, { form: r.form, lang: adLang, company: me.company, target: body.target, vacancyName: (r.form && r.form.position) || '' }, S));
  }
  // Генерация объявления на уровне вакансии (работает и без связанной заявки)
  let mVacAd = p.match(/^\/api\/vacancies\/([\w-]+)\/generate-ad$/);
  if (mVacAd && m === 'POST') {
    if (!me) return needAuth();
    const v = await S.one('vacancies', mVacAd[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const r = v.requisitionId ? await S.one('requisitions', v.requisitionId) : null;
    const form = (r && r.form) || { position: v.name };
    const adLang = ['ru', 'pl', 'en'].includes(body.lang) ? body.lang : (v.lang || 'ru');
    const out = await buildAdEdge(env, { form, lang: adLang, company: me.company, target: body.target, vacancyName: v.name }, S);
    v.adVariants = out.variants; v.adComment = out.comment; v.adText = out.adText; v.adMode = 'ai';
    await S.upsert('vacancies', { id: v.id, data: v });
    return j(out);
  }
  // Публичная заявка (руководитель по ссылке)
  let mReqPub = p.match(/^\/api\/req\/([\w-]+)$/);
  if (mReqPub) {
    const rows = await S.select('requisitions', `code=eq.${encodeURIComponent(mReqPub[1])}&select=data`);
    const r = rows[0] && rows[0].data;
    if (!r) return j({ error: 'Заявка не найдена' }, 404);
    if (m === 'GET') {
      const owner = await S.one('users', r.userId);
      return j({ requisition: { code: r.code, status: r.status, lang: r.lang, form: r.form || {},
        company: owner ? owner.company : '', logo: owner && owner.settings ? owner.settings.logo : '' } });
    }
    if (m === 'POST') {
      if (r.status === 'approved') return j({ error: 'Заявка утверждена — изменения вносит HR' }, 403);
      if (body && typeof body.form === 'object') r.form = body.form;
      r.status = 'submitted'; r.submittedAt = new Date().toISOString(); r.createdBy = 'manager';
      await S.upsert('requisitions', { id: r.id, data: r });
      return j({ ok: true });
    }
  }

  // ── РАЗМЕЩЕНИЯ ОБЪЯВЛЕНИЯ (placements) ──
  let mPlac = p.match(/^\/api\/vacancies\/([\w-]+)\/placements$/);
  if (mPlac && me) {
    const v = await S.one('vacancies', mPlac[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (m === 'GET') {
      const [pr, ar, tr] = await Promise.all([
        S.select('participants', `data->>vacancyId=eq.${v.id}&select=data`),
        S.select('anketas', `data->>vacancyId=eq.${v.id}&select=data`),
        S.select('tests', `user_id=eq.${me.id}&select=data`),
      ]);
      const parts = pr.map(r => r.data).filter(x => x.userId === me.id);
      const ank = ar.map(r => r.data).find(a => a.userId === me.id);
      const testsByPart = {};
      tr.map(r => r.data).forEach(tt => { (testsByPart[tt.participantId] = testsByPart[tt.participantId] || []).push(tt); });
      const statsFor = src => {
        const list = parts.filter(x => (x.src || '') === src);
        const st = { responses: list.length, result: 0, tools: 0, motivation: 0, knowledge: 0, hired: 0 };
        for (const x of list) {
          const wf = buildWorkflow(x, lang, v, testsByPart[x.id] || []);
          const done = k => { const s = wf.stages.find(y => y.key === k); return !!(s && (s.status === 'done' || s.done)); };
          if (done('result')) st.result++; if (done('tools')) st.tools++;
          if (done('motivation')) st.motivation++; if (done('knowledge')) st.knowledge++;
          if (wf.decision === 'hired' || wf.column === 'hired') st.hired++;
        }
        st.conversion = st.responses ? Math.round(100 * st.hired / st.responses) : 0;
        return st;
      };
      const placements = Array.isArray(v.placements) ? v.placements : [];
      return j({ placements: placements.map(pl => ({ ...pl,
        link: ank ? `${BASE}/a/${ank.slug}?src=${encodeURIComponent(pl.src)}` : (pl.url || ''),
        stats: statsFor(pl.src) })) });
    }
    if (m === 'POST') {
      const portal = String(body.portal || '').slice(0, 120).trim();
      if (!portal) return j({ error: 'Укажите портал (где размещено)' }, 400);
      const pl = { id: uid(8), portal, title: String(body.title || '').slice(0, 200), url: String(body.url || '').slice(0, 1000),
        src: (slugify(portal) || 'src') + '-' + shortCode(4).toLowerCase(), createdAt: new Date().toISOString() };
      if (!Array.isArray(v.placements)) v.placements = [];
      v.placements.push(pl);
      await S.upsert('vacancies', { id: v.id, data: v });
      return j({ placement: pl });
    }
  }
  let mPlacDel = p.match(/^\/api\/vacancies\/([\w-]+)\/placements\/([\w-]+)$/);
  if (mPlacDel && me && m === 'DELETE') {
    const v = await S.one('vacancies', mPlacDel[1]);
    if (!v || v.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    v.placements = (Array.isArray(v.placements) ? v.placements : []).filter(x => x.id !== mPlacDel[2]);
    await S.upsert('vacancies', { id: v.id, data: v });
    return j({ ok: true });
  }

  // ── WORKFLOW кандидата ──
  let mWf = p.match(/^\/api\/participants\/([\w-]+)\/workflow$/);
  if (mWf && m === 'GET') {
    if (!me) return needAuth();
    const part = await S.one('participants', mWf[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const vac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
    const tests = (await S.select('tests', `participant_id=eq.${part.id}&select=data`)).map(r => r.data);
    const wf = buildWorkflow(part, lang, vac, tests);
    // Реальный ИИ-анализ результатов (Claude), кэш на записи теста; клиент рендерит как обычный analysis.
    try {
      const tgt = vac && (vac.target || (processOf(vac) || {}).target);
      const targetLabel = tgt === 'executor' ? 'Дуер (стабильность, исполнитель)' : (tgt ? 'Виннер (нацелен на результат)' : null);
      const allStages = [...(wf.stages || []), ...(wf.optional || [])];
      const dirty = await enrichWorkflowAI(env, { stages: allStages, tests, lang, target: targetLabel, vacName: vac ? vac.name : '' });
      for (const id of dirty) { const t = tests.find(x => x.id === id); if (t) await S.upsert('tests', { id: t.id, data: t }); }
    } catch (e) { /* ИИ не критичен — остаётся эвристика */ }
    return j({ participant: await participantView(part), stages: wf.stages, decision: wf.decision,
      autoDecision: wf.autoDecision, column: wf.column, columnTitle: kanbanColTitle(wf.column, lang), optional: wf.optional,
      finalReady: wf.finalReady, finalAnalysis: wf.finalAnalysis, aiSteps: wf.aiSteps || {},
      interviews: (part.workflow && part.workflow.interviews) || [] });
  }
  // Финальный ИИ-анализ кандидата (по всем этапам + заявка + объявление)
  let mFinal = p.match(/^\/api\/participants\/([\w-]+)\/final-analysis$/);
  if (mFinal && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mFinal[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const vac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
    const aLang = (vac && vac.lang) || 'ru';
    const tests = (await S.select('tests', `participant_id=eq.${part.id}&select=data`)).map(r => r.data);
    const wf = buildWorkflow(part, aLang, vac, tests);
    const r0 = vac && vac.requisitionId ? await S.one('requisitions', vac.requisitionId) : null;
    try {
      const result = await finalAssessAI(env, {
        lang: aLang, candidate: { name: part.name, surname: part.surname, age: part.age, city: part.city },
        form: (r0 && r0.form) || { position: vac ? vac.name : '' },
        ad: (vac && vac.adText) || '', stages: wf.stages, optional: wf.optional, autoDecision: wf.autoDecision,
      });
      part.workflow = part.workflow || {};
      part.workflow.finalAnalysis = Object.assign({}, result, { at: new Date().toISOString(), by: 'ai' });
      await S.upsert('participants', { id: part.id, data: part });
      return j({ finalAnalysis: part.workflow.finalAnalysis });
    } catch (e) { if (isBillingError(e && e.message)) { try { await alertAdminsBilling(env, S, String(e.message || e)); } catch (_) {} } return j({ error: isBillingError(e && e.message) ? AI_BUSY_TEXT : 'ИИ-анализ: ' + (e.message || 'ошибка'), code: isBillingError(e && e.message) ? 'ai_unavailable' : undefined }, 502); }
  }

  // ── ФОНОВЫЙ ДРАЙВЕР расшифровок (для cron-воркера): без сессии, по общему секрету DRIVE_SECRET.
  // Находит зависшие «pending» расшифровки (старше 90с) и догоняет ОДНУ за вызов синхронно.
  if (p === '/api/internal/decode-drive' && m === 'POST') {
    if (!env.DRIVE_SECRET || (body && body.secret) !== env.DRIVE_SECRET) return j({ error: 'forbidden' }, 403);
    const kinds = ['full', 'manual', 'presentation', 'productivity'];
    for (const k of kinds) {
      let rows = [];
      try { rows = await S.select('tests', `data->decodes->${k}->>status=eq.pending&select=id,data&limit=8`); } catch (_) { rows = []; }
      for (const row of rows) {
        const t = row.data || row; const s = t.decodes && t.decodes[k];
        if (!s || s.status !== 'pending') continue;
        const ageMs = s.startedAt ? Date.now() - new Date(s.startedAt).getTime() : Infinity;
        if (ageMs <= 90000) continue; // ещё может генериться под запросом клиента
        const attempts = (s.attempts || 0) + 1;
        if (attempts > 5) { t.decodes[k] = { status: 'error', error: 'Не удалось сгенерировать (фон).', doneAt: new Date().toISOString(), lang: s.lang, attempts }; await S.upsert('tests', { id: t.id, data: t }); continue; }
        t.decodes[k] = { status: 'pending', startedAt: new Date().toISOString(), lang: s.lang, attempts };
        await S.upsert('tests', { id: t.id, data: t });
        const gp = runDecodeBackground(env, S, t.id, k, s.lang);
        if (exec && typeof exec.waitUntil === 'function') exec.waitUntil(gp);
        try { await gp; } catch (_) {}
        return j({ driven: true, testId: t.id, kind: k });
      }
    }
    return j({ driven: false });
  }

  // ── AI-расшифровки тестов (decode) ──
  {
    const langOf = () => ['ru', 'pl', 'en'].includes(url.searchParams.get('lang')) ? url.searchParams.get('lang') : (['ru', 'pl', 'en'].includes(body && body.lang) ? body.lang : 'ru');
    const ownTest = async (id) => { const t = await S.one('tests', id); return t && t.userId === (me && me.id) && t.status !== 'locked' ? t : null; }; // закрытый (неоплаченный) результат — недоступен
    // Статус расшифровок теста + контекст вакансии
    let mDecGet = p.match(/^\/api\/decode\/([\w-]+)$/);
    if (mDecGet && m === 'GET') {
      if (!me) return needAuth();
      const test = await ownTest(mDecGet[1]); if (!test) return j({ error: 'Не найдено' }, 404);
      // Само-восстановление зависшего «pending»: если генерация висит дольше 130с, значит её драйвер
      // (POST или предыдущий опрос) оборвался — клиент ушёл со страницы или CF прервал запрос. Вместо
      // пометки ошибкой ДОГОНЯЕМ генерацию прямо в этом запросе опроса: клиент ждёт ответа, поэтому CF
      // держит воркер активным до конца. Свежий startedAt не даёт параллельным опросам дублировать запуск.
      if (test.decodes) {
        let staleChanged = false;
        for (const k of Object.keys(test.decodes)) {
          const s = test.decodes[k];
          if (!s || s.status !== 'pending') continue;
          const ageMs = s.startedAt ? Date.now() - new Date(s.startedAt).getTime() : Infinity;
          if (ageMs <= 180000) continue; // генерация ещё может идти под другим запросом (до ~2.5 мин) — не дублируем
          const attempts = (s.attempts || 0) + 1;
          if (attempts > 4) {
            test.decodes[k] = { status: 'error', error: 'Не удалось сгенерировать после нескольких попыток — попробуйте позже.', doneAt: new Date().toISOString(), lang: s.lang, attempts };
            staleChanged = true;
            continue;
          }
          test.decodes[k] = { status: 'pending', startedAt: new Date().toISOString(), lang: s.lang, attempts };
          try { await S.upsert('tests', { id: test.id, data: test }); } catch (_) {}
          const gp = runDecodeBackground(env, S, test.id, k, s.lang);
          if (exec && typeof exec.waitUntil === 'function') exec.waitUntil(gp);
          try { await gp; } catch (_) {}
          const after2 = await S.one('tests', test.id);
          if (after2 && after2.decodes) { test.decodes = after2.decodes; }
        }
        if (staleChanged) { try { await S.upsert('tests', { id: test.id, data: test }); } catch (_) {} }
      }
      const ctx = await decodeVacCtx(env, S, test);
      const kinds = decodeKindsForType(test.type); const states = {};
      const creditsOut = await credits.isOut(S);
      for (const k of kinds) {
        const dk = test.decodes && test.decodes[k];
        const billErr = dk && dk.status === 'error' && (dk.code === 'ai_unavailable' || isBillingError(dk.error));
        // Ошибка из-за кредитов: после пополнения кнопка снова «сгенерировать» (покупка уже есть); пока нет — «технические работы».
        states[k] = !dk ? { status: 'none' } : billErr ? (creditsOut ? { status: 'error', code: 'ai_unavailable', error: AI_BUSY_TEXT } : { status: 'none' }) : { status: dk.status, error: dk.error, truncated: dk.truncated };
      }
      return j({ type: test.type, kinds, states, hasChat: test.type === 'tools', chatCount: (test.aiChat || []).length, apiConfigured: aidec.hasApiKey(env), purchases: test.purchases || {}, prices: AI_FEATURE_PRICES, seq: AI_FEATURE_SEQ, context: { candidate: ctx.candidate, vacancy: ctx.vacName, roleType: ctx.roleType, duties: ctx.duties } });
    }
    // Сохранить контекст вакансии
    let mDecCtx = p.match(/^\/api\/decode\/([\w-]+)\/context$/);
    if (mDecCtx && m === 'POST') {
      if (!me) return needAuth();
      const test = await ownTest(mDecCtx[1]); if (!test) return j({ error: 'Не найдено' }, 404);
      test.decodeContext = test.decodeContext || {};
      if (typeof body.vacName === 'string') test.decodeContext.vacName = body.vacName.slice(0, 300);
      if (['lead', 'rank', ''].includes(body.roleType)) test.decodeContext.roleType = body.roleType;
      if (typeof body.duties === 'string') test.decodeContext.duties = body.duties.slice(0, 4000);
      await S.upsert('tests', { id: test.id, data: test });
      const c = test.decodeContext;
      return j({ ok: true, context: { vacancy: c.vacName || '', roleType: c.roleType || '', duties: c.duties || '' } });
    }
    // Покупка платной AI-функции (списывает тесты с баланса)
    let mDecBuy = p.match(/^\/api\/decode\/([\w-]+)\/purchase\/([a-z]+)$/);
    if (mDecBuy && m === 'POST') {
      if (!me) return needAuth();
      const test = await ownTest(mDecBuy[1]); if (!test) return j({ error: 'Не найдено' }, 404);
      const feature = mDecBuy[2];
      const price = AI_FEATURE_PRICES[feature];
      if (price == null) return j({ error: 'Неизвестная функция' }, 400);
      const allowed = test.type === 'tools' ? ['full', 'manual', 'presentation', 'chat'] : test.type === 'result' ? ['productivity'] : [];
      if (!allowed.includes(feature)) return j({ error: 'Функция недоступна для этого теста' }, 400);
      test.purchases = test.purchases || {};
      if (test.purchases[feature]) return j({ ok: true, alreadyOwned: true, purchases: test.purchases, balance: publicUser(me) });
      const si = AI_FEATURE_SEQ.indexOf(feature);
      if (si > 0) { const prev = AI_FEATURE_SEQ[si - 1]; if (!test.purchases[prev]) return j({ error: 'Сначала купите предыдущую функцию', needPrev: prev }, 409); }
      expireBalance(me);
      const avail = (me.balanceTotal || 0) - (me.balancePending || 0);
      if (avail < price) return j({ error: `Недостаточно тестов на балансе (нужно ${price}, доступно ${avail})`, insufficient: true }, 400);
      me.balanceTotal = Math.max(0, (me.balanceTotal || 0) - price);
      spendLots(me, price);
      await saveUser(me);
      try {
        const FEAT_HUMAN = { full: 'Полная расшифровка', manual: 'Инструкция по эксплуатации кандидата', presentation: 'Повышение эффективности кандидата', chat: 'Чат «Узнать о кандидате»', productivity: 'Расшифровка «Резалт»' };
        await logBalance(me, -price, 'ai_feature', { testId: test.id, feature, comment: `ИИ-функция: ${FEAT_HUMAN[feature] || feature}` });
      } catch (_) {}
      test.purchases[feature] = true;
      await S.upsert('tests', { id: test.id, data: test });
      return j({ ok: true, purchases: test.purchases, balance: publicUser(me) });
    }
    // Чат «Уточнить» (Тулс)
    let mDecChat = p.match(/^\/api\/decode\/([\w-]+)\/chat$/);
    if (mDecChat && m === 'GET') { if (!me) return needAuth(); const test = await ownTest(mDecChat[1]); if (!test) return j({ error: 'Не найдено' }, 404); return j({ history: test.aiChat || [], apiConfigured: aidec.hasApiKey(env) }); }
    if (mDecChat && m === 'POST') {
      if (!me) return needAuth();
      const test = await ownTest(mDecChat[1]); if (!test) return j({ error: 'Не найдено' }, 404);
      if (test.type !== 'tools') return j({ error: 'Чат доступен для теста «Тулс»' }, 400);
      if (!aidec.hasApiKey(env)) return j({ error: 'AI не настроен: ANTHROPIC_API_KEY' }, 503);
      if (!featureOwnedT(test, 'chat')) return j({ error: 'Функция не куплена', needPurchase: true, feature: 'chat' }, 402);
      const message = String(body.message || '').trim(); if (!message) return j({ error: 'Пустой вопрос' }, 400);
      const lang = langOf(); const ctx = await decodeVacCtx(env, S, test);
      const part = await S.one('participants', test.participantId); const result = computeResult(test, part);
      let dossier = ''; try { dossier = await buildCandidateDossier(env, S, test, ctx, lang); } catch (_) {}
      try {
        const history = (test.aiChat || []).map(mm => ({ role: mm.role, content: mm.content }));
        const out = await aidec.runChat(env, { history, message, ctx, result, lang, dossier });
        test.aiChat = test.aiChat || [];
        test.aiChat.push({ role: 'user', content: message, at: new Date().toISOString() });
        test.aiChat.push({ role: 'assistant', content: out.answer, at: new Date().toISOString() });
        if (test.aiChat.length > 60) test.aiChat = test.aiChat.slice(-60);
        await S.upsert('tests', { id: test.id, data: test });
        return j({ answer: out.answer });
      } catch (e) { if (isBillingError(e && e.message)) { try { await alertAdminsBilling(env, S, String(e.message || e)); } catch (_) {} } return j({ error: isBillingError(e && e.message) ? AI_BUSY_TEXT : 'AI: ' + (e.message || 'ошибка'), code: isBillingError(e && e.message) ? 'ai_unavailable' : undefined }, 502); }
    }
    // Публичная ссылка на расшифровку: создать/получить/отозвать токен (действует 30 дней) — только владелец.
    let mDecShare = p.match(/^\/api\/decode\/([\w-]+)\/([a-z]+)\/share$/);
    if (mDecShare && m === 'POST') {
      if (!me) return needAuth();
      const test = await ownTest(mDecShare[1]); if (!test) return j({ error: 'Не найдено' }, 404);
      const kind = mDecShare[2];
      if (!decodeKindsForType(test.type).includes(kind)) return j({ error: 'Недопустимо' }, 400);
      const st = test.decodes && test.decodes[kind];
      if (!st || st.status !== 'done') return j({ error: 'Расшифровка не готова' }, 409);
      test.decodeShares = test.decodeShares || {};
      if (body && body.revoke) { delete test.decodeShares[kind]; await S.upsert('tests', { id: test.id, data: test }); return j({ ok: true, revoked: true }); }
      let sh = test.decodeShares[kind];
      if (!sh || !sh.token) { sh = { token: uid(10), createdAt: new Date().toISOString() }; test.decodeShares[kind] = sh; await S.upsert('tests', { id: test.id, data: test }); }
      const base = (env.BASE_URL || url.origin).replace(/\/+$/, '');
      return j({ ok: true, url: `${base}/rd/${test.id}.${kind}.${sh.token}`, token: sh.token });
    }
    // Отправить ссылку на расшифровку по SMS — только владелец.
    let mDecSms = p.match(/^\/api\/decode\/([\w-]+)\/([a-z]+)\/share\/sms$/);
    if (mDecSms && m === 'POST') {
      if (!me) return needAuth();
      const test = await ownTest(mDecSms[1]); if (!test) return j({ error: 'Не найдено' }, 404);
      const kind = mDecSms[2];
      const to = String((body && body.to) || '').replace(/[^\d+]/g, '');
      if (to.replace(/\D/g, '').length < 9) return j({ error: 'Некорректный номер' }, 400);
      test.decodeShares = test.decodeShares || {};
      let sh = test.decodeShares[kind];
      if (!sh || !sh.token) { sh = { token: uid(10), createdAt: new Date().toISOString() }; test.decodeShares[kind] = sh; await S.upsert('tests', { id: test.id, data: test }); }
      const base = (env.BASE_URL || url.origin).replace(/\/+$/, '');
      const shareUrl = `${base}/rd/${test.id}.${kind}.${sh.token}`;
      if (!env.SMSAPI_TOKEN) return j({ error: 'SMS не настроен' }, 503);
      try {
        const pr = new URLSearchParams({ to, message: 'HR PRO AI — расшифровка теста кандидата: ' + shareUrl, format: 'json', encoding: 'utf-8', from: env.SMSAPI_FROM || 'HR-PRO.AI' });
        const rr = await fetch(((env.SMSAPI_ENDPOINT || 'https://api.smsapi.pl').replace(/\/+$/, '')) + '/sms.do', { method: 'POST', headers: { Authorization: 'Bearer ' + env.SMSAPI_TOKEN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: pr.toString() });
        const rd = await rr.json().catch(() => ({}));
        if (rr.ok && !rd.error) return j({ ok: true });
        return j({ error: (rd && (rd.message || rd.error)) || 'SMSAPI error' }, 502);
      } catch (e) { return j({ error: String((e && e.message) || e) }, 502); }
    }
    // Запуск генерации расшифровки (kind: productivity|full|manual|presentation)
    let mDecRun = p.match(/^\/api\/decode\/([\w-]+)\/([a-z]+)$/);
    if (mDecRun && m === 'POST') {
      if (!me) return needAuth();
      const test = await ownTest(mDecRun[1]); if (!test) return j({ error: 'Не найдено' }, 404);
      const kind = mDecRun[2];
      if (!decodeKindsForType(test.type).includes(kind)) return j({ error: 'Недопустимый тип расшифровки' }, 400);
      if (!aidec.hasApiKey(env)) return j({ error: 'AI не настроен: ANTHROPIC_API_KEY' }, 503);
      if (!featureOwnedT(test, kind)) return j({ error: 'Функция не куплена', needPurchase: true, feature: kind }, 402);
      const ctx = await decodeVacCtx(env, S, test);
      if (!ctx.roleType || !ctx.vacName || !ctx.duties) return j({ error: 'Заполните контекст вакансии (вакансия, тип должности, обязанности)' }, 422);
      const cur = test.decodes && test.decodes[kind];
      const forced = !!(body && body.regenerate);
      const stalePending = cur && cur.status === 'pending' && (!cur.startedAt || Date.now() - new Date(cur.startedAt).getTime() > 5 * 60000);
      // Явный regenerate форсирует свежий прогон даже поверх pending/done: иначе прерванная генерация
      // (клиент оборвал длинный запрос → запись зависла на pending) блокирует повтор до истечения stale.
      if (cur && cur.status === 'pending' && !stalePending && !forced) return j({ status: 'pending' });
      if (cur && cur.status === 'done' && !forced) return j({ status: 'done' });
      const lang = langOf();
      // Сразу помечаем pending+startedAt, чтобы опрос показывал «генерируется…» и подсветил кнопку зелёным по готовности.
      try { const pre = await S.one('tests', test.id) || test; pre.decodes = pre.decodes || {}; pre.decodes[kind] = { status: 'pending', startedAt: new Date().toISOString(), lang }; await S.upsert('tests', { id: pre.id, data: pre }); } catch (_) {}
      // Генерация синхронно — клиентское соединение держит воркер активным столько, сколько ждёт браузер
      // (fetch в startDecode держит запрос ~40–60с, потоковый вызов Claude не даёт idle-таймауту сработать).
      // waitUntil как подстраховка: если ответ вернётся раньше, CF докрутит промис в фоне. Раньше пробовали
      // чистый waitUntil без ожидания — Cloudflare убивал фон-задачу после отдачи ответа (короткий бюджет),
      // и запись зависала на pending → error. Быстрая модель (Sonnet) укладывается в окно клиентского запроса.
      const genPromise = runDecodeBackground(env, S, test.id, kind, lang);
      if (exec && typeof exec.waitUntil === 'function') exec.waitUntil(genPromise);
      await genPromise;
      const after = await S.one('tests', test.id);
      const stt = after && after.decodes && after.decodes[kind];
      if (stt && stt.status === 'error') return j({ error: stt.error || 'Ошибка генерации' }, 502);
      return j({ status: (stt && stt.status) || 'done' });
    }
  }

  let mCol = p.match(/^\/api\/participants\/([\w-]+)\/column$/);
  if (mCol && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mCol[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    part.workflow = part.workflow || {};
    const col = body.column;
    const validCol = c => KANBAN_COLS.includes(c) || /^opt:(logic|sales)$/.test(c) || /^knowledge:[\w-]+$/.test(c);
    if (col === null || col === 'auto') { delete part.workflow.column; }
    else if (typeof col === 'string' && validCol(col)) {
      part.workflow.column = col;
      if (col === 'hired') part.workflow.decision = 'hired';
      else if (col === 'rejected') part.workflow.decision = 'rejected';
      else if (part.workflow.decision) part.workflow.decision = null;
    } else return j({ error: 'Неверная колонка' }, 400);
    await S.upsert('participants', { id: part.id, data: part });
    if (col === 'hired' || col === 'rejected') {
      try { const cand = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || 'кандидат'; const vc = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null; await pushNotif(await nenv(), S, me, 'decision', { title: (col === 'hired' ? '✅ Кандидат принят: ' : '❌ Кандидат отклонён: ') + cand, body: (part.tel ? '📞 ' + part.tel + '\n' : '') + (part.email ? '✉️ ' + part.email + '\n' : '') + (vc && vc.name ? 'Вакансия: ' + vc.name : ''), pid: part.id }); } catch (_) {}
    } else if (typeof col === 'string' && col && col !== 'new') {
      try { const cand = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || 'кандидат'; const vc = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null; const stTitle = kanbanColTitle(col, (vc && vc.lang) || 'ru'); await pushNotif(await nenv(), S, me, 'stage_change', { title: 'Смена этапа: ' + cand, body: (part.tel ? '📞 ' + part.tel + '\n' : '') + (part.email ? '✉️ ' + part.email + '\n' : '') + 'Этап: ' + stTitle + (vc && vc.name ? '\nВакансия: ' + vc.name : ''), pid: part.id }); } catch (_) {}
    }
    // Письмо кандидату при смене статуса (не критично — не ломаем ответ при ошибке).
    // Шаблоны статусов: rejected/interview/reserve/accepted. Из kanban-колонки мапим только те,
    // что имеют явный смысл уведомления: rejected→rejected, hired→accepted.
    try {
      const STATUS_MAIL = { rejected: 'rejected', hired: 'accepted' };
      const statusKey = STATUS_MAIL[col];
      const resendKey = env.RESEND_API_KEY;
      const unsubbed = Array.isArray(env.__unsub) && env.__unsub.includes(String(part.email || '').toLowerCase());
      if (statusKey && part.email && resendKey && !unsubbed) {
        const vac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
        const mailLang = (vac && vac.lang) || 'ru';
        const gsCol = await settings();
        const pick = (mt) => mt && mt.status && mt.status[statusKey] && (mt.status[statusKey][mailLang] || mt.status[statusKey].ru);
        const defStatus = MAIL_DEF_STATUS[statusKey] && (MAIL_DEF_STATUS[statusKey][mailLang] || MAIL_DEF_STATUS[statusKey].ru);
        const tpl = pick(me.settings && me.settings.mailTemplates) || pick(gsCol.defaultMailTemplates) || defStatus;
        if (tpl && (tpl.subject || tpl.body)) {
          const name = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email;
          const iv = (part.workflow.interviews || [])[0];
          const vars = { name, candidate: name, client: me.name || '', company: me.company || '',
            vac: vac ? vac.name : '', vacancy: vac ? vac.name : '', phone: part.tel || '',
            date_interview: (iv && (iv.at || iv.date)) || '', id_part: part.id, link: '', button_link: '' };
          const fill = str => String(str || '')
            .replace(/\$(\w+)\$/g, (m2, k) => (vars[k] != null ? vars[k] : m2))
            .replace(/\{(\w+)\}/g, (m2, k) => (vars[k] != null ? vars[k] : m2));
          const base = (env.BASE_URL || 'https://hr-pro.ai').replace(/\/+$/, '');
          const tok = await unsubToken(env.SECRET, part.email);
          const unsubUrl = `${base}/unsubscribe?e=${btoa(String(part.email).toLowerCase())}&t=${tok}&lang=${mailLang}`;
          const subject = fill(tpl.subject) || (me.company || 'HR PRO AI');
          const html = wrapEmailEdge({ lang: mailLang, baseUrl: base, unsubUrl, subject,
            bodyHtml: fill(tpl.body).replace(/\n/g, '<br>') });
          await fetch('https://api.resend.com/emails', {
            method: 'POST', headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [part.email], subject, html }),
          });
        }
      }
    } catch (e) { /* письмо о статусе не критично */ }
    return j({ ok: true });
  }
  // Принудительный запуск ИИ-звонка шага (кнопка «Позвонить сейчас» в карточке): игнорирует рабочее окно.
  let mCallNow = p.match(/^\/api\/participants\/([\w-]+)\/ai-call-now$/);
  if (mCallNow && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mCallNow[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const kind = String(body.kind || '');
    if (!AI_CALL_KINDS.includes(kind)) return j({ error: 'Неизвестный шаг звонка' }, 400);
    if (!vapiConfigured(env)) return j({ error: 'ИИ-звонки не настроены (Vapi)' }, 400);
    const vac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
    if (!vac) return j({ error: 'Кандидат не привязан к вакансии' }, 400);
    if (!aiCallEnabled(part, processOf(vac), kind)) return j({ error: 'Звонок этого шага выключен' }, 400);
    part.workflow = part.workflow || {};
    if (kind === 'references') {
      // Референсы: звоним всем несобранным контактам руководителей (как в воронке, но немедленно)
      const lang = vac.lang || 'ru';
      const allTests = (await S.select('tests', `participant_id=eq.${part.id}&select=data`)).map(r => r.data);
      const wf = buildWorkflow(part, lang, vac, allTests);
      const refStage = (wf.stages || []).find(s => s.key === 'references');
      const refs = (refStage && refStage.refs) || [];
      if (!refs.length) return j({ error: 'Нет контактов руководителей (даёт пройденный «Резалт»)' }, 400);
      const cand = ((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || 'кандидат';
      const allV = (await S.select('vacancies', `user_id=eq.${me.id}&select=data`)).map(r => r.data);
      const cfg = resolveAiCallCfg(allV, me.id, vac);
      part.workflow.references = part.workflow.references || {}; part.workflow.references.multi = part.workflow.references.multi || {};
      let started = 0, lastErr = '';
      for (const rf of refs) {
        const c = rf && rf.contact; const ri = rf.i != null ? rf.i : refs.indexOf(rf);
        if (rf.done || (rf.aiStatus === 'calling') || !(c && c.phone)) continue;
        const iv = buildRefInterview({ candidateName: cand, vacancyName: vac.name, contact: c, lang, company: me.company || '',
          recruiter: [me.name, me.surname].filter(Boolean).join(' '), agentName: cfg.agentName || '' });
        const supervisor = [c.name, c.surname].filter(Boolean).join(' ').trim();
        const vars = { candidate: cand, supervisor, company: me.company || '', language: lang, agent_name: cfg.agentName || aiCallPrompts.agentName(lang) };
        try {
          const r = await callLog.startCall(env, part, { kind: 'references', refIndex: ri, to: c.phone, lang, task: iv.systemPrompt,
            firstMessage: iv.firstMessage, structuredDataSchema: iv.structuredDataSchema, summaryPrompt: iv.summaryPrompt, vars, maxDurationMin: cfg.maxDurationMin });
          if (r && !r.skipped) { part.workflow.references.multi[ri] = Object.assign({}, part.workflow.references.multi[ri], { aiCall: { callId: r.callId, status: 'calling', startedAt: new Date().toISOString(), entryId: r.entry.id } }); started++; }
          else if (r && r.skipped) lastErr = r.reason || '';
        } catch (e) { lastErr = e.message; }
      }
      if (!started) return j({ error: 'Не удалось запустить: ' + (lastErr || 'некому звонить (нет телефонов или всё собрано)') }, 400);
      part.workflow._refsAiStarted = true; part.callsActive = true;
      await S.upsert('participants', { id: part.id, data: part });
      return j({ ok: true, started });
    }
    if (!part.tel) return j({ error: 'У кандидата нет телефона' }, 400);
    const q = part.workflow.callQueue || [];
    const item = q.find(it => it.kind === kind && !['done', 'failed', 'stopped'].includes(it.status));
    if (item && item.status === 'calling') return j({ error: 'Звонок уже идёт' }, 400);
    if (item) {
      // уже запланирован — разместить немедленно
      const r = await callSched.placeNow(env, part, item);
      if (r && r.skipped) { await S.upsert('participants', { id: part.id, data: part }); return j({ error: 'Не удалось запустить: ' + (r.reason || 'ошибка размещения') }, 400); }
    } else {
      const called = await aiCallForEdge(env, S, me, part, vac, kind, { force: true });
      if (!called) return j({ error: 'Не удалось запустить звонок' }, 400);
      const it2 = (part.workflow.callQueue || []).find(x => x.kind === kind && !['done', 'failed', 'stopped'].includes(x.status));
      if (it2 && it2.status === 'pending' && it2.lastReason) { await S.upsert('participants', { id: part.id, data: part }); return j({ error: 'Не удалось запустить: ' + it2.lastReason }, 400); }
    }
    await S.upsert('participants', { id: part.id, data: part });
    return j({ ok: true });
  }
  let mGate = p.match(/^\/api\/participants\/([\w-]+)\/gate$/);
  if (mGate && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mGate[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    part.workflow = part.workflow || {}; part.workflow.gates = part.workflow.gates || {}; part.workflow.skipped = part.workflow.skipped || {};
    const { stage, passed, skip, decision } = body;
    if (stage && (recruit.STAGE_KEYS.includes(stage) || /^opt:(logic|sales)$/.test(stage))) {
      if (skip === true) { part.workflow.skipped[stage] = true; delete part.workflow.gates[stage]; }
      else if (skip === false) delete part.workflow.skipped[stage];
      else if (recruit.STAGE_KEYS.includes(stage)) {
        if (passed === null) { delete part.workflow.gates[stage]; delete part.workflow.skipped[stage]; }
        else part.workflow.gates[stage] = !!passed;
      }
    }
    if (decision !== undefined) part.workflow.decision = ['hired', 'rejected'].includes(decision) ? decision : null;
    // Пер-кандидатный тумблер ИИ-звонка шага: {aiCall: kind, on: true|false} — оверрайд настроек вакансии
    if (body.aiCall && AI_CALL_KINDS.includes(body.aiCall)) {
      part.workflow.aiCallsOff = part.workflow.aiCallsOff || {};
      if (body.on === false) {
        part.workflow.aiCallsOff[body.aiCall] = true;
        // назначенные, но ещё не начатые звонки этого шага — останавливаем
        (part.workflow.callQueue || []).forEach(it => { if (it.kind === body.aiCall && it.status === 'pending') { it.status = 'stopped'; it.lastReason = 'шаг выключен в карточке'; } });
      } else delete part.workflow.aiCallsOff[body.aiCall];
    }
    await S.upsert('participants', { id: part.id, data: part });
    try { const fvac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null; if (fvac && processOf(fvac).auto) await runFunnelEdge(part, fvac, me); } catch (_) {}
    return j({ ok: true, workflow: part.workflow });
  }
  let mMot = p.match(/^\/api\/participants\/([\w-]+)\/motivation$/);
  if (mMot && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mMot[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    part.workflow = part.workflow || {};
    const level = body.level;
    part.workflow.motivation = { level: recruit.MOTIVATION_LEVELS.some(x => x.key === level) ? level : null,
      answers: body.answers || {}, notes: String(body.notes || '').slice(0, 4000), at: new Date().toISOString() };
    await S.upsert('participants', { id: part.id, data: part });
    try { const fvac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null; if (fvac && processOf(fvac).auto) await runFunnelEdge(part, fvac, me); } catch (_) {}
    return j({ ok: true, motivation: part.workflow.motivation });
  }
  let mRef = p.match(/^\/api\/participants\/([\w-]+)\/references$/);
  if (mRef && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mRef[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    part.workflow = part.workflow || {}; part.workflow.references = part.workflow.references || {};
    const idx = body.refIndex;
    if (idx != null && idx !== '') {
      part.workflow.references.multi = part.workflow.references.multi || {};
      part.workflow.references.multi[idx] = { answers: body.answers || {}, at: new Date().toISOString() };
    } else {
      part.workflow.references.answers = body.answers || {};
      part.workflow.references.at = new Date().toISOString();
    }
    await S.upsert('participants', { id: part.id, data: part });
    try { const fvac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null; if (fvac && processOf(fvac).auto) await runFunnelEdge(part, fvac, me); } catch (_) {}
    return j({ ok: true, references: part.workflow.references });
  }
  let mInt = p.match(/^\/api\/participants\/([\w-]+)\/interviews$/);
  if (mInt && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mInt[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    part.workflow = part.workflow || {}; part.workflow.interviews = part.workflow.interviews || [];
    const iv = { id: uid(8), createdAt: new Date().toISOString(), date: '', participants: '', impressions: '', scores: '', questions: '', notes: '' };
    part.workflow.interviews.push(iv);
    part.stage = 'Собеседование';
    await S.upsert('participants', { id: part.id, data: part });
    return j({ interview: iv });
  }
  let mIntE = p.match(/^\/api\/participants\/([\w-]+)\/interviews\/([\w-]+)$/);
  if (mIntE && m === 'PUT') {
    if (!me) return needAuth();
    const part = await S.one('participants', mIntE[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    const iv = ((part.workflow && part.workflow.interviews) || []).find(i => i.id === mIntE[2]);
    if (!iv) return j({ error: 'Собеседование не найдено' }, 404);
    ['date', 'participants', 'impressions', 'scores', 'questions', 'notes'].forEach(f => { if (body[f] != null) iv[f] = String(body[f]).slice(0, 4000); });
    await S.upsert('participants', { id: part.id, data: part });
    return j({ interview: iv });
  }
  let mSendKn = p.match(/^\/api\/participants\/([\w-]+)\/send-knowledge$/);
  if (mSendKn && m === 'POST') {
    if (!me) return needAuth();
    const part = await S.one('participants', mSendKn[1]);
    if (!part || part.userId !== me.id) return j({ error: 'Кандидат не найден' }, 404);
    const vac = part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
    const kts = vac ? knowledgeTestsOf(vac).filter(k => k.questions.length) : [];
    if (!kts.length) return j({ error: 'Для вакансии не настроена проверка знаний' }, 400);
    const kt = kts.find(k => k.id === body.ktId) || kts[0];
    const code = shortCode(10);
    const test = { id: uid(12), participantId: part.id, userId: me.id, type: 'knowledge', status: 'sent', code,
      lang: partLangOf(part, [], vac), sentAt: new Date().toISOString(), startedAt: null, finishedAt: null, durationSec: null,
      answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false,
      knowledge: { ktId: kt.id, name: kt.name, questions: kt.questions, passScore: kt.passScore }, balancePending: true };
    await S.upsert('tests', { id: test.id, data: test });
    const link = `${BASE}/t/${code}`;
    const delivery = await notifyCandidate(env, me, part, test, vac, link, 'Проверка знаний');
    return j({ test: { id: test.id, type: 'knowledge', status: 'sent', code }, link, delivery });
  }

  // ── CANDIDATES (глобальный список) ──
  if (p === '/api/candidates' && m === 'GET') {
    if (!me) return needAuth();
    const [pr, vr, tr] = await Promise.all([
      S.select('participants', `user_id=eq.${me.id}&select=data`),
      S.select('vacancies', `user_id=eq.${me.id}&select=data`),
      S.select('tests', `user_id=eq.${me.id}&select=data`),
    ]);
    const vacs = vr.map(r => r.data);
    const list = pr.map(r => r.data).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).map(x => {
      const vac = vacs.find(v => v.id === x.vacancyId);
      const nm = ((x.name || '') + ' ' + (x.surname || '')).trim() || x.email;
      const fa = x.workflow && x.workflow.finalAnalysis;
      return { id: x.id, name: nm, email: x.email, tel: x.tel || '', city: x.city || '',
        vacancyId: x.vacancyId || null, vacancyName: vac ? vac.name : '', column: x.stage === 'Принят' ? 'hired' : x.stage === 'Отказ' ? 'rejected' : 'stage',
        columnTitle: x.stage || 'Без этапа', createdAt: x.createdAt,
        final: fa ? { verdict: fa.verdict, fit: fa.fit_score } : null,
        testsDone: tr.map(r => r.data).filter(t => t.participantId === x.id && t.status === 'done').length, cv: x.cv || null };
    });
    return j({ candidates: list });
  }

  // ── Календарь собеседований (на user.calendar в Supabase) ──
  {
    const CAL_STAGES = ['screen', 'tests', 'intv', 'final'];
    const calEvent = (b, base) => {
      const e = base || { id: uid(12), createdAt: new Date().toISOString() };
      const s = k => String((b && b[k]) != null ? b[k] : (e[k] || '')).slice(0, 400);
      e.candidate = s('candidate'); e.role = s('role');
      e.stage = CAL_STAGES.includes(b && b.stage) ? b.stage : (e.stage || 'intv');
      e.date = /^\d{4}-\d{2}-\d{2}$/.test(b && b.date) ? b.date : (e.date || '');
      e.time = /^\d{1,2}:\d{2}$/.test(b && b.time) ? b.time : (e.time || '10:00');
      e.format = s('format') || 'video'; e.interviewer = s('interviewer'); e.interviewerEmail = s('interviewerEmail'); e.meetingLink = s('meetingLink'); e.videoPlatform = s('videoPlatform'); e.note = s('note');
      e.participantId = (b && b.participantId) || e.participantId || null;
      // Контакты кандидата при ручном вводе (без связи с базой) — для приглашения
      e.candEmail = e.participantId ? '' : s('candEmail'); e.candTel = e.participantId ? '' : s('candTel');
      e.interviewId = (b && b.interviewId) || e.interviewId || null;
      return e;
    };
    // Двусторонняя связь: событие-собеседование с кандидатом → создаём/обновляем этап «Собеседование» в карточке.
    const syncInterviewStage = async (e) => {
      if (e.stage !== 'intv' || !e.participantId) return;
      try {
        const part = await S.one('participants', e.participantId);
        if (!part || part.userId !== me.id) return;
        part.workflow = part.workflow || {}; part.workflow.interviews = part.workflow.interviews || [];
        let iv = e.interviewId ? part.workflow.interviews.find(x => x.id === e.interviewId) : null;
        if (!iv) { iv = { id: uid(8), createdAt: new Date().toISOString(), date: '', participants: '', impressions: '', scores: '', questions: '', notes: '' }; part.workflow.interviews.push(iv); }
        iv.date = e.date ? (e.date + (e.time ? 'T' + e.time : '')) : iv.date;
        if (e.interviewer && !iv.participants) iv.participants = e.interviewer;
        iv.eventId = e.id; e.interviewId = iv.id; part.stage = 'Собеседование';
        await S.upsert('participants', { id: part.id, data: part });
      } catch (_) {}
    };
    if (p === '/api/calendar' && m === 'GET') { if (!me) return needAuth(); return j({ events: me.calendar || [] }); }
    // Персональная ссылка ICS-фида для подписки во внешних календарях
    if (p === '/api/calendar/feed' && m === 'GET') {
      if (!me) return needAuth();
      if (!me.settings) me.settings = {};
      if (!me.settings.calFeedToken) { me.settings.calFeedToken = shortCode(16).toLowerCase(); await saveUser(me); }
      const feed = (env.BASE_URL || url.origin).replace(/\/+$/, '') + '/cal/' + me.settings.calFeedToken + '/interviews.ics';
      return j({ url: feed, webcal: feed.replace(/^https?:/, 'webcal:') });
    }
    if (p === '/api/calendar' && m === 'POST') {
      if (!me) return needAuth();
      me.calendar = me.calendar || [];
      const e = calEvent(body || {});
      if (!e.candidate || !e.date) return j({ error: 'Укажите кандидата и дату' }, 400);
      await syncInterviewStage(e);
      me.calendar.push(e); await S.upsert('users', { id: me.id, data: me }); return j({ event: e });
    }
    let mCalPut = p.match(/^\/api\/calendar\/([\w-]+)$/);
    if (mCalPut && m === 'PUT') {
      if (!me) return needAuth();
      const e = (me.calendar || []).find(x => x.id === mCalPut[1]);
      if (!e) return j({ error: 'Не найдено' }, 404);
      calEvent(body || {}, e); await syncInterviewStage(e); await S.upsert('users', { id: me.id, data: me }); return j({ event: e });
    }
    if (mCalPut && m === 'DELETE') {
      if (!me) return needAuth();
      me.calendar = (me.calendar || []).filter(x => x.id !== mCalPut[1]);
      await S.upsert('users', { id: me.id, data: me }); return j({ ok: true });
    }
    // Приглашение кандидата на собеседование (email + SMS) по формату встречи
    let mCalInv = p.match(/^\/api\/calendar\/([\w-]+)\/invite$/);
    if (mCalInv && m === 'POST') {
      if (!me) return needAuth();
      const ev = (me.calendar || []).find(x => x.id === mCalInv[1]);
      if (!ev) return j({ error: 'Не найдено' }, 404);
      // Получатель: связанный кандидат из базы ИЛИ введённые вручную email/телефон
      let toEmail = '', toTel = '', candName = ev.candidate || '';
      if (ev.participantId) {
        const part = await S.one('participants', ev.participantId);
        if (!part || part.userId !== me.id) return j({ error: 'Кандидат не найден' }, 404);
        toEmail = part.email || ''; toTel = part.tel || ''; candName = ((part.name || '') + ' ' + (part.surname || '')).trim() || candName;
      } else {
        toEmail = ev.candEmail || ''; toTel = ev.candTel || '';
      }
      if (!toEmail && !toTel) return j({ error: 'Нет email или телефона кандидата' }, 400);
      const lang = ['ru', 'pl', 'en'].includes((me.settings && me.settings.uiLang)) ? me.settings.uiLang : 'ru';
      const FL = { video: { ru: 'видеовстреча', pl: 'wideorozmowa', en: 'video call' }, office: { ru: 'встреча в офисе', pl: 'spotkanie w biurze', en: 'in-office meeting' }, phone: { ru: 'телефонный звонок', pl: 'rozmowa telefoniczna', en: 'phone call' } };
      const fk = (f) => { const v = String(f || '').toLowerCase(); if (['video', 'office', 'phone'].includes(v)) return v; if (/office|офис|biur/.test(v)) return 'office'; if (/phone|телеф|telefon/.test(v)) return 'phone'; return 'video'; };
      const k = fk(ev.format); const when = `${ev.date} ${ev.time || ''}`.trim();
      const H = { ru: { hi: 'Здравствуйте!', when: 'Приглашаем вас на собеседование', kwhen: 'Когда', link: 'Ссылка на видеовстречу', addr: 'Адрес', call: 'Мы позвоним вам с номера', pos: 'Должность', subj: 'Приглашение на собеседование' },
        pl: { hi: 'Dzień dobry!', when: 'Zapraszamy na rozmowę', kwhen: 'Kiedy', link: 'Link do wideorozmowy', addr: 'Adres', call: 'Zadzwonimy z numeru', pos: 'Stanowisko', subj: 'Zaproszenie na rozmowę' },
        en: { hi: 'Hello!', when: 'We invite you to an interview', kwhen: 'When', link: 'Video meeting link', addr: 'Address', call: 'We will call you from', pos: 'Position', subj: 'Interview invitation' } }[lang];
      const detail = k === 'video' ? `${H.link}: ${ev.meetingLink || ''}` : k === 'office' ? `${H.addr}: ${ev.meetingLink || ''}` : `${H.call}: ${ev.meetingLink || ''}`;
      const delivery = { email: null, sms: null };
      if (toEmail && env.RESEND_API_KEY) {
        try {
          const greet = { ru: `Здравствуйте${candName ? ', ' + candName : ''}!`, pl: `Dzień dobry${candName ? ', ' + candName : ''}!`, en: `Hello${candName ? ', ' + candName : ''}!` }[lang];
          const html = wrapEmailEdge({ lang, baseUrl: (env.BASE_URL || url.origin), subject: H.subj, eyebrow: H.subj, headline: greet,
            bodyHtml: `${H.when} — <b>${FL[k][lang]}</b>.<br>${H.kwhen}: <b>${when}</b>.<br>${detail.replace(/(https?:\/\/\S+)/, '<a href="$1">$1</a>')}${ev.role ? '<br>' + H.pos + ': ' + ev.role : ''}` });
          await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [toEmail], subject: H.subj, html }) });
          delivery.email = 'sent';
        } catch (e) { delivery.email = 'error'; }
      }
      if (toTel && env.SMSAPI_TOKEN) {
        try {
          const msg = `${H.when}${ev.role ? ' — ' + ev.role : ''} (${FL[k][lang]}), ${when}. ${detail}`.slice(0, 320);
          const pr = new URLSearchParams({ to: String(toTel).replace(/[^\d+]/g, ''), message: msg, format: 'json', encoding: 'utf-8', from: env.SMSAPI_FROM || 'HR-PRO.AI' });
          await fetch(((env.SMSAPI_ENDPOINT || 'https://api.smsapi.pl').replace(/\/+$/, '')) + '/sms.do', { method: 'POST', headers: { Authorization: 'Bearer ' + env.SMSAPI_TOKEN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: pr.toString() });
          delivery.sms = 'sent';
        } catch (e) { delivery.sms = 'error'; }
      }
      ev.invited = true; ev.invitedAt = new Date().toISOString();
      await S.upsert('users', { id: me.id, data: me });
      return j({ ok: true, delivery });
    }
  }

  // ── Видеоинтеграции (Zoom / Google Meet / Teams) — OAuth «Подключить аккаунт» ──
  const VIDEO_PLATS = ['zoom', 'google', 'teams'];
  const ENV_PREF = { zoom: 'ZOOM', google: 'GOOGLE', teams: 'MS' };
  // Ключи OAuth-приложения владельца портала: Cloudflare env или настройки портала (Supabase id=portal → videoOAuth).
  const videoApp = async (platform) => {
    const pref = ENV_PREF[platform]; const pt = await settings();
    const vo = ((pt && pt.videoOAuth) || {})[platform] || {};
    const clientId = env[pref + '_OAUTH_CLIENT_ID'] || vo.clientId || '';
    const clientSecret = env[pref + '_OAUTH_CLIENT_SECRET'] || vo.clientSecret || '';
    return (clientId && clientSecret) ? { clientId, clientSecret } : null;
  };
  const vidRedirect = (platform) => url.origin + '/api/oauth/' + platform + '/callback';
  const oauthPopup = (platform, ok, msg) => new Response(
    '<!doctype html><meta charset="utf-8"><body style="font:15px system-ui;padding:24px;color:#111">' + (ok ? 'Подключено ✓' : 'Не удалось подключить') +
    '<script>try{if(window.opener){window.opener.postMessage(' + JSON.stringify({ type: 'video-oauth', platform, ok: !!ok, error: msg || '' }) + ',location.origin);window.close();}else{location.href="/app";}}catch(e){location.href="/app";}</script></body>',
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });

  if (p === '/api/video-integrations' && m === 'GET') {
    if (!me) return needAuth();
    const status = videoIntegrationStatus(me.settings);
    status.configured = { zoom: !!(await videoApp('zoom')), google: !!(await videoApp('google')), teams: !!(await videoApp('teams')) };
    return j({ status });
  }
  let mVint = p.match(/^\/api\/video-integrations\/([a-z]+)$/);
  if (mVint && m === 'DELETE') {
    if (!me) return needAuth();
    if (me.settings && me.settings.videoIntegrations) delete me.settings.videoIntegrations[mVint[1]];
    await saveUser(me);
    return j({ ok: true, status: videoIntegrationStatus(me.settings) });
  }
  // Старт OAuth: редирект на страницу входа сервиса (клиент авторизуется своим аккаунтом).
  let mOAuthStart = p.match(/^\/api\/oauth\/([a-z]+)\/start$/);
  if (mOAuthStart && m === 'GET') {
    if (!me) return needAuth();
    const platform = mOAuthStart[1];
    if (!VIDEO_PLATS.includes(platform)) return j({ error: 'Неизвестная платформа' }, 400);
    const app_ = await videoApp(platform);
    if (!app_) return oauthPopup(platform, false, 'OAuth-приложение не настроено на портале');
    const state = await vidMakeState(env.SECRET, me.id, platform);
    return new Response(null, { status: 302, headers: { Location: vidAuthorizeUrl(platform, app_, vidRedirect(platform), state) } });
  }
  // Callback: восстанавливаем клиента из подписанного state, меняем код на токены, сохраняем.
  let mOAuthCb = p.match(/^\/api\/oauth\/([a-z]+)\/callback$/);
  if (mOAuthCb && m === 'GET') {
    const platform = mOAuthCb[1];
    if (!VIDEO_PLATS.includes(platform)) return j({ error: 'Неизвестная платформа' }, 400);
    try {
      if (url.searchParams.get('error')) throw new Error(url.searchParams.get('error_description') || url.searchParams.get('error'));
      const st = await vidReadState(env.SECRET, url.searchParams.get('state'));
      if (!st || st.platform !== platform) throw new Error('Недействительный state');
      const rows = await S.select('users', `id=eq.${st.userId}&select=data`);
      const u = rows[0] && rows[0].data;
      if (!u) throw new Error('Пользователь не найден');
      const app_ = await videoApp(platform);
      if (!app_) throw new Error('OAuth-приложение не настроено');
      const { oauth, account } = await vidExchangeCode(platform, app_, vidRedirect(platform), url.searchParams.get('code') || '');
      u.settings = u.settings || {}; u.settings.videoIntegrations = u.settings.videoIntegrations || {};
      u.settings.videoIntegrations[platform] = { oauth, account, connectedAt: new Date().toISOString() };
      await saveUser(u);
      return oauthPopup(platform, true);
    } catch (e) { return oauthPopup(platform, false, e.message || 'Не удалось подключить'); }
  }
  // Генерация ссылки на видеовстречу через подключённую платформу
  if (p === '/api/video/link' && m === 'POST') {
    if (!me) return needAuth();
    const plat = String(body.platform || '');
    const startTime = body.startTime || new Date(Date.now() + 3600000).toISOString();
    const durationMin = Math.max(15, Math.min(240, parseInt(body.durationMin, 10) || 40));
    const endTime = new Date(new Date(startTime).getTime() + durationMin * 60000).toISOString();
    try {
      const app_ = await videoApp(plat);
      const link = await generateVideoLink(me.settings, plat, { topic: body.topic || 'Собеседование', startTime, endTime, durationMin }, app_);
      await saveUser(me); // возможно обновился access-токен
      return j({ ok: true, link });
    } catch (e) { return j({ error: e.message || 'Не удалось создать ссылку' }, 502); }
  }

  // ── Скрининг-звонок ИИ (первый контакт: мотивация + знания области) ──
  // Тест сборки входящего ассистента: GET /api/ai-call/inbound-preview?caller=+48... (авторизованный, для проверки логики без реального звонка).
  if (p === '/api/ai-call/inbound-preview' && m === 'GET') {
    if (!me) return needAuth();
    const caller = url.searchParams.get('caller') || '';
    if (!caller) return j({ error: 'caller обязателен' }, 400);
    try { return j(await buildInboundAssistant(env, S, caller)); }
    catch (e) { return j({ error: String(e && (e.message || e)) }, 500); }
  }
  if (p === '/api/ai-call/status' && m === 'GET') {
    if (!me) return needAuth();
    const callId = url.searchParams.get('callId');
    if (!callId) return j({ error: 'callId обязателен' }, 400);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const r = await vapiGetCall(env, callId, ctrl.signal);
      clearTimeout(timer);
      if (r && r.skipped) return j({ error: r.reason || 'ИИ-звонки не настроены' }, 503);
      // Кандидат попросил больше не звонить → отметить в системе (список do-not-call) и один раз уведомить рекрутёра по email.
      if (r.doNotCall) {
        me.aiDncList = Array.isArray(me.aiDncList) ? me.aiDncList : [];
        me.aiDncNotified = Array.isArray(me.aiDncNotified) ? me.aiDncNotified : [];
        const num = r.customerNumber || '';
        if (num && !me.aiDncList.some(x => x.number === num)) me.aiDncList.unshift({ number: num, at: new Date().toISOString(), callId });
        me.aiDncList = me.aiDncList.slice(0, 500);
        if (!me.aiDncNotified.includes(callId)) {
          me.aiDncNotified.push(callId); me.aiDncNotified = me.aiDncNotified.slice(-500);
          if (env.RESEND_API_KEY && me.email) {
            try {
              const lang = ['ru', 'pl', 'en'].includes((me.settings && me.settings.uiLang)) ? me.settings.uiLang : 'ru';
              const T = { ru: { subj: 'Кандидат просит больше не звонить', head: 'Кандидат отказался от звонков', body: `По результатам ИИ-звонка кандидат <b>${num || 'номер неизвестен'}</b> попросил больше ему не звонить${r.alreadyContacted ? ' (сказал, что с ним уже связывались)' : ''}. Его контакт добавлен в список «не звонить». ИИ извинился и завершил звонок.` },
                pl: { subj: 'Kandydat prosi, aby więcej nie dzwonić', head: 'Kandydat zrezygnował z rozmów', body: `Podczas rozmowy z AI kandydat <b>${num || 'nieznany numer'}</b> poprosił, aby więcej nie dzwonić${r.alreadyContacted ? ' (powiedział, że już się z nim kontaktowano)' : ''}. Kontakt dodano do listy „nie dzwonić". AI przeprosiło i zakończyło rozmowę.` },
                en: { subj: 'Candidate asks not to be called again', head: 'Candidate opted out of calls', body: `During the AI call, candidate <b>${num || 'unknown number'}</b> asked not to be called again${r.alreadyContacted ? ' (said they were already contacted)' : ''}. The contact was added to the do-not-call list. The AI apologized and ended the call.` } }[lang];
              const summaryHtml = r.summary ? `<br><br><b>Итог звонка:</b><br>${String(r.summary).slice(0, 800).replace(/\n/g, '<br>')}` : '';
              const html = wrapEmailEdge({ lang, baseUrl: (env.BASE_URL || url.origin), subject: T.subj, eyebrow: T.subj, headline: T.head, bodyHtml: T.body + summaryHtml });
              await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
                body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [me.email], subject: T.subj, html }) });
              r.recruiterNotified = true;
            } catch (e) { r.recruiterNotifyError = String(e && (e.message || e)); }
          }
          await saveUser(me);
        }
      }
      return j(r);
    } catch (e) { clearTimeout(timer); return j({ error: String(e && (e.message || e)) }, 502); }
  }
  if (p === '/api/ai-call/screening' && m === 'POST') {
    if (!me) return needAuth();
    if (!vapiConfigured(env)) return j({ error: 'ИИ-звонки не настроены (Vapi)' }, 503);
    const to = String(body.to || '').replace(/[^\d+]/g, '');
    if (!to) return j({ error: 'Укажите номер телефона' }, 400);
    const lang = ['ru', 'pl', 'en'].includes(body.lang) ? body.lang : 'ru';
    const candidate = String(body.candidate || 'кандидат').slice(0, 80);
    const position = String(body.position || '').slice(0, 120);
    const company = String(body.company || me.company || '').slice(0, 120);
    const city = String(body.city || '').slice(0, 80);
    const agent = aiCallPrompts.agentName(lang);
    const task = `Ты — ${agent}, виртуальный HR-менеджер компании «${company}»${city ? ' (город ' + city + ')' : ''}. Это ПЕРВЫЙ КОНТАКТ с кандидатом ${candidate} по вакансии «${position}». Говори на языке: ${lang === 'ru' ? 'русском' : lang === 'pl' ? 'польском' : 'английском'}, тепло и по-человечески, кратко и по делу.

ПРАВИЛА: представься виртуальным HR-менеджером (НЕ выдавай себя за живого человека). Не обещай трудоустройство, не называй зарплату, не оценивай кандидата вслух. Записывай ответы. Общая длительность 5–8 минут.

ЦЕЛЬ ЗВОНКА — за один разговор:
1) Поздороваться, представиться, уточнить, удобно ли говорить, и подтвердить интерес к вакансии «${position}».
2) ПРОВЕРИТЬ МОТИВАЦИЮ: почему интересна именно эта работа; что для кандидата важно в работе; опыт в этой сфере; готовность к графику/разъездам, если это нужно на позиции.
3) ПРОВЕРИТЬ ЗНАНИЯ В ОБЛАСТИ ПОЗИЦИИ «${position}»: задай 3–4 коротких ПРАКТИЧЕСКИХ вопроса по профессии, чтобы понять реальный уровень. ${/экспедит|логист|forward|logist/i.test(position) ? 'Для логистики/экспедирования, например: что такое CMR-накладная и зачем она; какие документы сопровождают международную перевозку; действия при недостаче или повреждении груза при приёмке/сдаче; что знает про режим труда и отдыха водителя (тахограф) и дозволы/ЕКМТ.' : 'Подбери вопросы, релевантные именно этой профессии.'} Слушай ответы, при неполном ответе мягко уточни.
4) Поблагодари, скажи, что рекрутёр свяжется по итогам, попрощайся.`;
    const firstMessage = lang === 'ru' ? `Здравствуйте! Меня зовут ${agent}, я виртуальный HR-менеджер компании ${company}. Вам удобно сейчас пару минут поговорить о вакансии «${position}»?`
      : lang === 'pl' ? `Dzień dobry! Nazywam się ${agent}, jestem wirtualnym menedżerem HR firmy ${company}. Czy ma Pan/Pani teraz chwilę, aby porozmawiać o stanowisku „${position}"?`
      : `Hello! My name is ${agent}, I'm the virtual HR manager at ${company}. Do you have a couple of minutes to talk about the "${position}" position?`;
    const schema = { type: 'object', properties: {
      motivation_summary: { type: 'string', description: 'Краткое резюме мотивации кандидата' },
      knowledge_summary: { type: 'string', description: 'Что кандидат знает по профессии, ответы на проф-вопросы' },
      knowledge_score: { type: 'number', description: 'Оценка знаний по профессии от 1 до 5' },
      interested: { type: 'boolean', description: 'Подтвердил ли интерес к вакансии' },
    } };
    // AbortController: зависание Vapi → понятный JSON, а не CF 502. Таймаут 9с — гарантированно ниже лимита CF.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    try {
      const r = await vapiStartCall(env, { to, task, firstMessage, language: lang, maxDurationMin: 8, signal: ctrl.signal,
        structuredDataSchema: schema, summaryPrompt: 'Кратко резюмируй разговор: интерес, мотивация, уровень знаний по профессии, общее впечатление. В САМОМ КОНЦЕ добавь ДВЕ отдельные строки без лишнего текста:\nСТАТУС: <один из вариантов: Не удалось поговорить / Договорились о перезвоне / Готов к следующему этапу / Нашёл другую работу / Не интересна вакансия / Просил не звонить>\nПРИЧИНА: <если кандидат назвал причину отказа или почему не звонить — кратко его словами; иначе поставь прочерк>' });
      clearTimeout(timer);
      if (r && r.skipped) return j({ error: r.reason || 'ИИ-звонки не настроены' }, 503);
      return j({ ok: true, callId: r.callId, status: r.status });
    } catch (e) {
      clearTimeout(timer);
      const msg = String((e && (e.message || e)) || '');
      if (e && e.name === 'AbortError') return j({ error: 'Vapi не ответил вовремя. Попробуйте ещё раз.' }, 504);
      if (/wallet|balance|credit|insufficient/i.test(msg)) return j({ error: 'На счёте Vapi недостаточно средств. Пополните баланс Vapi (Wallet), чтобы совершать звонки.', code: 'vapi_balance' }, 402);
      return j({ error: 'Звонок не удался: ' + msg }, 502);
    }
  }

  // ── Уведомления (центр в портале) ──
  if (p === '/api/notifications' && m === 'GET') {
    if (!me) return needAuth();
    const list = Array.isArray(me.notifs) ? me.notifs : [];
    return j({ notifs: list.slice(0, 50), unread: list.filter(n => !n.read).length });
  }
  if (p === '/api/notifications/read' && m === 'POST') {
    if (!me) return needAuth();
    const ids = Array.isArray(body.ids) ? body.ids : null;
    me.notifs = (me.notifs || []).map(n => ((!ids || ids.includes(n.id)) ? { ...n, read: true } : n));
    await saveUser(me);
    return j({ ok: true, unread: me.notifs.filter(n => !n.read).length });
  }
  if (p === '/api/notif-catalog' && m === 'GET') {
    if (!me) return needAuth();
    const pt = await settings();
    return j({ cats: notifCatalog(), prefs: (me.settings && me.settings.notifPrefs) || defaultNotifPrefs(),
      telegram: { connected: !!(me.settings && me.settings.telegram && me.settings.telegram.chatId), username: (me.settings && me.settings.telegram && me.settings.telegram.username) || '', botAvailable: !!(env.TELEGRAM_BOT_TOKEN || pt.telegramBotToken) } });
  }
  if (p === '/api/telegram/connect' && m === 'POST') {
    if (!me) return needAuth();
    const pt = await settings();
    const botUser = pt.telegramBotUsername || '';
    if (!botUser || !(env.TELEGRAM_BOT_TOKEN || pt.telegramBotToken)) return j({ error: 'Telegram-бот не настроен' }, 503);
    me.settings = me.settings || {}; me.settings.telegram = me.settings.telegram || {};
    const token = (me.id.slice(0, 6) + Math.random().toString(36).slice(2, 12)).replace(/[^a-z0-9]/gi, '');
    me.settings.telegram.connectToken = token;
    await saveUser(me);
    return j({ ok: true, link: `https://t.me/${botUser}?start=${token}`, bot: botUser });
  }
  if (p === '/api/telegram/disconnect' && m === 'POST') {
    if (!me) return needAuth();
    if (me.settings && me.settings.telegram) { me.settings.telegram = {}; await saveUser(me); }
    return j({ ok: true });
  }

  // ── SETTINGS PUT / password ──
  if (p === '/api/settings' && m === 'PUT') {
    if (!me) return needAuth();
    if (!me.settings) me.settings = defaultSettings();
    const s = me.settings;
    if (body.name != null) me.name = String(body.name);
    if (body.company != null) me.company = String(body.company);
    ['surname', 'employees', 'phone', 'timezone', 'uiLang', 'logo'].forEach(f => { if (body[f] != null) s[f] = body[f]; });
    if (body.linkDays != null) s.linkDays = Math.max(1, parseInt(body.linkDays, 10) || 3);
    ['notifySms', 'notifyComment', 'searchAllAccounts', 'askPersonalData'].forEach(f => { if (body[f] != null) s[f] = !!body[f]; });
    if (body.notifPrefs && typeof body.notifPrefs === 'object') {
      s.notifPrefs = s.notifPrefs || {};
      for (const t of NOTIF_TYPES) { const v = body.notifPrefs[t.key]; if (v && typeof v === 'object') s.notifPrefs[t.key] = { push: v.push !== false, email: !!v.email, telegram: !!v.telegram }; }
    }
    if (Array.isArray(body.testOrder)) s.testOrder = body.testOrder;
    if (body.emailTemplates) { s.emailTemplates = s.emailTemplates || {}; LANGS.forEach(l => { const t = body.emailTemplates[l.code]; if (t) s.emailTemplates[l.code] = { subject: String(t.subject || ''), body: String(t.body || '') }; }); }
    if (body.smsTemplates) { s.smsTemplates = s.smsTemplates || {}; LANGS.forEach(l => { if (body.smsTemplates[l.code] != null) s.smsTemplates[l.code] = String(body.smsTemplates[l.code]); }); }
    if (body.mailTemplates) s.mailTemplates = body.mailTemplates;
    if (body.interviewSetup && typeof body.interviewSetup === 'object') {
      const is = body.interviewSetup;
      s.interviewSetup = { office: String(is.office || '').slice(0, 300), phone: String(is.phone || '').slice(0, 60), videoService: String(is.videoService || '').slice(0, 40) };
    }
    if (Array.isArray(body.interviewers)) {
      s.interviewers = body.interviewers.slice(0, 50).map(x => ({ name: String(x.name || '').slice(0, 120), email: String(x.email || '').slice(0, 160), phone: String(x.phone || '').slice(0, 60) })).filter(x => x.name);
    }
    if (Array.isArray(body.calStages)) {
      s.calStages = body.calStages.slice(0, 12).map(x => ({ key: String(x.key || '').slice(0, 40), label: String(x.label || '').slice(0, 60), color: /^#[0-9a-fA-F]{6}$/.test(x.color) ? x.color : '#6f97ff' })).filter(x => x.key);
    }
    await saveUser(me);
    return j({ user: publicUser(me) });
  }
  if (p === '/api/settings/password' && m === 'POST') {
    if (!me) return needAuth();
    if (!(await verifyPassword(body.current || '', me.password))) return j({ error: 'Текущий пароль неверный' }, 400);
    if (!body.next || String(body.next).length < 6) return j({ error: 'Новый пароль — минимум 6 символов' }, 400);
    me.password = await hashPassword(body.next);
    await saveUser(me);
    return j({ ok: true });
  }

  // ── ОТПРАВКА ТЕСТОВ ──
  if (p === '/api/tests/send' && m === 'POST') {
    if (!me) return needAuth();
    const reqLang = ['ru', 'pl', 'en'].includes(body.lang) ? body.lang : null;
    let types = Array.isArray(body.types) ? body.types : (body.type ? [body.type] : []);
    types = types.filter(t => ['result', 'tools', 'logic', 'sales'].includes(t));
    if (!types.length) return j({ error: 'Выберите хотя бы один тип теста' }, 400);
    const list = String(body.emails || '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
    if (!list.length) return j({ error: 'Укажите email или телефон кандидата' }, 400);
    const isPhone = s => !/@/.test(s) && /^[+]?[\d][\d\s()\-]{5,}$/.test(s);
    // Отправка не ограничена балансом: списание — только за пройденные тесты
    const vac = body.vacancyId ? await S.one('vacancies', body.vacancyId) : null;
    if (vac && vac.userId !== me.id) return j({ error: 'Вакансия не найдена' }, 404);
    types = orderTypes(types, me, vac);
    const normMail = s => String(s || '').toLowerCase().trim();
    const normTel = s => String(s || '').replace(/\D/g, '');
    const existing = (await S.select('participants', `user_id=eq.${me.id}&select=data`)).map(r => r.data);
    const created = [];
    for (const rcpt of list) {
      const phone = isPhone(rcpt);
      let part = existing.find(x => phone ? (x.tel && normTel(x.tel) === normTel(rcpt)) : (x.email && normMail(x.email) === normMail(rcpt)));
      if (!part) {
        part = { id: uid(12), userId: me.id, vacancyId: vac ? vac.id : (body.vacancyId || null),
          name: '', surname: '', email: phone ? '' : rcpt, sex: '', age: null, tel: phone ? rcpt : '', city: '', stage: 'Без этапа',
          comment: '', color: '#FFFFFF', starred: false, createdAt: new Date().toISOString() };
        existing.push(part);
      } else if (vac && !part.vacancyId) part.vacancyId = vac.id;
      if (reqLang) part.lang = reqLang; // выбранный язык запоминаем у кандидата
      await S.upsert('participants', { id: part.id, data: part });
      // Последовательная отправка: летит только первый тест, остальные — в очередь
      // (следующий уходит автоматически после прохождения предыдущего — см. /submit).
      let seq = 0;
      for (const type of types) {
        const code = shortCode(10);
        const isFirst = seq === 0;
        const test = { id: uid(12), participantId: part.id, userId: me.id, type, status: isFirst ? 'sent' : 'queued', queueOrder: seq,
          code, lang: reqLang || (vac ? (vac.lang || 'ru') : 'ru'), sentAt: isFirst ? new Date().toISOString() : null,
          startedAt: null, finishedAt: null, durationSec: null, answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false };
        await S.upsert('tests', { id: test.id, data: test });
        const link = `${BASE}/t/${code}`;
        const delivery = isFirst ? await notifyCandidate(env, me, part, test, vac, link, testTitleOf(type)) : null;
        created.push({ email: rcpt, channel: phone ? 'sms' : 'email', type, title: testTitleOf(type), testId: test.id, participantId: part.id, link, delivery, queued: !isFirst });
        seq++;
      }
    }
    await saveUser(me);
    return j({ created, balance: publicUser(me) });
  }

  // ── ПРОХОЖДЕНИЕ ТЕСТА (публичное, по коду) ──
  const testLinkExpired = (t, vac) => {
    if (t.startedAt || t.status === 'done') return false;
    const days = (vac && processOf(vac).linkDays) || (me && me.settings && me.settings.linkDays) || 3;
    if (!t.sentAt) return false;
    return (Date.now() - new Date(t.sentAt).getTime()) > days * 864e5;
  };
  let mTake = p.match(/^\/api\/take\/([\w-]+)$/);
  if (mTake && m === 'GET') {
    const test = await findByCode(mTake[1]);
    if (!test) return j({ error: 'Тест не найден' }, 404);
    const owner = await S.one('users', test.userId);
    if (owner && owner.blocked === true) return j({ error: 'Ссылка недоступна' }, 404);
    if (testLinkExpired(test, null)) return j({ error: 'Срок действия ссылки истёк. Попросите рекрутёра отправить тест повторно.' }, 410);
    const part = await S.one('participants', test.participantId);
    const tlang = ['ru', 'pl', 'en'].includes(test.lang) ? test.lang : 'ru';
    const extra = { brand: { company: (owner && owner.company) || '', logo: (owner && owner.settings && owner.settings.logo) || '' },
      lockEmail: !!(part && part.email), lockTel: !!(part && part.tel) };
    const partView = part ? { name: part.name, surname: part.surname, email: part.email, sex: part.sex, age: part.age, tel: part.tel, city: part.city } : null;
    if (test.type === 'knowledge') {
      const kq = ((test.knowledge && test.knowledge.questions) || []).map(q => ({ id: q.id, text: q.text, image: q.image || null, video: q.video || null, type: q.type, options: q.options.map(o => o.text) }));
      return j({ type: 'knowledge', lang: tlang, title: (test.knowledge && test.knowledge.name) || testTitleOf('knowledge'), intro: '',
        status: test.status === 'locked' ? 'done' : test.status, timeLimitSec: null, scaleOptions: null, needProfile: !(part && part.name), questions: kq, ...extra, participant: partView });
    }
    const content = testQuestionsFor(test.type, tlang);
    let questions = content.questions;
    if (test.type === 'logic') questions = questions.map(q => ({ id: q.id, text: q.text, options: q.options, image: q.image || null, optionImages: q.optionImages || null }));
    const candTitle = test.type === 'result' ? ({ ru: 'Вступительная анкета', pl: 'Ankieta wstępna', en: 'Introductory questionnaire' }[tlang] || 'Вступительная анкета') : (content.title || testTitleOf(test.type));
    return j({ type: test.type, lang: tlang, title: candTitle, intro: content.intro || '',
      status: test.status === 'locked' ? 'done' : test.status, timeLimitSec: content.timeLimitSec || null, scaleOptions: content.options || null,
      needProfile: !(part && part.name), questions, ...extra, participant: partView });
  }
  let mStart = p.match(/^\/api\/take\/([\w-]+)\/start$/);
  if (mStart && m === 'POST') {
    const test = await findByCode(mStart[1]);
    if (!test) return j({ error: 'Тест не найден' }, 404);
    const part = await S.one('participants', test.participantId);
    if (part) {
      ['name', 'surname', 'sex', 'age', 'city'].forEach(f => { if (body[f] != null && body[f] !== '') part[f] = body[f]; });
      if (body.tel && !part.tel) part.tel = String(body.tel).trim();
      if (body.email && !part.email && /.+@.+\..+/.test(String(body.email))) part.email = String(body.email).trim();
      if (body.cvData) { const cvUrl = await storeMedia(body.cvData, body.cvName, 12); if (cvUrl) part.cv = { name: String(body.cvName || 'resume').slice(0, 120), url: cvUrl }; }
      await S.upsert('participants', { id: part.id, data: part });
    }
    if (!test.startedAt) { test.startedAt = new Date().toISOString(); test.status = 'in_progress'; await S.upsert('tests', { id: test.id, data: test }); }
    return j({ ok: true });
  }
  let mSub = p.match(/^\/api\/take\/([\w-]+)\/submit$/);
  if (mSub && m === 'POST') {
    const test = await findByCode(mSub[1]);
    if (!test) return j({ error: 'Тест не найден' }, 404);
    if (test.status === 'done' || test.status === 'locked') return j({ ok: true, already: true });
    test.answers = body.answers || {};
    test.times = body.times || {};
    test.integrity = sanitizeIntegrity(body.integrity);
    test.finishedAt = new Date().toISOString();
    if (test.startedAt) test.durationSec = Math.round((new Date(test.finishedAt) - new Date(test.startedAt)) / 1000);
    test.status = 'done';
    const owner = await S.one('users', test.userId);
    let locked = false;
    if (owner && test.balancePending !== true) {
      if (!await payForTest(test, owner)) { test.status = 'locked'; test.locked = true; locked = true; owner.lockedCount = (owner.lockedCount || 0) + 1; }
      await S.upsert('users', { id: owner.id, data: owner });
    }
    await S.upsert('tests', { id: test.id, data: test });
    try {
      if (!locked) await afterTestDone(test, owner);
      else {
        // Результат закрыт до пополнения: автоворонка ждёт, рекрутёру — уведомление «пополните баланс»
        const part = await S.one('participants', test.participantId);
        const cand = part ? (((part.name || '') + ' ' + (part.surname || '')).trim() || part.email || part.tel || 'кандидат') : 'кандидат';
        await pushNotif(await nenv(), S, owner, 'test_done', { title: 'Кандидат прошёл тест: ' + cand, body: 'Тест: ' + testTitleOf(test.type) + '\n🔒 Результат закрыт — на балансе нет тестов. Пополните баланс, чтобы открыть.', pid: test.participantId });
      }
      // Последовательная отправка: запустить следующий тест из очереди этого кандидата (ручной мультисенд)
      const rows = await S.select('tests', `participant_id=eq.${test.participantId}&select=data`);
      const queued = rows.map(r => r.data).filter(t => t.status === 'queued').sort((a, b) => (a.queueOrder || 0) - (b.queueOrder || 0));
      const next = queued[0];
      if (next && owner && owner.blocked !== true) {
        const npart = await S.one('participants', next.participantId);
        const nvac = npart && npart.vacancyId ? await S.one('vacancies', npart.vacancyId) : null;
        next.status = 'sent'; next.sentAt = new Date().toISOString();
        await S.upsert('tests', { id: next.id, data: next });
        const link = `${BASE}/t/${next.code}`;
        await notifyCandidate(env, owner, npart, next, nvac, link, testTitleOf(next.type));
      }
    } catch (e) {}
    return j({ ok: true });
  }

  // ── ОТЧЁТ / СКОРИНГ ──
  let mRes = p.match(/^\/api\/tests\/([\w-]+)\/result$/);
  if (mRes && m === 'GET') {
    if (!me) return needAuth();
    let test = await S.one('tests', mRes[1]);
    if (!test || test.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (test.status === 'locked') {
      const opened = await unlockLocked(me, test.id);
      if (!opened.length) return j({ error: 'Недостаточно тестов на балансе — пополните баланс, чтобы открыть результат', code: 'no_balance', locked: true }, 402);
      test = opened[0];
    }
    const part = await S.one('participants', test.participantId);
    const result = localizeResult(computeResult(test, part), test.type, lang);
    let hint = null;
    try { hint = resultHintFor(test, result, lang); } catch (e) { hint = null; }
    try {
      const vac = part && part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
      const tgt = vac && (vac.target || (processOf(vac) || {}).target);
      const tl = tgt === 'executor' ? 'Дуер (стабильность, исполнитель)' : (tgt ? 'Виннер (нацелен на результат)' : null);
      const ai = await aiHintForTest(env, { test, type: test.type, heuristic: hint, lang, target: tl, vacName: vac ? vac.name : '' });
      hint = ai.hint; if (ai.dirty) await S.upsert('tests', { id: test.id, data: test });
    } catch (e) {}
    return j({ test: { id: test.id, type: test.type, title: testTitleOf(test.type), status: test.status,
        knName: (test.knowledge && test.knowledge.name) || null, passScore: (test.knowledge && test.knowledge.passScore) || null,
        startedAt: test.startedAt, finishedAt: test.finishedAt, durationSec: test.durationSec, publicShare: test.publicShare, code: test.code, integrity: test.integrity || null },
      participant: part ? await participantView(part) : null, result, hint });
  }
  let mRate = p.match(/^\/api\/tests\/([\w-]+)\/rate$/);
  if (mRate && m === 'POST') {
    if (!me) return needAuth();
    const test = await S.one('tests', mRate[1]);
    if (!test || test.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (body.overall != null) test.overallRate = body.overall;
    if (body.questionId != null) { test.ratings = test.ratings || {}; test.ratings[body.questionId] = body.stars; }
    await S.upsert('tests', { id: test.id, data: test });
    return j({ ok: true, ratings: test.ratings, overallRate: test.overallRate });
  }
  let mShare = p.match(/^\/api\/tests\/([\w-]+)\/share$/);
  if (mShare && m === 'POST') {
    if (!me) return needAuth();
    const test = await S.one('tests', mShare[1]);
    if (!test || test.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    test.publicShare = !!body.enabled;
    await S.upsert('tests', { id: test.id, data: test });
    return j({ publicShare: test.publicShare, url: `${BASE}/r/${test.id}` });
  }

  if (p === '/api/upload' && m === 'POST') {
    if (!me) return needAuth();
    const u = await storeMedia(body.dataUrl, body.name);
    if (!u) return j({ error: 'Не удалось сохранить файл (проверьте формат/размер ≤ 40 МБ)' }, 400);
    return j({ url: u });
  }

  // ── ПУБЛИЧНАЯ ссылка на заявку компании (руководитель создаёт заявку) ──
  if (p === '/api/company/req-link' && m === 'GET') {
    if (!me) return needAuth();
    me.settings = me.settings || {};
    if (!me.settings.reqShareCode) { me.settings.reqShareCode = shortCode(10); await saveUser(me); }
    return j({ code: me.settings.reqShareCode, link: `${BASE}/new-req/${me.settings.reqShareCode}` });
  }
  let mCoMeta = p.match(/^\/api\/company\/([\w-]+)\/meta$/);
  if (mCoMeta && m === 'GET') {
    const owner = (await S.select('users', `data->settings->>reqShareCode=eq.${encodeURIComponent(mCoMeta[1])}&select=data`)).map(r => r.data)[0];
    if (!owner) return j({ error: 'Ссылка недействительна' }, 404);
    return j({ company: owner.company || '', logo: (owner.settings && owner.settings.logo) || '' });
  }
  let mCoReq = p.match(/^\/api\/company\/([\w-]+)\/requisition$/);
  if (mCoReq && m === 'POST') {
    const owner = (await S.select('users', `data->settings->>reqShareCode=eq.${encodeURIComponent(mCoReq[1])}&select=data`)).map(r => r.data)[0];
    if (!owner) return j({ error: 'Ссылка недействительна' }, 404);
    const rlang = ['ru', 'pl', 'en'].includes(body.lang) ? body.lang : 'ru';
    const r = { id: uid(10), userId: owner.id, code: shortCode(10), status: 'submitted', lang: rlang,
      form: (typeof body.form === 'object' && body.form) ? body.form : {}, vacancyId: null,
      createdBy: 'manager', createdAt: new Date().toISOString(), submittedAt: new Date().toISOString(), approvedAt: null };
    await S.upsert('requisitions', { id: r.id, data: r });
    return j({ ok: true });
  }

  // ── ОБУЧЕНИЕ (контент встроен из markdown, education-data.js) ──
  {
    const eduTitle = t => (lang === 'pl' && t.title_pl) || (lang === 'en' && t.title_en) || t.title;
    if (p === '/api/education' && m === 'GET') {
      const topics = EDU_TOPICS.filter(t => EDU_CONTENT[t.slug]).map(t => ({ slug: t.slug, title: eduTitle(t) }));
      return j({ topics });
    }
    let mEdu = p.match(/^\/api\/education\/([\w-]+)$/);
    if (mEdu && m === 'GET') {
      const topic = EDU_TOPICS.find(x => x.slug === mEdu[1]);
      const c = topic && EDU_CONTENT[topic.slug];
      if (!topic || !c) return j({ error: 'Материал не найден' }, 404);
      const markdown = c[lang] || c.ru || '';
      return j({ topic: { slug: topic.slug, title: eduTitle(topic) }, markdown });
    }
  }

  // ── ПЛАТНЫЕ ПРОГРАММЫ ОБУЧЕНИЯ ──
  if (p === '/api/learning' || p.startsWith('/api/learning/')) {
    if (!me) return needAuth();
    const avail = (u) => (u.balanceTotal || 0) - (u.balancePending || 0);
    if (p === '/api/learning' && m === 'GET') {
      return j({ programs: learn.listView(me, lang), balance: avail(me) });
    }
    let mL = p.match(/^\/api\/learning\/([\w-]+)$/);
    if (mL && m === 'GET') {
      const d = learn.detailView(me, mL[1], lang);
      if (!d) return j({ error: 'Программа не найдена' }, 404);
      return j({ program: d, balance: avail(me) });
    }
    let mBuy = p.match(/^\/api\/learning\/([\w-]+)\/buy$/);
    if (mBuy && m === 'POST') {
      const prog = learn.progOf(mBuy[1]);
      if (!prog) return j({ error: 'Программа не найдена' }, 404);
      if (!learn.unlocked(me, prog)) return j({ error: 'Сначала завершите предыдущую программу' }, 403);
      if (learn.progressFor(me, prog).purchased) return j({ error: 'Программа уже куплена' }, 400);
      if (avail(me) < prog.price) return j({ error: 'Недостаточно баланса', need: prog.price }, 402);
      me.balanceTotal = Math.max(0, (me.balanceTotal || 0) - prog.price);
      spendLots(me, prog.price);
      me.learning = me.learning || {};
      me.learning[prog.id] = { boughtAt: new Date().toISOString(), sectionsDone: [], quizPassed: false, quizBest: 0, completedAt: null };
      await saveUser(me);
      await logBalance(me, -prog.price, 'learning', { comment: 'Программа обучения: ' + learn.L(prog.title, 'ru') });
      await S.upsert('purchases', { id: uid(12), data: { id: uid(12), userId: me.id, kind: 'learning', programId: prog.id, qty: 0, amount: prog.price, method: 'balance', status: 'paid', createdAt: new Date().toISOString() } });
      return j({ ok: true, balance: avail(me), program: learn.detailView(me, prog.id, lang) });
    }
    let mSec = p.match(/^\/api\/learning\/([\w-]+)\/section\/([\w-]+)$/);
    if (mSec && m === 'POST') {
      const prog = learn.progOf(mSec[1]);
      if (!prog) return j({ error: 'Программа не найдена' }, 404);
      const st = me.learning && me.learning[prog.id];
      if (!st || !st.boughtAt) return j({ error: 'Программа не куплена' }, 403);
      if (!prog.sections.find(s => s.id === mSec[2])) return j({ error: 'Раздел не найден' }, 404);
      st.sectionsDone = st.sectionsDone || [];
      if (!st.sectionsDone.includes(mSec[2])) st.sectionsDone.push(mSec[2]);
      await saveUser(me);
      return j({ ok: true, program: learn.detailView(me, prog.id, lang) });
    }
    let mBm = p.match(/^\/api\/learning\/([\w-]+)\/bookmark$/);
    if (mBm && m === 'POST') {
      const prog = learn.progOf(mBm[1]);
      if (!prog) return j({ error: 'Программа не найдена' }, 404);
      const st = me.learning && me.learning[prog.id];
      if (!st || !st.boughtAt) return j({ error: 'Программа не куплена' }, 403);
      const sectionId = body && body.sectionId;
      if (!prog.sections.find(s => s.id === sectionId)) return j({ error: 'Раздел не найден' }, 404);
      st.bookmarks = st.bookmarks || {};
      const pct = body && body.pct;
      if (pct == null) delete st.bookmarks[sectionId];
      else st.bookmarks[sectionId] = Math.max(0, Math.min(100, +pct || 0));
      await saveUser(me);
      return j({ ok: true });
    }
    let mQuiz = p.match(/^\/api\/learning\/([\w-]+)\/quiz$/);
    if (mQuiz && m === 'POST') {
      const prog = learn.progOf(mQuiz[1]);
      if (!prog) return j({ error: 'Программа не найдена' }, 404);
      const st = me.learning && me.learning[prog.id];
      if (!st || !st.boughtAt) return j({ error: 'Программа не куплена' }, 403);
      if (!learn.progressFor(me, prog).allSectionsDone) return j({ error: 'Сначала пройдите все разделы' }, 400);
      const r = learn.checkQuiz(prog, (body && body.answers) || {});
      st.quizBest = Math.max(st.quizBest || 0, r.pct);
      if (r.passed) { st.quizPassed = true; if (!st.completedAt) st.completedAt = new Date().toISOString(); }
      await saveUser(me);
      return j({ correct: r.correct, total: r.total, pct: r.pct, passed: r.passed, program: learn.detailView(me, prog.id, lang) });
    }
  }

  // ── ИНТЕГРАЦИИ: порталы трудоустройства + фид вакансий ──
  if (p.startsWith('/api/job-portals')) {
    if (!me) return needAuth();
    if (!me.settings) me.settings = defaultSettings();
    if (!me.settings.feedToken) { me.settings.feedToken = shortCode(16).toLowerCase(); await saveUser(me); }
    const feedUrl = `${BASE}/feed/${me.settings.feedToken}/jobs.xml`;
    if (p === '/api/job-portals' && m === 'GET') {
      const conns = jpConns(me.settings);
      return j({ feedUrl, portals: JOB_PORTALS.map(pt => { const c = conns[pt.id] || {};
        return { ...pt, connected: jpIsConnected(me.settings, pt.id), login: c.login || '', hasPassword: !!c.password,
          apiKey: c.apiKey ? '••••' + String(c.apiKey).slice(-4) : '', feedUrl: pt.method === 'feed' ? feedUrl : '' }; }) });
    }
    let mJpConn = p.match(/^\/api\/job-portals\/([\w-]+)\/connect$/);
    if (mJpConn && m === 'POST') {
      const portal = JOB_PORTALS.find(x => x.id === mJpConn[1]);
      if (!portal) return j({ error: 'Портал не найден' }, 404);
      const conns = jpConns(me.settings); const c = conns[portal.id] = conns[portal.id] || {};
      if (body.login != null) c.login = String(body.login).trim().slice(0, 200);
      if (body.password) c.password = String(body.password).slice(0, 200);
      if (body.apiKey != null && !String(body.apiKey).startsWith('••••')) c.apiKey = String(body.apiKey).trim().slice(0, 400);
      if (!c.login && !c.apiKey) return j({ error: 'Укажите логин/пароль или API-ключ' }, 400);
      c.connectedAt = new Date().toISOString(); await saveUser(me); return j({ ok: true });
    }
    let mJpTest = p.match(/^\/api\/job-portals\/([\w-]+)\/test$/);
    if (mJpTest && m === 'POST') return j({ error: 'Проверка подключения доступна в десктоп-версии.' }, 400);
    let mJpDel = p.match(/^\/api\/job-portals\/([\w-]+)$/);
    if (mJpDel && m === 'DELETE') { const conns = jpConns(me.settings); delete conns[mJpDel[1]]; await saveUser(me); return j({ ok: true }); }
  }

  // ── Заглушки удалённых/отложенных экранов (чтобы фронт не падал) ──

  // ── СПРАВОЧНИК методики (для конструктора процесса) ──
  if (p === '/api/recruit/meta' && m === 'GET') {
    return j({ stages: recruit.WORKFLOW_STAGES.map(s => ({ key: s.key, kind: s.kind, title: recruit.stageTitle(s.key, lang) })),
      traits: recruit.traitsFor(lang), motivationLevels: recruit.motivationLevelsFor(lang),
      motivationQuestions: recruit.motivationQuestionsFor(lang), referenceQuestions: recruit.referenceQuestionsFor(lang),
      fields: recruit.REQUISITION_FIELDS });
  }
  // ── СТАТИСТИКА по вакансиям ──
  if (p === '/api/stats/vacancies' && m === 'GET') {
    if (!me) return needAuth();
    const [vr, pr, tr] = await Promise.all([
      S.select('vacancies', `user_id=eq.${me.id}&select=data`),
      S.select('participants', `user_id=eq.${me.id}&select=data`),
      S.select('tests', `user_id=eq.${me.id}&select=data`),
    ]);
    const vacs = vr.map(r => r.data), parts = pr.map(r => r.data), tests = tr.map(r => r.data);
    const rowFor = (vId) => {
      const ps = parts.filter(x => (vId === null ? !x.vacancyId : x.vacancyId === vId));
      const pids = new Set(ps.map(x => x.id));
      const ts = tests.filter(t => pids.has(t.participantId));
      const byStage = {}; ps.forEach(x => { const st = x.stage || 'Без этапа'; byStage[st] = (byStage[st] || 0) + 1; });
      return { candidates: ps.length, testsSent: ts.length, testsDone: ts.filter(t => t.status === 'done').length,
        testsPending: ts.filter(t => t.status !== 'done').length, byStage };
    };
    return j({ vacancies: vacs.map(v => ({ id: v.id, name: v.name, lang: v.lang || 'ru', ...rowFor(v.id) })), noVacancy: rowFor(null) });
  }
  // ── ПУБЛИЧНЫЙ отчёт по share-ссылке ──
  let mRPub = p.match(/^\/api\/r\/([\w-]+)$/);
  if (mRPub && m === 'GET') {
    const test = await S.one('tests', mRPub[1]);
    if (!test || !test.publicShare || test.status === 'locked') return j({ error: 'Недоступно' }, 404);
    const owner = await S.one('users', test.userId);
    if (owner && owner.blocked === true) return j({ error: 'Ссылка недоступна' }, 404);
    const part = await S.one('participants', test.participantId);
    const result = localizeResult(computeResult(test, part), test.type, lang);
    let hint = null; try { hint = resultHintFor(test, result, lang); } catch (e) {}
    try {
      const vac = part && part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
      const tgt = vac && (vac.target || (processOf(vac) || {}).target);
      const tl = tgt === 'executor' ? 'Дуер (стабильность, исполнитель)' : (tgt ? 'Виннер (нацелен на результат)' : null);
      const ai = await aiHintForTest(env, { test, type: test.type, heuristic: hint, lang, target: tl, vacName: vac ? vac.name : '' });
      hint = ai.hint; if (ai.dirty) await S.upsert('tests', { id: test.id, data: test });
    } catch (e) {}
    const pVac = part && part.vacancyId ? await S.one('vacancies', part.vacancyId) : null;
    return j({ lang, test: { type: test.type, title: testTitleOf(test.type), durationSec: test.durationSec, integrity: test.integrity || null },
      participant: part ? { name: part.name, surname: part.surname, age: part.age, vacancy: pVac ? pVac.name : '' } : null, result, hint });
  }

  // ── STRIPE: оплата пакетов тестов ──
  const gsAll = await settings();
  const activePlans = () => (gsAll.plans || []).filter(x => x.active !== false).sort((a, b) => (a.order || 0) - (b.order || 0));
  const stripeKey = env.STRIPE_SECRET_KEY || (gsAll.stripe && gsAll.stripe.secretKey) || '';
  const stripe = stripeKey ? makeStripe(stripeKey) : null;
  const creditPurchase = async (user, plan, method, sessionId, invoiceId) => {
    if (sessionId) { const dup = await S.select('purchases', `data->>sessionId=eq.${encodeURIComponent(sessionId)}&select=id`); if (dup.length) return null; }
    _ensureLots(user); // зафиксировать прежний баланс лотом (старые аккаунты) до пополнения
    user.balanceTotal = (user.balanceTotal || 0) + plan.qty;
    addBalanceLot(user, plan.qty, 'purchase');
    const purchase = { id: uid(12), userId: user.id, planId: plan.id, qty: plan.qty, amount: plan.price,
      method, status: 'paid', sessionId: sessionId || null, invoiceId: invoiceId || null, createdAt: new Date().toISOString() };
    await S.upsert('purchases', { id: purchase.id, data: purchase });
    await S.upsert('users', { id: user.id, data: user });
    await logBalance(user, plan.qty, 'purchase', { purchaseId: purchase.id, comment: `Покупка пакета «${plan.id}» (${method})` });
    await notifyAdminsPayment(env, S, user, plan, purchase, gsAll.currency);
    return purchase;
  };
  // Письмо клиенту после оплаты: фирменный шаблон + кнопка «Скачать фактуру (PDF)» (best-effort)
  const sendInvoiceMail = async (user, plan, purchase, mailLang) => {
    try {
      if (!env.RESEND_API_KEY || !user.email) return;
      let pdf = purchase.invoicePdf || null;
      if (!pdf && purchase.invoiceId && stripe) {
        try {
          const inv = await stripe.invoices.retrieve(purchase.invoiceId);
          purchase.invoicePdf = inv.invoice_pdf || null; purchase.invoiceUrl = inv.hosted_invoice_url || null; pdf = purchase.invoicePdf;
          await S.upsert('purchases', { id: purchase.id, data: purchase });
        } catch (_) {}
      }
      const cur = (gsAll.currency || 'eur').toUpperCase();
      const M = {
        ru: { subject: 'Оплата получена — фактура · HR PRO AI', headline: 'Спасибо за оплату!',
          body: `Пакет «${plan.qty} тестов» зачислен на ваш баланс. Сумма: <b>${plan.price} ${cur}</b>.` + (pdf ? ' Фактура по кнопке ниже, а также всегда доступна в кабинете: Баланс → История.' : ' Фактура будет доступна в кабинете: Баланс → История.'),
          cta: 'Скачать фактуру (PDF)', cta2: 'Открыть кабинет' },
        pl: { subject: 'Płatność otrzymana — faktura · HR PRO AI', headline: 'Dziękujemy za płatność!',
          body: `Pakiet „${plan.qty} testów” został doliczony do Twojego salda. Kwota: <b>${plan.price} ${cur}</b>.` + (pdf ? ' Faktura pod przyciskiem poniżej — jest też zawsze dostępna w panelu: Saldo → Historia.' : ' Faktura będzie dostępna w panelu: Saldo → Historia.'),
          cta: 'Pobierz fakturę (PDF)', cta2: 'Otwórz panel' },
        en: { subject: 'Payment received — invoice · HR PRO AI', headline: 'Thank you for your payment!',
          body: `The "${plan.qty} tests" package has been credited to your balance. Amount: <b>${plan.price} ${cur}</b>.` + (pdf ? ' Your invoice is available via the button below and anytime in your account: Balance → History.' : ' The invoice will be available in your account: Balance → History.'),
          cta: 'Download invoice (PDF)', cta2: 'Open account' },
      };
      const L = M[mailLang] || M.ru;
      const html = wrapEmailEdge({ lang: ['ru', 'pl', 'en'].includes(mailLang) ? mailLang : 'ru', baseUrl: BASE, subject: L.subject,
        headline: L.headline, bodyHtml: L.body, ctaUrl: pdf || (BASE + '/app'), ctaLabel: pdf ? L.cta : L.cta2 });
      await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.RESEND_FROM || 'HR PRO AI <info@hr-pro.ai>', to: [user.email], subject: L.subject, html }),
      });
    } catch (_) { /* письмо не критично */ }
  };

  if (p === '/api/checkout' && m === 'POST') {
    if (!me) return needAuth();
    const plan = activePlans().find(x => x.id === body.planId);
    if (!plan) return j({ error: 'Неизвестный пакет' }, 400);
    if (!stripe) { const purchase = await creditPurchase(me, plan, 'demo'); return j({ simulated: true, balance: publicUser(me), purchase }); }
    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ price_data: { currency: gsAll.currency || 'eur',
          product_data: { name: `${gsAll.portalName || 'HR PRO AI'} — ${plan.qty} тестов` }, unit_amount: plan.price * 100 }, quantity: 1 }],
        customer_email: me.email, client_reference_id: me.id,
        success_url: `${BASE}/app?checkout={CHECKOUT_SESSION_ID}`, cancel_url: `${BASE}/app?checkout=cancel`,
        metadata: { userId: me.id, planId: plan.id, qty: String(plan.qty), lang: ['ru', 'pl', 'en'].includes(body.lang) ? body.lang : 'ru' },
        // Автовыставление фактуры (invoice) после оплаты — клиент скачивает PDF в кабинете
        invoice_creation: { enabled: true, invoice_data: { description: `${plan.qty} тестов · пакет «${plan.id}»`, metadata: { userId: me.id, planId: plan.id } } },
        payment_intent_data: { description: `${plan.qty} тестов · пакет «${plan.id}»`, metadata: { userId: me.id, planId: plan.id } },
      }, { idempotencyKey: `co_${me.id}_${plan.id}_${Math.floor(Date.now() / 60000)}` });
      return j({ url: session.url });
    } catch (e) { return j({ error: 'Stripe: ' + e.message }, 500); }
  }
  if (p === '/api/checkout/confirm' && m === 'POST') {
    if (!me) return needAuth();
    if (!stripe || !body.sessionId) return j({ error: 'Нет сессии' }, 400);
    try {
      const s = await stripe.checkout.sessions.retrieve(body.sessionId);
      if (s.payment_status !== 'paid') return j({ error: 'Оплата не завершена' }, 400);
      const plan = activePlans().find(x => x.id === s.metadata.planId);
      if (plan) {
        const pu = await creditPurchase(me, plan, 'stripe', body.sessionId, typeof s.invoice === 'string' ? s.invoice : (s.invoice && s.invoice.id));
        if (pu) await sendInvoiceMail(me, plan, pu, (s.metadata && s.metadata.lang) || 'ru');
      }
      const fresh = await S.one('users', me.id);
      return j({ balance: publicUser(fresh || me) });
    } catch (e) { return j({ error: e.message }, 500); }
  }
  // Фактура покупки: PDF-ссылка Stripe (лениво подтягиваем и кэшируем на записи покупки)
  let mInv = p.match(/^\/api\/purchases\/([\w-]+)\/invoice$/);
  if (mInv && m === 'GET') {
    if (!me) return needAuth();
    const row = await S.one('purchases', mInv[1]);
    if (!row || row.userId !== me.id) return j({ error: 'Не найдено' }, 404);
    if (row.invoicePdf) return j({ url: row.invoicePdf, hosted: row.invoiceUrl || null });
    if (!stripe) return j({ error: 'Stripe не настроен' }, 400);
    try {
      let invId = row.invoiceId;
      if (!invId && row.sessionId) {
        const sess = await stripe.checkout.sessions.retrieve(row.sessionId);
        invId = typeof sess.invoice === 'string' ? sess.invoice : (sess.invoice && sess.invoice.id);
        if (invId) row.invoiceId = invId;
      }
      if (!invId) return j({ error: 'Для этого платежа фактура не выставлялась' }, 404);
      const inv = await stripe.invoices.retrieve(invId);
      if (!inv || !inv.invoice_pdf) return j({ error: 'Фактура ещё готовится — попробуйте через минуту' }, 409);
      row.invoicePdf = inv.invoice_pdf; row.invoiceUrl = inv.hosted_invoice_url || null;
      await S.upsert('purchases', { id: row.id, data: row });
      return j({ url: row.invoicePdf, hosted: row.invoiceUrl });
    } catch (e) { return j({ error: 'Stripe: ' + e.message }, 502); }
  }
  if (isWebhook && m === 'POST') {
    if (!stripe) return j({ error: 'Stripe не настроен' }, 400);
    const whSecret = ((gsAll.stripe && gsAll.stripe.webhookSecret) || env.STRIPE_WEBHOOK_SECRET || '').trim();
    if (!whSecret) return j({ error: 'Webhook secret не настроен' }, 400);
    let event;
    try { event = await stripe.webhooks.constructEventAsync(rawBody, req.headers.get('stripe-signature'), whSecret); }
    catch (e) { return j({ error: 'Подпись не прошла проверку' }, 400); }
    const s = event.data && event.data.object;
    const creditFromSession = async (sess) => {
      if (!sess || !sess.metadata || !sess.metadata.userId) return;
      const user = await S.one('users', sess.metadata.userId);
      const plan = activePlans().find(x => x.id === sess.metadata.planId);
      if (user && plan) {
        const pu = await creditPurchase(user, plan, 'stripe', sess.id, typeof sess.invoice === 'string' ? sess.invoice : (sess.invoice && sess.invoice.id));
        if (pu) await sendInvoiceMail(user, plan, pu, (sess.metadata && sess.metadata.lang) || 'ru');
      }
    };
    if (event.type === 'checkout.session.completed' && s && s.payment_status === 'paid') await creditFromSession(s);
    else if (event.type === 'checkout.session.async_payment_succeeded') await creditFromSession(s);
    return j({ received: true });
  }

  // маршрут ещё не портирован на edge
  return j({ error: 'edge: маршрут в разработке', path: p }, 501);
}

// ── HTML-роуты SPA → clean-путь статического файла (Pages сам маппит на *.html
// без лишнего редиректа; index.html отдаётся по '/') ────────────────────────────
const HTML_MAP = [
  [/^\/$/, '/landing'],
  [/^\/login$/, '/login'],
  [/^\/verify-email$/, '/verify-email'],
  [/^\/reset$/, '/reset'],
  [/^\/guide(\/|$)/, '/guide'],
  [/^\/storage\/guide(\/|$)/, '/guide'],
  [/^\/privacy$/, '/privacy'],
  [/^\/terms$/, '/terms'],
  [/^\/support$/, '/support'],
  [/^\/docs\/integrations$/, '/support'],
  [/^\/blog$/, '/blog'],
  [/^\/blog\/[\w-]+$/, '/blog-post'],
  [/^\/admin$/, '/admin'],
  [/^\/(app|dashboard|home|vacancies|balance|search|education|anketas|settings|faq|instruct)(\/|$)/, '/'],
  [/^\/result\//, '/'],
  [/^\/t\//, '/take'],
  [/^\/a\//, '/anketa'],
  [/^\/(req|new-req)\//, '/req'],
  [/^\/r\//, '/report-public'],
];

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // www.hr-pro.ai → hr-pro.ai одним 301 (иначе Google видит дубль главной)
    if (url.hostname.startsWith('www.')) { url.hostname = url.hostname.slice(4); return Response.redirect(url.toString(), 301); }
    try {
      if (url.pathname.startsWith('/api/') || url.pathname === '/sitemap.xml') {
        const res = await api(req, env, url, ctx);
        // Ошибки оплаты Anthropic клиентам не показываем: вместо них «технические работы» (админам уходит письмо).
        if (res && res.status >= 400 && !url.pathname.startsWith('/api/admin/') && (res.headers.get('content-type') || '').includes('json')) {
          const t = await res.clone().text().catch(() => '');
          if (/credit balance is too low|too low to access the Anthropic/i.test(t)) return j({ error: AI_BUSY_TEXT, code: 'ai_unavailable' }, 503);
        }
        return res;
      }
      // Страница готовой расшифровки (открывается в новой вкладке из портала)
      const mDec = url.pathname.match(/^\/decode\/([\w-]+)\/([a-z]+)$/);
      if (mDec) return await decodePage(req, env, url, mDec[1], mDec[2]);
      // Публичная расшифровка по ссылке-токену (без авторизации): /rd/{testId}.{kind}.{token}
      const mRd = url.pathname.match(/^\/rd\/([\w.-]+)$/);
      if (mRd) {
        const parts = mRd[1].split('.');
        if (parts.length >= 3) {
          const token = parts.pop(), kind = parts.pop(), testId = parts.join('.');
          const S = supa(env);
          const test = await S.one('tests', testId);
          const sh = test && test.decodeShares && test.decodeShares[kind];
          const fresh = sh && sh.token === token && (Date.now() - new Date(sh.createdAt).getTime() < 30 * 86400000);
          if (test && fresh) {
            const owner = await S.one('users', test.userId);
            if (!(owner && owner.blocked)) {
              const html = await renderDecodeHtml(env, S, url, test, kind, url.searchParams.get('lang'), { publicView: true });
              if (html) return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
            }
          }
        }
        return new Response('Ссылка недоступна или истекла', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    } catch (e) {
      return j({ error: 'edge error: ' + (e.message || e) }, 500);
    }
    // Отписка от писем: проверяем токен, показываем подтверждение
    if (url.pathname === '/unsubscribe') {
      const lang = ['ru', 'pl', 'en'].includes(url.searchParams.get('lang')) ? url.searchParams.get('lang') : 'ru';
      let email = '', valid = false;
      try { email = atob(url.searchParams.get('e') || ''); const { unsubToken } = await import('./notify-edge.js'); valid = !!email && url.searchParams.get('t') === await unsubToken(env.SECRET, email); } catch (_) {}
      const T = { ru: { ok: 'Вы отписаны', okSub: 'Вы больше не будете получать письма о подборе на этот адрес.', bad: 'Ссылка недействительна', badSub: 'Не удалось подтвердить отписку.', home: 'На главную' }, pl: { ok: 'Wypisano', okSub: 'Nie będziesz już otrzymywać wiadomości rekrutacyjnych.', bad: 'Nieprawidłowy link', badSub: 'Nie udało się potwierdzić wypisania.', home: 'Strona główna' }, en: { ok: 'You are unsubscribed', okSub: 'You will no longer receive hiring emails at this address.', bad: 'Invalid link', badSub: 'We could not confirm the unsubscribe.', home: 'Home' } }[lang];
      const title = valid ? T.ok : T.bad, sub = valid ? T.okSub : T.badSub, icon = valid ? '#43e0a0' : '#e0555b';
      const base = (env.BASE_URL || 'https://hr-pro.ai').replace(/\/+$/, '');
      return new Response(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — HR PRO AI</title><link href="https://fonts.googleapis.com/css2?family=Manrope:wght@700;800&family=Inter:wght@400;500;600&display=swap" rel="stylesheet"></head><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(ellipse 90% 60% at 50% -10%,#12132b,#070813 60%);font-family:Inter,system-ui,sans-serif;color:#9aa3bf"><div style="max-width:440px;text-align:center;padding:40px 28px"><div style="width:60px;height:60px;margin:0 auto 22px;border-radius:16px;display:grid;place-items:center;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.1)"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="${icon}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${valid ? '<path d="M5 12l4 4 10-11"/>' : '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>'}</svg></div><h1 style="font-family:Manrope,sans-serif;font-weight:800;font-size:24px;color:#fff;margin:0 0 10px">${title}</h1><p style="font-size:14.5px;line-height:1.6;margin:0 0 26px">${sub}</p><a href="${base}/" style="display:inline-block;font-family:Manrope,sans-serif;font-weight:700;font-size:14px;color:#fff;padding:12px 26px;border-radius:12px;background:linear-gradient(135deg,#8b6cff,#6f97ff);text-decoration:none">${T.home}</a></div></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    // Публичный JobPosting-фид вакансий для агрегаторов
    const mFeed = url.pathname.match(/^\/feed\/([\w-]+)\/jobs\.xml$/);
    if (mFeed) {
      const S2 = supa(env);
      const rows = await S2.select('users', `data->settings->>feedToken=eq.${mFeed[1]}&select=data`).catch(() => []);
      const user = rows[0] && rows[0].data;
      if (!user) return new Response('Not found', { status: 404 });
      const base = (env.BASE_URL || 'https://hr-pro.ai').replace(/\/+$/, '');
      const [vr, ar, rr] = await Promise.all([
        S2.select('vacancies', `data->>userId=eq.${user.id}&select=data`).catch(() => []),
        S2.select('anketas', `data->>userId=eq.${user.id}&select=data`).catch(() => []),
        S2.select('requisitions', `data->>userId=eq.${user.id}&select=data`).catch(() => []),
      ]);
      const anks = ar.map(r => r.data), reqs = rr.map(r => r.data);
      const formOf = v => v.form || (v.requisitionId ? ((reqs.find(x => x.id === v.requisitionId) || {}).form || null) : null);
      const jobs = vr.map(r => r.data).filter(v => v.published).map(v => {
        const a = anks.find(x => x.vacancyId === v.id); const form = formOf(v);
        const days = (() => { try { const pr = processOf(v); return (pr && pr.linkDays) || 30; } catch (_) { return 30; } })();
        return { v, form, url: a ? `${base}/a/${a.slug}` : '', desc: v.adText || v.name,
          expires: new Date((v.createdAt ? new Date(v.createdAt).getTime() : Date.now()) + days * 86400000).toISOString() };
      }).filter(x => x.url);
      const items = jobs.map(x => {
        const city = jobLocality(x.form); const salary = String((x.form && x.form.salary) || '').trim(); const jt = jobEmploymentType(x.form);
        return `  <job>\n    <title><![CDATA[${x.v.name}]]></title>\n    <date><![CDATA[${x.v.createdAt || new Date().toISOString()}]]></date>\n    <expirationdate><![CDATA[${x.expires}]]></expirationdate>\n    <referencenumber><![CDATA[${x.v.id}]]></referencenumber>\n    <url><![CDATA[${x.url}]]></url>\n    <company><![CDATA[${user.company || ''}]]></company>\n    <city><![CDATA[${city}]]></city>\n    <country><![CDATA[PL]]></country>\n    <jobtype><![CDATA[${jt}]]></jobtype>${salary ? `\n    <salary><![CDATA[${salary}]]></salary>` : ''}\n    <description><![CDATA[${x.desc}]]></description>\n  </job>`;
      }).join('\n');
      const xml = `<?xml version="1.0" encoding="utf-8"?>\n<source>\n  <publisher><![CDATA[${user.company || 'HR PRO AI'}]]></publisher>\n  <publisherurl><![CDATA[${base}]]></publisherurl>\n  <lastBuildDate><![CDATA[${new Date().toISOString()}]]></lastBuildDate>\n${items}\n</source>`;
      return new Response(xml, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
    }

    // Подписка на календарь собеседований (ICS) — Google/Outlook/Apple подтягивают события сами.
    const mCalFeed = url.pathname.match(/^\/cal\/([\w-]+)\/interviews\.ics$/);
    if (mCalFeed) {
      const S2 = supa(env);
      const rows = await S2.select('users', `data->settings->>calFeedToken=eq.${mCalFeed[1]}&select=data`).catch(() => []);
      const user = rows[0] && rows[0].data;
      if (!user) return new Response('Not found', { status: 404 });
      const escI = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
      const evs = (user.calendar || []).filter(e => e.date);
      const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//HR PRO AI//Interviews//RU', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
        'X-WR-CALNAME:HR PRO AI — собеседования', 'REFRESH-INTERVAL;VALUE=DURATION:PT30M', 'X-PUBLISHED-TTL:PT30M'];
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
      for (const e of evs) {
        const dt = e.date.replace(/-/g, '') + 'T' + String(e.time || '10:00').replace(':', '').padStart(4, '0') + '00';
        const endD = (() => { const [hh, mm] = String(e.time || '10:00').split(':').map(Number); const t = new Date(2000, 0, 1, hh, mm + 60); return e.date.replace(/-/g, '') + 'T' + String(t.getHours()).padStart(2, '0') + String(t.getMinutes()).padStart(2, '0') + '00'; })();
        lines.push('BEGIN:VEVENT', 'UID:' + e.id + '@hr-pro.ai', 'DTSTAMP:' + stamp,
          'DTSTART:' + dt, 'DTEND:' + endD,
          'SUMMARY:' + escI('Собеседование: ' + (e.candidate || '') + (e.role ? ' — ' + e.role : '')),
          'DESCRIPTION:' + escI([e.interviewer ? 'Интервьюер: ' + e.interviewer : '', e.meetingLink || '', e.note || ''].filter(Boolean).join('\n')),
          'LOCATION:' + escI(e.meetingLink || ''), 'END:VEVENT');
      }
      lines.push('END:VCALENDAR');
      return new Response(lines.join('\r\n'), { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-cache' } });
    }

    // Прокси видео-уроков из Supabase Storage (bucket media/edu) — same-origin + корректные Range/кэш.
    // Supabase на bytes=0- отдаёт 206 без валидного Content-Range → нативный <video> в Chrome виснет на 0:00.
    // Здесь форвардим Range и переписываем заголовки так, чтобы media-pipeline корректно стримил.
    const mMedia = url.pathname.match(/^\/media\/([\w.\-\/]+\.mp4)$/);
    if (mMedia && (mMedia[1].includes('..') || mMedia[1].startsWith('/'))) return new Response('Bad request', { status: 400 });
    if (mMedia) {
      const supaBase = (env.SUPABASE_URL || '').replace(/\/+$/, '');
      // без подпапки — это видео-урок (bucket media/edu); с подпапкой (learning/…) — как есть
      const rel = mMedia[1].indexOf('/') >= 0 ? mMedia[1] : ('edu/' + mMedia[1]);
      const src = `${supaBase}/storage/v1/object/public/media/${rel}`;
      const range = req.headers.get('Range');
      const upstream = await fetch(src, { headers: range ? { Range: range } : {} });
      if (!upstream.ok && upstream.status !== 206) return new Response('Not found', { status: 404 });
      const h = new Headers();
      h.set('Content-Type', 'video/mp4');
      h.set('Accept-Ranges', 'bytes');
      // Частичные (206) ответы НЕ кэшируем публично — иначе Cloudflare может отдать байты одного
      // диапазона на запрос другого (Range не входит в ключ кэша) и поток бьётся. Кэшируем только полный 200.
      h.set('Cache-Control', upstream.status === 206 ? 'no-store' : 'public, max-age=86400');
      const cl = upstream.headers.get('Content-Length'); if (cl) h.set('Content-Length', cl);
      const cr = upstream.headers.get('Content-Range'); if (cr) h.set('Content-Range', cr);
      return new Response(upstream.body, { status: upstream.status, headers: h });
    }
    // Google for Jobs: серверная JSON-LD разметка (JobPosting) на публичной анкете /a/:slug.
    // Берём статический anketa.html и инжектим <script ld+json> + title/OG-мета в <head>.
    const mAnkPage = url.pathname.match(/^\/a\/([\w-]+)\/?$/);
    if (mAnkPage) {
      try {
        const S2 = supa(env);
        const a = (await S2.select('anketas', `data->>slug=eq.${encodeURIComponent(mAnkPage[1])}&select=data`)).map(r => r.data)[0];
        if (a && a.vacancyId) {
          const [vac, owner] = await Promise.all([S2.one('vacancies', a.vacancyId), S2.one('users', a.userId)]);
          if (vac && vac.published && owner && owner.blocked !== true) {
            let form = vac.form || null;
            if (!form && vac.requisitionId) { const rq = await S2.one('requisitions', vac.requisitionId).catch(() => null); form = rq && rq.form; }
            const base = (env.BASE_URL || 'https://hr-pro.ai').replace(/\/+$/, '');
            const pageUrl = `${base}/a/${a.slug}`;
            let validDays = 30; try { const pr = processOf(vac); if (pr && pr.linkDays) validDays = pr.linkDays; } catch (_) {}
            const validThrough = new Date(Date.now() + validDays * 86400000).toISOString();
            const jp = buildJobPosting({ vac, form, company: owner.company, logo: (owner.settings && owner.settings.logo) || '',
              url: pageUrl, validThrough, description: a.description || vac.adText || vac.name });
            const assetUrl = new URL(url); assetUrl.pathname = '/anketa';
            const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), { headers: req.headers }));
            let html = await res.text();
            const escH = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            const ld = `<script type="application/ld+json">${JSON.stringify(jp).replace(/</g, '\\u003c')}</script>`;
            const title = `${vac.name}${owner.company ? ' — ' + owner.company : ''}`;
            const metaDesc = String((a.description || vac.adText || vac.name) || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
            const headInj = `${ld}\n<title>${escH(title)}</title>\n<meta name="description" content="${escH(metaDesc)}">\n<meta property="og:title" content="${escH(title)}">\n<meta property="og:description" content="${escH(metaDesc)}">\n<meta property="og:type" content="website">\n<meta property="og:url" content="${escH(pageUrl)}">`;
            html = html.replace(/<\/head>/i, headInj + '</head>');
            return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=600' } });
          }
        }
      } catch (_) { /* фолбэк — обычная статика ниже */ }
    }
    // HTML SPA-роуты — отдать содержимое нужного файла по clean-пути (без редиректа).
    // HTML отдаём с no-cache: иначе edge/браузер держат старую страницу со СТАРЫМ ?v= у css/js,
    // и новые деплои не видны вернувшимся пользователям. Сами css/js кэшируются по ?v=-штампу.
    for (const [re, clean] of HTML_MAP) {
      if (re.test(url.pathname)) {
        const assetUrl = new URL(url); assetUrl.pathname = clean;
        const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), { headers: req.headers }));
        const h = new Headers(res.headers);
        h.set('Cache-Control', 'no-cache, must-revalidate');
        return new Response(res.body, { status: res.status, headers: h });
      }
    }
    // остальное — статика как есть (css/js/img)
    return env.ASSETS.fetch(req);
  },
};
