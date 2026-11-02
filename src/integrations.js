'use strict';
// Связка внешних сервисов: Resend (email), SMSAPI (SMS), Vapi.ai (ИИ-звонки),
// ElevenLabs (голос), Zadarma (виртуальный номер / телефония).
// Ключи хранятся в settings.integrations пользователя; пока ключ не задан —
// соответствующий канал просто неактивен (isConfigured=false), портал работает как раньше.
// Планируемые сценарии ИИ-звонков: приглашение пройти анкету/тесты, наведение справок
// у прошлых работодателей — вызываются через startCall({task, ...}).

const crypto = require('crypto');

// Универсальное правило: попал на автоответчик/голосовую почту → сразу завершить звонок, ничего не наговаривая.
const VOICEMAIL_RULE = 'КРИТИЧЕСКИ ВАЖНО ПРО АВТООТВЕТЧИК: если в начале звучит записанное приветствие, длинная непрерывная реплика без пауз для тебя, гудок/сигнал «бип», просьба оставить сообщение после сигнала, музыка ожидания, автоматическое меню (IVR) или тишина вместо живого человека — это НЕ живой собеседник, а голосовая почта/автоответчик. ВАЖНО: приветствие автоответчика может быть НА ЛЮБОМ ЯЗЫКЕ (например, польском или английском), даже если ты ведёшь звонок по-русски — номер может быть в другой стране. Распознавай автоответчик по СМЫСЛУ на любом языке (напр. польское «poczta głosowa / zostaw wiadomość / nagraj po sygnale», английское «leave a message after the beep»). В этом случае НЕМЕДЛЕННО заверши звонок (вызови функцию завершения звонка), НЕ говори ничего и НЕ оставляй сообщений. Не пытайся вести диалог с записью. ';

// Признаки того, что попали на голосовую почту/автоответчик (ru/pl/en) — по транскрипту.
const VM_RX = /(оставьте|оставить|запишите|запиш(и|ите)).{0,20}сообщени|после\s+(звукового\s+)?сигнал|автоответчик|голосов\S*\s+почт|абонент\s+(недоступен|временно)|не\s+может\s+прин|zostaw\s+wiadomo|nagra\S+\s+wiadomo|po\s+sygnale|automatyczn\S+\s+sekretar|poczt\S*\s+głosow|niedostępn|leave\s+a\s+message|after\s+the\s+(tone|beep)|voice\s?mail|not\s+available|record\s+your\s+message|please\s+leave/i;
function looksLikeVoicemail(transcript) { return VM_RX.test(String(transcript || '')); }

