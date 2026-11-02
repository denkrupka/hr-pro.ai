'use strict';
const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('path');
const fs = require('fs');

const { db, save, uid, shortCode, nowISO } = require('./src/db');
const { hashPassword, verifyPassword } = require('./src/auth');
const oca = require('./src/scoring/oca');
const sales = require('./src/scoring/sales');
const ai = require('./src/ai');
const recruit = require('./src/recruitment');
const air = require('./src/ai-recruit');
const learn = require('./src/learning');
const integ = require('./src/integrations');
const notif = require('./src/notifications');
const salesAgent = require('./src/sales-agent');
const aiDecodeRoutes = require('./src/ai-decode-routes');
const refai = require('./src/references-ai');
const aiCallPrompts = require('./src/ai-call-prompts');
const callLog = require('./src/ai-call-log');
const scheduler = require('./src/call-scheduler');
const salesSched = require('./src/sales-scheduler');
const aiFinal = require('./src/ai-final');
const aiAd = require('./src/ai-ad');
const { localizeResult } = require('./src/i18n-content');
const RES_LANGS = ['ru', 'pl', 'en'];
const pickLang = req => { const l = (req.query && req.query.lang) || ''; return RES_LANGS.includes(l) ? l : 'ru'; };

const RESULT_TEST = require('./data/result-test.json');
const LOGIC_TEST = require('./data/logic-test.json');
const SALES_TEST = require('./data/sales-test.json');
let OCA_QUESTIONS = [];
try { OCA_QUESTIONS = require('./data/oca-questions.json'); } catch (_) { OCA_QUESTIONS = []; }

const crypto = require('crypto');
const SECRET = process.env.SECRET || 'hraipro-dev-secret-change-me';
const PORT = process.env.PORT || 3000;
const ENV_BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
let BASE_URL = ENV_BASE_URL; // может быть переопределён глобальной настройкой baseUrl (админка)

// ---------- Подтверждение email (верификация при регистрации) ----------
function emailVerifyToken(email, exp) { return crypto.createHmac('sha256', SECRET).update('verify:' + String(email || '').toLowerCase() + ':' + exp).digest('hex').slice(0, 32); }
function emailVerifyUrl(email, lang) {
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400; // ссылка живёт 3 дня
  const base = String(BASE_URL || '').replace(/\/+$/, '');
  return `${base}/api/verify-email?e=${Buffer.from(email).toString('base64')}&t=${emailVerifyToken(email, exp)}&exp=${exp}&lang=${lang || 'ru'}`;
}
function sendVerifyEmail(user, lang) {
  try {
    if (!integ.isConfigured(user.settings, 'resend')) return;
    const lg = ['ru', 'pl', 'en'].includes(lang) ? lang : 'ru';
    const V = {
      ru: { subject: 'Подтвердите email — HR PRO AI', eyebrow: 'Подтверждение почты', headline: `Здравствуйте, ${user.name}!`,
        body: 'Спасибо за регистрацию в HR PRO AI. Остался один шаг — подтвердите ваш email, и мы сразу перейдём к настройке портала.', cta: 'Подтвердить email' },
      pl: { subject: 'Potwierdź email — HR PRO AI', eyebrow: 'Potwierdzenie poczty', headline: `Dzień dobry, ${user.name}!`,
        body: 'Dziękujemy za rejestrację w HR PRO AI. Został jeden krok — potwierdź swój email, a od razu przejdziemy do konfiguracji portalu.', cta: 'Potwierdź email' },
      en: { subject: 'Confirm your email — HR PRO AI', eyebrow: 'Email confirmation', headline: `Hello, ${user.name}!`,
        body: 'Thanks for signing up for HR PRO AI. One step left — confirm your email and we’ll go straight to setting up your portal.', cta: 'Confirm email' },
    }[lg];
    integ.sendEmail(user.settings, { to: user.email, lang: lg, baseUrl: BASE_URL, subject: V.subject,
      eyebrow: V.eyebrow, headline: V.headline, bodyHtml: V.body, ctaLabel: V.cta, ctaUrl: emailVerifyUrl(user.email, lg) })
      .catch(e => console.error('[verify-email]', e.message));
  } catch (e) { console.error('[verify-email]', e.message); }
}

// ---------- Отписка от писем (unsubscribe) ----------
function unsubToken(email) { return crypto.createHmac('sha256', SECRET).update('unsub:' + String(email || '').toLowerCase()).digest('hex').slice(0, 24); }
function unsubUrlFor(email, lang) {
  const e = Buffer.from(String(email || '').toLowerCase()).toString('base64url');
  return `${BASE_URL}/unsubscribe?e=${e}&t=${unsubToken(email)}&lang=${lang || 'ru'}`;
}
function isUnsubscribed(email) { const s = db().unsubscribes || []; return s.includes(String(email || '').toLowerCase()); }
function addUnsubscribe(email) { const d = db(); if (!Array.isArray(d.unsubscribes)) d.unsubscribes = []; const e = String(email || '').toLowerCase(); if (e && !d.unsubscribes.includes(e)) { d.unsubscribes.push(e); save(); } }

// ---------- ГЛОБАЛЬНЫЕ настройки портала (db.settings; управляются из админки) ----------
const SETTINGS_DEFAULT = {
  portalName: 'HR AI Pro', baseUrl: '', supportEmail: '',
  // Бесплатно при регистрации — по одному тесту каждого вида (Резалт, Тулс, Логис, Сэйлс, Знания)
  registrationOpen: true, signupBonus: 5,
  defaultLinkDays: 3, defaultUiLang: 'ru', defaultTimezone: 'GMT+3 Europe/Moscow',
  passwordMinLength: 6, maintenanceMode: false, maintenanceMessage: '',
  currency: 'eur',
  plans: null,          // мигрируются из PLANS при первом старте
  stripe: { secretKey: '', webhookSecret: '' },
  integrations: {},
  defaultEmailTemplates: null, defaultSmsTemplates: null, defaultMailTemplates: null,
};
function portalSettings() {
  const data = db();
  if (!data.settings || Array.isArray(data.settings)) data.settings = {};
  const s = data.settings;
  for (const k of Object.keys(SETTINGS_DEFAULT)) {
    if (s[k] === undefined) s[k] = JSON.parse(JSON.stringify(SETTINGS_DEFAULT[k]));
  }
  if (!s.stripe || typeof s.stripe !== 'object') s.stripe = { secretKey: '', webhookSecret: '' };
  if (!s.integrations || typeof s.integrations !== 'object') s.integrations = {};
  return s;
}
// Применить настройки, влияющие на окружение (после старта и после сохранения из админки)
function applyPortalEnv() {
  const s = portalSettings();
  BASE_URL = String(s.baseUrl || '').trim() || ENV_BASE_URL;
  initStripe();
}

const app = express();
// Stripe-webhook требует сырое тело для проверки подписи — json-парсер его пропускает
const jsonParser = express.json({ limit: '55mb' });
app.use((req, res, next) => (req.path === '/api/stripe/webhook' ? next() : jsonParser(req, res, next)));
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads', 'cv');
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (_) {}
// сохранить CV из dataURL, вернуть публичный url
function saveCv(dataUrl, name) {
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 12 * 1024 * 1024) return null;
  const extMap = { 'application/pdf': 'pdf', 'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'image/png': 'png', 'image/jpeg': 'jpg' };
  let ext = extMap[m[1]] || (String(name || '').split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
  const file = uid(16) + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), buf);
  return '/uploads/cv/' + file;
}
// Общая загрузка медиа (картинки/видео для вопросов проверки знаний)
const MEDIA_DIR = path.join(__dirname, 'public', 'uploads', 'media');
try { fs.mkdirSync(MEDIA_DIR, { recursive: true }); } catch (_) {}
function saveMedia(dataUrl, name) {
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 40 * 1024 * 1024) return null;
  const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/ogg': 'ogv' };
  const ext = extMap[m[1]] || (String(name || '').split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
  const file = uid(16) + '.' + ext;
  fs.writeFileSync(path.join(MEDIA_DIR, file), buf);
  return '/uploads/media/' + file;
}
app.set('trust proxy', 1); // за реверс-прокси (Cloudflare/nginx) — корректный req.ip и secure-cookie
app.use(cookieParser(SECRET));
// Общие опции session-cookie: Secure в проде (HTTPS), HttpOnly, подпись, SameSite=Lax.
const IS_PROD = process.env.NODE_ENV === 'production';
const COOKIE_OPTS = { signed: true, httpOnly: true, secure: IS_PROD, sameSite: 'lax' };
// Константное по времени сравнение строк (секреты вебхуков).
function timingSafeStrEq(a, b) {
  a = String(a || ''); b = String(b || '');
  try { const A = Buffer.from(a), B = Buffer.from(b); if (A.length !== B.length) return false; return require('crypto').timingSafeEqual(A, B); }
  catch (_) { return a === b; }
}
// Best-effort IP rate-limit для публичных эндпоинтов.
const _rl = new Map();
function ipAllow(key, limit, windowMs) {
  const nowMs = Date.now();
  const arr = (_rl.get(key) || []).filter(t => nowMs - t < windowMs);
  if (arr.length >= limit) { _rl.set(key, arr); return false; }
  arr.push(nowMs); _rl.set(key, arr);
  if (_rl.size > 5000) { for (const k of _rl.keys()) { if (_rl.size <= 4000) break; _rl.delete(k); } }
  return true;
}

// ---------- Режим обслуживания (глобальная настройка; админы работают как обычно) ----------
app.use((req, res, next) => {
  const gs = portalSettings();
  if (!gs.maintenanceMode) return next();
  const p = req.path;
  if (p === '/login' || p === '/api/login' || p === '/api/logout' || p === '/api/meta' || p === '/api/stripe/webhook'
    || p.startsWith('/css/') || p.startsWith('/js/') || p.startsWith('/img/') || p.startsWith('/uploads/') || p === '/favicon.ico'
    || p === '/admin' || p.startsWith('/api/admin/')) return next();
  const u = currentUser(req);
  if (u && u.role === 'admin') return next();
  const msg = gs.maintenanceMessage || 'Мы скоро вернёмся.';
  if (p.startsWith('/api/')) return res.status(503).json({ error: 'Портал на обслуживании: ' + msg, maintenance: true });
  return res.status(503).send(`<!doctype html><html lang="ru"><meta charset="utf-8"><title>${gs.portalName || 'HR AI Pro'}</title>
    <body style="font-family:Manrope,system-ui,sans-serif;background:#f4f7fc;display:grid;place-items:center;height:100vh;margin:0">
    <div style="text-align:center;max-width:460px;padding:20px"><h1 style="color:#16203a">Портал на обслуживании</h1>
    <p style="color:#6b768e;line-height:1.6">${String(msg).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</p></div></body></html>`);
});

// ---------- helpers ----------
const TEST_TYPES = {
  tools: { key: 'tools', title: 'Тулс' },
  result: { key: 'result', title: 'Резалт' },
  logic: { key: 'logic', title: 'Логис' },
  sales: { key: 'sales', title: 'Сэйлс' },
};

// Языки отправляемых кандидату писем/ссылок
const LANGS = [
  { code: 'ru', name: 'Русский' },
  { code: 'uk', name: 'Украи́нский' },
  { code: 'pl', name: 'Польский' },
  { code: 'en', name: 'Английский' },
];
// Шаблоны писем кандидату по языкам. Плейсхолдеры: {candidate} {company} {vacancy} {test} {link}
const DEFAULT_TEMPLATES = {
  ru: { subject: 'Приглашение на тестирование — {company}', body: 'Здравствуйте!\n\nКомпания «{company}» приглашает вас пройти онлайн-тест «{test}» по вакансии «{vacancy}».\nПройдите тест по ссылке: {link}\n\nЭто займёт немного времени. Заранее спасибо!' },
  uk: { subject: 'Запрошення на тестування — {company}', body: 'Вітаємо!\n\nКомпанія «{company}» запрошує вас пройти онлайн-тест «{test}» за вакансією «{vacancy}».\nПройдіть тест за посиланням: {link}\n\nЦе займе небагато часу. Заздалегідь дякуємо!' },
  pl: { subject: 'Zaproszenie na test — {company}', body: 'Dzień dobry!\n\nFirma „{company}” zaprasza do wykonania testu online „{test}” na stanowisko „{vacancy}”.\nWypełnij test pod linkiem: {link}\n\nZajmie to tylko chwilę. Z góry dziękujemy!' },
  en: { subject: 'Assessment invitation — {company}', body: 'Hello!\n\n{company} invites you to take the online test "{test}" for the "{vacancy}" position.\nComplete the test at: {link}\n\nIt won\'t take long. Thank you!' },
};
const DEFAULT_SMS = {
  ru: 'Приглашаем пройти «{test}» по вакансии «{vacancy}»: {link}',
  uk: 'Запрошуємо пройти «{test}» за вакансією «{vacancy}»: {link}',
  pl: 'Zapraszamy do testu „{test}” na stanowisko „{vacancy}”: {link}',
  en: 'Please take the "{test}" test for "{vacancy}": {link}',
};
// ===== Шаблоны писем под каждое событие (тест / статус) × язык (как в HR-сканере) =====
const MAIL_SEND_ITEMS = ['result', 'result_emp', 'tools', 'logic', 'sales', 'video', 'regard'];
const MAIL_STATUS_ITEMS = ['rejected', 'interview', 'reserve', 'accepted'];
const MAIL_LANGS = ['ru', 'uk', 'pl', 'en'];
const TEST_NAMES = {
  ru: { result: 'Резалт', result_emp: 'Резалт (Сотрудники)', tools: 'Тулс', logic: 'Логис', sales: 'Сэйлс', video: 'Видеоинтервью', regard: 'Регард' },
  uk: { result: 'Резалт', result_emp: 'Резалт (Співробітники)', tools: 'Тулс', logic: 'Логіс', sales: 'Сейлс', video: 'Відеоінтерв’ю', regard: 'Регард' },
  pl: { result: 'Result', result_emp: 'Result (Pracownicy)', tools: 'Tools', logic: 'Logic', sales: 'Sales', video: 'Wideorozmowa', regard: 'Regard' },
  en: { result: 'Result', result_emp: 'Result (Employees)', tools: 'Tools', logic: 'Logic', sales: 'Sales', video: 'Video interview', regard: 'Regard' },
};
// Тема письма-приглашения (одна на все тесты, как в HR-сканере)
// ── Дефолтные шаблоны писем (полные тексты, из hrscanner; синхронизировать с public/js/app.js MAIL_DEF_*) ──
const MAIL_DEF_SEND = {
  result: {
    ru: { subject: 'Анкета на вакансию $vac$ от компании «$company$».', body: 'Добрый день!\n\nНаша компания заинтересована в вашей кандидатуре на вакансию «$vac$».\n\nЧтобы предстоящее собеседование было максимально эффективным, в удобное для вас время в течение 48 часов предлагаем вам заполнить короткую вступительную анкету. Она содержит вопросы о ваших результатах на предыдущих местах работы, и её заполнение займёт не более 15 минут. С нетерпением ждём ваших ответов.\n\nЧтобы приступить, откройте эту ссылку на компьютере или мобильном:\n\n$button_link$\n\nМы свяжемся с вами по результатам заполнения анкеты.\n\nС уважением,\n$client$, $phone$' },
    uk: { subject: 'Анкета на вакансію $vac$ від компанії «$company$».', body: 'Доброго дня!\n\nНаша компанія зацікавлена у вашій кандидатурі на вакансію «$vac$».\n\nЩоб майбутня співбесіда була максимально ефективною, у зручний для вас час протягом 48 годин пропонуємо вам заповнити коротку вступну анкету. Вона містить запитання про ваші результати на попередніх місцях роботи, а її заповнення займе не більше 15 хвилин. З нетерпінням чекаємо на ваші відповіді.\n\nЩоб розпочати, відкрийте це посилання на комп’ютері або мобільному:\n\n$button_link$\n\nМи зв’яжемося з вами за результатами заповнення анкети.\n\nЗ повагою,\n$client$, $phone$' },
    pl: { subject: 'Ankieta na stanowisko $vac$ od firmy „$company$”.', body: 'Dzień dobry!\n\nNasza firma jest zainteresowana Twoją kandydaturą na stanowisko „$vac$”.\n\nAby przyszła rozmowa była jak najbardziej efektywna, w dogodnym dla Ciebie czasie w ciągu 48 godzin zapraszamy do wypełnienia krótkiej ankiety wstępnej. Zawiera ona pytania o Twoje wyniki w poprzednich miejscach pracy, a jej wypełnienie zajmie nie więcej niż 15 minut. Z niecierpliwością czekamy na Twoje odpowiedzi.\n\nAby rozpocząć, otwórz ten link na komputerze lub telefonie:\n\n$button_link$\n\nSkontaktujemy się z Tobą po zapoznaniu się z wynikami ankiety.\n\nZ poważaniem,\n$client$, $phone$' },
    en: { subject: 'Questionnaire for the “$vac$” position — $company$.', body: 'Hello!\n\nOur company is interested in your application for the “$vac$” position.\n\nTo make the upcoming interview as effective as possible, at a time convenient for you within the next 48 hours we invite you to complete a short introductory questionnaire. It contains questions about your results at previous jobs and takes no more than 15 minutes. We look forward to your answers.\n\nTo begin, open this link on your computer or phone:\n\n$button_link$\n\nWe will get back to you once we review your questionnaire.\n\nBest regards,\n$client$, $phone$' },
  },
  tools: {
    ru: { subject: 'Тест для кандидата на вакансию $vac$ от компании «$company$».', body: 'Добрый день!\n\nМы получили и уже передали руководителю вашу анкету на вакансию «$vac$». Хотим выразить уважение к достигнутым вами результатам на предыдущем месте работы.\n\nЧтобы познакомиться с вами поближе и понять, за счёт каких личных качеств вы добились таких хороших результатов, приглашаем вас пройти заключительный этап перед собеседованием: это будет тест, заполнение которого займёт у вас от 20 до 40 минут и сэкономит нам с вами порядка часа на собеседовании. Пройти его вы можете как с компьютера, так и с мобильного устройства. В вашем распоряжении 24 часа с момента получения данного письма.\n\nТест содержит простые жизненные ситуации и ваше отношение к ним. По каждому вопросу вы выберете один из трёх вариантов ответа. Правильных или неправильных ответов нет, поэтому отвечайте максимально честно и откровенно.\n\nЧтобы приступить, откройте эту ссылку на компьютере или мобильном:\n\n$button_link$\n\nМы свяжемся с вами по результатам заполнения теста.\n\nС уважением,\n$client$, $phone$' },
    uk: { subject: 'Тест для кандидата на вакансію $vac$ від компанії «$company$».', body: 'Доброго дня!\n\nМи отримали та вже передали керівнику вашу анкету на вакансію «$vac$». Хочемо висловити повагу до досягнутих вами результатів на попередньому місці роботи.\n\nЩоб краще познайомитися з вами та зрозуміти, за рахунок яких особистих якостей ви досягли таких хороших результатів, запрошуємо вас пройти завершальний етап перед співбесідою: це буде тест, заповнення якого займе у вас від 20 до 40 хвилин і зекономить нам із вами близько години на співбесіді. Пройти його ви можете як з комп’ютера, так і з мобільного пристрою. У вашому розпорядженні 24 години з моменту отримання цього листа.\n\nТест містить прості життєві ситуації та ваше ставлення до них. На кожне запитання ви оберете один із трьох варіантів відповіді. Правильних чи неправильних відповідей немає, тож відповідайте максимально чесно та відверто.\n\nЩоб розпочати, відкрийте це посилання на комп’ютері або мобільному:\n\n$button_link$\n\nМи зв’яжемося з вами за результатами проходження тесту.\n\nЗ повагою,\n$client$, $phone$' },
    pl: { subject: 'Test dla kandydata na stanowisko $vac$ od firmy „$company$”.', body: 'Dzień dobry!\n\nOtrzymaliśmy i przekazaliśmy już przełożonemu Twoją aplikację na stanowisko „$vac$”. Chcemy wyrazić uznanie dla wyników, które osiągnąłeś(-aś) w poprzednim miejscu pracy.\n\nAby lepiej Cię poznać i zrozumieć, dzięki jakim cechom osobistym osiągnąłeś(-aś) tak dobre wyniki, zapraszamy do ostatniego etapu przed rozmową: będzie to test, którego wypełnienie zajmie od 20 do 40 minut i zaoszczędzi nam wspólnie около godziny na rozmowie. Możesz go wykonać zarówno na komputerze, jak i na urządzeniu mobilnym. Masz na to 24 godziny od otrzymania tej wiadomości.\n\nTest zawiera proste sytuacje z życia i Twój stosunek do nich. Przy każdym pytaniu wybierzesz jedną z trzech odpowiedzi. Nie ma odpowiedzi dobrych ani złych, dlatego odpowiadaj jak najbardziej szczerze.\n\nAby rozpocząć, otwórz ten link na komputerze lub telefonie:\n\n$button_link$\n\nSkontaktujemy się z Tobą po zapoznaniu się z wynikami testu.\n\nZ poważaniem,\n$client$, $phone$' },
    en: { subject: 'Assessment for a candidate: “$vac$” — $company$.', body: 'Hello!\n\nWe have received your application for the “$vac$” position and already forwarded it to the manager. We would like to acknowledge the results you achieved at your previous job.\n\nTo get to know you better and understand which personal qualities helped you achieve such results, we invite you to the final step before the interview: a short test that takes 20 to 40 minutes and saves us both about an hour of interview time. You can take it on a computer or a mobile device. You have 24 hours from the moment you receive this email.\n\nThe test presents simple everyday situations and your attitude to them. For each question you choose one of three answers. There are no right or wrong answers, so please answer as honestly and openly as possible.\n\nTo begin, open this link on your computer or phone:\n\n$button_link$\n\nWe will get back to you once we review your results.\n\nBest regards,\n$client$, $phone$' },
  },
  sales: {
    ru: { subject: 'Тест для специалистов по продажам в компанию «$company$».', body: 'Добрый день!\n\nМы получили и рассмотрели вашу анкету на вакансию «$vac$» и хотим выразить уважение к достигнутым вами результатам на предыдущей работе. Не все кандидаты могут похвастаться подобными успехами.\n\nЧтобы мы смогли оценить ваши навыки работы в продажах, приглашаем вас пройти контрольный этап перед живым собеседованием с руководителем: это будет тест, заполнение которого займёт у вас до 30 минут и сэкономит нам с вами порядка часа на собеседовании. Пройти его вы можете как с компьютера, так и с мобильного устройства. В вашем распоряжении 24 часа с момента получения данного письма.\n\nТест содержит описания рабочих ситуаций менеджера по продажам. По каждому вопросу вы выберете один из трёх вариантов ответа. Правильных или неправильных ответов нет, поэтому отвечайте максимально честно и откровенно.\n\nЧтобы приступить, откройте эту ссылку на компьютере или мобильном:\n\n$button_link$\n\nМы свяжемся с вами по результатам заполнения теста.\n\nС уважением,\n$client$, $phone$' },
    uk: { subject: 'Тест для фахівців з продажу в компанію «$company$».', body: 'Доброго дня!\n\nМи отримали та розглянули вашу анкету на вакансію «$vac$» і хочемо висловити повагу до досягнутих вами результатів на попередній роботі. Не всі кандидати можуть похвалитися подібними успіхами.\n\nЩоб ми змогли оцінити ваші навички роботи в продажах, запрошуємо вас пройти контрольний етап перед живою співбесідою з керівником: це буде тест, заповнення якого займе у вас до 30 хвилин і зекономить нам із вами близько години на співбесіді. Пройти його ви можете як з комп’ютера, так і з мобільного пристрою. У вашому розпорядженні 24 години з моменту отримання цього листа.\n\nТест містить описи робочих ситуацій менеджера з продажу. На кожне запитання ви оберете один із трьох варіантів відповіді. Правильних чи неправильних відповідей немає, тож відповідайте максимально чесно та відверто.\n\nЩоб розпочати, відкрийте це посилання на комп’ютері або мобільному:\n\n$button_link$\n\nМи зв’яжемося з вами за результатами проходження тесту.\n\nЗ повагою,\n$client$, $phone$' },
    pl: { subject: 'Test dla specjalistów ds. sprzedaży w firmie „$company$”.', body: 'Dzień dobry!\n\nOtrzymaliśmy i przeanalizowaliśmy Twoją aplikację na stanowisko „$vac$” i chcemy wyrazić uznanie dla wyników, które osiągnąłeś(-aś) w poprzedniej pracy. Nie wszyscy kandydaci mogą pochwalić się takimi sukcesami.\n\nAbyśmy mogli ocenić Twoje umiejętności sprzedażowe, zapraszamy do etapu kontrolnego przed rozmową z przełożonym: będzie to test, którego wypełnienie zajmie do 30 minut i zaoszczędzi nam wspólnie около godziny na rozmowie. Możesz go wykonać zarówno na komputerze, jak i na urządzeniu mobilnym. Masz na to 24 godziny od otrzymania tej wiadomości.\n\nTest zawiera opisy sytuacji z pracy menedżera sprzedaży. Przy każdym pytaniu wybierzesz jedną z trzech odpowiedzi. Nie ma odpowiedzi dobrych ani złych, dlatego odpowiadaj jak najbardziej szczerze.\n\nAby rozpocząć, otwórz ten link na komputerze lub telefonie:\n\n$button_link$\n\nSkontaktujemy się z Tobą po zapoznaniu się z wynikami testu.\n\nZ poważaniem,\n$client$, $phone$' },
    en: { subject: 'Sales assessment — “$company$”.', body: 'Hello!\n\nWe have received and reviewed your application for the “$vac$” position and would like to acknowledge the results you achieved in your previous job. Not every candidate can boast such success.\n\nSo that we can assess your sales skills, we invite you to a check-in step before the in-person interview with the manager: a test that takes up to 30 minutes and saves us both about an hour of interview time. You can take it on a computer or a mobile device. You have 24 hours from the moment you receive this email.\n\nThe test presents real working situations of a sales manager. For each question you choose one of three answers. There are no right or wrong answers, so please answer as honestly and openly as possible.\n\nTo begin, open this link on your computer or phone:\n\n$button_link$\n\nWe will get back to you once we review your results.\n\nBest regards,\n$client$, $phone$' },
  },
  logic: {
    ru: { subject: 'IQ-тест на вакансию $vac$ от компании «$company$».', body: 'Добрый день!\n\nМы получили и уже передали руководителю вашу анкету на вакансию «$vac$». Хотим выразить уважение к достигнутым вами результатам на предыдущем месте работы.\n\nВы претендуете на должность, которая очень важна для нашей компании. Нам важно понять, насколько уверенно вы рассуждаете, оцениваете ситуации и принимаете решения, поэтому предлагаем вам пройти небольшой IQ-тест.\n\nТест состоит из 80 вопросов, на прохождение даётся 30 минут. Держите под рукой листок и ручку. Сложный вопрос можно пропустить и вернуться к нему позже — на результат влияет число вопросов, на которые вы успеете ответить.\n\nЧтобы приступить, откройте эту ссылку на компьютере или мобильном:\n\n$button_link$\n\nМы свяжемся с вами по результатам прохождения теста.\n\nС уважением,\n$client$, $phone$' },
    uk: { subject: 'IQ-тест на вакансію $vac$ від компанії «$company$».', body: 'Доброго дня!\n\nМи отримали та вже передали керівнику вашу анкету на вакансію «$vac$». Хочемо висловити повагу до досягнутих вами результатів на попередньому місці роботи.\n\nВи претендуєте на посаду, яка дуже важлива для нашої компанії. Нам важливо зрозуміти, наскільки впевнено ви міркуєте, оцінюєте ситуації та ухвалюєте рішення, тож пропонуємо вам пройти невеликий IQ-тест.\n\nТест складається з 80 запитань, на проходження дається 30 хвилин. Тримайте під рукою аркуш і ручку. Складне запитання можна пропустити й повернутися до нього пізніше — на результат впливає кількість запитань, на які ви встигнете відповісти.\n\nЩоб розпочати, відкрийте це посилання на комп’ютері або мобільному:\n\n$button_link$\n\nМи зв’яжемося з вами за результатами проходження тесту.\n\nЗ повагою,\n$client$, $phone$' },
    pl: { subject: 'Test IQ na stanowisko $vac$ od firmy „$company$”.', body: 'Dzień dobry!\n\nOtrzymaliśmy i przekazaliśmy już przełożonemu Twoją aplikację na stanowisko „$vac$”. Chcemy wyrazić uznanie dla wyników, które osiągnąłeś(-aś) w poprzednim miejscu pracy.\n\nUbiegasz się o stanowisko, które jest dla nas bardzo ważne. Zależy nam, aby zrozumieć, jak pewnie rozumujesz, oceniasz sytuacje i podejmujesz decyzje, dlatego zapraszamy do wykonania krótkiego testu IQ.\n\nTest składa się z 80 pytań, a na jego wykonanie masz 30 minut. Przygotuj kartkę i długopis. Trudne pytanie możesz pominąć i wrócić do niego później — na wynik wpływa liczba pytań, na które zdążysz odpowiedzieć.\n\nAby rozpocząć, otwórz ten link na komputerze lub telefonie:\n\n$button_link$\n\nSkontaktujemy się z Tobą po zapoznaniu się z wynikami testu.\n\nZ poważaniem,\n$client$, $phone$' },
    en: { subject: 'IQ test for the “$vac$” position — $company$.', body: 'Hello!\n\nWe have received your application for the “$vac$” position and already forwarded it to the manager. We would like to acknowledge the results you achieved at your previous job.\n\nYou are applying for a role that is very important to our company. We would like to understand how confidently you reason, assess situations and make decisions, so we invite you to take a short IQ test.\n\nThe test has 80 questions and you have 30 minutes to complete it. Keep a pen and paper handy. You can skip a difficult question and come back to it later — the number of questions you manage to answer affects your result.\n\nTo begin, open this link on your computer or phone:\n\n$button_link$\n\nWe will get back to you once we review your results.\n\nBest regards,\n$client$, $phone$' },
  },
};
const MAIL_DEF_STATUS = {
  rejected: {
    ru: { subject: 'Ответ от компании $company$', body: '$name$,\nМы получили и рассмотрели ваши ответы и хотим выразить уважение к достигнутым вами результатам.\nОни несколько отличаются от тех, которые мы хотели бы видеть у сотрудников нашей компании, поэтому в данный момент мы не готовы сделать вам предложение.\nВ свою очередь, желаем вам найти такую работу, на которую вы всегда будете идти с радостью и улыбкой.\nУдачи в поисках и хорошей недели!' },
    uk: { subject: 'Відповідь від компанії $company$', body: '$name$,\nМи отримали та розглянули ваші відповіді й хочемо висловити повагу до досягнутих вами результатів.\nВони дещо відрізняються від тих, які ми хотіли б бачити у співробітників нашої компанії, тож наразі ми не готові зробити вам пропозицію.\nСвоєю чергою, бажаємо вам знайти таку роботу, на яку ви завжди йтимете з радістю та усмішкою.\nУспіхів у пошуках і гарного тижня!' },
    pl: { subject: 'Odpowiedź od firmy $company$', body: '$name$,\nOtrzymaliśmy i przeanalizowaliśmy Twoje odpowiedzi i chcemy wyrazić uznanie dla osiągniętych przez Ciebie wyników.\nNieco różnią się one od tych, które chcielibyśmy widzieć u pracowników naszej firmy, dlatego obecnie nie jesteśmy gotowi złożyć Ci oferty.\nŻyczymy Ci znalezienia takiej pracy, do której zawsze będziesz iść z radością i uśmiechem.\nPowodzenia w poszukiwaniach i miłego tygodnia!' },
    en: { subject: 'Response from $company$', body: '$name$,\nWe have received and reviewed your answers and would like to acknowledge the results you achieved.\nThey differ somewhat from what we look for in our team members, so at this time we are not ready to make you an offer.\nIn turn, we wish you to find a job you will always go to with joy and a smile.\nGood luck with your search and have a great week!' },
  },
  interview: {
    ru: { subject: 'Приглашение на собеседование в компанию $company$', body: '$name$,\nМы получили и рассмотрели ваши ответы и рады пригласить вас на собеседование $date_interview$.\n\nС уважением,\n$client$, $phone$' },
    uk: { subject: 'Запрошення на співбесіду в компанію $company$', body: '$name$,\nМи отримали та розглянули ваші відповіді й раді запросити вас на співбесіду $date_interview$.\n\nЗ повагою,\n$client$, $phone$' },
    pl: { subject: 'Zaproszenie na rozmowę w firmie $company$', body: '$name$,\nOtrzymaliśmy i przeanalizowaliśmy Twoje odpowiedzi i z przyjemnością zapraszamy Cię na rozmowę $date_interview$.\n\nZ poważaniem,\n$client$, $phone$' },
    en: { subject: 'Interview invitation — $company$', body: '$name$,\nWe have received and reviewed your answers and are glad to invite you to an interview $date_interview$.\n\nBest regards,\n$client$, $phone$' },
  },
  reserve: {
    ru: { subject: 'Ответ от компании $company$', body: '$name$,\nМы получили и рассмотрели ваши ответы и хотим выразить уважение к достигнутым вами результатам. К сожалению, в настоящий момент мы не готовы сделать вам предложение. Ваше резюме будет сохранено в нашей базе, и мы вернёмся к вашей кандидатуре, когда появится подходящая позиция.\nХорошей вам недели!' },
    uk: { subject: 'Відповідь від компанії $company$', body: '$name$,\nМи отримали та розглянули ваші відповіді й хочемо висловити повагу до досягнутих вами результатів. На жаль, наразі ми не готові зробити вам пропозицію. Ваше резюме буде збережено в нашій базі, і ми повернемося до вашої кандидатури, коли з’явиться відповідна позиція.\nГарного вам тижня!' },
    pl: { subject: 'Odpowiedź od firmy $company$', body: '$name$,\nOtrzymaliśmy i przeanalizowaliśmy Twoje odpowiedzi i chcemy wyrazić uznanie dla osiągniętych wyników. Niestety obecnie nie jesteśmy gotowi złożyć Ci oferty. Twoje CV zachowamy w naszej bazie i wrócimy do Twojej kandydatury, gdy pojawi się odpowiednie stanowisko.\nMiłego tygodnia!' },
    en: { subject: 'Response from $company$', body: '$name$,\nWe have received and reviewed your answers and would like to acknowledge your results. Unfortunately, we are not ready to make you an offer at this time. We will keep your CV in our database and get back to you when a suitable position opens up.\nHave a great week!' },
  },
  accepted: {
    ru: { subject: 'Приглашение на работу в компанию $company$', body: '$name$, у нас хорошие новости!\nНам было приятно познакомиться с вами, и мы хотим продолжить общение. Приглашаем вас в команду «$company$» на должность «$vac$».\nЕсли интерес взаимный и вы хотите работать с нами — свяжитесь с нами.\n\nС уважением,\n$client$, $phone$' },
    uk: { subject: 'Запрошення на роботу в компанію $company$', body: '$name$, у нас гарні новини!\nНам було приємно познайомитися з вами, і ми хочемо продовжити спілкування. Запрошуємо вас до команди «$company$» на посаду «$vac$».\nЯкщо інтерес взаємний і ви хочете працювати з нами — зв’яжіться з нами.\n\nЗ повагою,\n$client$, $phone$' },
    pl: { subject: 'Zaproszenie do pracy w firmie $company$', body: '$name$, mamy dobre wieści!\nMiło było Cię poznać i chcemy kontynuować rozmowę. Zapraszamy Cię do zespołu „$company$” na stanowisko „$vac$”.\nJeśli zainteresowanie jest obopólne i chcesz z nami pracować — skontaktuj się z nami.\n\nZ poważaniem,\n$client$, $phone$' },
    en: { subject: 'Job offer — $company$', body: '$name$, we have great news!\nIt was a pleasure to get to know you, and we would like to continue the conversation. We invite you to join the “$company$” team as “$vac$”.\nIf the interest is mutual and you would like to work with us, please get in touch.\n\nBest regards,\n$client$, $phone$' },
  },
};
function DEFAULT_MAIL() {
  const send = {};
  MAIL_SEND_ITEMS.forEach(item => {
    send[item] = {};
    MAIL_LANGS.forEach(l => {
      const src = (MAIL_DEF_SEND[item] && MAIL_DEF_SEND[item][l]) || MAIL_DEF_SEND.result[l];
      send[item][l] = { subject: src.subject, body: src.body };
    });
  });
  const status = {};
  MAIL_STATUS_ITEMS.forEach(item => {
    status[item] = {};
    MAIL_LANGS.forEach(l => {
      const bb = (MAIL_DEF_STATUS[item] && MAIL_DEF_STATUS[item][l]) || { subject: '', body: '' };
      status[item][l] = { subject: bb.subject, body: bb.body };
    });
  });
  return { send, status };
}

function cleanMailTemplates(input, base) {
  const out = base || DEFAULT_MAIL();
  if (!input || typeof input !== 'object') return out;
  ['send', 'status'].forEach(cat => {
    const items = cat === 'send' ? MAIL_SEND_ITEMS : MAIL_STATUS_ITEMS;
    if (!input[cat]) return;
    items.forEach(item => {
      if (!input[cat][item]) return;
      MAIL_LANGS.forEach(l => {
        const t = input[cat][item][l];
        if (t && typeof t === 'object') {
          if (!out[cat][item][l]) out[cat][item][l] = { subject: '', body: '' };
          if (t.subject != null) out[cat][item][l].subject = String(t.subject).slice(0, 4000);
          if (t.body != null) out[cat][item][l].body = String(t.body).slice(0, 20000);
        }
      });
    });
  });
  return out;
}
// Язык и часовой пояс новых клиентов определяются автоматически (браузер/локаль),
// overrides приходят из формы регистрации; фолбэк — ru / Warszawa
function defaultSettings(overrides) {
  const gs = portalSettings();
  const o = overrides || {};
  let timezone = 'GMT+1 Europe/Warsaw';
  if (o.timezone && /^[\w/+-]{3,60}$/.test(o.timezone)) {
    try {
      const off = new Intl.DateTimeFormat('en', { timeZone: o.timezone, timeZoneName: 'shortOffset' })
        .formatToParts(new Date()).find(p => p.type === 'timeZoneName');
      timezone = ((off && off.value) || 'GMT+1') + ' ' + o.timezone;
    } catch (_) {}
  }
  return {
    surname: '', employees: '', phone: '',
    timezone,
    linkDays: 3, // фактический срок жизни ссылки настраивается в процессе каждой вакансии
    uiLang: ['ru', 'pl', 'en'].includes(o.uiLang) ? o.uiLang : 'ru', logo: '', linkPrefix: '',
    notifySms: false, notifyComment: true, searchAllAccounts: true, askPersonalData: true,
    emailTemplates: JSON.parse(JSON.stringify(gs.defaultEmailTemplates || DEFAULT_TEMPLATES)),
    smsTemplates: JSON.parse(JSON.stringify(gs.defaultSmsTemplates || DEFAULT_SMS)),
    anketaFields: [], testOrder: ['result', 'tools', 'logic', 'sales'],
  };
}
const FIELD_TYPES = ['text', 'number', 'tel', 'date', 'select'];
function cleanAnketaFields(arr) {
  if (!Array.isArray(arr)) return null;
  return arr.slice(0, 30).map(f => {
    const type = FIELD_TYPES.includes(f && f.type) ? f.type : 'text';
    const o = { id: String((f && f.id) || uid(6)).slice(0, 24), label: String((f && f.label) || 'Поле').slice(0, 80),
      type, required: !!(f && f.required) };
    if (type === 'select') o.options = (Array.isArray(f.options) ? f.options : []).map(x => String(x).slice(0, 60)).filter(Boolean).slice(0, 20);
    return o;
  }).filter(f => f.label);
}
// Дефолтные письма по событиям: глобальные (админка) или заводские константы
function globalDefaultMail() {
  const gs = portalSettings();
  return gs.defaultMailTemplates && gs.defaultMailTemplates.send
    ? JSON.parse(JSON.stringify(gs.defaultMailTemplates)) : DEFAULT_MAIL();
}
function ensureSettings(u) {
  if (!u.settings) u.settings = defaultSettings();
  if (!u.settings.smsTemplates) u.settings.smsTemplates = JSON.parse(JSON.stringify(portalSettings().defaultSmsTemplates || DEFAULT_SMS));
  if (!Array.isArray(u.settings.anketaFields)) u.settings.anketaFields = [];
  if (!Array.isArray(u.settings.testOrder)) u.settings.testOrder = ['result', 'tools', 'logic', 'sales'];
  if (!u.settings.mailTemplates || !u.settings.mailTemplates.send) u.settings.mailTemplates = globalDefaultMail();
  if (!u.settings.reqShareCode) u.settings.reqShareCode = shortCode(10);
  return u.settings;
}
// упорядочить типы тестов: очерёдность процесса вакансии, иначе — настройка пользователя
function orderTypes(types, u, vac) {
  const ord = vac ? processOf(vac).order
    : ((u && u.settings && Array.isArray(u.settings.testOrder)) ? u.settings.testOrder : ['result', 'tools', 'logic', 'sales']);
  return types.slice().sort((a, b) => {
    const ia = ord.indexOf(a), ib = ord.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
}

function currentUser(req) {
  const id = req.signedCookies && req.signedCookies.uid;
  if (!id) return null;
  return db().users.find(u => u.id === id) || null;
}
// Журнал операций с балансом (виден в админке; клиенту — только его записи)
function logBalance(userId, delta, kind, extra) {
  const data = db();
  const u = data.users.find(x => x.id === userId);
  data.balanceLog.push(Object.assign({ id: uid(12), userId, delta, kind,
    comment: '', adminId: null, purchaseId: null, testId: null,
    balanceAfter: u ? u.balanceTotal : null, createdAt: nowISO() }, extra || {}));
}

// ---------- Срок действия тестов: ровно 1 год с момента пополнения ----------
// Каждое пополнение (бонус/покупка/начисление админом) создаёт «лот» с датой сгорания.
// Списание идёт FIFO — с самого старого действующего лота. Просроченные лоты сгорают.
const BALANCE_TTL_DAYS = 365;
function _ensureLots(u) {
  if (Array.isArray(u.balanceLots)) return; // уже отслеживается лотами
  u.balanceLots = [];
  // миграция старых аккаунтов (поля лотов ещё не было): весь текущий баланс — один лот со свежим годом
  if ((u.balanceTotal || 0) > 0) {
    u.balanceLots.push({ id: uid(10), qty: u.balanceTotal, remaining: u.balanceTotal, source: 'legacy',
      createdAt: u.createdAt || nowISO(), expiresAt: new Date(Date.now() + BALANCE_TTL_DAYS * 864e5).toISOString() });
  }
}
function addBalanceLot(u, qty, source) {
  if (!(qty > 0)) return;
  _ensureLots(u);
  u.balanceLots.push({ id: uid(10), qty, remaining: qty, source: source || 'credit',
    createdAt: nowISO(), expiresAt: new Date(Date.now() + BALANCE_TTL_DAYS * 864e5).toISOString() });
}
function spendLots(u, n) { // списываем n тестов с самых старых действующих лотов
  _ensureLots(u);
  let need = n; const now = Date.now();
  u.balanceLots.slice().sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''))
    .forEach(l => { if (need <= 0) return; if (new Date(l.expiresAt).getTime() < now) return;
      const take = Math.min(l.remaining || 0, need); l.remaining = (l.remaining || 0) - take; need -= take; });
}
function expireBalance(u) { // сжигаем просроченные лоты, синхронизируем balanceTotal
  _ensureLots(u);
  const now = Date.now(); let expired = 0;
  u.balanceLots.forEach(l => { if ((l.remaining || 0) > 0 && new Date(l.expiresAt).getTime() < now) { expired += l.remaining; l.remaining = 0; } });
  if (expired > 0) {
    u.balanceTotal = Math.max(0, (u.balanceTotal || 0) - expired);
    if ((u.balancePending || 0) > u.balanceTotal) u.balancePending = u.balanceTotal;
    logBalance(u.id, -expired, 'balance_expired', { comment: 'Истёк срок действия тестов (1 год с пополнения)' });
  }
  return expired;
}
function balanceExpiresAt(u) { // ближайшая дата сгорания действующих тестов — для кабинета
  if (!Array.isArray(u.balanceLots)) return null;
  const act = u.balanceLots.filter(l => (l.remaining || 0) > 0).map(l => l.expiresAt).filter(Boolean).sort();
  return act[0] || null;
}
function sweepExpiries() { const d = db(); let any = false; d.users.forEach(u => { if (expireBalance(u) > 0) any = true; }); if (any) save(); }
// Платный ИИ-звонок: 0.1 теста за состоявшийся разговор (списывается при финализации звонка в ai-call-log).
const AI_CALL_PRICE = 0.1;
callLog.setBiller((p, entry) => {
  try {
    const owner = db().users.find(u => u.id === p.userId);
    if (!owner) return false;
    expireBalance(owner);
    owner.balanceTotal = Math.max(0, (owner.balanceTotal || 0) - AI_CALL_PRICE);
    spendLots(owner, AI_CALL_PRICE);
    const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || p.id;
    logBalance(owner.id, -AI_CALL_PRICE, 'ai_call', { comment: `ИИ-звонок (${entry.kind}) — ${cand}` });
    return true;
  } catch (_) { return false; }
});
// Журнал действий администраторов — пишется при каждой мутации из админки
function logAdmin(req, action, targetType, targetId, details) {
  db().adminLog.push({ id: uid(12), adminId: (req.adminUser || req.user).id, action,
    targetType: targetType || null, targetId: targetId || null, details: details || {}, createdAt: nowISO() });
}
function requireAuth(req, res, next) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Не авторизован' });
  if (u.blocked === true) { res.clearCookie('uid'); res.clearCookie('impersonate_uid'); return res.status(401).json({ error: 'Аккаунт заблокирован. Свяжитесь с поддержкой.' }); }
  // Имперсонация: админ с cookie impersonate_uid видит кабинет клиента
  const impId = req.signedCookies && req.signedCookies.impersonate_uid;
  if (impId && u.role === 'admin') {
    const client = db().users.find(x => x.id === impId && x.role !== 'admin');
    if (client && client.blocked !== true) {
      req.adminUser = u; req.user = client;
      // каждая мутация в чужом кабинете фиксируется в журнале действий
      if (req.method !== 'GET' && !req.path.startsWith('/api/admin/'))
        db().adminLog.push({ id: uid(12), adminId: u.id, action: 'impersonated_change', targetType: 'user',
          targetId: client.id, details: { method: req.method, path: req.path }, createdAt: nowISO() });
      return next();
    }
  }
  req.user = u;
  next();
}
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    // в режиме имперсонации админ остаётся в req.adminUser — админка работает от его имени
    const admin = req.adminUser || req.user;
    if (admin.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
    req.user = admin; req.adminUser = admin;
    next();
  });
}
function publicUser(u) {
  ensureSettings(u);
  return { id: u.id, email: u.email, name: u.name, surname: u.settings.surname || '', company: u.company,
    role: u.role === 'admin' ? 'admin' : 'user',
    balanceTotal: u.balanceTotal, balancePending: u.balancePending,
    balanceAvailable: u.balanceTotal - u.balancePending, balanceExpiresAt: balanceExpiresAt(u), settings: u.settings,
    onboarded: u.onboarded === true };
}
function demoFor(p) {
  if (!p) return 'women';
  const age = parseInt(p.age, 10);
  const male = /^(м|m|муж|male)/i.test(String(p.sex || ''));
  const teen = age && age >= 14 && age <= 18;
  if (male) return teen ? 'boys' : 'men';
  return teen ? 'girls' : 'women';
}
const QBANK_RU = {
  result: RESULT_TEST, logic: LOGIC_TEST, sales: SALES_TEST,
  tools: { type: 'tools', title: 'Тулс', questions: OCA_QUESTIONS },
};
const QBANK_FILE = { result: 'result-test', logic: 'logic-test', sales: 'sales-test', tools: 'oca-questions' };
const TOOLS_TITLE = { ru: 'Тулс', pl: 'Tools', en: 'Tools' };
const _qbankCache = {};
// Банк вопросов в языке теста (файлы data/<base>.<lang>.json; фолбэк на русский).
function testQuestionsFor(type, lang) {
  if (!QBANK_RU[type]) type = 'tools';
  if (lang !== 'pl' && lang !== 'en') return QBANK_RU[type];
  const key = type + '_' + lang;
  if (_qbankCache[key] !== undefined) return _qbankCache[key];
  let bank;
  try {
    const raw = require('./data/' + QBANK_FILE[type] + '.' + lang + '.json');
    bank = type === 'tools' ? { type: 'tools', title: TOOLS_TITLE[lang], questions: raw } : raw;
  } catch (_) { bank = QBANK_RU[type]; }
  _qbankCache[key] = bank;
  return bank;
}

// ---------- AUTH ----------
app.post('/api/register', (req, res) => {
  const gs = portalSettings();
  if (gs.registrationOpen === false) return res.status(403).json({ error: 'Регистрация временно закрыта' });
  const { email, password, name, company } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Укажите email и пароль' });
  const minLen = gs.passwordMinLength || 6;
  if (String(password).length < minLen) return res.status(400).json({ error: `Пароль — минимум ${minLen} символов` });
  const data = db();
  if (data.users.find(u => u.email.toLowerCase() === String(email).toLowerCase()))
    return res.status(409).json({ error: 'Пользователь с таким email уже существует' });
  const bonus = Math.max(0, parseInt(gs.signupBonus, 10) || 0);
  // язык и часовой пояс — автоматически из браузера клиента (Accept-Language как фолбэк)
  const accLang = String(req.headers['accept-language'] || '').slice(0, 2).toLowerCase();
  const auto = { uiLang: (req.body && req.body.uiLang) || (['ru', 'pl', 'en'].includes(accLang) ? accLang : ''),
    timezone: (req.body && req.body.timezone) || '' };
  const lg = ['ru', 'pl', 'en'].includes(auto.uiLang) ? auto.uiLang : 'ru';
  const user = { id: uid(12), email, password: hashPassword(password), name: name || email.split('@')[0],
    company: company || '', balanceTotal: bonus, balancePending: 0, balanceLots: [], settings: defaultSettings(auto),
    role: 'user', blocked: false, adminNote: '', onboarded: false, emailVerified: false, lastLoginAt: nowISO(), createdAt: nowISO() };
  data.users.push(user);
  try { convertLeadsForUser(user); } catch (_) {} // лид с этим email/телефоном → клиент
  if (bonus > 0) { logBalance(user.id, bonus, 'signup_bonus', { comment: 'Бонус при регистрации' }); addBalanceLot(user, bonus, 'signup_bonus'); }
  // стартовые вакансии
  ['HR', 'ДЕМО'].forEach((n, i) => {
    data.vacancies.push({ id: uid(10), userId: user.id, sectionId: null, name: n, lang: 'ru', order: i, createdAt: nowISO() });
  });
  save();
  // Письмо для подтверждения email. Сессию НЕ выдаём: вход — только после подтверждения по ссылке из письма.
  sendVerifyEmail(user, lg);
  res.json({ needVerify: true, email: user.email });
});

// Подтверждение email по ссылке из письма → логиним и ведём на онбординг.
app.get('/api/verify-email', (req, res) => {
  const email = (() => { try { return Buffer.from(String(req.query.e || ''), 'base64').toString('utf8'); } catch (_) { return ''; } })();
  const exp = parseInt(req.query.exp, 10) || 0;
  const t = String(req.query.t || '');
  const lang = ['ru', 'pl', 'en'].includes(req.query.lang) ? req.query.lang : 'ru';
  if (!email || !exp || exp < Math.floor(Date.now() / 1000) || t !== emailVerifyToken(email, exp))
    return res.redirect('/login?err=verify_failed');
  const user = db().users.find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!user) return res.redirect('/login?err=verify_failed');
  if (user.blocked === true) return res.redirect('/login?err=blocked');
  user.emailVerified = true; user.lastLoginAt = nowISO(); save();
  res.cookie('uid', user.id, { ...COOKIE_OPTS, maxAge: 30 * 864e5 });
  res.redirect(user.onboarded ? '/app' : '/onboarding.html');
});

// Повторно отправить письмо подтверждения (со страницы «проверьте почту»).
app.post('/api/verify-email/resend', (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const user = db().users.find(u => u.email.toLowerCase() === email);
  if (user && user.emailVerified === false) sendVerifyEmail(user, (user.settings && user.settings.uiLang) || 'ru');
  res.json({ ok: true }); // не раскрываем, существует ли аккаунт
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = db().users.find(u => u.email.toLowerCase() === String(email || '').toLowerCase());
  if (!user || !verifyPassword(password || '', user.password))
    return res.status(401).json({ error: 'Неверный email или пароль' });
  if (user.blocked === true) return res.status(403).json({ error: 'Аккаунт заблокирован. Свяжитесь с поддержкой.' + (portalSettings().supportEmail ? ' ' + portalSettings().supportEmail : '') });
  // email не подтверждён — не пускаем, повторно шлём письмо (existing-аккаунты без флага считаем подтверждёнными)
  if (user.emailVerified === false) {
    sendVerifyEmail(user, (user.settings && user.settings.uiLang) || 'ru');
    return res.status(403).json({ error: 'Подтвердите email — мы отправили ссылку на вашу почту.', needVerify: true, email: user.email });
  }
  user.lastLoginAt = nowISO(); save();
  res.cookie('uid', user.id, { ...COOKIE_OPTS, maxAge: 30 * 864e5 });
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', (req, res) => { res.clearCookie('uid'); res.clearCookie('impersonate_uid'); res.json({ ok: true }); });
app.get('/api/me', requireAuth, (req, res) => { if (expireBalance(req.user) > 0) save(); res.json({ user: publicUser(req.user),
  impersonatedBy: req.adminUser ? req.adminUser.email : undefined }); });

// сохранение данных онбординга + отметка о прохождении
app.post('/api/onboarding', requireAuth, (req, res) => {
  const form = (req.body && req.body.form) || {};
  ensureSettings(req.user);
  req.user.settings.onboarding = {
    company: String(form.company || '').slice(0, 200),
    industry: String(form.industry || '').slice(0, 80),
    size: String(form.size || '').slice(0, 20),
    myrole: String(form.myrole || '').slice(0, 120),
    goal: String(form.goal || '').slice(0, 20),
    timePer: String(form.timePer || '').slice(0, 12),
    perHire: String(form.perHire || '').slice(0, 12),
    badHire: String(form.badHire || '').slice(0, 12),
    at: nowISO(),
  };
  if (form.company && !req.user.company) req.user.company = req.user.settings.onboarding.company;
  req.user.onboarded = true;
  save();
  res.json({ ok: true, user: publicUser(req.user) });
});

// справочники (языки + публичные флаги портала)
app.get('/api/meta', (req, res) => {
  const gs = portalSettings();
  res.json({ langs: LANGS, registrationOpen: gs.registrationOpen !== false, portalName: gs.portalName || 'HR AI Pro' });
});

// ---------- SECTIONS (уровень над вакансиями) ----------
app.get('/api/sections', requireAuth, (req, res) => {
  const list = db().sections.filter(s => s.userId === req.user.id).sort((a, b) => a.order - b.order);
  res.json({ sections: list });
});
app.post('/api/sections', requireAuth, (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Укажите название раздела' });
  const data = db();
  const order = data.sections.filter(s => s.userId === req.user.id).length;
  const s = { id: uid(10), userId: req.user.id, name, order, createdAt: nowISO() };
  data.sections.push(s); save();
  res.json({ section: s });
});
app.put('/api/sections/:id', requireAuth, (req, res) => {
  const s = db().sections.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!s) return res.status(404).json({ error: 'Не найдено' });
  if (req.body.name != null) s.name = req.body.name;
  if (req.body.order != null) s.order = req.body.order;
  save(); res.json({ section: s });
});
app.delete('/api/sections/:id', requireAuth, (req, res) => {
  const data = db();
  data.vacancies.forEach(v => { if (v.sectionId === req.params.id && v.userId === req.user.id) v.sectionId = null; });
  data.sections = data.sections.filter(x => !(x.id === req.params.id && x.userId === req.user.id));
  save(); res.json({ ok: true });
});

// ---------- VACANCIES ----------
app.get('/api/vacancies', requireAuth, (req, res) => {
  let list = db().vacancies.filter(v => v.userId === req.user.id);
  if (req.query.sectionId && req.query.sectionId !== 'all')
    list = list.filter(v => (v.sectionId || '') === req.query.sectionId);
  list = list.sort((a, b) => a.order - b.order);
  res.json({ vacancies: list });
});
app.post('/api/vacancies', requireAuth, (req, res) => {
  const { name, sectionId, lang } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Укажите название вакансии' });
  const data = db();
  const order = data.vacancies.filter(v => v.userId === req.user.id).length;
  const v = { id: uid(10), userId: req.user.id, sectionId: sectionId || null, name,
    lang: LANGS.some(l => l.code === lang) ? lang : 'ru', order, createdAt: nowISO() };
  data.vacancies.push(v); save();
  res.json({ vacancy: v });
});
app.put('/api/vacancies/:id', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  if (req.body.name != null) v.name = req.body.name;
  if (req.body.order != null) v.order = req.body.order;
  if (req.body.sectionId !== undefined) v.sectionId = req.body.sectionId || null;
  if (req.body.lang && LANGS.some(l => l.code === req.body.lang)) v.lang = req.body.lang;
  save(); res.json({ vacancy: v });
});
app.delete('/api/vacancies/:id', requireAuth, (req, res) => {
  const data = db();
  data.vacancies = data.vacancies.filter(x => !(x.id === req.params.id && x.userId === req.user.id));
  save(); res.json({ ok: true });
});

// ---------- PARTICIPANTS ----------
function participantView(p) {
  const data = db();
  const tests = data.tests.filter(t => t.participantId === p.id)
    .map(t => ({ id: t.id, type: t.type, title: testTitleOf(t.type), status: t.status,
      code: t.code, sentAt: t.sentAt, startedAt: t.startedAt, finishedAt: t.finishedAt,
      durationSec: t.durationSec, link: `${BASE_URL}/t/${t.code}`,
      rate: t.overallRate || null }));
  const vac = data.vacancies.find(v => v.id === p.vacancyId);
  return { ...p, vacancyName: vac ? vac.name : '', tests };
}
app.get('/api/participants', requireAuth, (req, res) => {
  let list = db().participants.filter(p => p.userId === req.user.id);
  if (req.query.vacancyId && req.query.vacancyId !== 'all')
    list = list.filter(p => p.vacancyId === req.query.vacancyId);
  list = list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ participants: list.map(participantView) });
});
app.get('/api/participants/:id', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  res.json({ participant: participantView(p) });
});
// Ручное создание кандидата (кнопка «Добавить кандидата»): пустая карточка,
// данные заполняет рекрутёр, дальше — полный цикл найма или отдельный тест
app.post('/api/participants', requireAuth, (req, res) => {
  const b = req.body || {};
  const data = db();
  const vac = b.vacancyId ? data.vacancies.find(v => v.id === b.vacancyId && v.userId === req.user.id) : null;
  const p = { id: uid(12), userId: req.user.id, vacancyId: vac ? vac.id : null,
    name: String(b.name || ''), surname: String(b.surname || ''), email: String(b.email || ''), sex: '', age: null,
    tel: String(b.tel || ''), city: String(b.city || ''), stage: 'Без этапа',
    comment: String(b.comment || ''), color: '#FFFFFF', starred: false, createdAt: nowISO() };
  data.participants.push(p);
  // автоворонка: кандидат добавлен вручную на вакансию с автоворонкой → intro-звонок + первый тест
  try {
    if (vac && processOf(vac).auto && (p.email || p.tel)) {
      if (p.tel) aiCallFor(req.user, p, vac, 'first');
      advanceFunnel(p);
    }
  } catch (e) { console.error('[funnel:add]', e.message); }
  save(); res.json({ participant: participantView(p) });
});
app.put('/api/participants/:id', requireAuth, (req, res) => {
  const data = db();
  const p = data.participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  const hadContact = !!(p.email || p.tel);
  const hadTests = data.tests.some(t => t.participantId === p.id);
  ['name', 'surname', 'email', 'sex', 'age', 'tel', 'city', 'stage', 'comment', 'color', 'vacancyId', 'starred']
    .forEach(f => { if (req.body[f] !== undefined) p[f] = req.body[f]; });
  // кандидат добавлен вручную и получил контакт — автоворонка (если включена) запускает процесс
  try {
    const vac = data.vacancies.find(v => v.id === p.vacancyId && v.userId === req.user.id);
    if (vac && !hadTests && (p.email || p.tel)) {
      if (!hadContact && processOf(vac).auto) aiCallFor(req.user, p, vac, 'first');
      advanceFunnel(p);
    }
  } catch (e) { console.error('[funnel:save]', e.message); }
  save(); res.json({ participant: participantView(p) });
});
app.delete('/api/participants/:id', requireAuth, (req, res) => {
  const data = db();
  const owns = data.participants.some(x => x.id === req.params.id && x.userId === req.user.id);
  if (!owns) return res.status(404).json({ error: 'Не найдено' });
  // вернуть бронь баланса за непройденные тесты кандидата
  data.tests.filter(t => t.participantId === req.params.id && t.userId === req.user.id)
    .forEach(t => { if (t.status !== 'done' && t.balancePending !== true) req.user.balancePending = Math.max(0, req.user.balancePending - 1); });
  data.participants = data.participants.filter(x => !(x.id === req.params.id && x.userId === req.user.id));
  data.tests = data.tests.filter(t => t.participantId !== req.params.id);
  save(); res.json({ ok: true, balance: publicUser(req.user) });
});