// Признаки просьбы «не звонить» — слова кандидата ИЛИ ответ нашего ИИ (обещает не звонить/удалить контакт). ru/pl/en.
const OPTOUT_RX = /не\s+(звони|звоните)|не\s+буду.{0,14}звонить|(больше\s+)?не\s+(надо|нужно|стоит)\s+(мне\s+)?звонить|не\s+беспоко|уже\s+звонили|это\s+спам|отстаньте|удал\S+\s+(ваш\s+)?контакт|удал\S+\s+из\s+обзвон|proszę\s+(już\s+)?nie\s+dzwoni|nie\s+dzwońcie|to\s+spam|już\s+dzwonili|(please\s+)?(do\s+not|don'?t)\s+call|stop\s+calling|already\s+called|remove\s+(me|my)\b/i;
function looksLikeOptOut(transcript) { return OPTOUT_RX.test(String(transcript || '')); }
function optOutFromData(sd) {
  if (!sd || typeof sd !== 'object') return false;
  if (sd.do_not_call === true) return true;
  if (sd.user_consent_to_call_again && /^(no|false|нет)$/i.test(String(sd.user_consent_to_call_again))) return true;
  if (sd.do_not_call_again === true || sd.opt_out === true) return true;
  return false;
}
// Статус обзвона: единый итог звонка после анализа разговора.
function deriveCallStatus(o, summary) {
  const sm = String(summary || '');
  const reason = (sm.match(/ПРИЧИНА:\s*([^\n]+)/i) || [])[1];
  const cleanReason = reason && !/^[—\-\s]*$/.test(reason) ? reason.trim() : null;
  if (o.voicemail) return { callStatus: 'Не дозвонились (автоответчик)', statusReason: null };
  if (o.noAnswer) return { callStatus: 'Не дозвонились', statusReason: null };
  if (o.doNotCall) return { callStatus: 'Просил не звонить', statusReason: cleanReason };
  if (o.callbackRequested) return { callStatus: 'Договорились о перезвоне', statusReason: o.callbackWhen || cleanReason };
  const st = (sm.match(/СТАТУС:\s*([^\n]+)/i) || [])[1];
  if (st) return { callStatus: st.trim(), statusReason: cleanReason };
  if (!o.transcript || String(o.transcript).trim().length < 40) return { callStatus: 'Не удалось поговорить', statusReason: null };
  return { callStatus: 'Поговорили', statusReason: cleanReason };
}

const LANG_NAME = { ru: 'русском', pl: 'польском', en: 'английском', uk: 'украинском', de: 'немецком' };
// Правило языка: вести на языке заявки; если кандидат отвечает на другом языке — продолжать на языке заявки, но зафиксировать язык кандидата.
function languageRule(language) {
  const L = LANG_NAME[language] || 'русском';
  return `ЯЗЫК РАЗГОВОРА: веди беседу на ${L} языке — это язык заявки. Если кандидат отвечает на ДРУГОМ языке (например, украинском, польском, английском), НЕ переходи на его язык — вежливо продолжай на ${L}. При этом обязательно отметь в итоге, на каком языке фактически говорил кандидат, если он отличается от ${L}. ИМЕНА, а также НАЗВАНИЯ ДОЛЖНОСТЕЙ и КОМПАНИЙ произноси на языке разговора с естественным ударением: если записаны в другом алфавите/языке (например латиницей или по-польски в русском разговоре) — переводи или произноси корректно (Denys→Денис, «Kierownik robót»→«руководитель работ»), НЕ читай по буквам и не по-английски. Не вставляй иностранные слова (по-русски — «рекрутёр», не «recruiter»). ЗАВЕРШЕНИЕ: как только попрощались С ОБЕИХ СТОРОН — СРАЗУ заверши звонок функцией завершения, не держи линию. `;
}
// Правило реакции на «нет»/отказ: НЕ вешать трубку сразу — до двух мягких попыток понять причину, затем действовать по ситуации.
const OPT_OUT_RULE = 'РЕАКЦИЯ НА «НЕТ»/ОТКАЗ (очень важно): если на вопрос «удобно ли говорить» или по ходу разговора кандидат отвечает «нет», колеблется или отказывается — НЕ вешай трубку сразу и НЕ считай это автоматически отказом. Мягко выясни причину, максимум В ДВА ПОДХОДА: (подход 1) открытый вопрос без вариантов (например: «Подскажите, а почему?» / «Что именно не подходит?») — дай кандидату ответить своими словами; (подход 2) если ответ размытый и причина всё ещё не ясна («просто не хочу», «неинтересно») — ещё ОДИН раз мягко уточни, что именно смущает (например: «Понимаю вас. Подскажите, дело в условиях, графике или самой сфере?»). Больше двух уточнений НЕ делай; если кандидат не хочет отвечать — не настаивай. Затем действуй по ситуации: '
  + '(1) НЕУДОБНО СЕЙЧАС (занят, за рулём, не вовремя) — не дави. ОБЯЗАТЕЛЬНО скажи, что ТЫ САМА перезвонишь в удобное время, и уточни КОНКРЕТНО, когда удобно (день и примерное время). Если кандидат говорит «я сам перезвоню / я вас наберу» — вежливо, но чётко объясни, что удобнее, если перезвонишь ты сама (входящие звонки мы не принимаем), и ВСЁ РАВНО добейся конкретного времени для звонка. НЕ соглашайся просто ждать звонка от кандидата и не прощайся, пока не уточнил время. Затем поблагодари и попрощайся. Это НЕ отказ — мы перезвоним. '
  + '(2) НЕ ИНТЕРЕСНА вакансия (уже нашёл работу, не хочет работать в этой сфере, не устраивают условия и т.п. — запомни, что именно назвал кандидат) — поблагодари за уделённое время, скажи, что не будешь больше беспокоить по этой вакансии, и вежливо заверши звонок. '
  + '(3) ПРОСИТ БОЛЬШЕ НЕ ЗВОНИТЬ, раздражён, называет это спамом или говорит, что с ним уже связывались и просил прекратить — искренне извинись за беспокойство, ОДИН раз мягко уточни причину (если ещё не назвал), пообещай удалить контакт из обзвона и больше не звонить, вежливо заверши звонок. '
  + 'Ни в одном случае не уговаривай и не настаивай. Заверши звонок функцией завершения, когда вопрос исчерпан. ';
// Универсальные поля отчёта из любого звонка.
function withUniversalFields(schema) {
  const extra = {
    spoken_language: { type: 'string', description: 'Язык, на котором ФАКТИЧЕСКИ говорил кандидат, если он ОТЛИЧАЕТСЯ от языка звонка (например: "украинский"). Оставь пустым, если кандидат говорил на языке звонка.' },
    do_not_call: { type: 'boolean', description: 'true ТОЛЬКО если кандидат прямо просил больше ему не звонить, был против звонков, назвал это спамом или просил прекратить. НЕ ставь true, если ему просто сейчас неудобно говорить.' },
    already_contacted: { type: 'boolean', description: 'true, если кандидат сказал, что с ним уже связывались или уже звонили по этому вопросу.' },
    callback_requested: { type: 'boolean', description: 'true, если кандидату сейчас неудобно и он согласен, чтобы перезвонили позже.' },
    callback_when: { type: 'string', description: 'Когда кандидат просил перезвонить (как он это сказал, например «завтра после обеда», «вечером»). Пусто, если перезвон не обсуждали.' },
  };
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: { ...extra } };
  return { ...schema, properties: { ...(schema.properties || {}), ...extra } };
}