// ---------- Реальная отправка приглашения кандидату (если настроены Resend/SMSAPI) ----------
// Портал работает и без интеграций: тогда ссылку копируют вручную, как раньше.
// Кандидатское имя теста: «Резалт» для кандидатов называется «Вступительная анкета».
function candTestName(test, lang) {
  const L = ['ru', 'uk', 'pl', 'en'].includes(lang) ? lang : 'ru';
  if (test.type === 'result') return { ru: 'Вступительная анкета', uk: 'Вступна анкета', pl: 'Ankieta wstępna', en: 'Introductory questionnaire' }[L];
  if (test.type === 'knowledge') return { ru: 'Проверка знаний', uk: 'Перевірка знань', pl: 'Test wiedzy', en: 'Knowledge test' }[L];
  return (TEST_NAMES[L] && TEST_NAMES[L][test.type]) || test.type;
}
function notifyCandidate(user, p, test, vac, link) {
  try {
    // Язык — выбранный при отправке (test.lang); язык вакансии — только запасной вариант.
    const lang = ['ru', 'pl', 'en'].includes(test && test.lang) ? test.lang : ((vac && vac.lang) || 'ru');
    const name = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || p.tel || '';
    const vacName = vac ? vac.name : '';
    const company = user.company || '';
    const recruiter = [user.name, user.surname].filter(Boolean).join(' ');
    const candTitle = candTestName(test, lang);   // кандидатское имя теста (result → «Вступительная анкета»)
    const gs = portalSettings();
    // Письмо — по РЕДАКТИРУЕМЫМ клиентом шаблонам (mailTemplates, плейсхолдеры $...$), по типу теста.
    const mail = (user.settings.mailTemplates && user.settings.mailTemplates.send) ? user.settings.mailTemplates
      : (gs.defaultMailTemplates && gs.defaultMailTemplates.send) ? gs.defaultMailTemplates : DEFAULT_MAIL();
    const sendType = mail.send[test.type] ? test.type : 'result';
    const tpl = (mail.send[sendType] && (mail.send[sendType][lang] || mail.send[sendType].ru)) || {};
    const fillDollar = s => String(s || '')
      .replace(/\$vac\$/g, vacName).replace(/\$company\$/g, company).replace(/\$name\$/g, name)
      .replace(/\$client\$/g, recruiter).replace(/\$test\$/g, candTitle).replace(/\$link\$/g, link);
    if (p.email && integ.isConfigured(user.settings, 'resend') && !isUnsubscribed(p.email)) {
      const ctaLabel = { ru: 'Начать', pl: 'Zacznij', en: 'Start' }[lang] || 'Начать';
      const eyebrow = { ru: 'Приглашение', pl: 'Zaproszenie', en: 'Invitation' }[lang] || 'Приглашение';
      // $button_link$ → фирменная кнопка в месте, где его поставил автор шаблона.
      const btn = `<div style="text-align:center;margin:20px 0"><a href="${link}" style="display:inline-block;font-family:Manrope,Arial,sans-serif;font-weight:700;font-size:15px;color:#fff;padding:14px 40px;border-radius:13px;background:linear-gradient(135deg,#8b6cff,#6f97ff);text-decoration:none">${ctaLabel}</a></div>`;
      const bodyHtml = fillDollar(tpl.body).replace(/\$button_link\$/g, 'BTN').replace(/\n/g, '<br>').replace(/BTN/g, btn);
      const subject = fillDollar(tpl.subject) || 'Приглашение';
      integ.sendEmail(user.settings, { to: p.email, subject, lang, baseUrl: BASE_URL, unsubUrl: unsubUrlFor(p.email, lang), eyebrow, bodyHtml,
        ctaLabel: /\$button_link\$/.test(tpl.body || '') ? '' : ctaLabel, ctaUrl: /\$button_link\$/.test(tpl.body || '') ? '' : link })
        .catch(e => console.error('[resend]', e.message));
    }
    // SMS — прежние шаблоны с {..}; отправитель HR-PRO.AI задаётся в integrations.
    const smsTpls = user.settings.smsTemplates || gs.defaultSmsTemplates || DEFAULT_SMS;
    const smsTpl = smsTpls[lang] || smsTpls.ru || '';
    const fillSms = s => String(s || '').replace(/\{candidate\}/g, name).replace(/\{company\}/g, company)
      .replace(/\{vacancy\}/g, vacName).replace(/\{test\}/g, candTitle).replace(/\{link\}/g, link);
    let smsMsg = fillSms(smsTpl) || (candTitle + ': ' + link);
    // отправитель SMS уже показывает компанию → убираем лишний ведущий префикс «Компания:»
    if (company) smsMsg = smsMsg.replace(new RegExp('^\\s*' + company.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:\\s*'), '');
    if (p.tel && integ.isConfigured(user.settings, 'smsapi'))
      integ.sendSms(user.settings, { to: p.tel, message: smsMsg })
        .catch(e => console.error('[smsapi]', e.message));
  } catch (e) { console.error('[notifyCandidate]', e.message); }
}

// ---------- АВТОВОРОНКА (настраивается во вкладке «Процесс найма» вакансии) ----------
// Отправить тест кандидату без участия рекрутёра (бронирует баланс, шлёт письмо/SMS)
function autoSendTest(owner, p, vac, type, kt) {
  const data = db();
  if (owner.balanceTotal - owner.balancePending < 1) return null; // нет баланса — воронка ждёт
  const code = shortCode(10);
  const test = { id: uid(12), participantId: p.id, userId: owner.id, type, status: 'sent', code,
    lang: vac ? (vac.lang || 'ru') : 'ru', sentAt: nowISO(), startedAt: null, finishedAt: null,
    durationSec: null, answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false };
  if (type === 'knowledge' && kt) test.knowledge = { ktId: kt.id, name: kt.name, questions: kt.questions, passScore: kt.passScore };
  data.tests.push(test);
  owner.balancePending += 1;
  notifyCandidate(owner, p, test, vac, `${BASE_URL}/t/${code}`);
  return test;
}
// Звонок ИИ кандидату на настроенном шаге (Vapi; тихо пропускается без интеграции/телефона)
function aiCallFor(owner, p, vac, kind) {
  try {
    const proc = processOf(vac);
    if (!proc.aiCalls[kind] || !p.tel) return;
    const lang = vac.lang || 'ru';
    const nm = ((p.name || '') + ' ' + (p.surname || '')).trim() || 'кандидат';
    // Настройки ИИ-звонков (наследование): имя агента, миссия, длительность, окно, повторы.
    const cfg = scheduler.resolveAiCall(db().vacancies, owner.id, vac);
    // Официальные промты HR-PRO.AI (по типу звонка). Агент только собирает ответы и уточняет.
    const vars = {
      candidate: nm, position: vac.name, company: owner.company || '', language: lang,
      recruiter: [owner.name, owner.surname].filter(Boolean).join(' '),
      company_mission: (vac.mission || cfg.companyMission || ''),
      agent_name: cfg.agentName || aiCallPrompts.agentName(lang),
    };
    const task = aiCallPrompts.candidatePrompt(kind, vars);
    const first = aiCallPrompts.firstMessage('candidate', lang === 'de' ? 'en' : lang, { candidate: nm, company: owner.company || '', agent_name: vars.agent_name });
    // В очередь планировщика: разместит в рабочее окно, при неответе — перезвонит; журнал/транскрипт/запись подтянутся.
    scheduler.enqueueCall(db(), save, owner.settings, p, { userId: owner.id, participantId: p.id, kind, cfg,
      opts: { to: p.tel, lang, task, firstMessage: first, vars } })
      .then(r => { if (r && r.skipped) return; console.log('[vapi:queue]', kind, p.id, r.callId || (r.deferred ? 'deferred' : '')); })
      .catch(e => console.error('[vapi:queue]', kind, e.message));
  } catch (e) { console.error('[vapi:auto]', e.message); }
}
// Письмо кандидату по статусу решения (rejected/accepted) — для авто-решений воронки.
function sendStatusMailNode(owner, p, statusKey, vac) {
  try {
    if (!statusKey || !p.email || !integ.isConfigured(owner.settings, 'resend') || isUnsubscribed(p.email)) return;
    const lang = (vac && vac.lang) || 'ru';
    const gs = portalSettings();
    const pick = m => m && m.status && m.status[statusKey] && (m.status[statusKey][lang] || m.status[statusKey].ru);
    const def = MAIL_DEF_STATUS[statusKey] && (MAIL_DEF_STATUS[statusKey][lang] || MAIL_DEF_STATUS[statusKey].ru);
    const tpl = pick(owner.settings && owner.settings.mailTemplates) || pick(gs.defaultMailTemplates) || def;
    if (!tpl || (!tpl.subject && !tpl.body)) return;
    const name = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email;
    const iv = ((p.workflow && p.workflow.interviews) || [])[0];
    const vars = { name, candidate: name, client: owner.name || '', company: owner.company || '', vac: vac ? vac.name : '', vacancy: vac ? vac.name : '', phone: p.tel || '', date_interview: (iv && (iv.at || iv.date)) || '', id_part: p.id, link: '', button_link: '' };
    const fill = s => String(s || '').replace(/\$(\w+)\$/g, (m, k) => (vars[k] != null ? vars[k] : m)).replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m));
    const subject = fill(tpl.subject) || (owner.company || 'HR PRO AI');
    const bodyHtml = fill(tpl.body).replace(/\n/g, '<br>');
    integ.sendEmail(owner.settings, { to: p.email, subject, lang, baseUrl: BASE_URL, unsubUrl: unsubUrlFor(p.email, lang), bodyHtml }).catch(e => console.error('[resend:status]', e.message));
  } catch (e) { console.error('[sendStatusMailNode]', e.message); }
}
// Автоворонка: ИИ обзванивает бывших руководителей (референсы) по контактам из «Резалта».
async function startRefCallsNode(owner, p, vac, refStage) {
  try {
    const data = db();
    const lang = (vac && vac.lang) || 'ru';
    const cfg = scheduler.resolveAiCall(data.vacancies, p.userId, vac);
    p.workflow.references = p.workflow.references || {}; p.workflow.references.multi = p.workflow.references.multi || {};
    p.workflow._refsAiStarted = true; save();
    const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || 'кандидат';
    for (const rf of refStage.refs) {
      const c = rf && rf.contact; const ri = rf.i != null ? rf.i : refStage.refs.indexOf(rf);
      if (rf.done || !(c && c.phone)) continue;
      const iv = refai.buildRefInterview({ candidateName: cand, vacancyName: vac && vac.name, contact: c, lang, company: owner.company || '', recruiter: [owner.name, owner.surname].filter(Boolean).join(' '), agentName: cfg.agentName || '' });
      const supervisor = [c.name, c.surname].filter(Boolean).join(' ').trim();
      const vars = { candidate: cand, supervisor, company: owner.company || '', language: lang, agent_name: cfg.agentName || aiCallPrompts.agentName(lang) };
      try {
        const r = await scheduler.enqueueCall(data, save, owner.settings, p, { userId: p.userId, participantId: p.id, kind: 'references', refIndex: ri, cfg,
          opts: { to: c.phone, lang, task: iv.systemPrompt, firstMessage: iv.firstMessage, structuredDataSchema: iv.structuredDataSchema, summaryPrompt: iv.summaryPrompt, vars } });
        if (r && !r.skipped) { const cur = p.workflow.references.multi[ri] || {}; cur.aiCall = { callId: r.callId || null, status: 'calling', startedAt: nowISO(), entryId: r.item && r.item.entryId, queued: !!r.deferred }; p.workflow.references.multi[ri] = cur; save(); }
      } catch (e) { console.error('[ref:auto]', e.message); }
    }
  } catch (e) { console.error('[startRefCallsNode]', e.message); }
}
// Продвинуть кандидата по автоворонке: авто-решение (отказ/найм) → реф-звонки → следующий тест процесса,
// если предыдущие тестовые шаги пройдены (ручные этапы автоотправку не блокируют)
function advanceFunnel(p) {
  const data = db();
  const owner = data.users.find(u => u.id === p.userId);
  const vac = data.vacancies.find(v => v.id === p.vacancyId && v.userId === p.userId);
  if (!owner || !vac) return;
  if (!p.email && !p.tel) return; // некому отправлять — воронка ждёт контакта
  const proc = processOf(vac);
  if (!proc.auto) return;
  p.workflow = p.workflow || {};
  const wf = buildWorkflow(p, 'ru');
  const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || p.tel || 'кандидат';
  const cbody = (p.tel ? '📞 ' + p.tel + '\n' : '') + (p.email ? '✉️ ' + p.email + '\n' : '') + (vac.name ? 'Вакансия: ' + vac.name : '');
  // 1) АВТО-ОТКАЗ по критериям отбора (провал критичного этапа)
  if (wf.column === 'rejected' && !p.workflow.decision) {
    p.workflow.decision = 'rejected'; p.workflow.column = 'rejected'; save();
    sendStatusMailNode(owner, p, 'rejected', vac);
    try { notif.pushNotif(owner, 'decision', { title: '❌ Автоотказ по критериям: ' + cand, body: cbody, pid: p.id }, save); } catch (e) {}
    return;
  }
  // 2) АВТО-РЕКОМЕНДАЦИЯ К ТРУДОУСТРОЙСТВУ (пройдены все этапы)
  if (wf.column === 'hired' && !p.workflow.decision) {
    p.workflow.decision = 'hired'; p.workflow.column = 'hired'; save();
    try { notif.pushNotif(owner, 'decision', { title: '✅ Кандидат рекомендован к трудоустройству: ' + cand, body: cbody, pid: p.id }, save); } catch (e) {}
    return;
  }
  // решение принято (ручное) — воронка стоит
  if (wf.decision) return;
  const tests0 = data.tests.filter(t => t.participantId === p.id);
  const resultDone = tests0.some(t => t.type === 'result' && t.status === 'done');
  // 3) РЕФЕРЕНС-ЗВОНКИ: этап активен, есть контакты, ИИ настроен, ещё не запускали
  const refStage = (wf.stages || []).find(s => s.key === 'references');
  if (refStage && !refStage.skipped && refStage.refs && refStage.refs.length) {
    if (refStage.aiCall && !refStage.done && resultDone && !p.workflow._refsAiStarted) {
      startRefCallsNode(owner, p, vac, refStage); return; // async fire-and-forget
    }
    if (!refStage.done && resultDone) return; // ждём завершения референсов перед следующими тестами
  }
  const skipped = (p.workflow || {}).skipped || {};
  const tests = tests0;
  // последовательность тестовых шагов процесса — в настроенной очерёдности вакансии
  const seq = [];
  (proc.order || ['result', 'tools', 'logic', 'sales', 'knowledge']).forEach(key => {
    if (key === 'result' || key === 'tools') { if (proc.stages[key] !== false) seq.push({ type: key }); }
    else if (key === 'logic' || key === 'sales') { if (proc.optional[key]) seq.push({ type: key, opt: true }); }
    else if (key === 'knowledge' && proc.stages.knowledge !== false)
      knowledgeTestsOf(vac).filter(k => k.questions.length).forEach(kt => seq.push({ type: 'knowledge', kt }));
  });
  for (const step of seq) {
    if (skipped[step.type] || (step.opt && skipped['opt:' + step.type])) continue;
    if (step.type === 'knowledge') {
      if (skipped.knowledge) continue;
      const t = tests.find(x => x.type === 'knowledge' && ((x.knowledge && x.knowledge.ktId) === step.kt.id || !x.knowledge));
      if (t) { if (t.status !== 'done') return; continue; }
      autoSendTest(owner, p, vac, 'knowledge', step.kt); return;
    }
    const pending = tests.some(t => t.type === step.type && t.status !== 'done');
    if (pending) return;                                        // ждём прохождения
    if (tests.some(t => t.type === step.type && t.status === 'done')) continue; // пройден — дальше
    autoSendTest(owner, p, vac, step.type); return;
  }
}

// ---------- SEND TEST ----------
app.post('/api/tests/send', requireAuth, (req, res) => {
  const { emails, vacancyId } = req.body || {};
  // язык теста: явный выбор рекрутёра приоритетнее языка вакансии из заявки
  const reqLang = ['ru', 'pl', 'en'].includes(req.body && req.body.lang) ? req.body.lang : null;
  // поддержка нескольких типов сразу (как в HR-сканере) + обратная совместимость с одиночным type
  let types = Array.isArray(req.body.types) ? req.body.types : (req.body.type ? [req.body.type] : []);
  types = types.filter(t => TEST_TYPES[t]);
  if (!types.length) return res.status(400).json({ error: 'Выберите хотя бы один тип теста' });
  const list = String(emails || '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
  if (!list.length) return res.status(400).json({ error: 'Укажите email или телефон кандидата' });
  const isPhone = s => !/@/.test(s) && /^[+]?[\d][\d\s()\-]{5,}$/.test(s);
  const data = db();
  const available = req.user.balanceTotal - req.user.balancePending;
  const needed = list.length * types.length;
  if (needed > available) return res.status(400).json({ error: `Недостаточно тестов на балансе (нужно ${needed}, доступно ${available})` });
  const vac = data.vacancies.find(v => v.id === vacancyId && v.userId === req.user.id);
  types = orderTypes(types, req.user, vac); // очерёдность — из процесса вакансии
  const created = [];
  const normMail = s => String(s || '').toLowerCase().trim();
  const normTel = s => String(s || '').replace(/\D/g, '');
  for (const rcpt of list) {
    const phone = isPhone(rcpt);
    // Кандидат ищется по email/телефону: быстрый тест не создаёт дублей, а попадает в карточку существующего
    let p = data.participants.find(x => x.userId === req.user.id && (phone
      ? (x.tel && normTel(x.tel) === normTel(rcpt))
      : (x.email && normMail(x.email) === normMail(rcpt))));
    if (!p) {
      p = { id: uid(12), userId: req.user.id, vacancyId: vac ? vac.id : (vacancyId || null),
        name: '', surname: '', email: phone ? '' : rcpt, sex: '', age: null, tel: phone ? rcpt : '', city: '', stage: 'Без этапа',
        comment: '', color: '#FFFFFF', starred: false, createdAt: nowISO() };
      data.participants.push(p);
    } else if (vac && !p.vacancyId) p.vacancyId = vac.id; // привязка к вакансии, если её ещё не было
    for (const type of types) {
      const code = shortCode(10);
      const test = { id: uid(12), participantId: p.id, userId: req.user.id, type, status: 'sent',
        code, lang: reqLang || (vac ? (vac.lang || 'ru') : 'ru'), sentAt: nowISO(), startedAt: null, finishedAt: null, durationSec: null,
        answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false };
      data.tests.push(test);
      req.user.balancePending += 1;
      created.push({ email: rcpt, channel: phone ? 'sms' : 'email', type, title: TEST_TYPES[type].title, testId: test.id, participantId: p.id, link: `${BASE_URL}/t/${code}` });
      notifyCandidate(req.user, p, test, vac, `${BASE_URL}/t/${code}`);
    }
  }
  save();
  res.json({ created, balance: publicUser(req.user) });
});

// Отправить ещё один тест существующему кандидату (HR-scanner: несколько тестов на кандидата)
// Язык кандидата (карточка): сохраняем и переводим ещё не начатые тесты
app.post('/api/participants/:id/lang', requireAuth, (req, res) => {
  const data = db();
  const p = data.participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Кандидат не найден' });
  const lang = req.body && req.body.lang;
  if (!['ru', 'pl', 'en'].includes(lang)) return res.status(400).json({ error: 'Неверный язык' });
  p.lang = lang;
  let updated = 0;
  data.tests.forEach(t => { if (t.participantId === p.id && t.type !== 'knowledge' && !t.startedAt && ['sent', 'queued'].includes(t.status) && t.lang !== lang) { t.lang = lang; updated++; } });
  save();
  res.json({ ok: true, lang, updated });
});
app.post('/api/participants/:id/send-test', requireAuth, (req, res) => {
  const data = db();
  const p = data.participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Кандидат не найден' });
  const type = req.body && req.body.type;
  if (!type || !TEST_TYPES[type]) return res.status(400).json({ error: 'Неверный тип теста' });
  const available = req.user.balanceTotal - req.user.balancePending;
  if (available < 1) return res.status(400).json({ error: 'Недостаточно тестов на балансе' });
  const code = shortCode(10);
  const pvac = data.vacancies.find(v => v.id === p.vacancyId && v.userId === req.user.id);
  // Язык: явно переданный → язык последнего теста кандидата → язык вакансии → ru
  const prevLang = data.tests.filter(x => x.participantId === p.id && ['ru', 'pl', 'en'].includes(x.lang))
    .sort((a, b) => String(b.sentAt || '').localeCompare(String(a.sentAt || '')))[0];
  const bLang = req.body && req.body.lang;
  const sLang = ['ru', 'pl', 'en'].includes(bLang) ? bLang : ['ru', 'pl', 'en'].includes(p.lang) ? p.lang : (prevLang ? prevLang.lang : (pvac ? (pvac.lang || 'ru') : 'ru'));
  const test = { id: uid(12), participantId: p.id, userId: req.user.id, type, status: 'sent',
    code, lang: sLang, sentAt: nowISO(), startedAt: null, finishedAt: null, durationSec: null,
    answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false };
  data.tests.push(test);
  req.user.balancePending += 1;
  save();
  notifyCandidate(req.user, p, test, pvac, `${BASE_URL}/t/${code}`);
  res.json({ test: { id: test.id, type, title: TEST_TYPES[type].title, status: 'sent', code },
    link: `${BASE_URL}/t/${code}`, balance: publicUser(req.user) });
});

// Повторно отправить кандидату сообщение со ссылкой на тест (пока тест не начат)
app.post('/api/tests/:id/resend', requireAuth, (req, res) => {
  const test = db().tests.find(t => t.id === req.params.id && t.userId === req.user.id);
  if (!test) return res.status(404).json({ error: 'Не найдено' });
  if (test.startedAt || test.status === 'done') return res.status(400).json({ error: 'Тест уже начат — повторная отправка не нужна' });
  test.sentAt = nowISO();
  save();
  const rp = db().participants.find(x => x.id === test.participantId);
  const rvac = rp && db().vacancies.find(v => v.id === rp.vacancyId);
  if (rp) notifyCandidate(req.user, rp, test, rvac, `${BASE_URL}/t/${test.code}`);
  res.json({ ok: true, link: `${BASE_URL}/t/${test.code}` });
});

// Отменить/удалить отправленный тест (возврат брони баланса, если ещё не пройден)
app.delete('/api/tests/:id', requireAuth, (req, res) => {
  const data = db();
  const test = data.tests.find(t => t.id === req.params.id && t.userId === req.user.id);
  if (!test) return res.status(404).json({ error: 'Не найдено' });
  if (test.status !== 'done' && test.balancePending !== true)
    req.user.balancePending = Math.max(0, req.user.balancePending - 1); // освободить бронь
  data.tests = data.tests.filter(t => t.id !== test.id);
  save();
  res.json({ ok: true, balance: publicUser(req.user) });
});

// ---------- BALANCE ----------
app.get('/api/balance', requireAuth, (req, res) => { if (expireBalance(req.user) > 0) save(); res.json({ balance: publicUser(req.user), ttlDays: BALANCE_TTL_DAYS }); });
// POST /api/balance/add удалён: баланс начисляет только администратор (/api/admin/users/:id/balance)

// ---------- SETTINGS ----------
app.get('/api/settings', requireAuth, (req, res) => {
  if (!req.user.settings) req.user.settings = defaultSettings();
  res.json({ user: publicUser(req.user), langs: LANGS });
});
app.put('/api/settings', requireAuth, (req, res) => {
  const u = req.user; if (!u.settings) u.settings = defaultSettings();
  const b = req.body || {};
  if (b.name != null) u.name = String(b.name);
  if (b.company != null) u.company = String(b.company);
  const s = u.settings;
  ['surname', 'employees', 'phone', 'timezone', 'uiLang', 'logo'].forEach(f => { if (b[f] != null) s[f] = b[f]; });
  if (b.linkDays != null) s.linkDays = Math.max(1, parseInt(b.linkDays, 10) || 3);
  ['notifySms', 'notifyComment', 'searchAllAccounts', 'askPersonalData'].forEach(f => { if (b[f] != null) s[f] = !!b[f]; });
  if (b.notifPrefs && typeof b.notifPrefs === 'object') {
    s.notifPrefs = s.notifPrefs || {};
    for (const t of notif.NOTIF_TYPES) { const v = b.notifPrefs[t.key]; if (v && typeof v === 'object') s.notifPrefs[t.key] = { push: v.push !== false, email: !!v.email, telegram: !!v.telegram }; }
  }
  if (Array.isArray(b.testOrder)) { const ord = b.testOrder.filter(t => TEST_TYPES[t]); ['result', 'tools', 'logic', 'sales'].forEach(t => { if (!ord.includes(t)) ord.push(t); }); s.testOrder = ord; }
  if (b.mailTemplates && typeof b.mailTemplates === 'object') { s.mailTemplates = cleanMailTemplates(b.mailTemplates, s.mailTemplates && s.mailTemplates.send ? s.mailTemplates : DEFAULT_MAIL()); }
  if (b.emailTemplates && typeof b.emailTemplates === 'object') {
    LANGS.forEach(l => { const t = b.emailTemplates[l.code]; if (t) { s.emailTemplates[l.code] = { subject: String(t.subject || ''), body: String(t.body || '') }; } });
  }
  if (b.smsTemplates && typeof b.smsTemplates === 'object') {
    if (!s.smsTemplates) s.smsTemplates = {};
    LANGS.forEach(l => { if (b.smsTemplates[l.code] != null) s.smsTemplates[l.code] = String(b.smsTemplates[l.code]); });
  }
  if (b.interviewSetup && typeof b.interviewSetup === 'object') {
    const is = b.interviewSetup;
    s.interviewSetup = { office: String(is.office || '').slice(0, 300), phone: String(is.phone || '').slice(0, 60), videoService: String(is.videoService || '').slice(0, 40) };
  }
  if (Array.isArray(b.interviewers)) {
    s.interviewers = b.interviewers.slice(0, 50).map(x => ({ name: String(x.name || '').slice(0, 120), email: String(x.email || '').slice(0, 160), phone: String(x.phone || '').slice(0, 60) })).filter(x => x.name);
  }
  if (Array.isArray(b.calStages)) {
    s.calStages = b.calStages.slice(0, 12).map(x => ({ key: String(x.key || '').slice(0, 40), label: String(x.label || '').slice(0, 60), color: /^#[0-9a-fA-F]{6}$/.test(x.color) ? x.color : '#6f97ff' })).filter(x => x.key);
  }
  save();
  res.json({ user: publicUser(u) });
});
app.post('/api/settings/password', requireAuth, (req, res) => {
  const { current, next } = req.body || {};
  if (!verifyPassword(current || '', req.user.password)) return res.status(400).json({ error: 'Текущий пароль неверный' });
  const minLen = portalSettings().passwordMinLength || 6;
  if (!next || String(next).length < minLen) return res.status(400).json({ error: `Новый пароль — минимум ${minLen} символов` });
  req.user.password = hashPassword(next); save();
  res.json({ ok: true });
});

// ---------- УВЕДОМЛЕНИЯ (паритет с edge) ----------
app.get('/api/notifications', requireAuth, (req, res) => {
  const list = Array.isArray(req.user.notifs) ? req.user.notifs : [];
  res.json({ notifs: list.slice(0, 50), unread: list.filter(n => !n.read).length });
});
app.post('/api/notifications/read', requireAuth, (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : null;
  req.user.notifs = (req.user.notifs || []).map(n => ((!ids || ids.includes(n.id)) ? { ...n, read: true } : n));
  save(); res.json({ ok: true, unread: req.user.notifs.filter(n => !n.read).length });
});
app.get('/api/notif-catalog', requireAuth, (req, res) => {
  const ps = (typeof portalSettings === 'function' ? portalSettings() : {}) || {};
  const botToken = process.env.TELEGRAM_BOT_TOKEN || ps.telegramBotToken || '';
  const tg = (req.user.settings && req.user.settings.telegram) || {};
  res.json({ cats: notif.notifCatalog(), prefs: (req.user.settings && req.user.settings.notifPrefs) || notif.defaultNotifPrefs(),
    telegram: { connected: !!tg.chatId, username: tg.username || '', botAvailable: !!botToken } });
});
app.post('/api/telegram/connect', requireAuth, (req, res) => {
  const ps = (typeof portalSettings === 'function' ? portalSettings() : {}) || {};
  const botUser = ps.telegramBotUsername || ''; const botToken = process.env.TELEGRAM_BOT_TOKEN || ps.telegramBotToken || '';
  if (!botUser || !botToken) return res.status(503).json({ error: 'Telegram-бот не настроен' });
  req.user.settings = req.user.settings || {}; req.user.settings.telegram = req.user.settings.telegram || {};
  const token = (req.user.id.slice(0, 6) + Math.random().toString(36).slice(2, 12)).replace(/[^a-z0-9]/gi, '');
  req.user.settings.telegram.connectToken = token; save();
  res.json({ ok: true, link: `https://t.me/${botUser}?start=${token}`, bot: botUser });
});
app.post('/api/telegram/disconnect', requireAuth, (req, res) => {
  if (req.user.settings && req.user.settings.telegram) { req.user.settings.telegram = {}; save(); }
  res.json({ ok: true });
});

// ---------- VACANCY STATS ----------
app.get('/api/stats/vacancies', requireAuth, (req, res) => {
  const data = db();
  const vacs = data.vacancies.filter(v => v.userId === req.user.id);
  const parts = data.participants.filter(p => p.userId === req.user.id);
  const tests = data.tests.filter(t => t.userId === req.user.id);
  const row = (vId) => {
    const ps = parts.filter(p => (vId === null ? !p.vacancyId : p.vacancyId === vId));
    const pids = new Set(ps.map(p => p.id));
    const ts = tests.filter(t => pids.has(t.participantId));
    const byStage = {};
    ps.forEach(p => { const st = p.stage || 'Без этапа'; byStage[st] = (byStage[st] || 0) + 1; });
    return { candidates: ps.length, testsSent: ts.length, testsDone: ts.filter(t => t.status === 'done').length,
      testsPending: ts.filter(t => t.status !== 'done').length, byStage };
  };
  const rows = vacs.map(v => ({ id: v.id, name: v.name, lang: v.lang || 'ru', ...row(v.id) }));
  res.json({ vacancies: rows, noVacancy: row(null) });
});

// ---------- DASHBOARD (aggregated metrics) ----------
app.get('/api/dashboard', requireAuth, (req, res) => {
  if (expireBalance(req.user) > 0) save();
  const data = db();
  const parts = data.participants.filter(p => p.userId === req.user.id);
  const tests = data.tests.filter(t => t.userId === req.user.id);
  const vacs = data.vacancies.filter(v => v.userId === req.user.id);
  const anketas = data.anketas.filter(a => a.userId === req.user.id);
  const done = tests.filter(t => t.status === 'done');
  const byStage = {}; parts.forEach(p => { const s = p.stage || 'Без этапа'; byStage[s] = (byStage[s] || 0) + 1; });
  const byType = { tools: 0, result: 0, logic: 0, sales: 0 }; tests.forEach(t => { if (byType[t.type] != null) byType[t.type]++; });
  const doneByType = { tools: 0, result: 0, logic: 0, sales: 0 }; done.forEach(t => { if (doneByType[t.type] != null) doneByType[t.type]++; });
  // воронка найма
  const applied = parts.length;
  const testedSet = new Set(done.map(t => t.participantId));
  const tested = testedSet.size;
  // Уникальные КАНДИДАТЫ (не тесты) с пройденным тестом, по которым ещё нет финального решения.
  const _finalStages = new Set(['Принят', 'Отказ', 'Отказано']);
  const awaitingDecision = parts.filter(p => testedSet.has(p.id) && !_finalStages.has(p.stage)).length;
  const funnel = [
    { key: 'applied', label: 'Кандидаты', value: applied },
    { key: 'tested', label: 'Прошли тест', value: tested },
    { key: 'interview', label: 'Собеседование', value: byStage['Собеседование'] || 0 },
    { key: 'reserve', label: 'Резерв', value: byStage['Резерв'] || 0 },
    { key: 'hired', label: 'Приняты', value: byStage['Принят'] || 0 },
  ];
  // кандидаты за 14 дней
  const days = []; const now = new Date();
  for (let i = 13; i >= 0; i--) { const d = new Date(now); d.setDate(d.getDate() - i); days.push({ date: d.toISOString().slice(0, 10), count: 0 }); }
  parts.forEach(p => { const k = (p.createdAt || '').slice(0, 10); const day = days.find(d => d.date === k); if (day) day.count++; });
  const vacCounts = vacs.map(v => ({ name: v.name, count: parts.filter(p => p.vacancyId === v.id).length })).sort((a, b) => b.count - a.count).slice(0, 5);
  const recent = parts.slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).slice(0, 6).map(p => {
    const vac = vacs.find(v => v.id === p.vacancyId);
    return { id: p.id, name: ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email, email: p.email, stage: p.stage || 'Без этапа', createdAt: p.createdAt, vacancyName: vac ? vac.name : '' };
  });
  res.json({
    totals: { candidates: parts.length, testsSent: tests.length, testsDone: done.length, testsPending: tests.length - done.length,
      balance: req.user.balanceTotal - req.user.balancePending, vacancies: vacs.length, anketas: anketas.length,
      applications: parts.filter(p => p.anketaId).length,
      conversion: applied ? Math.round(100 * (byStage['Принят'] || 0) / applied) : 0 },
    byStage, byType, doneByType, funnel, days, vacCounts, recent, awaitingDecision,
  });
});

// ---------- ИНТЕГРАЦИИ (Resend / SMSAPI / Vapi / ElevenLabs / Zadarma) ----------
app.get('/api/integrations', requireAuth, (req, res) => {
  const s = req.user.settings; s.integrations = s.integrations || {};
  const out = {};
  Object.keys(integ.PROVIDERS).forEach(pKey => {
    const meta = integ.PROVIDERS[pKey]; const cfg = s.integrations[pKey] || {};
    out[pKey] = {
      title: meta.title, purpose: meta.purpose_ru, configured: integ.isConfigured(s, pKey),
      fields: meta.fields.map(f => ({ key: f.key, label: f.label, secret: !!f.secret, hint: f.hint,
        value: f.secret ? (cfg[f.key] ? '••••' + String(cfg[f.key]).slice(-4) : '') : (cfg[f.key] || '') })),
    };
  });
  res.json({ providers: out });
});
app.put('/api/integrations', requireAuth, (req, res) => {
  const { provider, values } = req.body || {};
  if (!integ.PROVIDERS[provider]) return res.status(400).json({ error: 'Неизвестный сервис' });
  const s = req.user.settings; s.integrations = s.integrations || {};
  const cfg = s.integrations[provider] = s.integrations[provider] || {};
  integ.PROVIDERS[provider].fields.forEach(f => {
    if (!values || values[f.key] == null) return;
    const v = String(values[f.key]).trim();
    if (v.startsWith('••••')) return; // маскированный секрет не менялся
    if (v === '') delete cfg[f.key]; else cfg[f.key] = v;
  });
  save();
  res.json({ ok: true, configured: integ.isConfigured(s, provider) });
});
// Проверка связки: письмо/SMS/звонок/список голосов/баланс номера
app.post('/api/integrations/test/:provider', requireAuth, async (req, res) => {
  const pKey = req.params.provider;
  const to = req.body && String(req.body.to || '').trim();
  try {
    let r;
    if (pKey === 'resend') r = await integ.sendEmail(req.user.settings, { to: to || req.user.email, subject: 'HR PRO AI — тест интеграции Resend', text: 'Интеграция Resend работает. Это тестовое письмо из портала.' });
    else if (pKey === 'smsapi') { if (!to) return res.status(400).json({ error: 'Укажите номер телефона для теста' }); r = await integ.sendSms(req.user.settings, { to, message: 'HR PRO AI: интеграция SMSAPI работает.' }); }
    else if (pKey === 'vapi') r = to ? await integ.startCall(req.user.settings, { to, task: 'Тестовый звонок портала HR PRO AI: поздоровайся, скажи, что интеграция ИИ-звонков работает, и попрощайся.' }) : await integ.vapiPing(req.user.settings);
    else if (pKey === 'elevenlabs') r = await integ.listVoices(req.user.settings);
    else if (pKey === 'zadarma') r = await integ.zadarmaBalance(req.user.settings);
    else return res.status(400).json({ error: 'Неизвестный сервис' });
    if (r && r.skipped) return res.status(400).json({ error: r.reason });
    res.json({ ok: true, result: r });
  } catch (e) { res.status(502).json({ error: String(e.message || e).slice(0, 400) }); }
});

// ---------- Джоб-порталы (каталог + подключение по логину/API/фиду) ----------
const jobPortals = require('./src/job-portals');
// Стабильный публичный токен фида вакансий компании
function feedToken(user) { if (!user.feedToken) { user.feedToken = shortCode(16).toLowerCase(); save(); } return user.feedToken; }
app.get('/api/job-portals', requireAuth, (req, res) => {
  const conns = jobPortals.connectionsOf(req.user.settings);
  const feedUrl = `${BASE_URL}/feed/${feedToken(req.user)}/jobs.xml`;
  res.json({ feedUrl, portals: jobPortals.PORTALS.map(p => {
    const c = conns[p.id] || {};
    return { ...p, connected: jobPortals.isConnected(req.user.settings, p.id),
      login: c.login || '', hasPassword: !!c.password,
      apiKey: c.apiKey ? '••••' + String(c.apiKey).slice(-4) : '',
      feedUrl: p.method === 'feed' ? feedUrl : '' };
  }) });
});
app.post('/api/job-portals/:pid/test', requireAuth, async (req, res) => {
  try {
    const r = await jobPortals.testConnection(req.user.settings, req.params.pid);
    if (r && r.skipped) return res.status(400).json({ error: r.reason });
    res.json({ ok: true, result: r });
  } catch (e) { res.status(502).json({ error: String(e.message || e).slice(0, 300) }); }
});
app.post('/api/job-portals/:pid/connect', requireAuth, (req, res) => {
  const portal = jobPortals.PORTALS.find(p => p.id === req.params.pid);
  if (!portal) return res.status(404).json({ error: 'Портал не найден' });
  const b = req.body || {};
  const conns = jobPortals.connectionsOf(req.user.settings);
  const c = conns[portal.id] = conns[portal.id] || {};
  if (b.login != null) c.login = String(b.login).trim().slice(0, 200);
  if (b.password) c.password = String(b.password).slice(0, 200);
  if (b.apiKey != null && !String(b.apiKey).startsWith('••••')) c.apiKey = String(b.apiKey).trim().slice(0, 400);
  if (!c.login && !c.apiKey) return res.status(400).json({ error: 'Укажите логин/пароль или API-ключ' });
  c.connectedAt = nowISO();
  save(); res.json({ ok: true });
});
app.delete('/api/job-portals/:pid', requireAuth, (req, res) => {
  const conns = jobPortals.connectionsOf(req.user.settings);
  delete conns[req.params.pid];
  save(); res.json({ ok: true });
});

// ---------- ANKETAS (public application forms) ----------
// Транслитерация кириллицы → латиница, чтобы ссылки были короткими и работали везде
const TRANSLIT = { а: 'a', б: 'b', в: 'v', г: 'g', ґ: 'g', д: 'd', е: 'e', ё: 'e', є: 'ie', ж: 'zh', з: 'z', и: 'i', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'iu', я: 'ia' };
function slugify(s) {
  return String(s || '').toLowerCase().trim()
    .replace(/[а-яёіїєґ]/g, ch => TRANSLIT[ch] != null ? TRANSLIT[ch] : ch)
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}
function anketaView(a) {
  const data = db(); const vac = data.vacancies.find(v => v.id === a.vacancyId);
  const applied = data.participants.filter(p => p.anketaId === a.id).length;
  return { ...a, vacancyName: vac ? vac.name : '', url: `${BASE_URL}/a/${a.slug}`, applied };
}
function uniqueSlug(base, exceptId) {
  const data = db(); let slug = slugify(base) || ('anketa-' + shortCode(5).toLowerCase()); let s = slug, i = 1;
  while (data.anketas.find(a => a.slug === s && a.id !== exceptId)) s = slug + '-' + (++i);
  return s;
}
// Префикс коротких ссылок — автоматически из первого слова названия компании
function companyPrefix(user) {
  const first = String((user && user.company) || '').trim().split(/\s+/)[0] || '';
  return slugify(first).slice(0, 20);
}
function prefixedSlug(user, base, exceptId) {
  const pfx = companyPrefix(user);
  let raw = slugify(base) || 'anketa';
  if (pfx && raw !== pfx && !raw.startsWith(pfx + '-')) raw = pfx + '-' + raw;
  return uniqueSlug(raw, exceptId);
}
app.get('/api/anketas', requireAuth, (req, res) => {
  const list = db().anketas.filter(a => a.userId === req.user.id).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ anketas: list.map(anketaView), prefix: companyPrefix(req.user) });
});
app.get('/api/anketas/:id', requireAuth, (req, res) => {
  const a = db().anketas.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!a) return res.status(404).json({ error: 'Не найдено' });
  res.json({ anketa: anketaView(a) });
});
function applyAnketaFields(a, b) {
  if (b.title != null) a.title = String(b.title);
  if (b.vacancyId !== undefined) a.vacancyId = b.vacancyId || null;
  if (Array.isArray(b.tests)) a.tests = b.tests.filter(t => TEST_TYPES[t]);
  ['btnText', 'pageTitle', 'msgApply', 'msgDone'].forEach(f => { if (b[f] != null) a[f] = String(b[f]); });
  if (b.description != null) a.description = aiAd.sanitizeAdHtml(String(b.description).slice(0, 40000)); // объявление-HTML → безопасные теги
  ['noCaptcha', 'sendEmail'].forEach(f => { if (b[f] != null) a[f] = !!b[f]; });
}
app.post('/api/anketas', requireAuth, (req, res) => {
  const b = req.body || {}; const data = db();
  // Идемпотентная публикация: анкета для вакансии уже есть — обновляем её, а не создаём новую
  if (b.vacancyId) {
    const ex = data.anketas.find(x => x.userId === req.user.id && x.vacancyId === b.vacancyId);
    if (ex) { applyAnketaFields(ex, b); save(); return res.json({ anketa: anketaView(ex) }); }
  }
  const slug = prefixedSlug(req.user, b.slug || b.title || 'anketa');
  const a = { id: uid(12), userId: req.user.id, slug, title: b.title || 'Новая анкета', vacancyId: null,
    tests: [], btnText: 'Откликнуться', pageTitle: '', msgApply: 'Спасибо! Ваш отклик получен.',
    msgDone: 'Отлично! Вы ответили на все вопросы. HR-менеджер свяжется с вами после рассмотрения результатов.',
    noCaptcha: false, sendEmail: true, description: '', createdAt: nowISO() };
  applyAnketaFields(a, b);
  data.anketas.push(a); save();
  res.json({ anketa: anketaView(a) });
});
app.put('/api/anketas/:id', requireAuth, (req, res) => {
  const a = db().anketas.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!a) return res.status(404).json({ error: 'Не найдено' });
  const b = req.body || {};
  if (b.slug != null && slugify(b.slug) && prefixedSlug(req.user, b.slug, a.id) !== a.slug) a.slug = prefixedSlug(req.user, b.slug, a.id);
  applyAnketaFields(a, b); save();
  res.json({ anketa: anketaView(a) });
});
app.delete('/api/anketas/:id', requireAuth, (req, res) => {
  const data = db();
  data.anketas = data.anketas.filter(x => !(x.id === req.params.id && x.userId === req.user.id));
  save(); res.json({ ok: true });
});

// публичная анкета (мини-сайт)
app.get('/api/a/:slug', (req, res) => {
  const a = db().anketas.find(x => x.slug === req.params.slug);
  if (!a) return res.status(404).json({ error: 'Анкета не найдена' });
  if (ownerBlocked(a.userId)) return res.status(404).json({ error: 'Ссылка недоступна' });
  const u = db().users.find(x => x.id === a.userId);
  const avac = db().vacancies.find(v => v.id === a.vacancyId);
  const alang = avac && ['ru', 'pl', 'en'].includes(avac.lang) ? avac.lang : 'ru';
  res.json({ anketa: { slug: a.slug, title: a.title, pageTitle: a.pageTitle || a.title, btnText: a.btnText || 'Откликнуться',
    description: a.description || '', noCaptcha: a.noCaptcha, hasTests: (a.tests || []).length > 0, lang: alang,
    company: u ? u.company : '', logo: u && u.settings ? u.settings.logo : '' } });
});
// отклик кандидата → создаём кандидата в вакансии + назначаем тесты
app.post('/api/a/:slug/apply', (req, res) => {
  const data = db();
  const a = data.anketas.find(x => x.slug === req.params.slug);
  if (!a) return res.status(404).json({ error: 'Анкета не найдена' });
  if (ownerBlocked(a.userId)) return res.status(404).json({ error: 'Ссылка недоступна' });
  const b = req.body || {};
  const email = String(b.email || '').trim();
  if (!email || !/.+@.+\..+/.test(email)) return res.status(400).json({ error: 'Укажите корректный email' });
  const owner = data.users.find(u => u.id === a.userId);
  let cv = null;
  if (b.cvData) { const url = saveCv(b.cvData, b.cvName); if (url) cv = { name: String(b.cvName || 'resume').slice(0, 120), url }; }
  const p = { id: uid(12), userId: a.userId, vacancyId: a.vacancyId || null, anketaId: a.id,
    src: String(b.src || '').slice(0, 60), // метка размещения объявления (портал)
    name: String(b.name || '').trim(), surname: String(b.surname || '').trim(), email,
    sex: b.sex || '', age: b.age ? parseInt(b.age, 10) : null, tel: String(b.tel || '').trim(), city: String(b.city || '').trim(),
    stage: 'Новый', comment: 'Отклик через анкету «' + a.title + '»', color: '#FFFFFF', starred: false, cv, createdAt: nowISO() };
  data.participants.push(p);
  const links = [];
  const avac = data.vacancies.find(v => v.id === a.vacancyId);
  const alang = avac ? (avac.lang || 'ru') : 'ru';
  // Тесты определяет ПРОЦЕСС найма вакансии (не анкета). После отклика уходит только ПЕРВЫЙ тест;
  // остальные — автоворонкой (если включена) после прохождения предыдущего, либо не уходят (если выключена).
  let seqTypes = [];
  if (avac) { const proc = processOf(avac);
    (proc.order || ['result', 'tools', 'logic', 'sales']).forEach(key => {
      if (key === 'result' || key === 'tools') { if (proc.stages[key] !== false) seqTypes.push(key); }
      else if (key === 'logic' || key === 'sales') { if (proc.optional && proc.optional[key]) seqTypes.push(key); }
    });
  }
  if (!seqTypes.length) seqTypes = orderTypes((a.tests || []).filter(t => TEST_TYPES[t]), owner, avac);
  const firstType = seqTypes.find(t => TEST_TYPES[t]);
  if (firstType) {
    const available = owner ? owner.balanceTotal - owner.balancePending : 0;
    if (!owner || available >= 1) {
      const code = shortCode(10);
      const test = { id: uid(12), participantId: p.id, userId: a.userId, type: firstType, status: 'sent', code, lang: alang,
        sentAt: nowISO(), startedAt: null, finishedAt: null, durationSec: null, answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false };
      data.tests.push(test); if (owner) owner.balancePending += 1;
      links.push({ type: firstType, title: TEST_TYPES[firstType].title, link: `${BASE_URL}/t/${code}` });
    }
  }
  // кандидат попал в воронку: звонок ИИ «первый контакт» и автоотправка первого теста процесса
  try { if (owner && avac) { aiCallFor(owner, p, avac, 'first'); advanceFunnel(p); } }
  catch (e) { console.error('[funnel:apply]', e.message); }
  try { if (owner) { const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || 'кандидат'; notif.pushNotif(owner, 'cand_new', { title: 'Новый кандидат: ' + cand, body: (p.tel ? '📞 ' + p.tel + '\n' : '') + (p.email ? '✉️ ' + p.email + '\n' : '') + 'Отклик через анкету «' + a.title + '»' + (avac && avac.name ? '\nВакансия: ' + avac.name : ''), pid: p.id }, save); } } catch (e) {}
  save();
  res.json({ ok: true, links, msgApply: a.msgApply, msgDone: a.msgDone });
});

// ---------- PLANS / STRIPE PURCHASE ----------
// Заводские пакеты — используются как миграция в db.settings.plans при первом старте
const PLANS_FACTORY = [
  { id: 'starter', qty: 50, price: 4900, save: 0, popular: false, active: true, order: 1 },
  { id: 'standard', qty: 200, price: 14900, save: 24, popular: true, active: true, order: 2 },
  { id: 'pro', qty: 500, price: 29900, save: 39, popular: false, active: true, order: 3 },
  { id: 'business', qty: 1000, price: 49900, save: 49, popular: false, active: true, order: 4 },
];
function portalPlans() {
  const gs = portalSettings();
  if (!Array.isArray(gs.plans) || !gs.plans.length) { gs.plans = JSON.parse(JSON.stringify(PLANS_FACTORY)); save(); }
  return gs.plans;
}
function activePlans() { return portalPlans().filter(p => p.active !== false).sort((a, b) => (a.order || 0) - (b.order || 0)); }
let stripe = null;
function stripeKey() { return (portalSettings().stripe.secretKey || '').trim() || process.env.STRIPE_SECRET_KEY || ''; }
function initStripe() {
  const key = stripeKey();
  if (!key) { stripe = null; return; }
  try { stripe = require('stripe')(key); } catch (_) { stripe = null; }
}
initStripe();
app.get('/api/plans', (req, res) => res.json({ plans: activePlans(), currency: portalSettings().currency || 'eur', stripe: !!stripe }));
app.get('/api/purchases', requireAuth, (req, res) => {
  const list = db().purchases.filter(p => p.userId === req.user.id).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ purchases: list });
});
// Полная история движений баланса: начисления (пакеты, стартовый бонус) и списания (тесты, ИИ-звонки/функции, обучение, сгорание).
app.get('/api/balance/history', requireAuth, (req, res) => {
  const data = db();
  const rows = (data.balanceLog || []).filter(e => e.userId === req.user.id);
  const enrich = (e) => {
    const item = { delta: e.delta, kind: e.kind, comment: e.comment || '', createdAt: e.createdAt, balanceAfter: e.balanceAfter };
    if (e.testId) {
      const test = data.tests.find(t => t.id === e.testId);
      if (test) {
        item.testType = test.type;
        const p = data.participants.find(x => x.id === test.participantId);
        if (p) { item.candidate = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email; item.vacancy = p.vacancyName || ''; item.participantId = p.id; item.vacancyId = p.vacancyId || ''; }
      }
    }
    if (e.kind === 'ai_feature') item.feature = e.feature || (String(e.comment || '').match(/«([a-z]+)»/) || [])[1] || '';
    return item;
  };
  const out = rows.map(enrich);
  // Стартовый бонус: если записи в логе нет (старые аккаунты), синтезируем из лота.
  if (!rows.some(e => e.kind === 'signup_bonus')) {
    const lots = req.user.balanceLots || [];
    const sb = lots.find(l => l.source === 'signup_bonus') || lots.find(l => l.source === 'legacy');
    if (sb && sb.qty > 0) out.push({ delta: sb.qty, kind: 'signup_bonus', comment: '', createdAt: sb.createdAt || req.user.createdAt });
  }
  out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ log: out });
});

function creditPurchase(user, plan, method, sessionId) {
  const data = db();
  if (sessionId && data.purchases.find(p => p.sessionId === sessionId)) return null; // idempotent
  _ensureLots(user); // зафиксировать прежний баланс как лот (для старых аккаунтов) до пополнения
  user.balanceTotal += plan.qty;
  addBalanceLot(user, plan.qty, 'purchase');
  const purchase = { id: uid(12), userId: user.id, planId: plan.id, qty: plan.qty, amount: plan.price,
    method, status: 'paid', sessionId: sessionId || null, createdAt: nowISO() };
  data.purchases.push(purchase);
  logBalance(user.id, plan.qty, 'purchase', { purchaseId: purchase.id, comment: `Покупка пакета «${plan.id}» (${method})` });
  save();
  return purchase;
}

// Создать оплату. Со Stripe — Checkout Session; без ключа — мгновенная демо-оплата (тест-режим).
app.post('/api/checkout', requireAuth, async (req, res) => {
  const gs = portalSettings();
  const plan = activePlans().find(p => p.id === (req.body && req.body.planId));
  if (!plan) return res.status(400).json({ error: 'Неизвестный пакет' });
  if (!stripe) {
    const purchase = creditPurchase(req.user, plan, 'demo');
    return res.json({ simulated: true, balance: publicUser(req.user), purchase });
  }
  try {
    // payment_method_types НЕ указываем — Checkout сам подберёт методы по валюте/стране
    // из включённых в Dashboard (для PLN — BLIK, Przelewy24; для EUR — карты, SEPA и т.д.)
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price_data: { currency: gs.currency || 'eur',
        product_data: { name: `${gs.portalName || 'HR AI Pro'} — ${plan.qty} тестов` }, unit_amount: plan.price * 100 }, quantity: 1 }],
      customer_email: req.user.email,                 // привязка платежа к клиенту + чек на почту
      client_reference_id: req.user.id,
      success_url: `${BASE_URL}/app?checkout={CHECKOUT_SESSION_ID}`,
      cancel_url: `${BASE_URL}/app?checkout=cancel`,
      metadata: { userId: req.user.id, planId: plan.id, qty: String(plan.qty) },
      payment_intent_data: { description: `${plan.qty} тестов · пакет «${plan.id}»`, metadata: { userId: req.user.id, planId: plan.id } },
    }, {
      // защита от двойного клика: одна сессия на клиента+пакет в пределах минуты
      idempotencyKey: `co_${req.user.id}_${plan.id}_${Math.floor(Date.now() / 60000)}`,
    });
    res.json({ url: session.url });
  } catch (e) { res.status(500).json({ error: 'Stripe: ' + e.message }); }
});
// Подтверждение после возврата со Stripe.
app.post('/api/checkout/confirm', requireAuth, async (req, res) => {
  const sessionId = req.body && req.body.sessionId;
  if (!stripe || !sessionId) return res.status(400).json({ error: 'Нет сессии' });
  try {
    const s = await stripe.checkout.sessions.retrieve(sessionId);
    if (s.payment_status !== 'paid') return res.status(400).json({ error: 'Оплата не завершена' });
    const plan = portalPlans().find(p => p.id === s.metadata.planId);
    if (plan) creditPurchase(req.user, plan, 'stripe', sessionId);
    res.json({ balance: publicUser(req.user) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Зачислить пакет по завершённой Checkout-сессии (идемпотентно по session.id)
function creditFromSession(s) {
  if (!s || !s.metadata || !s.metadata.userId) return;
  const user = db().users.find(u => u.id === s.metadata.userId);
  const plan = portalPlans().find(p => p.id === s.metadata.planId);
  if (user && plan) creditPurchase(user, plan, 'stripe', s.id);
}
// Stripe webhook: источник истины по оплатам (зачисление даже если клиент закрыл вкладку).
// Сырое тело (json-парсер пропускает этот путь) + проверка подписи.
// Обрабатываем и мгновенные (карты/BLIK/P24), и отложенные методы (SEPA, банк-переводы).
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe) return res.status(400).json({ error: 'Stripe не настроен' });
  const whSecret = (portalSettings().stripe.webhookSecret || '').trim() || process.env.STRIPE_WEBHOOK_SECRET || '';
  let event;
  try {
    if (whSecret) event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], whSecret);
    else return res.status(400).json({ error: 'Webhook secret не настроен' });
  } catch (e) { return res.status(400).json({ error: 'Подпись не прошла проверку' }); }
  const s = event.data && event.data.object;
  switch (event.type) {
    case 'checkout.session.completed':
      // мгновенные методы: payment_status уже 'paid'. Отложенные (SEPA) — ждём async-событие ниже.
      if (s && s.payment_status === 'paid') creditFromSession(s);
      break;
    case 'checkout.session.async_payment_succeeded':
      // отложенный метод дошёл до успеха — зачисляем (creditPurchase идемпотентен, дубля с completed не будет)
      creditFromSession(s);
      break;
    case 'checkout.session.async_payment_failed':
      console.warn('[stripe] async payment failed for session', s && s.id);
      break;
    case 'checkout.session.expired':
      break; // клиент не оплатил за 24ч — ничего не зачисляем
  }
  res.json({ received: true });
});

// ---------- RESULT / REPORT (recruiter) ----------
function testTitleOf(type) { return (TEST_TYPES[type] && TEST_TYPES[type].title) || (type === 'knowledge' ? 'Проверка знаний' : type); }
// Оценка проверки знаний против правильных вариантов (single/multi)
function gradeKnowledge(test) {
  const qs = (test.knowledge && test.knowledge.questions) || [];
  let correct = 0;
  const details = qs.map(q => {
    const given = test.answers ? test.answers[q.id] : undefined;
    const correctIdx = q.options.map((o, i) => (o.correct ? i : -1)).filter(i => i >= 0).sort((a, b) => a - b);
    let ok;
    if (q.type === 'multi') {
      const gset = Array.isArray(given) ? given.map(Number).sort((a, b) => a - b) : [];
      ok = gset.length === correctIdx.length && gset.every((v, i) => v === correctIdx[i]);
    } else {
      ok = correctIdx.includes(Number(given));
    }
    if (ok) correct++;
    return { id: q.id, text: q.text, image: q.image || null, ok, given, correctIdx, options: q.options.map(o => o.text) };
  });
  const total = qs.length;
  return { correct, total, percent: total ? Math.round(100 * correct / total) : 0, details };
}
function computeResult(test) {
  if (test.type === 'knowledge') return gradeKnowledge(test);
  if (test.type === 'tools') {
    const p = db().participants.find(x => x.id === test.participantId);
    const demo = demoFor(p);
    return oca.evaluate(test.answers, { demo });
  }
  if (test.type === 'logic') {
    const lb = testQuestionsFor('logic', test.lang);
    let correct = 0; const total = lb.questions.filter(q => !q.unscored).length;
    const details = lb.questions.map(q => {
      const given = test.answers[q.id];
      const ok = !q.unscored && q.answer != null && Number(given) === q.answer;
      if (ok) correct++;
      return { id: q.id, text: q.text, options: q.options, image: q.image || null,
        optionImages: q.optionImages || null, unscored: !!q.unscored,
        given: given != null ? Number(given) : null, answer: q.answer, correct: ok };
    });
    const percent = Math.round(100 * correct / total);
    // IQ по методике источника (Otis): верные + база (75 муж / 70 жен). Масштабируем на 80-вопросный эталон.
    const pIq = db().participants.find(x => x.id === test.participantId);
    const maleIq = /^(м|m|муж|male)/i.test(String((pIq && pIq.sex) || ''));
    const iq = Math.round((maleIq ? 75 : 70) + correct * (80 / total));
    const level = iq < 80 ? 'Очень низкий' : iq < 100 ? 'Низкий' : iq < 120 ? 'Средний' : iq < 140 ? 'Высокий' : 'Очень высокий';
    const bands = [
      { range: 'До 80 баллов', text: 'Очень низкий уровень интеллекта. Не подходит для руководящих должностей и должностей, требующих применения умственных способностей.' },
      { range: '80–100 баллов', text: 'Низкий уровень интеллекта. Человек с таким интеллектом с трудом оценивает ситуацию и принимает разумные решения. Не подходит для руководящих должностей и решения задач, требующих применения аналитических способностей.' },
      { range: '100–120 баллов', text: 'Средний уровень интеллекта. Человек с таким интеллектом в целом может оценивать ситуации. Этого уровня интеллекта хватит для принятия не очень сложных решений, но такой сотрудник не рекомендован для руководящих должностей.' },
      { range: '120–140 баллов', text: 'Высокий уровень интеллекта. Человек с таким интеллектом способен хорошо оценивать ситуации, принимать решения, которые требуют логического и аналитического мышления. Подходит для руководящих и линейных должностей.' },
      { range: 'от 140 баллов', text: 'Очень высокий уровень интеллекта. Человек с таким интеллектом способен оценивать ситуацию, принимать решения, которые требуют логического и аналитического мышления. Рекомендован на руководящие и любые другие должности.' },
    ];
    return { correct, total, percent, iq, level, bands, details };
  }
  if (test.type === 'sales') {
    // Граф из 12 показателей (0–100), методика реверс-инжинирингом портала.
    return sales.evaluate(test.answers);
  }
  // result — открытые ответы (тексты вопросов на языке теста)
  const items = testQuestionsFor('result', test.lang).questions.map(q => ({ id: q.id, text: q.text, type: q.type,
    options: q.options || null, answer: test.answers[q.id] != null ? test.answers[q.id] : '',
    timeSec: test.times[q.id] || 0, stars: (test.ratings || {})[q.id] || 0 }));
  return { items };
}

app.get('/api/tests/:id/result', requireAuth, (req, res) => {
  const test = db().tests.find(t => t.id === req.params.id && t.userId === req.user.id);
  if (!test) return res.status(404).json({ error: 'Не найдено' });
  const p = db().participants.find(x => x.id === test.participantId);
  const lang = pickLang(req);
  const result = localizeResult(computeResult(test), test.type, lang);
  let hint = null;
  if (test.type === 'result') hint = ai.resultHint(test, lang);
  if (test.type === 'tools') hint = ai.toolsHint(result, lang);
  if (test.type === 'sales') hint = ai.salesHint(result, lang);
  if (test.type === 'logic') hint = ai.logicHint(result, lang);
  if (test.type === 'knowledge') hint = air.knowledgeAnalysis(result.correct, result.total, (test.knowledge && test.knowledge.passScore) || 60, lang);
  res.json({ test: { id: test.id, type: test.type, title: testTitleOf(test.type), status: test.status,
      knName: (test.knowledge && test.knowledge.name) || null, passScore: (test.knowledge && test.knowledge.passScore) || null,
      startedAt: test.startedAt, finishedAt: test.finishedAt, durationSec: test.durationSec,
      publicShare: test.publicShare, code: test.code, integrity: test.integrity || null },
    participant: p ? participantView(p) : null, result, hint });
});

// Оценка ответа Резалт звёздами
app.post('/api/tests/:id/rate', requireAuth, (req, res) => {
  const test = db().tests.find(t => t.id === req.params.id && t.userId === req.user.id);
  if (!test) return res.status(404).json({ error: 'Не найдено' });
  const { questionId, stars, overall } = req.body || {};
  if (overall != null) test.overallRate = overall;
  if (questionId != null) { test.ratings = test.ratings || {}; test.ratings[questionId] = stars; }
  save(); res.json({ ok: true, ratings: test.ratings, overallRate: test.overallRate });
});

// Публичная ссылка на результат
app.post('/api/tests/:id/share', requireAuth, (req, res) => {
  const test = db().tests.find(t => t.id === req.params.id && t.userId === req.user.id);
  if (!test) return res.status(404).json({ error: 'Не найдено' });
  test.publicShare = !!(req.body && req.body.enabled);
  save();
  res.json({ publicShare: test.publicShare, url: `${BASE_URL}/r/${test.id}` });
});