// Описание провайдеров: какие поля нужны и где взять ключ (показывается в UI).
const PROVIDERS = {
  resend: {
    title: 'Resend', purpose_ru: 'Отправка e-mail кандидатам (приглашения на тесты, статусы).',
    fields: [
      { key: 'apiKey', label: 'API Key', secret: true, hint: 'resend.com → API Keys (re_…)' },
      { key: 'from', label: 'From (отправитель)', secret: false, hint: 'например, HR PRO AI <hr@ваш-домен.com> — домен должен быть верифицирован в Resend' },
    ],
  },
  smsapi: {
    title: 'SMSAPI', purpose_ru: 'SMS кандидатам (ссылки на тесты, напоминания).',
    fields: [
      { key: 'token', label: 'OAuth Token', secret: true, hint: 'smsapi.pl / smsapi.com → API Tokens' },
      { key: 'from', label: 'Имя отправителя', secret: false, hint: 'зарегистрированное поле «от кого» (например, Info)' },
      { key: 'endpoint', label: 'Endpoint', secret: false, hint: 'https://api.smsapi.pl (PL) или https://api.smsapi.com (COM); по умолчанию PL' },
    ],
  },
  vapi: {
    title: 'Vapi.ai', purpose_ru: 'ИИ-звонки: приглашение пройти анкету/тесты, наведение справок у прошлых работодателей.',
    fields: [
      { key: 'apiKey', label: 'Private API Key', secret: true, hint: 'dashboard.vapi.ai → Organization → API Keys' },
      { key: 'phoneNumberId', label: 'Phone Number ID', secret: false, hint: 'ID номера в Vapi (импортируйте SIP-номер Zadarma в Vapi → Phone Numbers)' },
      { key: 'assistantId', label: 'Assistant ID (опционально)', secret: false, hint: 'готовый ассистент; если пусто — создаётся временный с голосом ElevenLabs' },
    ],
  },
  elevenlabs: {
    title: 'ElevenLabs', purpose_ru: 'Голос для ИИ-звонков (озвучка Vapi через 11labs).',
    fields: [
      { key: 'apiKey', label: 'API Key', secret: true, hint: 'elevenlabs.io → Profile → API Keys (xi-…)' },
      { key: 'voiceId', label: 'Voice ID', secret: false, hint: 'ID голоса из Voice Library (например, для русского/польского)' },
    ],
  },
  zadarma: {
    title: 'Zadarma', purpose_ru: 'Виртуальный номер и SIP для исходящих звонков (подключается к Vapi как SIP-транк).',
    fields: [
      { key: 'apiKey', label: 'API Key', secret: true, hint: 'my.zadarma.com → Настройки → API' },
      { key: 'apiSecret', label: 'API Secret', secret: true, hint: 'там же, рядом с ключом' },
      { key: 'number', label: 'Виртуальный номер', secret: false, hint: 'номер в формате +48…, используется как Caller ID' },
    ],
  },
};