// ---------- AI-РАСШИФРОВКИ ТЕСТОВ (Claude, prompt caching) ----------
aiDecodeRoutes.register(app, {
  db, save, nowISO, requireAuth, integ, computeResult,
  resultHint: ai.resultHint, getBaseUrl: () => BASE_URL,
  // баланс тестов для платных AI-функций
  expireBalance, spendLots, logBalance, publicUser, testTitleOf,
});

// ---------- CANDIDATE (public, by code) ----------
function findByCode(code) { return db().tests.find(t => t.code === code); }
// Публичные ссылки заблокированного клиента (тесты/анкеты/отчёты) недоступны
function ownerBlocked(userId) { const u = db().users.find(x => x.id === userId); return !!(u && u.blocked === true); }

// Срок жизни ссылки на тест: из настроек процесса вакансии кандидата (дефолт 3 дня).
// Начатый или завершённый тест не истекает.
function testLinkExpired(test) {
  if (test.status !== 'sent' || !test.sentAt) return false;
  const data = db();
  const p = data.participants.find(x => x.id === test.participantId);
  const vac = p && data.vacancies.find(v => v.id === p.vacancyId && v.userId === test.userId);
  const days = vac ? processOf(vac).linkDays : 3;
  return (Date.now() - new Date(test.sentAt).getTime()) > days * 864e5;
}
app.get('/api/take/:code', (req, res) => {
  const test = findByCode(req.params.code);
  if (!test) return res.status(404).json({ error: 'Тест не найден' });
  if (ownerBlocked(test.userId)) return res.status(404).json({ error: 'Ссылка недоступна' });
  if (testLinkExpired(test)) return res.status(410).json({ error: 'Срок действия ссылки истёк. Попросите рекрутёра отправить тест повторно.' });
  const p = db().participants.find(x => x.id === test.participantId);
  const tlang = ['ru', 'pl', 'en'].includes(test.lang) ? test.lang : 'ru';
  // Брендинг компании-отправителя + блокировка канала отправки (email/телефон менять нельзя)
  const owner = db().users.find(u => u.id === test.userId);
  const extra = {
    brand: { company: (owner && owner.company) || '', logo: (owner && owner.settings && owner.settings.logo) || '' },
    lockEmail: !!(p && p.email), lockTel: !!(p && p.tel),
  };
  if (test.type === 'knowledge') {
    const kq = ((test.knowledge && test.knowledge.questions) || []).map(q => ({
      id: q.id, text: q.text, image: q.image || null, video: q.video || null, type: q.type,
      options: q.options.map(o => o.text) }));
    return res.json({ type: 'knowledge', lang: tlang, title: (test.knowledge && test.knowledge.name) || testTitleOf('knowledge'), intro: '',
      status: test.status, timeLimitSec: null, scaleOptions: null,
      needProfile: !(p && p.name), questions: kq, ...extra,
      participant: p ? { name: p.name, surname: p.surname, email: p.email, sex: p.sex, age: p.age, tel: p.tel, city: p.city } : null });
  }
  const content = testQuestionsFor(test.type, tlang);
  // не отдаём правильные ответы логического теста
  let questions = content.questions;
  if (test.type === 'logic') questions = questions.map(q => ({ id: q.id, text: q.text, options: q.options, image: q.image || null, optionImages: q.optionImages || null }));
  res.json({
    type: test.type, lang: tlang, title: candTestName(test, tlang) || content.title || TEST_TYPES[test.type].title, intro: content.intro || '',
    status: test.status, timeLimitSec: content.timeLimitSec || null,
    scaleOptions: content.options || null,
    needProfile: !(p && p.name), questions, ...extra,
    participant: p ? { name: p.name, surname: p.surname, email: p.email, sex: p.sex, age: p.age, tel: p.tel, city: p.city } : null,
  });
});

app.post('/api/take/:code/start', (req, res) => {
  const test = findByCode(req.params.code);
  if (!test) return res.status(404).json({ error: 'Тест не найден' });
  const p = db().participants.find(x => x.id === test.participantId);
  const b = req.body || {};
  if (p) {
    ['name', 'surname', 'sex', 'age', 'city'].forEach(f => { if (b[f] != null && b[f] !== '') p[f] = b[f]; });
    // Канал отправки фиксирован: email/телефон меняются только если раньше были пустыми
    if (b.tel && !p.tel) p.tel = String(b.tel).trim();
    if (b.email && !p.email && /.+@.+\..+/.test(String(b.email))) p.email = String(b.email).trim();
    // Резюме, загруженное в анкете перед тестом (Резалт — первый тест в цепочке)
    if (b.cvData) { const url = saveCv(b.cvData, b.cvName); if (url) p.cv = { name: String(b.cvName || 'resume').slice(0, 120), url }; }
  }
  if (!test.startedAt) { test.startedAt = nowISO(); test.status = 'in_progress'; }
  save();
  res.json({ ok: true });
});

// Санитайз сигналов честности прохождения (детектор читинга): границы + обрезка строк.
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
  // сохраняем только если реально есть сигналы
  if (!out.tabSwitches && !out.copyCount && !out.pasteCount && !out.copied.length) return null;
  return out;
}
app.post('/api/take/:code/submit', (req, res) => {
  const test = findByCode(req.params.code);
  if (!test) return res.status(404).json({ error: 'Тест не найден' });
  if (test.status === 'done') return res.json({ ok: true, already: true });
  const { answers, times, integrity } = req.body || {};
  test.answers = answers || {};
  test.times = times || {};
  test.integrity = sanitizeIntegrity(integrity);
  test.finishedAt = nowISO();
  if (test.startedAt) test.durationSec = Math.round((new Date(test.finishedAt) - new Date(test.startedAt)) / 1000);
  test.status = 'done';
  // перевести баланс из pending в списанный
  const u = db().users.find(x => x.id === test.userId);
  if (u && test.balancePending !== true) {
    _ensureLots(u); u.balancePending = Math.max(0, u.balancePending - 1); u.balanceTotal = Math.max(0, u.balanceTotal - 1); spendLots(u, 1); test.balancePending = true;
    logBalance(u.id, -1, 'test_spend', { testId: test.id, comment: `Пройден тест «${testTitleOf(test.type)}»` });
  }
  // автоворонка: звонки ИИ на настроенных шагах + отправка следующего теста процесса
  try {
    const p = db().participants.find(x => x.id === test.participantId);
    const vac = p && db().vacancies.find(v => v.id === p.vacancyId && v.userId === test.userId);
    if (p && u && vac) {
      if (test.type === 'result') aiCallFor(u, p, vac, 'afterResult');
      if (test.type === 'tools') { aiCallFor(u, p, vac, 'afterTools'); aiCallFor(u, p, vac, 'motivation'); }
      advanceFunnel(p);
      const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || p.tel || 'кандидат';
      let failed = false;
      try {
        const wf = buildWorkflow(p, vac.lang || 'ru');
        const st = ([...(wf.stages || []), ...(wf.optional || [])]).find(x => x.key === test.type);
        if (st && st.passed === false) failed = true;
      } catch (_) {}
      const contacts = (p.tel ? '📞 ' + p.tel + '\n' : '') + (p.email ? '✉️ ' + p.email + '\n' : '');
      if (failed) notif.pushNotif(u, 'test_failed', { title: 'Кандидат НЕ прошёл тест: ' + cand, body: contacts + 'Тест: ' + testTitleOf(test.type) + (vac.name ? '\nВакансия: ' + vac.name : ''), pid: p.id }, save);
      else notif.pushNotif(u, 'test_done', { title: 'Кандидат прошёл тест: ' + cand, body: contacts + 'Тест: ' + testTitleOf(test.type) + (vac.name ? '\nВакансия: ' + vac.name : ''), pid: p.id }, save);
    }
  } catch (e) { console.error('[funnel]', e.message); }
  save();
  res.json({ ok: true });
});

// ---------- ОТДЕЛ ПРОДАЖ: лиды («Перезвоним за 20 секунд») + вебхук Софии ----------
function leadByPhone(phone) {
  const key = salesAgent.phoneKey(phone);
  if (!key || key.length < 7) return null;
  return db().leads.find(l => salesAgent.phoneKey(l.phone) === key) || null;
}
function clientByPhone(phone) {
  const key = salesAgent.phoneKey(phone);
  if (!key || key.length < 7) return null;
  const l = leadByPhone(phone);
  if (l && l.userId) { const u = db().users.find(x => x.id === l.userId); if (u) return u; }
  return db().users.find(u => u.settings && u.settings.phone && salesAgent.phoneKey(u.settings.phone) === key) || null;
}
// Разместить исходящий звонок Софии лиду (перезвон/ретрай планировщика). Мутирует lead.
async function placeSalesLeadCall(lead, opts = {}) {
  const vcfg = integ.cfgOf(null, 'vapi');
  if (!vcfg.apiKey) return { ok: false, reason: 'no vapi key' };
  if (salesSched.isTerminal(lead)) return { ok: false, reason: 'terminal status' };
  const gs = portalSettings();
  const salesPhoneId = gs.vapiSalesPhoneId || vcfg.salesPhoneNumberId || '';
  if (!salesPhoneId) return { ok: false, reason: 'no sales phone' };
  const hourKey = Math.floor(Date.now() / 3600000);
  const guard = (gs.salesCallGuard && gs.salesCallGuard.hour === hourKey) ? gs.salesCallGuard : { hour: hourKey, count: 0 };
  const CALL_CAP = Number(process.env.SALES_CALL_HOURLY_CAP || gs.salesCallHourlyCap || 40);
  if (guard.count >= CALL_CAP) return { ok: false, reason: 'hourly cap' };
  const lg = lead.lang || 'ru';
  const secret = gs.vapiInboundSecret || '';
  let leadBlock = salesAgent.leadContext(lead);
  const hist = salesAgent.historyBlock(lead); if (hist) leadBlock += '\n\n' + hist;
  if (opts.resumePrompt) leadBlock += '\n\n' + opts.resumePrompt;
  const assistant = salesAgent.buildAssistant({ mode: 'lead', lang: lg, name: lead.name || '', leadBlock, plans: gs.plans, currency: gs.currency, inbound: false, elevenKey: integ.cfgOf(null, 'elevenlabs').apiKey,
    toolServerUrl: BASE_URL.replace(/\/+$/, '') + '/api/vapi/sales-inbound', toolSecret: secret });
  if (secret) assistant.server = { url: BASE_URL.replace(/\/+$/, '') + '/api/vapi/sales-inbound', secret };
  let callId = '';
  try {
    const r = await fetch('https://api.vapi.ai/call', { method: 'POST', headers: { Authorization: 'Bearer ' + vcfg.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumberId: salesPhoneId, customer: { number: salesAgent.toE164(lead.phone) }, assistant }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.id) { callId = d.id; guard.count += 1; gs.salesCallGuard = guard; }
    else { lead.lastCallError = (d && d.message ? String(Array.isArray(d.message) ? d.message.join('; ') : d.message) : 'HTTP ' + r.status).slice(0, 300); }
  } catch (e) { return { ok: false, reason: e.message }; }
  if (!callId) return { ok: false, reason: lead.lastCallError || 'vapi failed' };
  lead.aiCallLog = Array.isArray(lead.aiCallLog) ? lead.aiCallLog : [];
  lead.aiCallLog.push({ callId, kind: opts.kind || 'callback', dir: 'out', createdAt: nowISO(), status: 'calling', lang: lg });
  if (lead.aiCallLog.length > 50) lead.aiCallLog = lead.aiCallLog.slice(-50);
  const sch = lead.callSchedule = lead.callSchedule || { status: 'calling', attempts: 0, callbacks: 0 };
  sch.status = 'calling'; sch.callId = callId; sch.startedAt = nowISO(); sch.attempts = (sch.attempts || 0) + 1;
  lead.callActive = true;
  return { ok: true, callId };
}
// Разместить исходящий звонок Софии КЛИЕНТУ (перезвон/ретрай планировщика). Мутирует user.
async function placeSalesClientCall(user, opts = {}) {
  const vcfg = integ.cfgOf(null, 'vapi');
  if (!vcfg.apiKey) return { ok: false, reason: 'no vapi key' };
  if (user.blocked || user.salesDoNotCall) return { ok: false, reason: 'do not call' };
  const phone = (user.settings && user.settings.phone) || '';
  if (!phone) return { ok: false, reason: 'no phone' };
  const gs = portalSettings();
  const salesPhoneId = gs.vapiSalesPhoneId || vcfg.salesPhoneNumberId || '';
  if (!salesPhoneId) return { ok: false, reason: 'no sales phone' };
  const hourKey = Math.floor(Date.now() / 3600000);
  const guard = (gs.salesCallGuard && gs.salesCallGuard.hour === hourKey) ? gs.salesCallGuard : { hour: hourKey, count: 0 };
  const CALL_CAP = Number(process.env.SALES_CALL_HOURLY_CAP || gs.salesCallHourlyCap || 40);
  if (guard.count >= CALL_CAP) return { ok: false, reason: 'hourly cap' };
  // Продолжаем на языке прошлых разговоров (salesLang), фолбэк — язык интерфейса, затем русский.
  const lang = user.salesLang || (['ru', 'pl', 'en'].includes(user.settings && user.settings.uiLang) ? user.settings.uiLang : 'ru');
  const secret = gs.vapiInboundSecret || '';
  let block = [`Компания: ${user.company || '—'}.`, `Баланс тестов: ${Math.max(0, (user.balanceTotal || 0) - (user.balancePending || 0))} доступно.`, `Зарегистрирован: ${String(user.createdAt || '').slice(0, 10)}.`].join('\n');
  const hist = salesAgent.historyBlock({ aiCallLog: user.salesCalls || [] }); if (hist) block += '\n\n' + hist;
  if (opts.resumePrompt) block += '\n\n' + opts.resumePrompt;
  const assistant = salesAgent.buildAssistant({ mode: 'client', lang, name: user.name || '', company: user.company || '', leadBlock: block,
    plans: gs.plans, currency: gs.currency, inbound: false, elevenKey: integ.cfgOf(null, 'elevenlabs').apiKey, toolServerUrl: BASE_URL.replace(/\/+$/, '') + '/api/vapi/sales-inbound', toolSecret: secret });
  if (opts.firstMessage || ['ru', 'pl', 'en'].includes(lang)) {
    assistant.firstMessage = opts.firstMessage || (lang === 'pl' ? `Dzień dobry${user.name ? ', ' + user.name : ''}! Tu Zofia z HR-PRO.AI. Dzwonię w sprawie naszego portalu — ma Pan chwilę?`
      : lang === 'en' ? `Hello${user.name ? ', ' + user.name : ''}! This is Sofia from HR-PRO.AI. I'm calling about our portal — do you have a minute?`
      : `Здравствуйте${user.name ? ', ' + user.name : ''}! Это София из HR-PRO.AI. Звоню по поводу нашего портала — есть минутка?`);
  }
  if (secret) assistant.server = { url: BASE_URL.replace(/\/+$/, '') + '/api/vapi/sales-inbound', secret };
  let callId = '';
  try {
    const r = await fetch('https://api.vapi.ai/call', { method: 'POST', headers: { Authorization: 'Bearer ' + vcfg.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumberId: salesPhoneId, customer: { number: salesAgent.toE164(phone) }, assistant, metadata: { kind: 'client', userId: user.id } }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.id) { callId = d.id; guard.count += 1; gs.salesCallGuard = guard; }
  } catch (e) { return { ok: false, reason: e.message }; }
  if (!callId) return { ok: false, reason: 'vapi failed' };
  user.salesCalls = Array.isArray(user.salesCalls) ? user.salesCalls : [];
  user.salesCalls.push({ callId, kind: opts.kind || 'callback', dir: 'out', goal: opts.goal || 'upsell', createdAt: nowISO(), status: 'calling', lang });
  if (user.salesCalls.length > 50) user.salesCalls = user.salesCalls.slice(-50);
  const sch = user.callSchedule = user.callSchedule || { status: 'calling', attempts: 0, callbacks: 0 };
  sch.status = 'calling'; sch.callId = callId; sch.startedAt = nowISO(); sch.attempts = (sch.attempts || 0) + 1;
  user.callActive = true;
  return { ok: true, callId };
}
// Авто-конверсия лид → клиент (email из звонка Софии или телефон профиля).
function convertLeadsForUser(u) {
  const em = String(u.email || '').toLowerCase();
  const uph = (u.settings && u.settings.phone) ? salesAgent.phoneKey(u.settings.phone) : '';
  let changed = false;
  db().leads.forEach(l => {
    if (l.userId) return;
    if ((l.email && l.email.toLowerCase() === em) || (uph && salesAgent.phoneKey(l.phone) === uph)) {
      // переносим историю звонков лида в аккаунт клиента (дедуп по callId), чтобы вкладка «Звонки ИИ» показывала всё
      u.salesCalls = Array.isArray(u.salesCalls) ? u.salesCalls : [];
      const seen = new Set(u.salesCalls.map(e => e.callId).filter(Boolean));
      (l.aiCallLog || []).forEach(e => { if (!e.callId || !seen.has(e.callId)) u.salesCalls.push(e); });
      if (!u.settings) u.settings = {};
      if (!u.settings.phone && l.phone) u.settings.phone = l.phone; // подтянем телефон из лида
      if (!u.salesLang && l.lang) u.salesLang = l.lang; // продолжаем с клиентом на языке разговоров лида
      l.userId = u.id; l.status = 'converted'; l.convertedAt = nowISO(); changed = true;
    }
  });
  if (changed) save();
}
app.post('/api/leads/callback', async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot
  const name = String(b.name || '').trim().slice(0, 80);
  const phone = String(b.phone || '').trim().slice(0, 30);
  const lang = ['ru', 'pl', 'en'].includes(b.lang) ? b.lang : 'ru';
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) return res.status(400).json({ error: 'Укажите корректный номер телефона', code: 'bad_phone' });
  if (!ipAllow('leadcb:' + req.ip, 5, 3600000)) return res.status(429).json({ error: 'Слишком много заявок. Попробуйте позже.', code: 'rate_limit' });
  const gs = portalSettings();
  let lead = leadByPhone(phone);
  const now = nowISO();
  if (!lead) { lead = { id: uid(12), name, phone, lang, source: 'callback', status: 'new', createdAt: now, aiCallLog: [], requests: [] }; db().leads.push(lead); }
  else { if (name) lead.name = name; if (!lead.lang) lead.lang = lang; } // НЕ сбрасываем do_not_call автоматически
  // Существующий лид с историей разговоров → продолжаем на языке ПРОШЛЫХ разговоров; новый/без истории → язык лендинга.
  const hadTalk = Array.isArray(lead.aiCallLog) && lead.aiCallLog.some(e => e.summary || e.transcript);
  const callLang = hadTalk ? (lead.lang || lang) : lang;
  if (!hadTalk) lead.lang = lang;
  lead.requests = (lead.requests || []).filter(t => Date.now() - new Date(t).getTime() < 3600000);
  if (lead.requests.length >= 3) { save(); return res.status(429).json({ error: 'Слишком много заявок. Мы уже набираем ваш номер — подождите звонка.', code: 'rate_limit' }); }
  lead.requests.push(now);
  const vcfg = integ.cfgOf(null, 'vapi');
  const salesPhoneId = gs.vapiSalesPhoneId || vcfg.salesPhoneNumberId || '';
  const optedOut = lead.status === 'do_not_call';
  const hourKey = Math.floor(Date.now() / 3600000);
  const guard = (gs.salesCallGuard && gs.salesCallGuard.hour === hourKey) ? gs.salesCallGuard : { hour: hourKey, count: 0 };
  const CALL_CAP = Number(process.env.SALES_CALL_HOURLY_CAP || gs.salesCallHourlyCap || 40);
  let callId = '';
  if (vcfg.apiKey && salesPhoneId && !optedOut && guard.count < CALL_CAP) {
    try {
      const secret = gs.vapiInboundSecret || '';
      const assistant = salesAgent.buildAssistant({ mode: 'lead', lang: callLang, name: lead.name || '', leadBlock: salesAgent.leadContext(lead), plans: gs.plans, currency: gs.currency, inbound: false, elevenKey: integ.cfgOf(null, 'elevenlabs').apiKey,
        toolServerUrl: BASE_URL.replace(/\/+$/, '') + '/api/vapi/sales-inbound', toolSecret: secret });
      if (secret) assistant.server = { url: BASE_URL.replace(/\/+$/, '') + '/api/vapi/sales-inbound', secret };
      const r = await fetch('https://api.vapi.ai/call', { method: 'POST', headers: { Authorization: 'Bearer ' + vcfg.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumberId: salesPhoneId, customer: { number: salesAgent.toE164(phone) }, assistant }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.id) { callId = d.id; guard.count += 1; gs.salesCallGuard = guard; }
      else { lead.lastCallError = (d && d.message ? String(Array.isArray(d.message) ? d.message.join('; ') : d.message) : 'HTTP ' + r.status).slice(0, 300); console.error('[sales] call fail', r.status, JSON.stringify(d).slice(0, 200)); }
    } catch (e) { console.error('[sales] call err', e.message); }
  }
  lead.aiCallLog = Array.isArray(lead.aiCallLog) ? lead.aiCallLog : [];
  lead.aiCallLog.push({ callId, kind: 'callback', dir: 'out', createdAt: now, status: callId ? 'calling' : 'failed', lang: callLang });
  if (lead.aiCallLog.length > 50) lead.aiCallLog = lead.aiCallLog.slice(-50);
  if (callId) { lead.callSchedule = { status: 'calling', attempts: 1, callbacks: 0, callId, startedAt: now }; lead.callActive = true; }
  save();
  res.json({ ok: true, calling: !!callId });
});
app.post('/api/vapi/sales-inbound', async (req, res) => {
  const gs = portalSettings();
  const secret = gs.vapiInboundSecret || '';
  const provided = req.headers['x-vapi-secret'] || req.query.key || '';
  if (!secret || !timingSafeStrEq(provided, secret)) return res.status(403).json({ error: 'forbidden' });
  const msg = (req.body && req.body.message) || {};
  const call = msg.call || (req.body && req.body.call) || {};
  // Номер только из тела реального звонка Vapi (не из query — иначе поддельный вебхук слал бы SMS на любой номер).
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
        let sent = false;
        try {
          const lead0 = caller ? leadByPhone(caller) : null;
          const to = salesAgent.toE164(caller || (lead0 && lead0.phone) || '');
          const lg = ['ru', 'pl', 'en'].includes(lead0 && lead0.lang) ? lead0.lang : 'ru';
          if (to.replace(/\D/g, '').length >= 9) { await integ.sendSms(null, { to, message: salesAgent.REG_SMS[lg] }); sent = true; }
        } catch (e) { console.error('[sales] reg sms err', e.message); }
        results.push({ toolCallId: tcId, result: sent ? 'SMS со ссылкой на регистрацию отправлено на номер собеседника.' : 'ОШИБКА отправки SMS. Извинись и предложи отправить письмо на email.' });
        continue;
      }
      if (fn !== 'send_registration_email') { results.push({ toolCallId: tcId, result: 'Неизвестная функция' }); continue; }
      const em = String(args.email || '').trim().toLowerCase();
      if (!salesAgent.isValidEmail(em)) { results.push({ toolCallId: tcId, result: 'ОШИБКА: адрес «' + em + '» некорректен (нет @ или домена). Переспроси email по буквам и вызови функцию снова.' }); continue; }
      let sent = false;
      try {
        const lead = caller ? leadByPhone(caller) : null;
        const lg = ['ru', 'pl', 'en'].includes(lead && lead.lang) ? lead.lang : 'ru';
        const T = salesAgent.REG_EMAIL[lg];
        await integ.sendEmail(null, { to: em, lang: lg, baseUrl: BASE_URL, subject: T.subject, eyebrow: 'HR-PRO.AI', headline: T.headline, bodyHtml: T.body, ctaUrl: salesAgent.REG_URL, ctaLabel: T.cta });
        sent = true;
        if (lead) { lead.email = em; if (args.name && !lead.name) lead.name = String(args.name).slice(0, 80); save(); }
      } catch (e) { console.error('[sales] reg email err', e.message); }
      results.push({ toolCallId: tcId, result: sent ? ('Письмо со ссылкой на регистрацию отправлено на ' + em + '. Скажи собеседнику проверить почту (возможно, папку Спам).') : 'ОШИБКА отправки письма. Извинись и скажи, что вышлем ссылку чуть позже вручную.' });
    }
    return res.json({ results });
  }
  if (msg.type === 'end-of-call-report' || (msg.type === 'status-update' && msg.status === 'ended')) {
    try {
      const callMeta = (call && call.metadata) || {};
      // Клиент: ручной звонок (metadata.userId) ИЛИ входящий с номера зарегистрированного клиента
      const cu = callMeta.userId ? db().users.find(x => x.id === callMeta.userId) : (caller ? clientByPhone(caller) : null);
      if (cu) {
        {
          const art = msg.artifact || {}; const rec = art.recording || {}; const a = msg.analysis || {};
          const callId = call.id || msg.callId || '';
          cu.salesCalls = Array.isArray(cu.salesCalls) ? cu.salesCalls : [];
          let entry = callId ? cu.salesCalls.find(e => e.callId === callId) : null;
          if (!entry) { entry = { callId, kind: callMeta.kind || (callMeta.userId ? 'manual' : 'inbound'), dir: callMeta.userId ? 'out' : 'in', createdAt: nowISO() }; cu.salesCalls.push(entry); }
          entry.status = 'done'; entry.endedAt = nowISO();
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
          if (entry.answers && entry.answers.do_not_call === true) cu.salesDoNotCall = true;
          // Фактический язык разговора → запоминаем, чтобы следующий звонок продолжить на нём же.
          { const sl = salesAgent.normSpokenLang(entry.answers && entry.answers.spoken_language); if (sl) cu.salesLang = sl; }
          // Технический обрыв → немедленный перезвон (1 раз на звонок).
          if (!entry._redialed && !cu.salesDoNotCall && !cu.blocked
            && salesAgent.wasInterrupted({ endedReason, transcript: entry.transcript, durationSec: entry.durationSec, sd: entry.answers })) {
            entry._redialed = true;
            try {
              const lgc = cu.salesLang || (['ru', 'pl', 'en'].includes(cu.settings && cu.settings.uiLang) ? cu.settings.uiLang : 'ru');
              const apology = lgc === 'pl' ? 'WAŻNE: poprzednia rozmowa właśnie się urwała technicznie. Dzwonisz ponownie — przeproś za zerwane połączenie i kontynuuj od miejsca, gdzie skończyliście.'
                : lgc === 'en' ? 'IMPORTANT: the previous call just dropped technically. You are calling back — apologize for the drop and continue from where you left off.'
                : 'ВАЖНО: предыдущий разговор ТОЛЬКО ЧТО прервался по технической причине. Ты перезваниваешь: извинись за обрыв связи и продолжи с того места, где остановились.';
              const fm = lgc === 'pl' ? `Dzień dobry${cu.name ? ', ' + cu.name : ''}! Przepraszam, połączenie się urwało. Możemy kontynuować?`
                : lgc === 'en' ? `Hello${cu.name ? ', ' + cu.name : ''}! Sorry, the call dropped. May we continue?`
                : `Здравствуйте${cu.name ? ', ' + cu.name : ''}! Извините, связь оборвалась. Можем продолжить?`;
              await placeSalesClientCall(cu, { kind: 'redial', resumePrompt: apology, firstMessage: fm });
            } catch (e) { console.error('[sales] client redial err', e.message); }
          }
          // Планировщик перезвонов/недозвонов (как у Евы).
          try {
            const lastCall = cu.salesCalls[cu.salesCalls.length - 1] || {};
            const redialed = !!(lastCall.kind === 'redial' && lastCall.status === 'calling');
            await salesSched.scheduleAfterReport(cu, {
              now: new Date(), cfg: salesSched.salesCfg(gs),
              transcript: entry.transcript, endedReason, lang: cu.salesLang || (cu.settings && cu.settings.uiLang) || 'ru', redialed,
              terminal: !!cu.salesDoNotCall || !!cu.blocked,
            });
          } catch (_) {}
          save();
        }
      } else if (caller) {
        let lead = leadByPhone(caller);
        if (!lead) { lead = { id: uid(12), name: '', phone: caller, lang: 'ru', source: 'inbound', status: 'new', createdAt: nowISO(), aiCallLog: [] }; db().leads.push(lead); }
        const art = msg.artifact || {}; const rec = art.recording || {}; const a = msg.analysis || {};
        const callId = call.id || msg.callId || '';
        lead.aiCallLog = Array.isArray(lead.aiCallLog) ? lead.aiCallLog : [];
        let entry = callId ? lead.aiCallLog.find(e => e.callId === callId) : null;
        if (!entry) { entry = { callId, kind: 'inbound', dir: 'in', createdAt: nowISO() }; lead.aiCallLog.push(entry); }
        entry.status = 'done'; entry.endedAt = nowISO();
        entry.transcript = msg.transcript || art.transcript || entry.transcript || '';
        entry.recordingUrl = art.presignedStereoUrl || art.presignedMonoUrl || msg.recordingUrl || art.recordingUrl || (rec.mono && rec.mono.combinedUrl) || rec.stereoUrl || art.stereoRecordingUrl || entry.recordingUrl || null;
        entry.durationSec = (call.startedAt && (msg.endedAt || call.endedAt)) ? Math.max(0, Math.round((new Date(msg.endedAt || call.endedAt) - new Date(call.startedAt)) / 1000)) : (entry.durationSec || null);
        // Гард от галлюцинаций Vapi: при пустом/мгновенном звонке анализатор выдумывает сводку — не сохраняем её и не применяем данные.
        const realTalk = salesAgent.hadRealConversation({ transcript: entry.transcript, durationSec: entry.durationSec });
        entry.summary = realTalk ? (a.summary || msg.summary || entry.summary || '') : 'Разговор не состоялся: звонок слишком короткий (собеседник сразу завершил или автоответчик).';
        entry.answers = realTalk ? (a.structuredData || entry.answers || null) : null;
        salesAgent.applyCallResult(lead, { summary: entry.summary, sd: entry.answers, transcript: entry.transcript });
        if (lead.email && !lead.userId) {
          const u = db().users.find(x => x.email.toLowerCase() === lead.email.toLowerCase());
          if (u) { lead.userId = u.id; lead.status = 'converted'; lead.convertedAt = nowISO(); }
        }
        const endedReason = msg.endedReason || (msg.call && msg.call.endedReason) || call.endedReason || '';
        entry.endedReason = endedReason;
        // Просил живого менеджера → письмо админам портала
        if (salesAgent.wantsManager(entry.answers, entry.transcript) && !entry._mgrNotified) {
          entry._mgrNotified = true;
          const reason = (entry.answers && entry.answers.manager_reason) || '';
          const bodyHtml = `<b>Лид:</b> ${(lead.name || '—')}<br><b>Телефон:</b> ${lead.phone}<br>${reason ? '<b>Вопрос:</b> ' + String(reason).replace(/</g, '&lt;') + '<br>' : ''}${entry.summary ? '<br><b>Итог разговора:</b><br>' + String(entry.summary).slice(0, 800).replace(/</g, '&lt;').replace(/\n/g, '<br>') : ''}`;
          db().users.filter(x => x.role === 'admin' && !x.blocked && x.email).forEach(adm => {
            integ.sendEmail(null, { to: adm.email, lang: 'ru', baseUrl: BASE_URL, subject: 'Лид просит менеджера: ' + (lead.name || lead.phone), eyebrow: 'Отдел продаж', headline: 'Лид просит живого менеджера', bodyHtml }).catch(() => {});
          });
        }
        // Технический обрыв → авто-перезвон (1 раз на звонок)
        if (!entry._redialed && !['refused', 'do_not_call', 'registered', 'converted'].includes(lead.status)
          && salesAgent.wasInterrupted({ endedReason, transcript: entry.transcript, durationSec: entry.durationSec, sd: entry.answers })) {
          entry._redialed = true;
          try {
            const vcfg2 = integ.cfgOf(null, 'vapi');
            const salesPhoneId2 = gs.vapiSalesPhoneId || vcfg2.salesPhoneNumberId || '';
            if (vcfg2.apiKey && salesPhoneId2) {
              const lg = lead.lang || 'ru';
              const secret2 = gs.vapiInboundSecret || '';
              const assistant2 = salesAgent.buildAssistant({ mode: 'lead', lang: lg, name: lead.name || '', plans: gs.plans, currency: gs.currency, inbound: false, elevenKey: integ.cfgOf(null, 'elevenlabs').apiKey,
                toolServerUrl: BASE_URL.replace(/\/+$/, '') + '/api/vapi/sales-inbound', toolSecret: secret2,
                leadBlock: salesAgent.leadContext(lead) + '\n\nВАЖНО: ваш предыдущий разговор ТОЛЬКО ЧТО ПРЕРВАЛСЯ по технической причине. Ты перезваниваешь: извинись за обрыв связи и продолжи с того места, где остановились.' });
              if (secret2) assistant2.server = { url: BASE_URL.replace(/\/+$/, '') + '/api/vapi/sales-inbound', secret: secret2 };
              const rr = await fetch('https://api.vapi.ai/call', { method: 'POST', headers: { Authorization: 'Bearer ' + vcfg2.apiKey, 'Content-Type': 'application/json' },
                body: JSON.stringify({ phoneNumberId: salesPhoneId2, customer: { number: salesAgent.toE164(lead.phone) }, assistant: assistant2 }) });
              const rd = await rr.json().catch(() => ({}));
              if (rr.ok && rd.id) lead.aiCallLog.push({ callId: rd.id, kind: 'redial', dir: 'out', createdAt: nowISO(), status: 'calling', lang: lg });
            }
          } catch (e) { console.error('[sales] redial err', e.message); }
        }
        // Планировщик перезвонов/недозвонов (как у Евы): перезвон по просьбе или ретрай при недозвоне.
        try {
          const lastLog = lead.aiCallLog[lead.aiCallLog.length - 1] || {};
          const redialed = !!(lastLog.kind === 'redial' && lastLog.status === 'calling');
          await salesSched.scheduleAfterReport(lead, {
            now: new Date(), cfg: salesSched.salesCfg(gs),
            transcript: entry.transcript, endedReason, lang: lead.lang, redialed,
            terminal: ['do_not_call', 'refused', 'registered', 'converted'].includes(lead.status),
          });
        } catch (_) {}
        save();
      }
    } catch (e) { console.error('[sales] report err', e.message); }
    return res.json({ ok: true });
  }
  if (!caller) return res.status(400).json({ error: 'no caller number' });
  try {
    const u = clientByPhone(caller);
    const elevenKey = integ.cfgOf(null, 'elevenlabs').apiKey;
    if (u) {
      const lang = u.salesLang || (['ru', 'pl', 'en'].includes(u.settings && u.settings.uiLang) ? u.settings.uiLang : 'ru');
      const bits = [];
      if (u.company) bits.push(`Компания: ${u.company}.`);
      bits.push(`Баланс тестов: ${Math.max(0, (u.balanceTotal || 0) - (u.balancePending || 0))} доступно.`);
      bits.push(`Зарегистрирован: ${String(u.createdAt || '').slice(0, 10)}.`);
      return res.json({ assistant: salesAgent.buildAssistant({ mode: 'client', lang, name: u.name || '', company: u.company || '', leadBlock: bits.join('\n'), plans: gs.plans, currency: gs.currency, inbound: true, elevenKey }) });
    }
    let lead = leadByPhone(caller);
    const unknown = !lead;
    if (!lead) { lead = { id: uid(12), name: '', phone: caller, lang: salesAgent.langByPhone(caller), source: 'inbound', status: 'new', createdAt: nowISO(), aiCallLog: [] }; db().leads.push(lead); save(); }
    const askLanguage = unknown && !lead.name;
    res.json({ assistant: salesAgent.buildAssistant({ mode: 'lead', lang: lead.lang || 'ru', baseLang: salesAgent.langByPhone(caller), askLanguage, name: lead.name || '', leadBlock: salesAgent.leadContext(lead), plans: gs.plans, currency: gs.currency, inbound: true, elevenKey }) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- PUBLIC REPORT (share) ----------
app.get('/api/r/:id', (req, res) => {
  const test = db().tests.find(t => t.id === req.params.id);
  if (!test || !test.publicShare) return res.status(404).json({ error: 'Недоступно' });
  if (ownerBlocked(test.userId)) return res.status(404).json({ error: 'Ссылка недоступна' });
  const p = db().participants.find(x => x.id === test.participantId);
  const lang = pickLang(req);
  const result = localizeResult(computeResult(test), test.type, lang);
  let hint = null;
  if (test.type === 'result') hint = ai.resultHint(test, lang);
  if (test.type === 'tools') hint = ai.toolsHint(result, lang);
  if (test.type === 'sales') hint = ai.salesHint(result, lang);
  if (test.type === 'logic') hint = ai.logicHint(result, lang);
  const vac = p && p.vacancyId ? db().vacancies.find(v => v.id === p.vacancyId) : null;
  res.json({ lang, test: { type: test.type, title: testTitleOf(test.type), durationSec: test.durationSec, integrity: test.integrity || null },
    participant: p ? { name: p.name, surname: p.surname, age: p.age, vacancy: vac ? vac.name : '' } : null, result, hint });
});

// ---------- EDUCATION ----------
const EDU_DIR = path.join(__dirname, 'data', 'education');
const EDU_TOPICS = [
  { slug: 'rules', title: 'Правила работы с системой', title_pl: 'Zasady pracy z systemem', title_en: 'System rules' },
  { slug: 'instruct', title: 'Инструкция по работе с системой', title_pl: 'Instrukcja obsługi systemu', title_en: 'System user guide' },
  { slug: 'productivity', title: 'Тест на продуктивность (Резалт)', title_pl: 'Test produktywności (Result)', title_en: 'Productivity test (Result)' },
  { slug: 'personality', title: 'Тест на личностные качества (Тулс)', title_pl: 'Test osobowości (Tools)', title_en: 'Personality test (Tools)' },
  { slug: 'logic', title: 'Тест на логику (Логис)', title_pl: 'Test logiki (Logic)', title_en: 'Logic test (Logic)' },
  { slug: 'sales', title: 'Тест на продажи (Sales)', title_pl: 'Test sprzedaży (Sales)', title_en: 'Sales test (Sales)' },
];
function eduTopicView(t, lang) { return { slug: t.slug, title: (lang === 'pl' && t.title_pl) || (lang === 'en' && t.title_en) || t.title }; }
// файл статьи по языку: <slug>.<lang>.md с фолбэком на <slug>.md
function eduFile(slug, lang) {
  if (lang === 'pl' || lang === 'en') { const f = path.join(EDU_DIR, slug + '.' + lang + '.md'); if (fs.existsSync(f)) return f; }
  return path.join(EDU_DIR, slug + '.md');
}
app.get('/api/education', requireAuth, (req, res) => {
  const lang = pickLang(req);
  const topics = EDU_TOPICS.filter(t => fs.existsSync(path.join(EDU_DIR, t.slug + '.md'))).map(t => eduTopicView(t, lang));
  res.json({ topics });
});
app.get('/api/education/:slug', requireAuth, (req, res) => {
  const lang = pickLang(req);
  const t = EDU_TOPICS.find(x => x.slug === req.params.slug);
  const file = t && eduFile(t.slug, lang);
  if (!t || !fs.existsSync(file)) return res.status(404).json({ error: 'Материал не найден' });
  res.json({ topic: eduTopicView(t, lang), markdown: fs.readFileSync(file, 'utf8') });
});

// ---------- Платные программы обучения ----------
function userBalanceAvail(u) { return (u.balanceTotal || 0) - (u.balancePending || 0); }
app.get('/api/learning', requireAuth, (req, res) => {
  const lang = pickLang(req);
  res.json({ programs: learn.listView(req.user, lang), balance: userBalanceAvail(req.user) });
});
app.get('/api/learning/:id', requireAuth, (req, res) => {
  const lang = pickLang(req);
  const d = learn.detailView(req.user, req.params.id, lang);
  if (!d) return res.status(404).json({ error: 'Программа не найдена' });
  res.json({ program: d, balance: userBalanceAvail(req.user) });
});
app.post('/api/learning/:id/buy', requireAuth, (req, res) => {
  const lang = pickLang(req);
  const p = learn.progOf(req.params.id);
  if (!p) return res.status(404).json({ error: 'Программа не найдена' });
  if (!learn.unlocked(req.user, p)) return res.status(403).json({ error: 'Сначала завершите предыдущую программу' });
  if (learn.progressFor(req.user, p).purchased) return res.status(400).json({ error: 'Программа уже куплена' });
  if (userBalanceAvail(req.user) < p.price) return res.status(402).json({ error: 'Недостаточно баланса', need: p.price });
  req.user.balanceTotal = Math.max(0, (req.user.balanceTotal || 0) - p.price);
  spendLots(req.user, p.price);
  logBalance(req.user.id, -p.price, 'learning', { comment: 'Программа обучения: ' + learn.L(p.title, 'ru') });
  req.user.learning = req.user.learning || {};
  req.user.learning[p.id] = { boughtAt: nowISO(), sectionsDone: [], quizPassed: false, quizBest: 0, completedAt: null };
  db().purchases.push({ id: uid(12), userId: req.user.id, kind: 'learning', programId: p.id, qty: 0, amount: p.price, method: 'balance', status: 'paid', createdAt: nowISO() });
  save();
  res.json({ ok: true, balance: userBalanceAvail(req.user), program: learn.detailView(req.user, p.id, lang) });
});
app.post('/api/learning/:id/section/:sid', requireAuth, (req, res) => {
  const lang = pickLang(req);
  const p = learn.progOf(req.params.id);
  if (!p) return res.status(404).json({ error: 'Программа не найдена' });
  const st = req.user.learning && req.user.learning[p.id];
  if (!st || !st.boughtAt) return res.status(403).json({ error: 'Программа не куплена' });
  if (!p.sections.find(s => s.id === req.params.sid)) return res.status(404).json({ error: 'Раздел не найден' });
  st.sectionsDone = st.sectionsDone || [];
  if (!st.sectionsDone.includes(req.params.sid)) st.sectionsDone.push(req.params.sid);
  save();
  res.json({ ok: true, program: learn.detailView(req.user, p.id, lang) });
});
app.post('/api/learning/:id/bookmark', requireAuth, (req, res) => {
  const p = learn.progOf(req.params.id);
  if (!p) return res.status(404).json({ error: 'Программа не найдена' });
  const st = req.user.learning && req.user.learning[p.id];
  if (!st || !st.boughtAt) return res.status(403).json({ error: 'Программа не куплена' });
  const sectionId = req.body && req.body.sectionId;
  if (!p.sections.find(s => s.id === sectionId)) return res.status(404).json({ error: 'Раздел не найден' });
  st.bookmarks = st.bookmarks || {};
  const pct = req.body && req.body.pct;
  if (pct == null) delete st.bookmarks[sectionId];
  else st.bookmarks[sectionId] = Math.max(0, Math.min(100, +pct || 0));
  save();
  res.json({ ok: true });
});
app.post('/api/learning/:id/quiz', requireAuth, (req, res) => {
  const lang = pickLang(req);
  const p = learn.progOf(req.params.id);
  if (!p) return res.status(404).json({ error: 'Программа не найдена' });
  const st = req.user.learning && req.user.learning[p.id];
  if (!st || !st.boughtAt) return res.status(403).json({ error: 'Программа не куплена' });
  if (!learn.progressFor(req.user, p).allSectionsDone) return res.status(400).json({ error: 'Сначала пройдите все разделы' });
  const r = learn.checkQuiz(p, (req.body && req.body.answers) || {});
  st.quizBest = Math.max(st.quizBest || 0, r.pct);
  if (r.passed) { st.quizPassed = true; if (!st.completedAt) st.completedAt = nowISO(); }
  save();
  res.json({ correct: r.correct, total: r.total, pct: r.pct, passed: r.passed, program: learn.detailView(req.user, p.id, lang) });
});

// ========== RECRUITMENT WORKFLOW ==========
// Справочники для клиента (качества, уровни мотивации, вопросы мотивации/референсов, этапы, поля заявки)
app.get('/api/recruit/meta', (req, res) => {
  const lang = pickLang(req);
  res.json({
    stages: recruit.WORKFLOW_STAGES.map(s => ({ key: s.key, kind: s.kind, title: recruit.stageTitle(s.key, lang) })),
    traits: recruit.traitsFor(lang),
    motivationLevels: recruit.motivationLevelsFor(lang),
    motivationQuestions: recruit.motivationQuestionsFor(lang),
    referenceQuestions: recruit.referenceQuestionsFor(lang),
    fields: recruit.REQUISITION_FIELDS,
  });
});

// Загрузка медиа (картинка/видео) для вопросов проверки знаний
app.post('/api/upload', requireAuth, (req, res) => {
  const url = saveMedia(req.body && req.body.dataUrl, req.body && req.body.name);
  if (!url) return res.status(400).json({ error: 'Не удалось сохранить файл (проверьте формат/размер ≤ 40 МБ)' });
  res.json({ url });
});

// ---------- Универсальная ссылка компании (любой руководитель создаёт заявку) ----------
app.get('/api/company/req-link', requireAuth, (req, res) => {
  const s = ensureSettings(req.user); save();
  res.json({ code: s.reqShareCode, link: `${BASE_URL}/new-req/${s.reqShareCode}` });
});
app.get('/api/company/:code/meta', (req, res) => {
  const u = db().users.find(x => x.settings && x.settings.reqShareCode === req.params.code);
  if (!u) return res.status(404).json({ error: 'Ссылка недействительна' });
  res.json({ company: u.company || '', logo: (u.settings && u.settings.logo) || '' });
});
app.post('/api/company/:code/requisition', (req, res) => {
  const data = db();
  const u = data.users.find(x => x.settings && x.settings.reqShareCode === req.params.code);
  if (!u) return res.status(404).json({ error: 'Ссылка недействительна' });
  const lang = ['ru', 'pl', 'en'].includes(req.body && req.body.lang) ? req.body.lang : 'ru';
  const r = { id: uid(10), userId: u.id, code: shortCode(10), status: 'submitted', lang,
    form: (req.body && typeof req.body.form === 'object') ? req.body.form : {}, vacancyId: null,
    createdBy: 'manager', createdAt: nowISO(), submittedAt: nowISO(), approvedAt: null };
  data.requisitions.push(r); save();
  res.json({ ok: true });
});

// ---------- Заявки на подбор ----------
function reqView(r) {
  const vac = db().vacancies.find(v => v.id === r.vacancyId);
  return { id: r.id, code: r.code, status: r.status, lang: r.lang, form: r.form || {},
    createdBy: r.createdBy, vacancyId: r.vacancyId || null, vacancyName: vac ? vac.name : null,
    position: (r.form && r.form.position) || '', createdAt: r.createdAt, submittedAt: r.submittedAt, approvedAt: r.approvedAt };
}
app.get('/api/requisitions', requireAuth, (req, res) => {
  const list = db().requisitions.filter(r => r.userId === req.user.id)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ requisitions: list.map(reqView) });
});
app.post('/api/requisitions', requireAuth, (req, res) => {
  const data = db();
  const lang = ['ru', 'pl', 'en'].includes(req.body && req.body.lang) ? req.body.lang : 'ru';
  const r = { id: uid(10), userId: req.user.id, code: shortCode(10), status: 'draft', lang,
    form: (req.body && typeof req.body.form === 'object') ? req.body.form : {}, vacancyId: null,
    createdBy: 'hr', createdAt: nowISO(), submittedAt: null, approvedAt: null };
  data.requisitions.push(r); save();
  res.json({ requisition: reqView(r), link: `${BASE_URL}/req/${r.code}` });
});
app.get('/api/requisitions/:id', requireAuth, (req, res) => {
  const r = db().requisitions.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Не найдено' });
  res.json({ requisition: reqView(r), link: `${BASE_URL}/req/${r.code}`,
    analysis: air.requisitionAnalysis(r.form, pickLang(req)) });
});
app.put('/api/requisitions/:id', requireAuth, (req, res) => {
  const r = db().requisitions.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Не найдено' });
  if (req.body.form && typeof req.body.form === 'object') r.form = req.body.form;
  if (req.body.lang && ['ru', 'pl', 'en'].includes(req.body.lang)) r.lang = req.body.lang;
  if (req.body.status && ['draft', 'submitted', 'approved', 'rejected'].includes(req.body.status)) {
    r.status = req.body.status;
    if (r.status === 'approved') r.approvedAt = nowISO();
  }
  save(); res.json({ requisition: reqView(r) });
});
app.delete('/api/requisitions/:id', requireAuth, (req, res) => {
  const data = db();
  data.requisitions = data.requisitions.filter(x => !(x.id === req.params.id && x.userId === req.user.id));
  save(); res.json({ ok: true });
});
// Утвердить заявку → создать вакансию (если ещё нет) с настроенным workflow
app.post('/api/requisitions/:id/approve', requireAuth, (req, res) => {
  const data = db();
  const r = data.requisitions.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Не найдено' });
  r.status = 'approved'; r.approvedAt = nowISO();
  // Раздел (направление) из заявки: найти существующий по имени или создать новый
  let sectionId = null;
  const secName = String((r.form && r.form.section) || '').trim();
  if (secName) {
    let sec = data.sections.find(s => s.userId === req.user.id && s.name.toLowerCase() === secName.toLowerCase());
    if (!sec) {
      sec = { id: uid(10), userId: req.user.id, name: secName, order: data.sections.filter(s => s.userId === req.user.id).length, createdAt: nowISO() };
      data.sections.push(sec);
    }
    sectionId = sec.id;
  }
  let vac = data.vacancies.find(v => v.id === r.vacancyId && v.userId === req.user.id);
  if (!vac) {
    const order = data.vacancies.filter(v => v.userId === req.user.id).length;
    vac = { id: uid(10), userId: req.user.id, sectionId,
      name: (r.form && r.form.position) || 'Вакансия', lang: r.lang, order, createdAt: nowISO(),
      requisitionId: r.id, adText: '', adMode: 'manual', published: false,
      workflow: recruit.STAGE_KEYS.slice(), knowledge: { questions: [], passScore: 60 }, motivationQuestions: [] };
    data.vacancies.push(vac); r.vacancyId = vac.id;
  } else if (sectionId) vac.sectionId = sectionId;
  save(); res.json({ requisition: reqView(r), vacancyId: vac.id });
});
// Публичная заявка (заполняет руководитель по ссылке)
app.get('/api/req/:code', (req, res) => {
  const r = db().requisitions.find(x => x.code === req.params.code);
  if (!r) return res.status(404).json({ error: 'Заявка не найдена' });
  const u = db().users.find(x => x.id === r.userId);
  res.json({ requisition: { code: r.code, status: r.status, lang: r.lang, form: r.form || {},
    company: u ? u.company : '', logo: u && u.settings ? u.settings.logo : '' } });
});
app.post('/api/req/:code', (req, res) => {
  const data = db();
  const r = data.requisitions.find(x => x.code === req.params.code);
  if (!r) return res.status(404).json({ error: 'Заявка не найдена' });
  // Утверждённую заявку руководитель по публичной ссылке менять не может — только эйчар в портале
  if (r.status === 'approved') return res.status(403).json({ error: 'Заявка утверждена — изменения вносит HR' });
  if (req.body && typeof req.body.form === 'object') r.form = req.body.form;
  r.status = 'submitted'; r.submittedAt = nowISO(); r.createdBy = 'manager';
  save(); res.json({ ok: true });
});
// Генерация объявления по заявке
// Собрать объявление: ИИ по методологии (промт+база знаний+заявка), фолбэк — шаблон.
async function buildAd({ form, lang, company, target, vacancyName }) {
  try {
    const gen = await aiAd.generateAd({ form, lang, company, target, vacancyName });
    if (gen && gen.variants && gen.variants.length) {
      return { ai: true, comment: gen.comment || '', variants: gen.variants, adText: gen.variants[0].html };
    }
  } catch (e) { console.error('[ai-ad]', e.message); }
  const fb = aiAd.sanitizeAdHtml(air.generateAd(form || { position: vacancyName }, lang, { company, target }));
  return { ai: false, comment: '', variants: [{ title: '', html: fb }], adText: fb };
}
app.post('/api/requisitions/:id/generate-ad', requireAuth, async (req, res) => {
  const r = db().requisitions.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Не найдено' });
  const lang = (req.body && ['ru', 'pl', 'en'].includes(req.body.lang)) ? req.body.lang : r.lang;
  const out = await buildAd({ form: r.form, lang, company: req.user.company, target: req.body && req.body.target, vacancyName: (r.form && r.form.position) || '' });
  res.json(out);
});
// Генерация объявления на уровне вакансии — работает и без связанной заявки (берёт данные вакансии).
app.post('/api/vacancies/:id/generate-ad', requireAuth, async (req, res) => {
  const data = db();
  const v = data.vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  const r = v.requisitionId ? data.requisitions.find(x => x.id === v.requisitionId) : null;
  const form = (r && r.form) || { position: v.name };
  const lang = (req.body && ['ru', 'pl', 'en'].includes(req.body.lang)) ? req.body.lang : (v.lang || 'ru');
  const out = await buildAd({ form, lang, company: req.user.company, target: req.body && req.body.target, vacancyName: v.name });
  // Сохраняем варианты и комментарий на вакансии, чтобы редактор восстанавливал их при повторном открытии.
  v.adVariants = out.variants; v.adComment = out.comment; v.adText = out.adText; v.adMode = 'ai'; save();
  res.json(out);
});

// ---------- Расширения вакансии (объявление + конфигурация workflow) ----------
// Несколько тестов проверки знаний на вакансию (+ миграция старого одиночного v.knowledge)
function knowledgeTestsOf(v) {
  if (!Array.isArray(v.knowledgeTests)) v.knowledgeTests = [];
  if (!v.knowledgeTests.length && v.knowledge && Array.isArray(v.knowledge.questions) && v.knowledge.questions.length) {
    v.knowledgeTests.push({ id: uid(8), name: 'Тест 1', questions: v.knowledge.questions, passScore: v.knowledge.passScore || 60 });
  }
  return v.knowledgeTests;
}
// Настройки процесса найма вакансии (вкладка «Процесс найма»):
// вкл/выкл обязательных этапов, доп. тесты, автоворонка и звонки ИИ на шагах
function processOf(v) {
  const def = { auto: false,
    linkDays: 3, // срок жизни ссылки на тест — настраивается на каждую вакансию
    order: ['result', 'motivation', 'tools', 'logic', 'sales', 'knowledge'], // очерёдность шагов процесса (мотивация — под продуктивностью)
    stages: { result: true, references: true, tools: true, motivation: true, knowledge: true },
    optional: { logic: false, sales: false },
    aiCalls: { first: false, afterResult: false, afterTools: false, motivation: false, references: false },
    // Критерии отбора: критичный этап не пройден → кандидат дальше не идёт.
    // Продуктивность, качества и референсы не изменить; мотивацию можно поднять, знаниям — обучить
    critical: { result: true, references: true, tools: true, motivation: false, knowledge: false } };
  if (!v.process || typeof v.process !== 'object') v.process = {};
  v.process.stages = Object.assign({}, def.stages, v.process.stages || {});
  v.process.optional = Object.assign({}, def.optional, v.process.optional || {});
  v.process.aiCalls = Object.assign({}, def.aiCalls, v.process.aiCalls || {});
  v.process.critical = Object.assign({}, def.critical, v.process.critical || {});
  if (typeof v.process.auto !== 'boolean') v.process.auto = false;
  if (!Number.isFinite(v.process.linkDays)) v.process.linkDays = def.linkDays;
  // порядок — валидная перестановка всех тестовых шагов
  if (!Array.isArray(v.process.order) || v.process.order.slice().sort().join() !== def.order.slice().sort().join())
    v.process.order = def.order.slice();
  return v.process;
}
function vacFull(v) {
  return { id: v.id, name: v.name, lang: v.lang, sectionId: v.sectionId || null,
    requisitionId: v.requisitionId || null, adText: v.adText || '', adMode: v.adMode || 'manual',
    adComment: v.adComment || '', adVariants: Array.isArray(v.adVariants) ? v.adVariants : [],
    published: !!v.published, workflow: Array.isArray(v.workflow) ? v.workflow : recruit.STAGE_KEYS.slice(),
    knowledge: v.knowledge || { questions: [], passScore: 60 },
    knowledgeTests: knowledgeTestsOf(v),
    process: processOf(v),
    motivationQuestions: Array.isArray(v.motivationQuestions) ? v.motivationQuestions : [] };
}
// Сохранить настройки процесса найма (частичное обновление групп тумблеров)
app.put('/api/vacancies/:id/process', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  const proc = processOf(v);
  const b = req.body || {};
  if (typeof b.auto === 'boolean') proc.auto = b.auto;
  if (b.target === 'performer' || b.target === 'executor') proc.target = b.target;
  if (b.linkDays !== undefined) proc.linkDays = Math.max(1, Math.min(365, parseInt(b.linkDays, 10) || 3));
  if (Array.isArray(b.order)) {
    const def = ['result', 'motivation', 'tools', 'logic', 'sales', 'knowledge'];
    const clean = b.order.filter(k => def.includes(k));
    if (clean.length === def.length && new Set(clean).size === def.length) proc.order = clean;
  }
  ['stages', 'optional', 'aiCalls', 'critical'].forEach(g => {
    if (b[g] && typeof b[g] === 'object')
      Object.keys(proc[g]).forEach(k => { if (typeof b[g][k] === 'boolean') proc[g][k] = b[g][k]; });
  });
  // подчинённые звонки ИИ гаснут вместе с родительским этапом
  if (proc.stages.result === false) proc.aiCalls.afterResult = false;
  if (proc.stages.tools === false) proc.aiCalls.afterTools = false;
  if (proc.stages.motivation === false) proc.aiCalls.motivation = false;
  // Настройки ИИ-звонков этой вакансии (переопределяют наследование)
  if (b.aiCall && typeof b.aiCall === 'object') proc.aiCall = scheduler.normalizeCfg(b.aiCall);
  save();
  res.json({ process: proc, aiCall: scheduler.resolveAiCall(db().vacancies, v.userId, v), aiCallOwn: !!proc.aiCall });
});
// Применить текущие настройки ИИ-звонков ко ВСЕМ вакансиям пользователя
app.post('/api/vacancies/ai-call/apply-all', requireAuth, (req, res) => {
  const cfg = scheduler.normalizeCfg((req.body && req.body.aiCall) || {});
  const mine = db().vacancies.filter(v => v.userId === req.user.id);
  mine.forEach(v => { const proc = processOf(v); proc.aiCall = Object.assign({}, cfg); });
  save();
  res.json({ ok: true, count: mine.length, aiCall: cfg });
});
// Резолв настроек ИИ-звонков для вакансии (для предзаполнения модалки) + признак «своё»
app.get('/api/vacancies/:id/ai-call', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  res.json({ aiCall: scheduler.resolveAiCall(db().vacancies, req.user.id, v), aiCallOwn: !!(v.process && v.process.aiCall), defaults: scheduler.DEFAULTS });
});
app.get('/api/vacancies/:id/full', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  res.json({ vacancy: vacFull(v) });
});