// Глобальная конфигурация (без UI в портале): файл integrations.config.json в корне проекта
// и/или переменные окружения. Пример файла:
// { "resend": { "apiKey": "re_...", "from": "HR <hr@domain.com>" },
//   "smsapi": { "token": "...", "from": "Info" },
//   "vapi": { "apiKey": "...", "phoneNumberId": "...", "assistantId": "" },
//   "elevenlabs": { "apiKey": "xi-...", "voiceId": "..." },
//   "zadarma": { "apiKey": "...", "apiSecret": "...", "number": "+48..." } }
// Env-переменные (перекрывают файл): RESEND_API_KEY, RESEND_FROM, SMSAPI_TOKEN, SMSAPI_FROM,
// VAPI_API_KEY, VAPI_PHONE_NUMBER_ID, VAPI_ASSISTANT_ID, ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID,
// ZADARMA_API_KEY, ZADARMA_API_SECRET, ZADARMA_NUMBER.
const fs = require('fs');
const path = require('path');
let GLOBAL = {};
try { GLOBAL = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'integrations.config.json'), 'utf8')); } catch (_) { GLOBAL = {}; }
const ENV_MAP = {
  resend: { apiKey: 'RESEND_API_KEY', from: 'RESEND_FROM' },
  smsapi: { token: 'SMSAPI_TOKEN', from: 'SMSAPI_FROM', endpoint: 'SMSAPI_ENDPOINT' },
  vapi: { apiKey: 'VAPI_API_KEY', phoneNumberId: 'VAPI_PHONE_NUMBER_ID', assistantId: 'VAPI_ASSISTANT_ID' },
  elevenlabs: { apiKey: 'ELEVENLABS_API_KEY', voiceId: 'ELEVENLABS_VOICE_ID' },
  zadarma: { apiKey: 'ZADARMA_API_KEY', apiSecret: 'ZADARMA_API_SECRET', number: 'ZADARMA_NUMBER' },
};
function cfgOf(settings, provider) {
  // приоритет слоёв: файл < env < глобальные настройки портала (админка) < настройки клиента
  const out = Object.assign({}, GLOBAL[provider] || {});
  Object.entries(ENV_MAP[provider] || {}).forEach(([k, env]) => { if (process.env[env]) out[k] = process.env[env]; });
  try {
    const gi = (require('./db').db().settings || {}).integrations || {};
    Object.entries(gi[provider] || {}).forEach(([k, v]) => { if (v !== '' && v != null) out[k] = v; });
  } catch (_) {}
  Object.entries(((settings && settings.integrations) || {})[provider] || {}).forEach(([k, v]) => { if (v !== '' && v != null) out[k] = v; });
  return out;
}
function isConfigured(settings, provider) {
  const c = cfgOf(settings, provider);
  const req = { resend: ['apiKey'], smsapi: ['token'], vapi: ['apiKey'], elevenlabs: ['apiKey'], zadarma: ['apiKey', 'apiSecret'] }[provider] || [];
  return req.every(k => c[k]);
}

async function http(url, opts) {
  const r = await fetch(url, opts);
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  if (!r.ok) {
    const msg = (json && (json.message || json.error || (json.errors && JSON.stringify(json.errors)))) || text.slice(0, 300) || ('HTTP ' + r.status);
    const e = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg)); e.status = r.status; throw e;
  }
  return json != null ? json : text;
}