// ---------- Размещения объявления (порталы) со статистикой по метке src ----------
function placementsOf(v) { if (!Array.isArray(v.placements)) v.placements = []; return v.placements; }
app.get('/api/vacancies/:id/placements', requireAuth, (req, res) => {
  const data = db(); const lang = pickLang(req);
  const v = data.vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  const parts = data.participants.filter(p => p.userId === req.user.id && p.vacancyId === v.id);
  const ank = data.anketas.find(a => a.userId === req.user.id && a.vacancyId === v.id);
  const statsFor = src => {
    const list = parts.filter(p => (p.src || '') === src);
    const st = { responses: list.length, result: 0, tools: 0, motivation: 0, knowledge: 0, hired: 0 };
    list.forEach(p => {
      const wf = buildWorkflow(p, lang);
      const done = k => { const s = wf.stages.find(x => x.key === k); return !!(s && (s.status === 'done' || s.done)); };
      if (done('result')) st.result++; if (done('tools')) st.tools++;
      if (done('motivation')) st.motivation++; if (done('knowledge')) st.knowledge++;
      if (wf.decision === 'hired' || wf.column === 'hired') st.hired++;
    });
    st.conversion = st.responses ? Math.round(100 * st.hired / st.responses) : 0;
    return st;
  };
  res.json({ placements: placementsOf(v).map(pl => ({ ...pl,
    link: ank ? `${BASE_URL}/a/${ank.slug}?src=${encodeURIComponent(pl.src)}` : (pl.url || ''),
    stats: statsFor(pl.src) })) });
});
app.post('/api/vacancies/:id/placements', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  const b = req.body || {};
  const portal = String(b.portal || '').slice(0, 120).trim();
  if (!portal) return res.status(400).json({ error: 'Укажите портал (где размещено)' });
  const pl = { id: uid(8), portal, title: String(b.title || '').slice(0, 200), url: String(b.url || '').slice(0, 1000),
    src: (slugify(portal) || 'src') + '-' + shortCode(4).toLowerCase(), createdAt: nowISO() };
  placementsOf(v).push(pl); save();
  res.json({ placement: pl });
});
app.delete('/api/vacancies/:id/placements/:pid', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  v.placements = placementsOf(v).filter(p => p.id !== req.params.pid);
  save(); res.json({ ok: true });
});
app.put('/api/vacancies/:id/config', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  const b = req.body || {};
  if (b.adText != null) v.adText = aiAd.sanitizeAdHtml(String(b.adText).slice(0, 40000));
  if (Array.isArray(b.adVariants)) v.adVariants = b.adVariants.slice(0, 6).map(x => ({ title: String((x && x.title) || '').slice(0, 120), html: aiAd.sanitizeAdHtml(String((x && x.html) || '').slice(0, 40000)) }));
  if (b.adComment != null) v.adComment = String(b.adComment).slice(0, 8000);
  if (b.adMode && ['ai', 'manual'].includes(b.adMode)) v.adMode = b.adMode;
  if (typeof b.published === 'boolean') v.published = b.published;
  if (Array.isArray(b.workflow)) v.workflow = b.workflow.filter(k => recruit.STAGE_KEYS.includes(k));
  save(); res.json({ vacancy: vacFull(v) });
});
// Проверка знаний: конструктор вопросов
function cleanKnowledge(input) {
  const passScore = Math.max(0, Math.min(100, parseInt(input && input.passScore, 10) || 60));
  const questions = (Array.isArray(input && input.questions) ? input.questions : []).slice(0, 100).map(q => {
    const type = q && q.type === 'multi' ? 'multi' : 'single';
    const options = (Array.isArray(q && q.options) ? q.options : []).slice(0, 12).map(o => ({
      text: String((o && o.text) || '').slice(0, 500), correct: !!(o && o.correct) }));
    return { id: String((q && q.id) || uid(6)).slice(0, 24), text: String((q && q.text) || '').slice(0, 2000),
      image: String((q && q.image) || '').slice(0, 100000), video: String((q && q.video) || '').slice(0, 2000),
      type, options };
  }).filter(q => q.text && q.options.length);
  return { questions, passScore };
}
// Создать/обновить тест знаний (ktId — какой тест; без ktId — создаётся новый)
app.put('/api/vacancies/:id/knowledge', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  const kts = knowledgeTestsOf(v);
  const clean = cleanKnowledge(req.body);
  const name = String((req.body && req.body.name) || '').slice(0, 120);
  const ktId = req.body && req.body.ktId;
  let kt = ktId ? kts.find(k => k.id === ktId) : null;
  if (!kt) { kt = { id: uid(8), name: name || ('Тест ' + (kts.length + 1)), questions: [], passScore: 60 }; kts.push(kt); }
  if (name) kt.name = name;
  kt.questions = clean.questions; kt.passScore = clean.passScore;
  // Совместимость: первый тест дублируем в старое поле
  v.knowledge = kts[0] ? { questions: kts[0].questions, passScore: kts[0].passScore } : { questions: [], passScore: 60 };
  save(); res.json({ knowledgeTests: kts, ktId: kt.id });
});
// Сгенерировать тест знаний ИИ по всем материалам вакансии (заявка + объявление)
app.post('/api/vacancies/:id/knowledge-ai', requireAuth, (req, res) => {
  const data = db();
  const v = data.vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  const r = data.requisitions.find(x => x.id === v.requisitionId && x.userId === req.user.id);
  const questions = air.generateKnowledgeTest((r && r.form) || { position: v.name }, v.adText || '', v.lang || 'ru');
  if (!questions.length) return res.status(400).json({ error: 'Недостаточно данных в заявке — заполните продукт, обязанности и компетенции' });
  const kts = knowledgeTestsOf(v);
  const ktId = req.body && req.body.ktId;
  let kt = ktId ? kts.find(k => k.id === ktId) : null;
  if (!kt) { kt = { id: uid(8), name: 'Тест по вакансии (ИИ)', questions: [], passScore: 60 }; kts.push(kt); }
  kt.questions = questions;
  v.knowledge = kts[0] ? { questions: kts[0].questions, passScore: kts[0].passScore } : v.knowledge;
  save(); res.json({ knowledgeTests: kts, ktId: kt.id });
});
app.delete('/api/vacancies/:id/knowledge/:ktId', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  v.knowledgeTests = knowledgeTestsOf(v).filter(k => k.id !== req.params.ktId);
  v.knowledge = v.knowledgeTests[0] ? { questions: v.knowledgeTests[0].questions, passScore: v.knowledgeTests[0].passScore } : { questions: [], passScore: 60 };
  save(); res.json({ knowledgeTests: v.knowledgeTests });
});
// Мотивационные вопросы (кастомные для вакансии; по умолчанию — из методики)
app.put('/api/vacancies/:id/motivation', requireAuth, (req, res) => {
  const v = db().vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  v.motivationQuestions = (Array.isArray(req.body && req.body.questions) ? req.body.questions : [])
    .slice(0, 20).map(q => ({ id: String((q && q.id) || uid(6)).slice(0, 24), text: String((q && q.text) || '').slice(0, 1000) }))
    .filter(q => q.text);
  save(); res.json({ motivationQuestions: v.motivationQuestions });
});

// ---------- Отправка проверки знаний кандидату ----------
app.post('/api/participants/:id/send-knowledge', requireAuth, (req, res) => {
  const data = db();
  const p = data.participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Кандидат не найден' });
  const vac = data.vacancies.find(v => v.id === p.vacancyId && v.userId === req.user.id);
  const kts = vac ? knowledgeTestsOf(vac).filter(k => k.questions.length) : [];
  if (!kts.length) return res.status(400).json({ error: 'Для вакансии не настроена проверка знаний' });
  const kt = kts.find(k => k.id === (req.body && req.body.ktId)) || kts[0];
  const code = shortCode(10);
  const test = { id: uid(12), participantId: p.id, userId: req.user.id, type: 'knowledge', status: 'sent',
    code, lang: vac ? (vac.lang || 'ru') : 'ru', sentAt: nowISO(), startedAt: null, finishedAt: null, durationSec: null,
    answers: {}, times: {}, result: null, ratings: {}, overallRate: null, publicShare: false,
    knowledge: { ktId: kt.id, name: kt.name, questions: kt.questions, passScore: kt.passScore }, balancePending: true };
  data.tests.push(test); save();
  notifyCandidate(req.user, p, test, vac, `${BASE_URL}/t/${code}`);
  res.json({ test: { id: test.id, type: 'knowledge', status: 'sent', code }, link: `${BASE_URL}/t/${code}` });
});

// ---------- Мотивация и референсы (заполняет рекрутёр) ----------
app.post('/api/participants/:id/motivation', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  p.workflow = p.workflow || {};
  const level = req.body && req.body.level;
  p.workflow.motivation = { level: recruit.MOTIVATION_LEVELS.some(m => m.key === level) ? level : null,
    answers: (req.body && req.body.answers) || {}, notes: String((req.body && req.body.notes) || '').slice(0, 4000), at: nowISO() };
  save(); res.json({ ok: true, motivation: p.workflow.motivation });
});
app.post('/api/participants/:id/references', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  p.workflow = p.workflow || {};
  p.workflow.references = p.workflow.references || {};
  const idx = req.body && req.body.refIndex;
  if (idx != null && idx !== '') {
    // Референс по конкретному контакту руководителя (несколько форм). Сохраняем aiCall, если был ИИ-звонок.
    p.workflow.references.multi = p.workflow.references.multi || {};
    const prev = p.workflow.references.multi[idx] || {};
    p.workflow.references.multi[idx] = Object.assign({}, prev, { answers: (req.body && req.body.answers) || {}, at: nowISO() });
  } else {
    p.workflow.references.answers = (req.body && req.body.answers) || {};
    p.workflow.references.at = nowISO();
  }
  save(); res.json({ ok: true, references: p.workflow.references });
});

// ---------- ИИ-РЕФЕРЕНСЫ: ИИ сам звонит руководителю из «Резалта» и собирает справку ----------
// Контакты руководителей — из ответа на вопрос 13 пройденного «Резалта».
function refContactsOf(p) {
  const data = db();
  const tests = data.tests.filter(t => t.participantId === p.id);
  const doneResult = tests.filter(x => x.type === 'result' && x.status === 'done')
    .sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''))[0];
  const raw = doneResult && doneResult.answers && (doneResult.answers['13'] != null ? doneResult.answers['13'] : doneResult.answers[13]);
  return Array.isArray(raw) ? raw.filter(c => c && (c.name || c.surname || c.phone)) : [];
}
app.post('/api/participants/:id/references/ai-call', requireAuth, async (req, res) => {
  const data = db();
  const p = data.participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  const refIndex = req.body && req.body.refIndex;
  if (refIndex == null || refIndex === '') return res.status(400).json({ error: 'Не указан контакт руководителя' });
  const contact = refContactsOf(p)[refIndex];
  if (!contact) return res.status(400).json({ error: 'Контакт руководителя не найден в ответах «Резалта»' });
  if (!contact.phone) return res.status(400).json({ error: 'У контакта руководителя не указан телефон' });
  if (!integ.isConfigured(req.user.settings, 'vapi')) return res.status(503).json({ error: 'ИИ-звонки не настроены (Vapi)' });
  const vac = data.vacancies.find(v => v.id === p.vacancyId && v.userId === p.userId);
  const lang = (vac && vac.lang) || 'ru';
  const cfg = scheduler.resolveAiCall(data.vacancies, p.userId, vac);
  const iv = refai.buildRefInterview({
    candidateName: ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || 'кандидат',
    vacancyName: vac && vac.name, contact, lang,
    company: req.user.company || '', recruiter: [req.user.name, req.user.surname].filter(Boolean).join(' '),
    agentName: cfg.agentName || '',
  });
  try {
    const supervisor = [contact.name, contact.surname].filter(Boolean).join(' ').trim();
    const vars = {
      candidate: ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || 'кандидат',
      supervisor, company: req.user.company || '', language: lang, agent_name: cfg.agentName || aiCallPrompts.agentName(lang),
    };
    const r = await scheduler.enqueueCall(data, save, req.user.settings, p, {
      userId: p.userId, participantId: p.id, kind: 'references', refIndex, cfg,
      opts: { to: contact.phone, lang, task: iv.systemPrompt, firstMessage: iv.firstMessage,
        structuredDataSchema: iv.structuredDataSchema, summaryPrompt: iv.summaryPrompt, vars },
    });
    if (r.skipped) return res.status(503).json({ error: r.reason || 'ИИ-звонки не настроены' });
    // Совместимость со старым отображением этапа: пометим контакт как «звонок идёт/в очереди».
    p.workflow.references = p.workflow.references || {}; p.workflow.references.multi = p.workflow.references.multi || {};
    const cur = p.workflow.references.multi[refIndex] || {};
    cur.aiCall = { callId: r.callId || null, status: 'calling', startedAt: nowISO(), entryId: r.item.entryId, queued: !!r.deferred };
    p.workflow.references.multi[refIndex] = cur;
    save();
    res.json({ status: 'calling', callId: r.callId || null, deferred: !!r.deferred });
  } catch (e) { res.status(502).json({ error: 'Vapi: ' + (e.message || 'ошибка звонка') }); }
});
app.get('/api/participants/:id/references/ai-call/:refIndex', requireAuth, async (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  const refIndex = String(req.params.refIndex);
  const log = (p.workflow && p.workflow.aiCallLog) || [];
  // Актуальная запись референса по этому контакту.
  const entry = log.filter(e => e.kind === 'references' && String(e.refIndex) === refIndex)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0];
  if (!entry) {
    const cur = p.workflow && p.workflow.references && p.workflow.references.multi && p.workflow.references.multi[refIndex];
    if (cur && cur.answers) return res.json({ status: 'done', summary: (cur.aiCall && cur.aiCall.summary) || '', filled: Object.keys(cur.answers).length });
    return res.json({ status: 'none' });
  }
  try {
    if (!callLog.isFinal(entry)) await callLog.refreshEntry(req.user.settings, p, entry, save);
    if (entry.status === 'done' && !entry._notified) {
      entry._notified = true;
      try { const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || 'кандидат'; notif.pushNotif(req.user, 'ref_done', { title: 'Получен референс: ' + cand, body: entry.summary ? String(entry.summary).slice(0, 200) : '', pid: p.id }, save); } catch (e) {}
    }
    const cur = p.workflow.references && p.workflow.references.multi && p.workflow.references.multi[refIndex];
    const filled = cur && cur.answers ? Object.keys(cur.answers).length : (entry.filled || 0);
    const st = entry.status === 'done' ? 'done' : (entry.status === 'failed' ? 'error' : 'calling');
    res.json({ status: st, summary: entry.summary || '', filled, attempts: (entry.attempts || []).length });
  } catch (e) { res.json({ status: (entry && entry.status) || 'calling', error: e.message }); }
});
// ---------- Единый журнал ИИ-звонков кандидата (модалка «Звонки ИИ») ----------
// Список всех звонков (этапы + попытки, транскрипты, записи, извлечённые ответы).
app.get('/api/participants/:id/ai-calls', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  const vac = db().vacancies.find(v => v.id === p.vacancyId && v.userId === p.userId);
  const lang = (vac && vac.lang) || 'ru';
  res.json({ calls: callLog.publicView(p, lang), motivation: (p.workflow && p.workflow.aiMotivation) || null });
});
// Обновить все незавершённые звонки: подтянуть транскрипты/записи, анализ, докрутка, агрегация.
app.post('/api/participants/:id/ai-calls/refresh', requireAuth, async (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  const vac = db().vacancies.find(v => v.id === p.vacancyId && v.userId === p.userId);
  const lang = (vac && vac.lang) || 'ru';
  try { await callLog.refreshAll(req.user.settings, p, save); }
  catch (e) { return res.status(502).json({ error: e.message }); }
  try {
    const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.tel || 'кандидат';
    let changed = false;
    for (const e of ((p.workflow && p.workflow.aiCallLog) || [])) {
      if (!callLog.isFinal(e) || e._notifiedCall || e.kind === 'references') continue;
      e._notifiedCall = true; changed = true;
      const att = (e.attempts || [])[(e.attempts || []).length - 1] || {};
      const answered = String(att.transcript || '').trim().length >= 20;
      if (answered) notif.pushNotif(req.user, 'call_done', { title: 'ИИ-звонок завершён: ' + cand, body: e.summary ? String(e.summary).slice(0, 200) : '', pid: p.id }, save);
      else notif.pushNotif(req.user, 'call_noanswer', { title: 'ИИ не дозвонился: ' + cand, body: '', pid: p.id }, save);
    }
    if (changed) save();
  } catch (_) {}
  res.json({ calls: callLog.publicView(p, lang), motivation: (p.workflow && p.workflow.aiMotivation) || null });
});
// ---------- Собеседования (несколько карточек на кандидата) ----------
app.post('/api/participants/:id/interviews', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  p.workflow = p.workflow || {};
  p.workflow.interviews = p.workflow.interviews || [];
  const iv = { id: uid(8), createdAt: nowISO(), date: '', participants: '', impressions: '', scores: '', questions: '', notes: '' };
  p.workflow.interviews.push(iv);
  p.stage = 'Собеседование';
  save(); res.json({ interview: iv });
});
app.put('/api/participants/:id/interviews/:iid', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  const iv = (p.workflow && p.workflow.interviews || []).find(i => i.id === req.params.iid);
  if (!iv) return res.status(404).json({ error: 'Собеседование не найдено' });
  ['date', 'participants', 'impressions', 'scores', 'questions', 'notes'].forEach(f => {
    if (req.body && req.body[f] != null) iv[f] = String(req.body[f]).slice(0, 4000);
  });
  save(); res.json({ interview: iv });
});
// Установить исход этапа (pass/fail) вручную и/или итоговое решение
app.post('/api/participants/:id/gate', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  p.workflow = p.workflow || {};
  p.workflow.gates = p.workflow.gates || {};
  p.workflow.skipped = p.workflow.skipped || {};
  const { stage, passed, skip, decision } = req.body || {};
  // пропускать можно и обязательные этапы, и необязательные тесты (opt:logic / opt:sales)
  if (stage && (recruit.STAGE_KEYS.includes(stage) || /^opt:(logic|sales)$/.test(stage))) {
    // skip=true — рекрутёр пропускает этап (не стопорит процесс); skip=false — вернуть этап
    if (skip === true) { p.workflow.skipped[stage] = true; delete p.workflow.gates[stage]; }
    else if (skip === false) delete p.workflow.skipped[stage];
    else if (recruit.STAGE_KEYS.includes(stage)) {
      if (passed === null) { delete p.workflow.gates[stage]; delete p.workflow.skipped[stage]; }
      else p.workflow.gates[stage] = !!passed;
    }
  }
  if (decision !== undefined) p.workflow.decision = ['hired', 'rejected'].includes(decision) ? decision : null;
  save(); res.json({ ok: true, workflow: p.workflow });
});

// Названия необязательных тестов (этап после Tools и динамические колонки канбана)
const OPT_TITLE = { logic: { ru: 'Тест на логику (Логис)', pl: 'Test logiki (Logic)', en: 'Logic test (Logic)' },
  sales: { ru: 'Тест на продажи (Sales)', pl: 'Test sprzedaży (Sales)', en: 'Sales test (Sales)' } };
// Построить состояние workflow кандидата (этапы + ИИ + решение + канбан-колонка)
function buildWorkflow(p, lang) {
  const data = db();
  const vac = data.vacancies.find(v => v.id === p.vacancyId);
  const proc = vac ? processOf(vac) : null;
  const owner = data.users.find(u => u.id === p.userId);
  // ИИ-референсы доступны, если тумблер включён и настроен Vapi
  const refsAi = !!(proc && proc.aiCalls && proc.aiCalls.references) && !!(owner && integ.isConfigured(owner.settings, 'vapi'));
  // Этапы методики минус выключенные в настройках процесса вакансии
  const cfgStages = recruit.STAGE_KEYS.filter(k => !proc || proc.stages[k] !== false);
  const wf = p.workflow || {};
  const gates = wf.gates || {};
  const skipped = wf.skipped || {};
  const tests = data.tests.filter(t => t.participantId === p.id);
  const stages = cfgStages.map(key => {
    const st = { key, title: recruit.stageTitle(key, lang), kind: (recruit.WORKFLOW_STAGES.find(s => s.key === key) || {}).kind, skipped: !!skipped[key] };
    if (key === 'knowledge' && vac && knowledgeTestsOf(vac).length > 1) {
      // Несколько тестов знаний на вакансию: показываем все, этап пройден когда пройдены все
      const kts = knowledgeTestsOf(vac);
      const kTests = tests.filter(x => x.type === 'knowledge').sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''));
      st.items = kts.map((kt, i) => {
        const t = kTests.find(x => (x.knowledge && x.knowledge.ktId) === kt.id) || (i === 0 ? kTests.find(x => !(x.knowledge && x.knowledge.ktId)) : null);
        const item = { ktId: kt.id, name: kt.name, status: t ? t.status : 'none', testId: t ? t.id : null, testCode: t ? t.code : null };
        if (t && t.status === 'done') { const gr = gradeKnowledge(t); item.percent = gr.percent; item.pass = gr.percent >= (kt.passScore || 60); }
        return item;
      });
      st.status = st.items.every(i => i.status === 'done') ? 'done' : st.items.some(i => i.status !== 'none') ? 'sent' : 'none';
      if (st.status === 'done') {
        st.suggested = st.items.every(i => i.pass === true);
        st.analysis = { verdict: st.suggested ? 'Знания подтверждены' : 'Знаний недостаточно',
          tone: st.suggested ? 'good' : 'low',
          notes: st.items.map(i => `${i.name}: ${i.percent}% — ${i.pass ? 'сдан' : 'не сдан'}`) };
      }
      st.passed = gates[key] !== undefined ? gates[key] : (st.status === 'done' ? st.suggested : null);
      return st;
    }
    if (key === 'result' || key === 'tools' || key === 'knowledge') {
      const t = tests.filter(x => x.type === key).sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''))[0];
      st.testId = t ? t.id : null;
      st.testCode = t ? t.code : null;
      st.status = t ? t.status : 'none';
      if (t && t.status === 'done') {
        if (key === 'knowledge') {
          const gr = gradeKnowledge(t);
          st.analysis = air.knowledgeAnalysis(gr.correct, gr.total, (t.knowledge && t.knowledge.passScore) || 60, lang);
          st.suggested = gr.percent >= ((t.knowledge && t.knowledge.passScore) || 60);
        } else if (key === 'result') {
          const h = ai.resultHint(t, lang); st.analysis = { verdict: h.verdict, notes: h.notes, tone: h.tone };
          // Критерий с учётом целевого типа вакансии: нужен Виннер → Дуер и Вейтер НЕ проходят;
          // рядовая (Дуер тоже ок) → отсеивается только Вейтер.
          const _boss = /руковод|директор|начальн|заведующ|управляющ|главн|head|chief|director|ceo|coo|cto/i.test((vac && vac.name) || '');
          const _tgt = (proc && proc.target) || (_boss ? 'performer' : 'executor');
          st.suggested = _tgt === 'performer' ? (h.category === 'Виннер') : (h.category !== 'Вейтер');
          st.targetType = _tgt; st.resultCategory = h.category;
        } else {
          const r = localizeResult(computeResult(t), 'tools', lang); const h = ai.toolsHint(r, lang);
          st.analysis = { verdict: h.verdict, notes: h.notes }; st.suggested = true;
        }
      }
      st.passed = gates[key] !== undefined ? gates[key] : (st.status === 'done' ? st.suggested : null);
    } else if (key === 'motivation') {
      const m = wf.motivation;
      st.done = !!(m && m.level);
      st.level = m ? m.level : null;
      if (m && m.level) { st.analysis = air.motivationAnalysis(m.level, lang); st.suggested = (recruit.MOTIVATION_LEVELS.find(x => x.key === m.level) || {}).score >= 2; }
      // Мотивация, собранная ИИ-звонком (5 вопросов) — для кнопки «Смотреть результат».
      const am = wf.aiMotivation;
      if (am && am.answers && Object.keys(am.answers).some(k => (am.answers[k] || '').trim())) {
        const labels = callLog.labelsOf('afterResult', lang);
        st.aiResult = {
          summary: am.summary || '', at: am.at || null, attempts: am.attempts || 1,
          answers: Object.entries(am.answers).filter(([, v]) => (v || '').trim())
            .map(([k, v]) => ({ label: labels[k] || k, value: v })),
        };
      }
      st.passed = gates[key] !== undefined ? gates[key] : (st.done ? st.suggested : null);
    } else if (key === 'references') {
      const rf = wf.references || {};
      // Контакты руководителей из пройденного «Резалта» (вопрос 13) — референс на каждого
      const doneResult = tests.filter(x => x.type === 'result' && x.status === 'done')
        .sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''))[0];
      let contacts = [];
      const raw = doneResult && doneResult.answers && (doneResult.answers['13'] != null ? doneResult.answers['13'] : doneResult.answers[13]);
      if (Array.isArray(raw)) contacts = raw.filter(c => c && (c.name || c.surname || c.phone));
      const multi = rf.multi || {};
      st.aiCall = refsAi;   // можно ли собирать референсы ИИ-звонком
      if (contacts.length) {
        st.refs = contacts.map((c, i) => {
          const m = multi[i] || {};
          const aiDone = !!(m.aiCall && m.aiCall.status === 'done');
          const filled = !!(m.answers && Object.keys(m.answers).length);
          const r = { i, contact: c, done: filled || aiDone, phone: c.phone || '', aiStatus: (m.aiCall && m.aiCall.status) || null };
          if (aiDone) { r.verdict = (m.aiCall.summary || 'Референс собран ИИ').slice(0, 200); r.tone = 'good'; r.aiSummary = m.aiCall.summary || ''; }
          else if (filled) { const an = air.referencesAnalysis(m.answers, lang); r.verdict = an.verdict; r.tone = an.tone; }
          // Полные собранные ответы референса — для кнопки «Смотреть результат».
          if (m.answers && Object.keys(m.answers).some(k => (m.answers[k] || '').toString().trim())) {
            const labels = callLog.labelsOf('references', lang);
            r.aiResult = {
              summary: (m.aiCall && m.aiCall.summary) || '', by: aiDone ? 'ai' : 'manual',
              answers: Object.entries(m.answers).filter(([, v]) => (v || '').toString().trim())
                .map(([k, v]) => ({ label: labels[k] || k, value: String(v) })),
            };
          }
          return r;
        });
        st.done = st.refs.every(r => r.done);
        const filled = st.refs.filter(r => r.done);
        if (filled.length) {
          st.suggested = !filled.some(r => r.tone === 'low');
          st.analysis = { verdict: filled.map(r => r.verdict).join(' · '),
            tone: st.suggested ? 'good' : 'low',
            notes: st.refs.map(r => `${((r.contact.name || '') + ' ' + (r.contact.surname || '')).trim()}${r.contact.position ? ' (' + r.contact.position + ')' : ''}: ${r.done ? r.verdict : '—'}`) };
        }
        st.passed = gates[key] !== undefined ? gates[key] : (st.done ? (st.suggested !== false) : null);
      } else {
        st.done = !!(rf.answers && Object.keys(rf.answers).length);
        if (st.done) st.analysis = air.referencesAnalysis(rf.answers, lang);
        st.passed = gates[key] !== undefined ? gates[key] : (st.done ? (st.analysis && st.analysis.tone !== 'low') : null);
      }
    }
    return st;
  });
  let decision = wf.decision || null;
  const gateState = {}; stages.forEach(s => { gateState[s.key] = { passed: s.passed, status: s.status || (s.done ? 'done' : 'none') }; });
  // Критерии отбора вакансии: некритичный провал не даёт отказ и не стопорит процесс
  const critical = proc ? proc.critical : null;
  const isCrit = k => !critical || critical[k] !== false;
  // Пропущенные рекрутёром этапы не участвуют в авторешении и не стопорят процесс
  const auto = air.workflowDecision(gateState, cfgStages.filter(k => !skipped[k]), lang, critical);
  if (!decision && auto.decision === 'rejected') decision = 'rejected';
  // Необязательные оценки после Tools: IQ (Логис) и Продажи (Sales) —
  // показываем включённые в процессе вакансии и те, что уже отправляли по факту
  const optional = ['logic', 'sales'].filter(key =>
    (proc && proc.optional[key]) || tests.some(t => t.type === key) || !vac).map(key => {
    const t = tests.filter(x => x.type === key).sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''))[0];
    const o = { key, title: OPT_TITLE[key][lang] || OPT_TITLE[key].ru, status: t ? t.status : 'none', testId: t ? t.id : null, testCode: t ? t.code : null, skipped: !!skipped['opt:' + key] };
    if (t && t.status === 'done') {
      const r = localizeResult(computeResult(t), key, lang);
      if (key === 'logic') o.analysis = { verdict: 'IQ ' + r.iq + ' · ' + r.level, notes: [] };
      else { const h = ai.salesHint(r, lang); o.analysis = { verdict: h.verdict, notes: h.notes }; }
    }
    return o;
  });
  // Канбан-колонка: ручной оверрайд или авто по прохождению этапов
  let column;
  if (wf.column) column = wf.column;
  else if (decision === 'hired') column = 'hired';
  else if (decision === 'rejected' || stages.some(s => s.passed === false && !s.skipped && isCrit(s.key))) column = 'rejected';
  else {
    // некритично проваленный этап не держит кандидата — идём к следующему шагу
    const firstUndone = stages.find(s => !s.skipped && s.passed !== true && !(s.passed === false && !isCrit(s.key)));
    const anyActivity = stages.some(s => (s.status && s.status !== 'none') || s.done);
    column = !firstUndone ? 'hired' : (!anyActivity ? 'new' : firstUndone.key);
  }
  // Готовность к финальному ИИ-анализу: все не пропущенные этапы разрешены (пройден/провален/завершён)
  const resolved = s => s.skipped || s.passed === true || s.passed === false || s.done || s.status === 'done';
  const finalReady = stages.length > 0 && stages.every(resolved) && stages.some(s => !s.skipped && s.analysis);
  const finalAnalysis = (wf && wf.finalAnalysis) || null;
  return { stages, decision, autoDecision: auto, column, optional, finalReady, finalAnalysis };
}
// Финальный ИИ-анализ кандидата: собрать анализы всех этапов + заявку + объявление → заключение
app.post('/api/participants/:id/final-analysis', requireAuth, async (req, res) => {
  const data = db();
  const p = data.participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  const vac = data.vacancies.find(v => v.id === p.vacancyId && v.userId === p.userId);
  const lang = (vac && vac.lang) || 'ru';
  const wf = buildWorkflow(p, lang);
  const req0 = vac && vac.requisitionId ? data.requisitions.find(r => r.id === vac.requisitionId) : null;
  try {
    const result = await aiFinal.finalAssessment({
      lang, candidate: { name: p.name, surname: p.surname, age: p.age, city: p.city },
      form: (req0 && req0.form) || { position: vac ? vac.name : '' },
      ad: (vac && vac.adText) || '', stages: wf.stages, optional: wf.optional, autoDecision: wf.autoDecision,
    });
    p.workflow = p.workflow || {};
    p.workflow.finalAnalysis = Object.assign({}, result, { at: nowISO(), by: 'ai' });
    save();
    res.json({ finalAnalysis: p.workflow.finalAnalysis });
  } catch (e) { res.status(502).json({ error: 'ИИ-анализ: ' + (e.message || 'ошибка') }); }
});
app.get('/api/participants/:id/workflow', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  const lang = pickLang(req);
  const wf = buildWorkflow(p, lang);
  res.json({ participant: participantView(p), stages: wf.stages, decision: wf.decision,
    autoDecision: wf.autoDecision, column: wf.column, columnTitle: kanbanColTitle(wf.column, lang), optional: wf.optional,
    finalReady: wf.finalReady, finalAnalysis: wf.finalAnalysis,
    interviews: (p.workflow && p.workflow.interviews) || [] });
});
// Глобальный список кандидатов (страница «Кандидаты») — куда попадают отклики с объявлений
app.get('/api/candidates', requireAuth, (req, res) => {
  const data = db(); const lang = pickLang(req);
  const parts = data.participants.filter(p => p.userId === req.user.id)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const list = parts.map(p => {
    const wf = buildWorkflow(p, lang);
    const vac = data.vacancies.find(v => v.id === p.vacancyId);
    const nm = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email;
    const doneTests = data.tests.filter(t => t.participantId === p.id && t.status === 'done');
    return { id: p.id, name: nm, email: p.email, tel: p.tel || '', city: p.city || '',
      vacancyId: p.vacancyId || null, vacancyName: vac ? vac.name : '', column: wf.column,
      columnTitle: kanbanColTitle(wf.column, lang), decision: wf.decision, createdAt: p.createdAt,
      final: wf.finalAnalysis ? { verdict: wf.finalAnalysis.verdict, fit: wf.finalAnalysis.fit_score } : null,
      testsDone: doneTests.length, tests: doneTests.map(t => ({ id: t.id, type: t.type })), cv: p.cv || null };
  });
  res.json({ candidates: list });
});
// ---------- Календарь собеседований (события на user.calendar) ----------
const CAL_STAGES = ['screen', 'tests', 'intv', 'final'];
function calEvent(b, base) {
  const e = base || { id: uid(12), createdAt: nowISO() };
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
}
// Двусторонняя связь: событие-собеседование с кандидатом → создаём/обновляем этап «Собеседование» в карточке.
function syncInterviewStage(u, e) {
  if (e.stage !== 'intv' || !e.participantId) return;
  const part = db().participants.find(x => x.id === e.participantId && x.userId === u.id);
  if (!part) return;
  part.workflow = part.workflow || {}; part.workflow.interviews = part.workflow.interviews || [];
  let iv = e.interviewId ? part.workflow.interviews.find(x => x.id === e.interviewId) : null;
  if (!iv) { iv = { id: uid(8), createdAt: nowISO(), date: '', participants: '', impressions: '', scores: '', questions: '', notes: '' }; part.workflow.interviews.push(iv); }
  iv.date = e.date ? (e.date + (e.time ? 'T' + e.time : '')) : iv.date;
  if (e.interviewer && !iv.participants) iv.participants = e.interviewer;
  iv.eventId = e.id; e.interviewId = iv.id; part.stage = 'Собеседование';
}
// Приглашение кандидата на собеседование (email + SMS) по формату встречи.
const CAL_FMT_LABEL = { video: { ru: 'видеовстреча', pl: 'wideorozmowa', en: 'video call' }, office: { ru: 'встреча в офисе', pl: 'spotkanie w biurze', en: 'in-office meeting' }, phone: { ru: 'телефонный звонок', pl: 'rozmowa telefoniczna', en: 'phone call' } };
function fmtKey(f) { const v = String(f || '').toLowerCase(); if (['video', 'office', 'phone'].includes(v)) return v; if (/office|офис|biur/.test(v)) return 'office'; if (/phone|телеф|telefon/.test(v)) return 'phone'; return 'video'; }
function interviewInviteText(ev, lang, forSms) {
  const lg = ['ru', 'pl', 'en'].includes(lang) ? lang : 'ru';
  const k = fmtKey(ev.format); const when = `${ev.date} ${ev.time || ''}`.trim();
  const L = {
    ru: { hi: 'Здравствуйте!', when: 'Приглашаем вас на собеседование', at: 'когда', video: 'Ссылка на видеовстречу', office: 'Адрес', phone: 'Мы позвоним вам с номера', org: 'Контакт организатора' },
    pl: { hi: 'Dzień dobry!', when: 'Zapraszamy na rozmowę', at: 'kiedy', video: 'Link do wideorozmowy', office: 'Adres', phone: 'Zadzwonimy z numeru', org: 'Kontakt organizatora' },
    en: { hi: 'Hello!', when: 'We invite you to an interview', at: 'when', video: 'Video meeting link', office: 'Address', phone: 'We will call you from', org: 'Organizer contact' },
  }[lg];
  const line = k === 'video' ? `${L.video}: ${ev.meetingLink || ''}` : k === 'office' ? `${L.office}: ${ev.meetingLink || ''}` : `${L.phone}: ${ev.meetingLink || ''}`;
  if (forSms) return `${L.when}${ev.role ? ' — ' + ev.role : ''} (${CAL_FMT_LABEL[k][lg]}), ${when}. ${line}`.slice(0, 320);
  // Тело письма без приветствия — «Здравствуйте, Имя!» выносим в headline (именное).
  return `${L.when} — <b>${CAL_FMT_LABEL[k][lg]}</b>.<br>${L.at === 'когда' ? 'Когда' : L.at[0].toUpperCase() + L.at.slice(1)}: <b>${when}</b>.<br>${line.replace(/(https?:\/\/\S+)/, '<a href="$1">$1</a>')}${ev.role ? '<br>' + (lg === 'en' ? 'Position' : lg === 'pl' ? 'Stanowisko' : 'Должность') + ': ' + ev.role : ''}`;
}
function inviteGreeting(name, lang) { const lg = ['ru', 'pl', 'en'].includes(lang) ? lang : 'ru'; const nm = String(name || '').trim();
  return { ru: `Здравствуйте${nm ? ', ' + nm : ''}!`, pl: `Dzień dobry${nm ? ', ' + nm : ''}!`, en: `Hello${nm ? ', ' + nm : ''}!` }[lg]; }