// ---------- Resend: e-mail ----------
// ---------- Дизайн-обёртка письма (единый шаблон HR PRO AI для всех писем) ----------
const EMAIL_I18N = {
  ru: { eyebrow: 'Уведомление', tagline: 'Технология, которая чувствует людей', help: 'Помощь', privacy: 'Конфиденциальность', terms: 'Условия', unsub: 'Отписаться',
    legal: 'Вы получили это письмо, потому что участвуете в подборе через платформу HR PRO AI. HR PRO AI sp. z o.o., ul. Prosta 51, 00-838 Warszawa.' },
  pl: { eyebrow: 'Powiadomienie', tagline: 'Technologia, która czuje ludzi', help: 'Pomoc', privacy: 'Prywatność', terms: 'Regulamin', unsub: 'Wypisz się',
    legal: 'Otrzymujesz tę wiadomość, ponieważ bierzesz udział w rekrutacji przez platformę HR PRO AI. HR PRO AI sp. z o.o., ul. Prosta 51, 00-838 Warszawa.' },
  en: { eyebrow: 'Notification', tagline: 'Technology that reads people', help: 'Help', privacy: 'Privacy', terms: 'Terms', unsub: 'Unsubscribe',
    legal: 'You received this email because you are part of a hiring process on the HR PRO AI platform. HR PRO AI sp. z o.o., ul. Prosta 51, 00-838 Warsaw, Poland.' },
};
const LOGO_SVG = (stroke, w) => `<svg viewBox="0 0 64 64" fill="none" style="width:${w}px;height:${w}px;vertical-align:middle"><path d="M32 4 56 18 56 46 32 60 8 46 8 18Z" stroke="${stroke}" stroke-width="2.6" stroke-linejoin="round" opacity=".92"/><line x1="33" y1="31" x2="22" y2="25" stroke="${stroke}" stroke-width="2.2" stroke-linecap="round"/><line x1="33" y1="31" x2="41" y2="21" stroke="${stroke}" stroke-width="2.2" stroke-linecap="round"/><line x1="33" y1="31" x2="46" y2="35" stroke="${stroke}" stroke-width="2.2" stroke-linecap="round"/><line x1="33" y1="31" x2="29" y2="45" stroke="${stroke}" stroke-width="2.2" stroke-linecap="round"/><circle cx="22" cy="25" r="3.2" stroke="${stroke}" stroke-width="1.8"/><circle cx="41" cy="21" r="3.4" stroke="${stroke}" stroke-width="1.8"/><circle cx="46" cy="35" r="3" stroke="${stroke}" stroke-width="1.8"/><circle cx="29" cy="45" r="2.8" stroke="${stroke}" stroke-width="1.8"/><circle cx="33" cy="31" r="4.2" fill="#FF7A5C"/></svg>`;
function wrapEmailHtml(opts) {
  const o = opts || {};
  const L = EMAIL_I18N[o.lang] || EMAIL_I18N.ru;
  const base = (o.baseUrl || '').replace(/\/+$/, '');
  const headline = o.headline || o.subject || '';
  const eyebrow = o.eyebrow || L.eyebrow;
  const helpUrl = 'mailto:info@hr-pro.ai';
  const privacyUrl = base + '/privacy?lang=' + (o.lang || 'ru');
  const termsUrl = base + '/terms?lang=' + (o.lang || 'ru');
  const unsubUrl = o.unsubUrl || (base + '/unsubscribe');
  const neural = `<svg viewBox="0 0 320 120" preserveAspectRatio="none" style="position:absolute;right:0;top:0;height:100%;width:60%;opacity:.5"><g stroke="rgba(150,140,255,.5)" stroke-width="1" fill="none"><line x1="60" y1="30" x2="150" y2="60"/><line x1="150" y1="60" x2="240" y2="28"/><line x1="150" y1="60" x2="210" y2="100"/><line x1="150" y1="60" x2="90" y2="98"/><line x1="240" y1="28" x2="300" y2="66"/></g><g fill="rgba(180,170,255,.75)"><circle cx="60" cy="30" r="3"/><circle cx="240" cy="28" r="3.4"/><circle cx="210" cy="100" r="2.8"/><circle cx="90" cy="98" r="2.6"/><circle cx="300" cy="66" r="3"/></g><circle cx="150" cy="60" r="5" fill="#FF7A5C"/></svg>`;
  const cta = o.ctaLabel && o.ctaUrl ? `<div style="text-align:center;margin:6px 0 26px"><a href="${o.ctaUrl}" style="display:inline-block;font-family:Manrope,Arial,sans-serif;font-weight:700;font-size:15px;color:#fff;padding:15px 40px;border-radius:13px;background:linear-gradient(135deg,#8b6cff,#6f97ff);text-decoration:none">${o.ctaLabel}</a>${o.ctaNote ? `<div style="font-size:12px;color:#6b7492;margin-top:12px">${o.ctaNote}</div>` : ''}</div>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"></head>
<body style="margin:0;background:#05060d;font-family:Inter,Arial,system-ui,sans-serif">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#05060d;padding:28px 12px"><tr><td align="center">
<table role="presentation" cellpadding="0" cellspacing="0" style="max-width:660px;width:100%;border-collapse:collapse;background:#0d1024;border:1px solid rgba(255,255,255,.08);border-radius:18px;overflow:hidden">
  <tr><td style="position:relative;overflow:hidden;padding:34px 40px 30px;background:radial-gradient(ellipse 80% 130% at 78% 0%,rgba(139,108,255,.28),transparent 62%),linear-gradient(160deg,#141634,#0a0b1c)">
    ${neural}
    <div style="position:relative;display:inline-block">${LOGO_SVG('#fff', 30)} <span style="font-family:Manrope,Arial,sans-serif;font-weight:800;font-size:16px;color:#fff;letter-spacing:-.01em;vertical-align:middle">HR&nbsp;PRO&nbsp;AI</span></div>
    <div style="position:relative;margin-top:22px">
      <span style="display:inline-block;font-family:'JetBrains Mono',monospace;font-size:10.5px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#b7a8ff">${eyebrow}</span>
      <div style="font-family:Manrope,Arial,sans-serif;font-weight:800;font-size:24px;line-height:1.25;letter-spacing:-.02em;color:#fff;margin:10px 0 0;max-width:440px">${headline}</div>
    </div>
  </td></tr>
  <tr><td style="padding:30px 40px 6px;font-size:14.5px;line-height:1.62;color:#c3cbe4">
    ${o.bodyHtml || ''}
    ${cta}
  </td></tr>
  <tr><td style="padding:22px 40px 30px;background:rgba(0,0,0,.22);border-top:1px solid rgba(255,255,255,.06)">
    <div style="margin-bottom:12px">${LOGO_SVG('#8b93ad', 20)} <span style="font-family:Manrope,Arial,sans-serif;font-weight:700;font-size:13px;color:#c3cbe4;vertical-align:middle">HR PRO AI</span> <span style="font-size:12px;color:#6b7492">· ${L.tagline}</span></div>
    <p style="font-size:11.5px;line-height:1.6;color:#6b7492;margin:0 0 10px;max-width:460px">${L.legal}</p>
    <div style="font-size:11.5px">
      <a href="${helpUrl}" style="color:#8b93ad;text-decoration:none;margin-right:16px">${L.help}</a>
      <a href="${privacyUrl}" style="color:#8b93ad;text-decoration:none;margin-right:16px">${L.privacy}</a>
      <a href="${termsUrl}" style="color:#8b93ad;text-decoration:none;margin-right:16px">${L.terms}</a>
      <a href="${unsubUrl}" style="color:#8b93ad;text-decoration:none">${L.unsub}</a>
    </div>
  </td></tr>
</table></td></tr></table></body></html>`;
}