app.post('/api/calendar/:id/invite', requireAuth, async (req, res) => {
  const u = db().users.find(x => x.id === req.user.id);
  const ev = (u.calendar || []).find(x => x.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Не найдено' });
  // Получатель: связанный кандидат из базы ИЛИ введённые вручную email/телефон
  let toEmail = '', toTel = '', candName = ev.candidate || '';
  if (ev.participantId) {
    const p = db().participants.find(x => x.id === ev.participantId && x.userId === u.id);
    if (!p) return res.status(404).json({ error: 'Кандидат не найден' });
    toEmail = p.email || ''; toTel = p.tel || ''; candName = ((p.name || '') + ' ' + (p.surname || '')).trim() || candName;
  } else {
    toEmail = ev.candEmail || ''; toTel = ev.candTel || '';
  }
  if (!toEmail && !toTel) return res.status(400).json({ error: 'Нет email или телефона кандидата' });
  const lang = (u.settings && u.settings.uiLang) || 'ru';
  const subject = { ru: 'Приглашение на собеседование', pl: 'Zaproszenie na rozmowę', en: 'Interview invitation' }[['ru', 'pl', 'en'].includes(lang) ? lang : 'ru'];
  const delivery = { email: null, sms: null };
  try {
    if (toEmail && integ.isConfigured(u.settings, 'resend')) {
      await integ.sendEmail(u.settings, { to: toEmail, lang, baseUrl: BASE_URL, subject, eyebrow: subject, headline: inviteGreeting(candName, lang), bodyHtml: interviewInviteText(ev, lang, false) });
      delivery.email = 'sent';
    }
  } catch (e) { delivery.email = 'error: ' + e.message; }
  try {
    if (toTel && integ.isConfigured(u.settings, 'smsapi')) {
      await integ.sendSms(u.settings, { to: toTel, message: interviewInviteText(ev, lang, true) });
      delivery.sms = 'sent';
    }
  } catch (e) { delivery.sms = 'error: ' + e.message; }
  ev.invited = true; ev.invitedAt = nowISO(); save();
  res.json({ ok: true, delivery });
});
app.get('/api/calendar', requireAuth, (req, res) => {
  const u = db().users.find(x => x.id === req.user.id);
  res.json({ events: (u && u.calendar) || [] });
});
// Персональная ссылка ICS-фида для подписки во внешних календарях (Google/Outlook/Apple)
app.get('/api/calendar/feed', requireAuth, (req, res) => {
  const u = req.user;
  u.settings = u.settings || {};
  if (!u.settings.calFeedToken) { u.settings.calFeedToken = shortCode(16).toLowerCase(); save(); }
  const feed = `${BASE_URL.replace(/\/+$/, '')}/cal/${u.settings.calFeedToken}/interviews.ics`;
  res.json({ url: feed, webcal: feed.replace(/^https?:/, 'webcal:') });
});
// Публичный ICS-фид собеседований (по персональному токену)
app.get('/cal/:token/interviews.ics', (req, res) => {
  const user = db().users.find(u => u.settings && u.settings.calFeedToken === req.params.token);
  if (!user) return res.status(404).send('Not found');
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
  res.set('Content-Type', 'text/calendar; charset=utf-8').send(lines.join('\r\n'));
});
app.post('/api/calendar', requireAuth, (req, res) => {
  const u = db().users.find(x => x.id === req.user.id);
  u.calendar = u.calendar || [];
  const e = calEvent(req.body || {});
  if (!e.candidate || !e.date) return res.status(400).json({ error: 'Укажите кандидата и дату' });
  syncInterviewStage(u, e);
  u.calendar.push(e); save(); res.json({ event: e });
});
app.put('/api/calendar/:id', requireAuth, (req, res) => {
  const u = db().users.find(x => x.id === req.user.id);
  const e = (u.calendar || []).find(x => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'Не найдено' });
  calEvent(req.body || {}, e); syncInterviewStage(u, e); save(); res.json({ event: e });
});
app.delete('/api/calendar/:id', requireAuth, (req, res) => {
  const u = db().users.find(x => x.id === req.user.id);
  u.calendar = (u.calendar || []).filter(x => x.id !== req.params.id); save(); res.json({ ok: true });
});

// ---------- Видеоинтеграции (Zoom / Google Meet / Teams) — OAuth «Подключить аккаунт» ----------
const videoIntg = require('./src/video-integrations');
const VIDEO_PLATS = ['zoom', 'google', 'teams'];
const videoRedirect = (platform) => `${String(BASE_URL || '').replace(/\/+$/, '')}/api/oauth/${platform}/callback`;
// HTML-заглушка для popup: сообщает родителю результат и закрывается.
function oauthPopupHtml(platform, ok, msg) {
  const payload = JSON.stringify({ type: 'video-oauth', platform, ok: !!ok, error: msg || '' });
  return `<!doctype html><meta charset="utf-8"><body style="font:15px system-ui;padding:24px;color:#111">${ok ? 'Подключено ✓' : 'Ошибка: ' + esc(msg || '')}<script>
    try{ if(window.opener){ window.opener.postMessage(${payload}, location.origin); window.close(); } else { location.href='/app'; } }catch(e){ location.href='/app'; }
  </script></body>`;
}
app.get('/api/video-integrations', requireAuth, (req, res) => {
  const status = videoIntg.videoIntegrationStatus(req.user.settings);
  status.configured = { zoom: !!integ.videoOAuthApp('zoom'), google: !!integ.videoOAuthApp('google'), teams: !!integ.videoOAuthApp('teams') };
  res.json({ status });
});
app.delete('/api/video-integrations/:platform', requireAuth, (req, res) => {
  const s = req.user.settings; if (s.videoIntegrations) delete s.videoIntegrations[req.params.platform]; save();
  res.json({ ok: true, status: videoIntg.videoIntegrationStatus(s) });
});
// Старт OAuth: редирект на страницу входа сервиса (клиент авторизуется своим аккаунтом).
app.get('/api/oauth/:platform/start', requireAuth, async (req, res) => {
  const platform = req.params.platform;
  if (!VIDEO_PLATS.includes(platform)) return res.status(400).send('Неизвестная платформа');
  const app_ = integ.videoOAuthApp(platform);
  if (!app_) return res.status(503).send(oauthPopupHtml(platform, false, 'OAuth-приложение не настроено на портале'));
  const state = videoIntg.makeVState(SECRET, req.user.id, platform);
  res.redirect(videoIntg.authorizeUrl(platform, app_, videoRedirect(platform), state));
});
// Callback: восстанавливаем клиента из подписанного state, меняем код на токены, сохраняем.
app.get('/api/oauth/:platform/callback', async (req, res) => {
  const platform = req.params.platform;
  if (!VIDEO_PLATS.includes(platform)) return res.status(400).send('Неизвестная платформа');
  try {
    if (req.query.error) throw new Error(String(req.query.error_description || req.query.error));
    const st = videoIntg.readVState(SECRET, String(req.query.state || ''));
    if (!st || st.platform !== platform) throw new Error('Недействительный state');
    const u = db().users.find(x => x.id === st.userId);
    if (!u) throw new Error('Пользователь не найден');
    const app_ = integ.videoOAuthApp(platform);
    if (!app_) throw new Error('OAuth-приложение не настроено');
    const { oauth, account } = await videoIntg.exchangeCode(platform, app_, videoRedirect(platform), String(req.query.code || ''));
    u.settings = u.settings || {}; u.settings.videoIntegrations = u.settings.videoIntegrations || {};
    u.settings.videoIntegrations[platform] = { oauth, account, connectedAt: new Date().toISOString() };
    save();
    res.set('Content-Type', 'text/html; charset=utf-8').send(oauthPopupHtml(platform, true));
  } catch (e) {
    res.set('Content-Type', 'text/html; charset=utf-8').send(oauthPopupHtml(platform, false, e.message || 'Не удалось подключить'));
  }
});
app.post('/api/video/link', requireAuth, async (req, res) => {
  const plat = String((req.body && req.body.platform) || '');
  const startTime = (req.body && req.body.startTime) || new Date(Date.now() + 3600000).toISOString();
  const durationMin = Math.max(15, Math.min(240, parseInt(req.body && req.body.durationMin, 10) || 40));
  const endTime = new Date(new Date(startTime).getTime() + durationMin * 60000).toISOString();
  try {
    const app_ = integ.videoOAuthApp(plat);
    const link = await videoIntg.generateVideoLink(req.user.settings, plat, { topic: (req.body && req.body.topic) || 'Собеседование', startTime, endTime, durationMin }, app_);
    save(); // возможно обновился access-токен
    res.json({ ok: true, link });
  } catch (e) { res.status(502).json({ error: e.message || 'Не удалось создать ссылку' }); }
});
// Установить канбан-колонку вручную
const KANBAN_COLS = ['new', ...recruit.STAGE_KEYS, 'hired', 'rejected'];
app.post('/api/participants/:id/column', requireAuth, (req, res) => {
  const p = db().participants.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Не найдено' });
  p.workflow = p.workflow || {};
  const col = req.body && req.body.column;
  // Разрешены базовые колонки + динамические: opt:logic / opt:sales и knowledge:<id теста>
  const validCol = c => KANBAN_COLS.includes(c) || /^opt:(logic|sales)$/.test(c) || /^knowledge:[\w-]+$/.test(c);
  if (col === null || col === 'auto') { delete p.workflow.column; }
  else if (typeof col === 'string' && validCol(col)) {
    p.workflow.column = col;
    if (col === 'hired') p.workflow.decision = 'hired';
    else if (col === 'rejected') p.workflow.decision = 'rejected';
    else if (p.workflow.decision) p.workflow.decision = null; // вернули в работу
  } else return res.status(400).json({ error: 'Неверная колонка' });
  if (col === 'hired' || col === 'rejected') {
    try { const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || 'кандидат'; const vc = db().vacancies.find(v => v.id === p.vacancyId); notif.pushNotif(req.user, 'decision', { title: (col === 'hired' ? '✅ Кандидат принят: ' : '❌ Кандидат отклонён: ') + cand, body: (p.tel ? '📞 ' + p.tel + '\n' : '') + (p.email ? '✉️ ' + p.email + '\n' : '') + (vc && vc.name ? 'Вакансия: ' + vc.name : ''), pid: p.id }, save); } catch (e) {}
  } else if (typeof col === 'string' && col && col !== 'new') {
    try { const cand = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email || 'кандидат'; const vc = db().vacancies.find(v => v.id === p.vacancyId); const stTitle = kanbanColTitle(col, (vc && vc.lang) || 'ru'); notif.pushNotif(req.user, 'stage_change', { title: 'Смена этапа: ' + cand, body: (p.tel ? '📞 ' + p.tel + '\n' : '') + (p.email ? '✉️ ' + p.email + '\n' : '') + 'Этап: ' + stTitle + (vc && vc.name ? '\nВакансия: ' + vc.name : ''), pid: p.id }, save); } catch (e) {}
  }
  save(); res.json({ ok: true });
});
// Доска/дашборд вакансии: воронка + канбан-кандидаты
app.get('/api/vacancies/:id/board', requireAuth, (req, res) => {
  const data = db();
  const v = data.vacancies.find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!v) return res.status(404).json({ error: 'Не найдено' });
  const lang = pickLang(req);
  const parts = data.participants.filter(p => p.vacancyId === v.id && p.userId === req.user.id);
  // Динамические колонки: несколько тестов знаний → колонка на каждый тест;
  // Логис/Сэйлс появляются в ряду, только если такой тест хоть раз отправляли по этой вакансии
  const kts = knowledgeTestsOf(v);
  const multiKn = kts.length > 1;
  const proc = processOf(v);
  const partIds = new Set(parts.map(p => p.id));
  const hasOpt = key => proc.optional[key] || data.tests.some(t => partIds.has(t.participantId) && t.type === key);
  let colKeys = KANBAN_COLS.filter(k => !recruit.STAGE_KEYS.includes(k) || proc.stages[k] !== false);
  if (multiKn) colKeys = colKeys.flatMap(k => k === 'knowledge' ? kts.map(kt => 'knowledge:' + kt.id) : [k]);
  const optCols = ['logic', 'sales'].filter(hasOpt).map(k => 'opt:' + k);
  if (optCols.length && colKeys.includes('tools')) colKeys.splice(colKeys.indexOf('tools') + 1, 0, ...optCols);
  const cards = parts.map(p => {
    const wf = buildWorkflow(p, lang);
    const nm = ((p.name || '') + ' ' + (p.surname || '')).trim() || p.email;
    let column = wf.column;
    // уточняем колонку «Проверка знаний» до конкретного теста: первый несданный
    if (multiKn && column === 'knowledge') {
      const st = wf.stages.find(s => s.key === 'knowledge');
      const items = (st && st.items) || [];
      const it = items.find(x => !(x.status === 'done' && x.pass)) || items[items.length - 1];
      if (it) column = 'knowledge:' + it.ktId;
    }
    // все обязательные этапы пройдены, но идёт необязательный тест — показываем его колонку
    if (column === 'hired' && !wf.decision) {
      const pend = (wf.optional || []).find(o => !o.skipped && o.status !== 'none' && o.status !== 'done' && colKeys.includes('opt:' + o.key));
      if (pend) column = 'opt:' + pend.key;
    }
    // ручной оверрайд мог остаться от удалённого теста — возвращаем в ближайшую базовую колонку
    if (!colKeys.includes(column)) column = column.startsWith('knowledge') ? (multiKn ? 'knowledge:' + kts[0].id : 'knowledge') : column.startsWith('opt:') ? 'tools' : 'new';
    return { id: p.id, name: nm, email: p.email, tel: p.tel || '', city: p.city || '', cv: p.cv || null,
      column, decision: wf.decision,
      stages: wf.stages.map(s => ({ key: s.key, title: s.title, status: s.status || (s.done ? 'done' : 'none'), passed: s.passed })) };
  });
  // Воронка: найдено → прошли Result → Tools → знания → мотивация → референсы → найм
  const passedCount = key => cards.filter(c => (c.stages.find(s => s.key === key) || {}).passed === true).length;
  const FOUND_LBL = { ru: 'Найдено', pl: 'Znalezieni', en: 'Found' };
  const funnel = [
    { key: 'found', label: FOUND_LBL[lang] || FOUND_LBL.ru, count: cards.length },
    ...recruit.STAGE_KEYS.filter(k => proc.stages[k] !== false).map(k => ({ key: k, label: recruit.stageTitle(k, lang), count: passedCount(k) })),
    { key: 'hired', label: kanbanColTitle('hired', lang), count: cards.filter(c => c.column === 'hired').length },
  ];
  const columns = colKeys.map(key => ({ key,
    title: key.startsWith('knowledge:') ? ((kts.find(kt => 'knowledge:' + kt.id === key) || {}).name || kanbanColTitle('knowledge', lang)) : kanbanColTitle(key, lang) }));
  res.json({ vacancy: vacFull(v), cards, funnel, columns });
});
function kanbanColTitle(key, lang) {
  const M = {
    new: { ru: 'Новые', pl: 'Nowi', en: 'New' },
    hired: { ru: 'Найм', pl: 'Zatrudnienie', en: 'Hired' },
    rejected: { ru: 'Отказ', pl: 'Odmowa', en: 'Rejected' },
  };
  key = String(key || '');
  if (M[key]) return M[key][lang] || M[key].ru;
  if (key.startsWith('opt:')) { const o = OPT_TITLE[key.slice(4)]; if (o) return o[lang] || o.ru; }
  if (key.startsWith('knowledge:')) return recruit.stageTitle('knowledge', lang);
  return recruit.stageTitle(key, lang);
}

// ---------- STATIC / PAGES ----------
const PUB = path.join(__dirname, 'public');
// Прокси видео из Supabase Storage (same-origin, форвард Range) — как на edge.
app.get(/^\/media\/(.+\.mp4)$/, async (req, res) => {
  if (req.params[0].includes('..') || req.params[0].startsWith('/')) return res.status(400).end(); // без traversal
  const rel = req.params[0].indexOf('/') >= 0 ? req.params[0] : ('edu/' + req.params[0]);
  const base = (process.env.SUPABASE_URL || 'https://tnemvzaxtgumtvijpfli.supabase.co').replace(/\/+$/, '');
  const src = `${base}/storage/v1/object/public/media/${rel}`;
  try {
    const upstream = await fetch(src, { headers: req.headers.range ? { Range: req.headers.range } : {} });
    if (!upstream.ok && upstream.status !== 206) return res.status(404).end();
    res.status(upstream.status);
    res.set('Content-Type', 'video/mp4'); res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', upstream.status === 206 ? 'no-store' : 'public, max-age=86400');
    const cl = upstream.headers.get('content-length'); if (cl) res.set('Content-Length', cl);
    const cr = upstream.headers.get('content-range'); if (cr) res.set('Content-Range', cr);
    require('stream').Readable.fromWeb(upstream.body).pipe(res);
  } catch (e) { res.status(502).end(); }
});
app.use(express.static(PUB, { index: false, etag: false, setHeaders: (res, p) => { if (/\.(js|css|html)$/.test(p)) res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'); } }));

app.get('/t/:code', (req, res) => res.sendFile(path.join(PUB, 'take.html')));
app.get('/r/:id', (req, res) => res.sendFile(path.join(PUB, 'report-public.html')));
app.get('/a/:slug', (req, res) => res.sendFile(path.join(PUB, 'anketa.html')));

// ---------- Публичный фид вакансий (стандарт JobPosting) для агрегаторов ----------
function xmlEsc(s) { return String(s == null ? '' : s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c])); }
// Вакансии компании, опубликованные (есть анкета) — с текстом объявления и ссылкой на отклик
function feedJobsOf(user) {
  const data = db();
  return data.vacancies.filter(v => v.userId === user.id && v.published).map(v => {
    const ank = data.anketas.find(a => a.userId === user.id && a.vacancyId === v.id);
    return { v, url: ank ? `${BASE_URL}/a/${ank.slug}` : `${BASE_URL}/a/`, desc: v.adText || v.name };
  }).filter(j => j.url);
}
// Indeed-совместимый XML-фид
app.get('/feed/:token/jobs.xml', (req, res) => {
  const user = db().users.find(u => u.feedToken === req.params.token);
  if (!user) return res.status(404).send('Not found');
  const jobs = feedJobsOf(user);
  const items = jobs.map(j => `  <job>
    <title><![CDATA[${j.v.name}]]></title>
    <date><![CDATA[${j.v.createdAt || nowISO()}]]></date>
    <referencenumber><![CDATA[${j.v.id}]]></referencenumber>
    <url><![CDATA[${j.url}]]></url>
    <company><![CDATA[${user.company || ''}]]></company>
    <city><![CDATA[]]></city>
    <country><![CDATA[PL]]></country>
    <description><![CDATA[${j.desc}]]></description>
  </job>`).join('\n');
  res.set('Content-Type', 'application/xml; charset=utf-8').send(`<?xml version="1.0" encoding="utf-8"?>
<source>
  <publisher><![CDATA[${user.company || 'HR PRO AI'}]]></publisher>
  <publisherurl><![CDATA[${BASE_URL}]]></publisherurl>
  <lastBuildDate><![CDATA[${nowISO()}]]></lastBuildDate>
${items}
</source>`);
});
// JSON-LD JobPosting одной вакансии (для Google for Jobs — встраивается на странице анкеты)
app.get('/api/a/:slug/jsonld', (req, res) => {
  const a = db().anketas.find(x => x.slug === req.params.slug);
  if (!a) return res.status(404).json({});
  const data = db();
  const v = data.vacancies.find(x => x.id === a.vacancyId);
  const u = data.users.find(x => x.id === a.userId);
  if (!v) return res.json({});
  res.json({
    '@context': 'https://schema.org/', '@type': 'JobPosting',
    title: v.name, description: v.adText || v.name,
    datePosted: (v.createdAt || nowISO()).slice(0, 10),
    hiringOrganization: { '@type': 'Organization', name: (u && u.company) || 'HR PRO AI', logo: (u && u.settings && u.settings.logo) || undefined },
    jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressCountry: 'PL' } },
    directApply: true, url: `${BASE_URL}/a/${a.slug}`,
  });
});
app.get('/req/:code', (req, res) => res.sendFile(path.join(PUB, 'req.html')));
app.get('/new-req/:code', (req, res) => res.sendFile(path.join(PUB, 'req.html')));
app.get('/login', (req, res) => res.sendFile(path.join(PUB, 'login.html')));
app.get('/verify-email', (req, res) => res.sendFile(path.join(PUB, 'verify-email.html')));
app.get(['/guide', '/guide/:slug'], (req, res) => res.sendFile(path.join(PUB, 'guide.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(PUB, 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(PUB, 'terms.html')));
app.get(['/support', '/docs/integrations'], (req, res) => res.sendFile(path.join(PUB, 'support.html')));
// Одно-кликовая отписка от писем
app.get('/unsubscribe', (req, res) => {
  const lang = ['ru', 'pl', 'en'].includes(req.query.lang) ? req.query.lang : 'ru';
  const T = {
    ru: { ok: 'Вы отписаны', okSub: 'Вы больше не будете получать письма о подборе на этот адрес.', bad: 'Ссылка недействительна', badSub: 'Не удалось подтвердить отписку. Возможно, ссылка устарела.', home: 'На главную' },
    pl: { ok: 'Wypisano', okSub: 'Nie będziesz już otrzymywać wiadomości rekrutacyjnych na ten adres.', bad: 'Nieprawidłowy link', badSub: 'Nie udało się potwierdzić wypisania. Link mógł wygasnąć.', home: 'Strona główna' },
    en: { ok: 'You are unsubscribed', okSub: 'You will no longer receive hiring emails at this address.', bad: 'Invalid link', badSub: 'We could not confirm the unsubscribe. The link may have expired.', home: 'Home' },
  }[lang];
  let email = '';
  try { email = Buffer.from(String(req.query.e || ''), 'base64url').toString('utf8'); } catch (_) {}
  const valid = email && req.query.t && req.query.t === unsubToken(email);
  if (valid) addUnsubscribe(email);
  const t = valid ? T : T;
  const title = valid ? T.ok : T.bad, sub = valid ? T.okSub : T.badSub, icon = valid ? '#43e0a0' : '#e0555b';
  res.set('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — HR PRO AI</title>
<link href="https://fonts.googleapis.com/css2?family=Manrope:wght@700;800&family=Inter:wght@400;500;600&display=swap" rel="stylesheet"><meta name="theme-color" content="#070813"></head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(ellipse 90% 60% at 50% -10%,#12132b,#070813 60%);font-family:Inter,system-ui,sans-serif;color:#9aa3bf">
<div style="max-width:440px;text-align:center;padding:40px 28px">
  <div style="width:60px;height:60px;margin:0 auto 22px;border-radius:16px;display:grid;place-items:center;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.1)"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="${icon}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${valid ? '<path d="M5 12l4 4 10-11"/>' : '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>'}</svg></div>
  <h1 style="font-family:Manrope,sans-serif;font-weight:800;font-size:24px;color:#fff;margin:0 0 10px">${title}</h1>
  <p style="font-size:14.5px;line-height:1.6;margin:0 0 26px">${sub}</p>
  <a href="${BASE_URL}/" style="display:inline-block;font-family:Manrope,sans-serif;font-weight:700;font-size:14px;color:#fff;padding:12px 26px;border-radius:12px;background:linear-gradient(135deg,#8b6cff,#6f97ff);text-decoration:none">${T.home}</a>
</div></body></html>`);
});
// Админ-панель: только для role=admin (не-админ → в кабинет, гость → на логин)
app.get('/admin', (req, res) => {
  const u = currentUser(req);
  if (!u) return res.redirect('/login?next=/admin');
  if (u.role !== 'admin') return res.redirect('/app');
  res.sendFile(path.join(PUB, 'admin.html'));
});
app.get('/', (req, res) => res.sendFile(path.join(PUB, 'landing.html')));
app.get(['/app', '/app/*', '/dashboard', '/home', '/vacancies', '/balance', '/search', '/education', '/anketas', '/anketas/*', '/settings', '/faq', '/instruct', '/result/:id'], (req, res) =>
  res.sendFile(path.join(PUB, 'index.html')));

// ---------- АДМИН-API (src/admin.js) ----------
require('./src/admin')(app, {
  db, save, uid, nowISO, requireAuth, requireAdmin, publicUser, ensureSettings, defaultSettings,
  portalSettings, applyPortalEnv, portalPlans, activePlans, initStripe, getStripe: () => stripe, stripeKey,
  logAdmin, logBalance, _ensureLots, addBalanceLot, spendLots, expireBalance, hashPassword, integ, recruit,
  DEFAULT_TEMPLATES, DEFAULT_SMS, DEFAULT_MAIL, cleanMailTemplates,
  MAIL_SEND_ITEMS, MAIL_STATUS_ITEMS, MAIL_LANGS, TEST_NAMES, LANGS, TEST_TYPES, testTitleOf,
  getBaseUrl: () => BASE_URL, SECRET, PORT, ENV_BASE_URL,
});

// Стартовая инициализация: применить глобальные настройки и назначить первого админа из env
applyPortalEnv();
if (process.env.ADMIN_EMAIL) {
  const au = db().users.find(u => u.email.toLowerCase() === String(process.env.ADMIN_EMAIL).toLowerCase());
  if (au && au.role !== 'admin') { au.role = 'admin'; save(); console.log(`  ADMIN_EMAIL: ${au.email} назначен администратором`); }
}

app.listen(PORT, () => {
  console.log(`\n  HR AI Pro запущен: ${BASE_URL}`);
  console.log(`  Вопросов Тулс загружено: ${OCA_QUESTIONS.length}/200\n`);
  try { sweepExpiries(); } catch (_) {}
});
// ежедневно сжигаем просроченные тесты (срок 1 год с пополнения)
setInterval(() => { try { sweepExpiries(); } catch (_) {} }, 24 * 3600e3);
// планировщик ИИ-звонков: рабочее окно, повтор при неответе, докрутка при обрыве
let _tickBusy = false;
setInterval(() => {
  if (_tickBusy) return; _tickBusy = true;
  Promise.resolve().then(() => scheduler.tick(db(), save))
    .then(() => { try { for (const p of db().participants) { if (p.workflow && p.workflow._refsAiStarted && !p.workflow.decision) advanceFunnel(p); } } catch (e) { console.error('[funnel:tick]', e.message); } })
    .catch(e => console.error('[scheduler]', e.message)).finally(() => { _tickBusy = false; });
}, 45000);
// планировщик перезвонов Софии (лиды): перезвон по просьбе / ретрай недозвона / рабочее окно
let _salesTickBusy = false;
async function salesLeadsTick() {
  const scfg = salesSched.salesCfg(portalSettings());
  const now = new Date();
  let changed = false;
  for (const lead of (db().leads || [])) {
    if (!lead || !lead.callActive || !lead.callSchedule) continue;
    const sch = lead.callSchedule;
    if (['done', 'stopped'].includes(sch.status)) { lead.callActive = false; changed = true; continue; }
    if (sch.status === 'calling') { if (salesSched.releaseIfStuck(lead, now, 20)) changed = true; continue; }
    const due = salesSched.dueForCall(lead, scfg, now);
    if (due.deferred) { changed = true; continue; }
    if (!due.due) continue;
    const resume = (sch.callbacks || 0) > 0 ? salesAgent.CALL_GOALS.callback.prompt : '';
    try { await placeSalesLeadCall(lead, { kind: (sch.callbacks || 0) > 0 ? 'callback' : 'retry', resumePrompt: resume }); changed = true; } catch (_) {}
  }
  for (const user of (db().users || [])) {
    if (!user || !user.callActive || !user.callSchedule) continue;
    const sch = user.callSchedule;
    if (['done', 'stopped'].includes(sch.status)) { user.callActive = false; changed = true; continue; }
    if (sch.status === 'calling') { if (salesSched.releaseIfStuck(user, now, 20)) changed = true; continue; }
    const due = salesSched.dueForCall(user, scfg, now);
    if (due.deferred) { changed = true; continue; }
    if (!due.due) continue;
    const resume = (sch.callbacks || 0) > 0 ? salesAgent.CALL_GOALS.callback.prompt : '';
    try { await placeSalesClientCall(user, { kind: (sch.callbacks || 0) > 0 ? 'callback' : 'retry', resumePrompt: resume }); changed = true; } catch (_) {}
  }
  if (changed) save();
}
setInterval(() => {
  if (_salesTickBusy) return; _salesTickBusy = true;
  Promise.resolve().then(salesLeadsTick).catch(e => console.error('[sales-scheduler]', e.message)).finally(() => { _salesTickBusy = false; });
}, 45000);