async function sendEmail(settings, { to, subject, html, text, lang, baseUrl, unsubUrl, eyebrow, headline, ctaLabel, ctaUrl, ctaNote, raw }) {
  const c = cfgOf(settings, 'resend');
  if (!c.apiKey) return { skipped: true, reason: 'Resend не настроен' };
  const body = { from: c.from || 'HR PRO AI <info@hr-pro.ai>', to: Array.isArray(to) ? to : [to], subject: subject || '' };
  // Оборачиваем содержимое в единый дизайн письма HR PRO AI (если не raw)
  if (!raw) {
    const bodyHtml = html || (text ? String(text).replace(/\n/g, '<br>') : '');
    body.html = wrapEmailHtml({ lang, baseUrl, unsubUrl, subject, eyebrow, headline, ctaLabel, ctaUrl, ctaNote, bodyHtml });
  } else if (html) body.html = html; else body.text = text || '';
  const d = await http('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: 'Bearer ' + c.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { ok: true, id: d && d.id };
}

// ---------- SMSAPI: SMS ----------
async function sendSms(settings, { to, message }) {
  const c = cfgOf(settings, 'smsapi');
  if (!c.token) return { skipped: true, reason: 'SMSAPI не настроен' };
  const base = (c.endpoint || 'https://api.smsapi.pl').replace(/\/+$/, '');
  const params = new URLSearchParams({ to: String(to).replace(/[^\d+]/g, ''), message: String(message || '').slice(0, 800), format: 'json', encoding: 'utf-8' });
  // Имя отправителя SMS. По умолчанию — HR-PRO.AI (должно быть зарегистрировано как «поле от» в кабинете SMSAPI).
  params.set('from', c.from || 'HR-PRO.AI');
  const d = await http(base + '/sms.do', {
    method: 'POST', headers: { Authorization: 'Bearer ' + c.token, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (d && d.error) throw new Error('SMSAPI: ' + (d.message || d.error));
  return { ok: true, count: d && d.count };
}

// ---------- ElevenLabs: голос ----------
async function listVoices(settings) {
  const c = cfgOf(settings, 'elevenlabs');
  if (!c.apiKey) return { skipped: true, reason: 'ElevenLabs не настроен' };
  const d = await http('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': c.apiKey } });
  return { ok: true, voices: (d.voices || []).map(v => ({ id: v.voice_id, name: v.name })) };
}

// ---------- Vapi.ai: ИИ-звонок ----------
// Номер в E.164 (Vapi отклоняет иное): 9 цифр без кода → польский +48, 00XX → +XX, иначе + и цифры.
function callE164(s) {
  const raw = String(s || '').trim();
  let d = raw.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9) return '+48' + d;
  return '+' + d;
}
// task — текст задания ассистенту (пригласить на анкету/тест, навести справки и т.п.)
// Опц.: structuredDataSchema + summaryPrompt — для сбора структурированного результата (референсы).
async function startCall(settings, { to, task, firstMessage, language, structuredDataSchema, summaryPrompt, maxDurationMin }) {
  const c = cfgOf(settings, 'vapi');
  if (!c.apiKey) return { skipped: true, reason: 'Vapi не настроен' };
  if (!c.phoneNumberId) throw new Error('Vapi: не указан Phone Number ID (импортируйте номер Zadarma в Vapi)');
  const el = cfgOf(settings, 'elevenlabs');
  const body = { phoneNumberId: c.phoneNumberId, customer: { number: callE164(to) } };
  // План разбора звонка: краткое резюме + извлечение структурированных ответов.
  // ВАЖНО: в messages плана нужно передать сам транскрипт через {{transcript}}, иначе Vapi вернёт пусто.
  const analysisPlan = {};
  if (summaryPrompt) analysisPlan.summaryPlan = {
    enabled: true,
    messages: [
      { role: 'system', content: summaryPrompt },
      { role: 'user', content: 'Транскрипт разговора:\n\n{{transcript}}' },
    ],
  };
  // Структурные данные извлекаем ВСЕГДА: к переданной схеме добавляем универсальные поля (язык кандидата, «не звонить», повторный контакт).
  analysisPlan.structuredDataPlan = {
    enabled: true,
    schema: withUniversalFields(structuredDataSchema),
    messages: [
      { role: 'system', content: 'Извлеки ответы из расшифровки звонка строго по JSON-схеме. Если на пункт не ответили — оставь поле пустым. Верни только данные по схеме.' },
      { role: 'user', content: 'Транскрипт разговора:\n\n{{transcript}}' },
    ],
  };
  // Запись разговора (обе стороны сведённого SIP-звонка) — mp3 для прослушивания в модалке «Звонки ИИ».
  const artifactPlan = { recordingEnabled: true, recordingFormat: 'mp3' };
  const maxDurationSeconds = Number.isFinite(+maxDurationMin) && +maxDurationMin > 0 ? Math.round(+maxDurationMin * 60) : null;
  if (c.assistantId) {
    body.assistantId = c.assistantId;
    body.assistantOverrides = { artifactPlan };
    if (maxDurationSeconds) body.assistantOverrides.maxDurationSeconds = maxDurationSeconds;
    if (task) body.assistantOverrides.variableValues = { task };
  } else {
    // Временный ассистент: GPT-4o mini + голос ElevenLabs (если настроен)
    body.assistant = {
      model: { provider: 'openai', model: 'gpt-4o-mini', messages: [{ role: 'system', content: VOICEMAIL_RULE + languageRule(language) + OPT_OUT_RULE + 'Ты — вежливый HR-ассистент компании. Говори кратко и по делу. Задание: ' + (task || 'тестовый звонок — поздоровайся и попрощайся.') }] },
      firstMessage: firstMessage || 'Здравствуйте! Это ассистент отдела подбора персонала.',
      transcriber: { provider: 'deepgram', model: 'nova-2', language: language || 'ru' },
      endCallFunctionEnabled: true,
      endCallPhrases: ['до свидания', 'всего доброго', 'всего хорошего', 'хорошего дня', 'до связи', 'goodbye', 'have a nice day', 'do widzenia', 'wszystkiego dobrego', 'miłego dnia'],
    };
    // Голос агента по языку звонка (ElevenLabs Voice ID). Свой voiceId в конфиге переопределяет карту.
    // Только premade-голоса ElevenLabs (Sarah): library-голоса на Free-плане дают 402 → Vapi роняет звонок.
    const VOICE_BY_LANG = { ru: 'EXAVITQu4vr4xnSDxMaL', pl: 'EXAVITQu4vr4xnSDxMaL', en: 'EXAVITQu4vr4xnSDxMaL' };
    const vlang = language === 'de' ? 'en' : (VOICE_BY_LANG[language] ? language : 'ru');
    // Аварийный выключатель 11labs (при нерабочем ключе в Vapi-credential звонки падают voice-failed → azure).
    const ELEVEN_OFF = false;
    if (el.apiKey && !ELEVEN_OFF) body.assistant.voice = { provider: '11labs', voiceId: el.voiceId || VOICE_BY_LANG[vlang], model: 'eleven_multilingual_v2' };
    else body.assistant.voice = { provider: 'azure', voiceId: (language === 'pl' ? 'pl-PL-AgnieszkaNeural' : language === 'en' ? 'en-US-JennyNeural' : 'ru-RU-SvetlanaNeural') };
    if (Object.keys(analysisPlan).length) body.assistant.analysisPlan = analysisPlan;
    body.assistant.artifactPlan = artifactPlan;
    if (maxDurationSeconds) body.assistant.maxDurationSeconds = maxDurationSeconds;
  }
  // Детект автоответчика/голосовой почты: попали на voicemail → модель сама вешает трубку (endCallFunctionEnabled + VOICEMAIL_RULE),
  // voicemailMessage не задаём. Аудио-детект provider 'vapi' (BYO-SIP Zadarma) настроен на раннее срабатывание.
  const vmDetect = { provider: 'vapi', backoffPlan: { maxRetries: 10, startAtSeconds: 2, frequencySeconds: 2.5 } };
  if (body.assistantOverrides) { body.assistantOverrides.voicemailDetection = vmDetect; body.assistantOverrides.endCallFunctionEnabled = true; }
  if (body.assistant) body.assistant.voicemailDetection = vmDetect;
  const d = await http('https://api.vapi.ai/call', {
    method: 'POST', headers: { Authorization: 'Bearer ' + c.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { ok: true, callId: d && d.id, status: d && d.status };
}
// Забрать состояние/результат звонка по id (для сбора референсов после завершения).
async function getCall(settings, callId) {
  const c = cfgOf(settings, 'vapi');
  if (!c.apiKey) return { skipped: true, reason: 'Vapi не настроен' };
  const d = await http('https://api.vapi.ai/call/' + encodeURIComponent(callId), { headers: { Authorization: 'Bearer ' + c.apiKey } });
  const a = (d && d.analysis) || {};
  const art = (d && d.artifact) || {};
  const rec = art.recording || {};
  const recordingUrl = art.presignedStereoUrl || art.presignedMonoUrl || d.recordingUrl || art.recordingUrl || (rec.mono && rec.mono.combinedUrl) || rec.stereoUrl || art.stereoRecordingUrl || null;
  const startedAt = d.startedAt || null, endedAt = d.endedAt || null;
  const durationSec = (startedAt && endedAt) ? Math.max(0, Math.round((new Date(endedAt) - new Date(startedAt)) / 1000)) : (d.durationSeconds || null);
  const endedReason = d && d.endedReason;
  const transcript = (d && d.transcript) || (art.transcript) || null;
  const voicemail = /voicemail/i.test(String(endedReason || '')) || looksLikeVoicemail(transcript);
  const sd = a.structuredData || null;
  const doNotCall = !voicemail && (optOutFromData(sd) || looksLikeOptOut(transcript));
  const base = {
    ok: true, id: d && d.id, status: d && d.status, endedReason,
    noAnswer: isNoAnswer(endedReason) || voicemail, voicemail,
    doNotCall, spokenLanguage: (sd && (sd.spoken_language || sd.candidate_language)) || null, alreadyContacted: !!(sd && (sd.already_contacted || sd.was_contacted_before)),
    callbackRequested: !!(sd && sd.callback_requested), callbackWhen: (sd && sd.callback_when) || null,
    customerNumber: (d && d.customer && d.customer.number) || null,
    transcript, summary: a.summary || null, structuredData: sd,
    recordingUrl, startedAt, endedAt, durationSec,
  };
  const cs = deriveCallStatus(base, a.summary);
  base.callStatus = cs.callStatus; base.statusReason = cs.statusReason;
  return base;
}
// Исход «не дозвонился» (как будто не взяли трубку): голосовая почта, нет ответа, занято, отклонён.
function isNoAnswer(endedReason) {
  return /voicemail|no-answer|did-not-answer|customer-busy|\bbusy\b|no-?answer|not-?answer|rejected|declined/i.test(String(endedReason || ''));
}
async function vapiPing(settings) {
  const c = cfgOf(settings, 'vapi');
  if (!c.apiKey) return { skipped: true, reason: 'Vapi не настроен' };
  const d = await http('https://api.vapi.ai/assistant?limit=1', { headers: { Authorization: 'Bearer ' + c.apiKey } });
  return { ok: true, assistants: Array.isArray(d) ? d.length : 0 };
}

// ---------- Zadarma: подпись запросов и проверка ----------
function zadarmaAuth(method, params, key, secret) {
  const qs = new URLSearchParams(Object.entries(params).sort((a, b) => a[0].localeCompare(b[0]))).toString();
  const md5 = crypto.createHash('md5').update(qs).digest('hex');
  const sign = crypto.createHmac('sha1', secret).update(method + qs + md5).digest('hex');
  return { qs, header: key + ':' + Buffer.from(sign).toString('base64') };
}
async function zadarmaRequest(settings, method, params) {
  const c = cfgOf(settings, 'zadarma');
  if (!c.apiKey || !c.apiSecret) return { skipped: true, reason: 'Zadarma не настроена' };
  const { qs, header } = zadarmaAuth(method, params || {}, c.apiKey, c.apiSecret);
  const d = await http('https://api.zadarma.com' + method + (qs ? '?' + qs : ''), { headers: { Authorization: header } });
  if (d && d.status === 'error') throw new Error('Zadarma: ' + (d.message || 'ошибка'));
  return d;
}
async function zadarmaBalance(settings) {
  const d = await zadarmaRequest(settings, '/v1/info/balance/', {});
  if (d.skipped) return d;
  return { ok: true, balance: d.balance, currency: d.currency };
}

// Ключи OAuth-приложения видеосервиса (уровень портала, не клиента): файл videoOAuth.<platform>
// или env ZOOM_/GOOGLE_/MS_OAUTH_CLIENT_ID|SECRET. Возвращает { clientId, clientSecret } или null.
const VID_ENV = {
  zoom: { clientId: 'ZOOM_OAUTH_CLIENT_ID', clientSecret: 'ZOOM_OAUTH_CLIENT_SECRET' },
  google: { clientId: 'GOOGLE_OAUTH_CLIENT_ID', clientSecret: 'GOOGLE_OAUTH_CLIENT_SECRET' },
  teams: { clientId: 'MS_OAUTH_CLIENT_ID', clientSecret: 'MS_OAUTH_CLIENT_SECRET' },
};
function videoOAuthApp(platform) {
  const out = Object.assign({}, (GLOBAL.videoOAuth || {})[platform] || {});
  Object.entries(VID_ENV[platform] || {}).forEach(([k, env]) => { if (process.env[env]) out[k] = process.env[env]; });
  return (out.clientId && out.clientSecret) ? { clientId: out.clientId, clientSecret: out.clientSecret } : null;
}

module.exports = { PROVIDERS, cfgOf, isConfigured, sendEmail, wrapEmailHtml, sendSms, listVoices, startCall, getCall, isNoAnswer, looksLikeVoicemail, vapiPing, zadarmaBalance, zadarmaRequest, videoOAuthApp };
