#!/usr/bin/env node
'use strict';
/*
 * Stremio AI Arabic Subtitles
 * - Finds an existing English subtitle (OpenSubtitles -> SubDL -> Wyzie),
 *   translates it to Arabic with an OpenAI-compatible AI API, serves SRT.
 * - Embedded subtitles: extracts a text subtitle stream from a direct
 *   video URL with ffprobe/ffmpeg (streaming, no full download), translates it.
 * No external dependencies. Node >= 18 (global fetch).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn, execFile } = require('child_process');
const dns = require('dns').promises;
const net = require('net');

const PORT = parseInt(process.env.PORT || '7000', 10);
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
const USER_AGENT = 'StremioAiArabicSubtitles v1.3';
const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
const BITMAP_SUB_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);

fs.mkdirSync(CACHE_DIR, { recursive: true });
const memoryCache = new Map();
const inFlight = new Map();

// ---------------------------------------------------------------- config
function envConfig() {
  return {
    opensubtitlesApiKey: process.env.OPENSUBTITLES_API_KEY || '',
    opensubtitlesUsername: process.env.OPENSUBTITLES_USERNAME || '',
    opensubtitlesPassword: process.env.OPENSUBTITLES_PASSWORD || '',
    subdlApiKey: process.env.SUBDL_API_KEY || '',
    wyzieApiKey: process.env.WYZIE_API_KEY || '',
    aiApiKey: process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '',
    aiBaseUrl: process.env.AI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai',
    aiModel: process.env.AI_MODEL || 'gemini-3.5-flash-lite',
    aiFallbackModel: process.env.AI_FALLBACK_MODEL || 'gemini-3.1-flash-lite',
    aiRetryBaseMs: parseInt(process.env.AI_RETRY_BASE_MS || '2000', 10),
    glossary: process.env.GLOSSARY || '',
  };
}
function decodeConfig(segment) {
  if (!segment) return {};
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    const obj = JSON.parse(json);
    return (obj && typeof obj === 'object') ? obj : {};
  } catch { return null; }
}
function mergeConfig(segment) {
  const fromUrl = decodeConfig(segment);
  if (fromUrl === null) return null;
  const cfg = { ...envConfig() };
  for (const [k, v] of Object.entries(fromUrl)) {
    if (typeof v === 'string' && v.trim()) cfg[k] = v.trim();
  }
  cfg.aiBaseUrl = (cfg.aiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '');
  cfg.aiModel = cfg.aiModel || 'gemini-3.5-flash-lite';
  cfg.aiFallbackModel = cfg.aiFallbackModel || 'gemini-3.1-flash-lite';
  if (!Number.isFinite(cfg.aiRetryBaseMs) || cfg.aiRetryBaseMs < 0) cfg.aiRetryBaseMs = 2000;
  return cfg;
}

// ---------------------------------------------------------------- SRT / ASS
function parseSrt(text) {
  const clean = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const cues = [];
  for (const block of clean.split(/\n\s*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx === -1) continue;
    const timing = lines[tIdx].trim().replace(/\./g, ',');
    const body = lines.slice(tIdx + 1).join('\n').trim();
    if (body) cues.push({ timing, text: body });
  }
  return cues;
}
function assTimeToSrt(t) {
  const m = t.trim().match(/(\d+):(\d{2}):(\d{2})\.(\d{2})/);
  if (!m) return null;
  const [, h, mi, s, cs] = m;
  return `${String(h).padStart(2, '0')}:${mi}:${s},${cs}0`;
}
function parseAss(text) {
  const cues = [];
  for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (!line.startsWith('Dialogue:')) continue;
    const parts = line.slice('Dialogue:'.length).split(',');
    if (parts.length < 10) continue;
    const start = assTimeToSrt(parts[1]);
    const end = assTimeToSrt(parts[2]);
    if (!start || !end) continue;
    const body = parts.slice(9).join(',')
      .replace(/\{[^}]*\}/g, '').replace(/\\N/g, '\n').replace(/\\h/g, ' ').trim();
    if (body) cues.push({ timing: `${start} --> ${end}`, text: body });
  }
  return cues;
}
function parseSubtitleText(text) {
  if (/^\s*\[Script Info\]/im.test(text) || /^Dialogue:/m.test(text)) return parseAss(text);
  return parseSrt(text);
}
function buildSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${c.timing}\n${c.text}`).join('\n\n') + '\n';
}
function decodeSubtitleBuffer(buf) {
  let text = new TextDecoder('utf-8').decode(buf);
  const bad = (text.match(/\uFFFD/g) || []).length;
  if (bad > 5) {
    try { text = new TextDecoder('windows-1252').decode(buf); } catch { /* keep utf-8 */ }
  }
  return text;
}

// ---------------------------------------------------------------- ZIP (SubDL)
function extractFromZip(buf, season, episode) {
  // Find End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error('الملف المضغوط من SubDL غير صالح');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count && off + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    entries.push({ name, method, compSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  const subs = entries.filter((e) => /\.(srt|ass|ssa|vtt)$/i.test(e.name));
  if (!subs.length) throw new Error('لا يوجد ملف ترجمة داخل أرشيف SubDL');
  let chosen = subs[0];
  if (season != null && episode != null) {
    const pat = new RegExp(`s0*${season}[ ._-]*e0*${episode}\\b|${season}x0*${episode}\\b`, 'i');
    chosen = subs.find((e) => pat.test(e.name)) || subs.sort((a, b) => b.compSize - a.compSize)[0];
  } else {
    chosen = subs.sort((a, b) => b.compSize - a.compSize)[0];
  }
  const lo = chosen.localOff;
  if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('بنية ZIP غير صالحة');
  const lNameLen = buf.readUInt16LE(lo + 26);
  const lExtraLen = buf.readUInt16LE(lo + 28);
  const dataStart = lo + 30 + lNameLen + lExtraLen;
  const comp = buf.subarray(dataStart, dataStart + chosen.compSize);
  const raw = chosen.method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
  return decodeSubtitleBuffer(raw);
}

// ---------------------------------------------------------------- HTTP helpers
async function fetchWithTimeout(url, options = {}, ms = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally { clearTimeout(timer); }
}
async function fetchJson(url, options, ms) {
  const res = await fetchWithTimeout(url, options, ms);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  if (!res.ok) {
    const msg = (json && (json.message || json.error)) || text.slice(0, 200) || res.statusText;
    throw new Error(`HTTP ${res.status}: ${msg}`);
  }
  return json;
}

// ---------------------------------------------------------------- sources
function parseStremioId(id) {
  const str = String(id);
  const m = str.match(/^(tt\d+)(?::(\d+):(\d+))?$/);
  if (m) return { imdbId: m[1], season: m[2] ? +m[2] : null, episode: m[3] ? +m[3] : null };
  const a = str.match(/^(kitsu|mal|anilist|tmdb|tvdb):(\d+)(?::(\d+))?(?::(\d+))?$/);
  if (a) {
    const hasSeason = a[4] != null;
    return { provider: a[1], providerId: a[2], season: hasSeason ? +a[3] : null, episode: hasSeason ? +a[4] : (a[3] ? +a[3] : null) };
  }
  return null;
}
// اسم العمل من اسم ملف الفيديو الذي يرسله Stremio في extra.filename.
// ملفات الأنمي/الدونغهوا تحمل غالباً الاسم الروماجي (Kyoufu Collector)
// بينما الكتالوج يعطي الاسم الإنجليزي (Horror Collector)، ومصادر الترجمة
// مفهرسة بأحدهما دون الآخر، فالبحث بالاسمين يرفع نسبة العثور كثيراً.
function titleFromFilename(filename) {
  if (!filename) return null;
  let s = String(filename).replace(/\.[a-z0-9]{2,4}$/i, '');
  s = s.replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' ');
  s = s.replace(/[._]+/g, ' ');
  // اقطع عند علامة الموسم/الحلقة أو رقم حلقة منفصل أو سنة أو جودة
  s = s.split(/\bS\d{1,2}E\d{1,3}\b/i)[0];
  s = s.split(/\s-\s*\d{1,4}\b/)[0];
  s = s.split(/\b(19|20)\d{2}\b/)[0];
  s = s.split(/\b(2160p|1080p|720p|480p|WEB|BluRay|HDTV|x26[45]|HEVC)\b/i)[0];
  s = s.replace(/\s+/g, ' ').replace(/[\s\-–—:]+$/, '').trim();
  return s.length >= 2 ? s : null;
}

async function resolveTitles(q) {
  const titles = [];
  const add = (t) => { if (t && !titles.some((x) => x.toLowerCase() === String(t).toLowerCase())) titles.push(String(t)); };
  add(titleFromFilename(q.filename));
  add(q.title);
  try {
    if (q.provider === 'kitsu') {
      const d = await fetchJson(`https://kitsu.io/api/edge/anime/${q.providerId}`, { headers: { Accept: 'application/vnd.api+json' } });
      const at = d && d.data && d.data.attributes;
      if (at) { add(at.titles && at.titles.en); add(at.titles && at.titles.en_jp); add(at.canonicalTitle); }
    } else if (q.provider === 'mal') {
      const d = await fetchJson(`https://api.jikan.moe/v4/anime/${q.providerId}`, {});
      if (d && d.data) { add(d.data.title_english); add(d.data.title); }
    } else if (q.provider === 'anilist') {
      const d = await fetchJson('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'query($id:Int){Media(id:$id){title{english romaji}}}', variables: { id: +q.providerId } }) });
      const t = d && d.data && d.data.Media && d.data.Media.title;
      if (t) { add(t.english); add(t.romaji); }
    }
  } catch { /* keep whatever titles we already have */ }
  if (titles.length) q.title = titles[0];
  return titles;
}

async function resolveTitle(q) {
  const titles = await resolveTitles(q);
  return titles[0] || null;
}

// Stremio يرسل في extraArgs بصمة ملف الفيديو نفسه: videoHash بصيغة
// OpenSubtitles moviehash (16 حرف hex: حجم الملف + مجموع أول وآخر 64KB)
// وvideoSize بالبايت. البحث بهما يطابق الترجمة المرفوعة مع هذا الملف بعينه،
// فيجد ترجمات الحلقات الجديدة قبل أن تُفهرس بالاسم أو معرف IMDb.
function normalizeVideoHash(hash) {
  const h = String(hash || '').trim().toLowerCase();
  return /^[0-9a-f]{16}$/.test(h) ? h : '';
}
function normalizeVideoSize(size) {
  const s = String(size || '').trim();
  return /^\d+$/.test(s) && Number(s) > 0 ? s : '';
}

async function fromOpenSubtitles(cfg, q) {
  if (!cfg.opensubtitlesApiKey) throw new Error('مفتاح OpenSubtitles غير مضبوط');
  const headers = { 'Api-Key': cfg.opensubtitlesApiKey, 'User-Agent': USER_AGENT, 'Content-Type': 'application/json' };
  // محاولات بحث مرتبة: بمعرف IMDb إن وجد، وإلا بكل اسم معروف للعمل
  // (اسم الملف، الإنجليزي، الروماجي). معرفات الأنمي تعطي رقم الحلقة دون
  // موسم، بينما OpenSubtitles يفهرس غالباً بالموسم 1، فنجرب الصيغتين.
  const attempts = [];
  const moviehash = normalizeVideoHash(q.videoHash);
  if (moviehash) {
    attempts.push({ moviehash, moviebytesize: normalizeVideoSize(q.videoSize) });
  }
  if (q.imdbId) {
    attempts.push({ imdb_id: q.imdbId, season: q.season, episode: q.episode });
  } else {
    const titles = await resolveTitles(q);
    if (!titles.length && !attempts.length) throw new Error('تعذر معرفة اسم العمل من معرفه');
    for (const title of titles) {
      if (q.episode != null) {
        attempts.push({ query: title, season: q.season != null ? q.season : 1, episode: q.episode });
        attempts.push({ query: title, season: null, episode: q.episode });
      } else {
        attempts.push({ query: title, season: q.season, episode: null });
      }
    }
  }
  let rows = [];
  let lastSearchError = null;
  for (const a of attempts) {
    const params = new URLSearchParams({ languages: 'en', order_by: 'download_count', order_direction: 'desc' });
    if (a.moviehash) params.set('moviehash', a.moviehash);
    if (a.moviebytesize) params.set('moviebytesize', a.moviebytesize);
    if (a.imdb_id) params.set('imdb_id', a.imdb_id);
    if (a.query) params.set('query', a.query);
    if (a.season != null) params.set('season_number', a.season);
    if (a.episode != null) params.set('episode_number', a.episode);
    // OpenSubtitles يطلب باراميترات مرتبة أبجدياً وبقيم صغيرة الأحرف،
    // وإلا أعاد توجيه 301 للصيغة القانونية.
    params.sort();
    let search;
    try {
      search = await fetchJson(`https://api.opensubtitles.com/api/v1/subtitles?${params}`, { headers });
    } catch (e) {
      // فشل محاولة الهاش لا يلغي البحث بالاسم، إلا أخطاء المفتاح/الدخول
      // فهي ستفشل في كل المحاولات.
      if (/HTTP 40[13]\b/.test(e.message)) throw e;
      lastSearchError = e;
      continue;
    }
    rows = ((search && search.data) || []).filter((r) => {
      const at = r.attributes || {};
      if (q.episode != null && at.episode_number != null && +at.episode_number !== q.episode) return false;
      return true;
    });
    if (rows.length) break;
  }
  if (!rows.length && lastSearchError && attempts.length === 1) throw lastSearchError;
  const scored = rows
    .filter((r) => r.attributes && r.attributes.files && r.attributes.files.length)
    .map((r) => {
      const a = r.attributes;
      let score = a.download_count || 0;
      // مطابقة الهاش تعني أن الترجمة رُفعت مع ملف الفيديو نفسه: توقيتها
      // مضبوط عليه، فتتقدم على أي نتيجة أخرى مهما بلغت تحميلاتها.
      if (a.moviehash_match) score += 1e12;
      if (a.hearing_impaired) score -= 1e9;
      if (a.machine_translated || a.ai_translated) score -= 1e9;
      return { r, score };
    })
    .sort((a, b) => b.score - a.score);
  if (!scored.length) throw new Error('لا توجد ترجمة إنجليزية في OpenSubtitles');
  const fileId = scored[0].r.attributes.files[0].file_id;

  const doDownload = async (extraHeaders) => fetchJson('https://api.opensubtitles.com/api/v1/download', {
    method: 'POST', headers: { ...headers, ...extraHeaders },
    body: JSON.stringify({ file_id: fileId, sub_format: 'srt' }),
  });
  let dl;
  try {
    dl = await doDownload({});
  } catch (e) {
    // Download often requires a logged-in user token.
    if (cfg.opensubtitlesUsername && cfg.opensubtitlesPassword && /401|403/.test(e.message)) {
      const login = await fetchJson('https://api.opensubtitles.com/api/v1/login', {
        method: 'POST', headers,
        body: JSON.stringify({ username: cfg.opensubtitlesUsername, password: cfg.opensubtitlesPassword }),
      });
      dl = await doDownload({ Authorization: `Bearer ${login.token}` });
    } else throw e;
  }
  if (!dl || !dl.link) throw new Error('OpenSubtitles لم يرجع رابط تحميل');
  const res = await fetchWithTimeout(dl.link, { headers: { 'User-Agent': USER_AGENT } }, 60000);
  if (!res.ok) throw new Error(`فشل تحميل ملف الترجمة من OpenSubtitles: HTTP ${res.status}`);
  return decodeSubtitleBuffer(Buffer.from(await res.arrayBuffer()));
}

async function fromSubDl(cfg, q) {
  if (!q.imdbId) throw new Error('SubDL يحتاج معرف IMDb');
  if (!cfg.subdlApiKey) throw new Error('مفتاح SubDL غير مضبوط');
  const params = new URLSearchParams({
    api_key: cfg.subdlApiKey, imdb_id: q.imdbId, languages: 'EN', subs_per_page: '30',
  });
  if (q.season != null) { params.set('season_number', q.season); params.set('episode_number', q.episode); }
  const data = await fetchJson(`https://api.subdl.com/api/v1/subtitles?${params}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  const subs = (data && data.subtitles) || [];
  const usable = subs.filter((s) => s.url && !s.hi);
  const chosen = (usable.length ? usable : subs)[0];
  if (!chosen) throw new Error('لا توجد ترجمة إنجليزية في SubDL');
  const url = chosen.url.startsWith('http') ? chosen.url : `https://dl.subdl.com${chosen.url}`;
  const res = await fetchWithTimeout(url, {
    headers: { 'User-Agent': USER_AGENT, 'x-api-key': cfg.subdlApiKey },
  }, 60000);
  if (!res.ok) throw new Error(`فشل تحميل ملف الترجمة من SubDL: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 2 && buf[0] === 0x50 && buf[1] === 0x4b) return extractFromZip(buf, q.season, q.episode);
  return decodeSubtitleBuffer(buf);
}

async function fromWyzie(cfg, q) {
  if (!q.imdbId) throw new Error('Wyzie يحتاج معرف IMDb');
  if (!cfg.wyzieApiKey) throw new Error('مفتاح Wyzie غير مضبوط');
  const params = new URLSearchParams({
    id: q.imdbId, language: 'en', format: 'srt', key: cfg.wyzieApiKey, machine: 'exclude',
  });
  if (q.season != null) { params.set('season', q.season); params.set('episode', q.episode); }
  const data = await fetchJson(`https://sub.wyzie.io/search?${params}`, {
    headers: { 'User-Agent': USER_AGENT },
  });
  const rows = Array.isArray(data) ? data : (data.results || data.subtitles || []);
  const chosen = rows.find((r) => r.url && !r.isHearingImpaired) || rows.find((r) => r.url);
  if (!chosen) throw new Error('لا توجد ترجمة إنجليزية في Wyzie');
  const url = chosen.url + (chosen.url.includes('?') ? '&' : '?') + 'to=srt';
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } }, 60000);
  if (!res.ok) throw new Error(`فشل تحميل ملف الترجمة من Wyzie: HTTP ${res.status}`);
  return decodeSubtitleBuffer(Buffer.from(await res.arrayBuffer()));
}

const SOURCES = [
  ['OpenSubtitles', fromOpenSubtitles],
  ['SubDL', fromSubDl],
  ['Wyzie', fromWyzie],
];

async function fetchEnglishSubtitle(cfg, q) {
  const errors = [];
  for (const [name, fn] of SOURCES) {
    try {
      const text = await fn(cfg, q);
      const cues = parseSubtitleText(text);
      if (cues.length >= 5) return { cues, source: name };
      errors.push(`${name}: ملف ترجمة فارغ أو غير صالح`);
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }
  throw new Error('تعذر الحصول على ترجمة إنجليزية من كل المصادر — ' + errors.join(' | '));
}

// ---------------------------------------------------------------- AI translation
// أسلوب كريم لترجمة الدونغهوا: فصحى طبيعية، إصلاح ركاكة الترجمة الآلية من السياق،
// قاموس مصطلحات ثابت، وسياق منزلق بين الدفعات.
const STYLE_VERSION = 'karim-donghua-v1';
const DEFAULT_GLOSSARY = (() => {
  try { return fs.readFileSync(path.join(__dirname, 'glossary.txt'), 'utf8'); }
  catch { return ''; }
})();
const SYSTEM_PROMPT = [
  'You are Karim, a professional Arabic subtitle translator specialising in Chinese donghua (cultivation/xianxia animation).',
  'Translate each English subtitle line into natural, fluent, elegant Modern Standard Arabic (فصحى طبيعية سلسة) that reads like a quality fansub, suitable for fast on-screen reading.',
  'The English source is often machine-translated and awkward or literal: do NOT translate word-for-word. Infer the intended meaning from context (including previous_context and neighbouring lines) and render it in smooth Arabic; fix broken grammar, wrong pronouns, and garbled idioms silently.',
  'Keep the tone of the scene: formal and weighty for elders/sects, terse and cold for ruthless protagonists, warm for family/friends. Use Arabic punctuation (، ؟ !) naturally.',
  'Proper names of people and places stay in English exactly as written (e.g. Xu Qing, Nanhuang), consistently in every line; never transliterate or translate them unless the glossary says otherwise.',
  'Cultivation terms, sects, ranks, realms, techniques, pills and artifacts must follow the glossary exactly and consistently; if a term is not in the glossary, choose one clear Arabic equivalent and keep using it for the whole episode.',
  'Keep each subtitle short and readable: prefer one compact line; if a line is long, break it into at most two short lines with a newline. Preserve HTML-like tags (e.g. <i>) and meaningful line breaks.',
  'previous_context contains already-translated lines ONLY for consistency of names, terms, pronouns and tone: never repeat, re-translate, or include them in your output.',
  'You will receive a JSON object: {"glossary": "...", "previous_context": [{"en": "...", "ar": "..."}], "lines": ["...", ...]}.',
  'Reply ONLY with a JSON object: {"translations": ["...", ...]} containing exactly the same number of items as "lines", in the same order, one translation per line. No explanations, no notes, no numbering, nothing outside the JSON.',
].join(' ');

function effectiveGlossary(cfg) {
  const user = (cfg && cfg.glossary) || '';
  // القاموس الخاص بالعمل يأتي بعد الافتراضي ليتقدم عليه عند التعارض.
  return [DEFAULT_GLOSSARY, user].filter((t) => t && t.trim()).join('\n');
}
function buildUserPayload(cfg, texts, context) {
  return {
    glossary: effectiveGlossary(cfg),
    previous_context: (context && context.previous) || [],
    lines: texts,
  };
}

const AI_MAX_ATTEMPTS = 5;
const AI_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function retryDelayMs(cfg, attempt, res) {
  // attempt: رقم المحاولة التي فشلت (1..4 قبل إعادة المحاولة التالية)
  const retryAfter = res && res.headers && typeof res.headers.get === 'function'
    ? res.headers.get('retry-after') : null;
  if (retryAfter) {
    const secs = Number(retryAfter);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, 120000);
  }
  const base = Number.isFinite(cfg.aiRetryBaseMs) && cfg.aiRetryBaseMs >= 0
    ? cfg.aiRetryBaseMs : 2000;
  // انتظار متصاعد أسياً مع jitter عشوائي حتى لا تتزامن إعادة المحاولات.
  return Math.min(base * 2 ** (attempt - 1) + Math.random() * base, 60000);
}

async function aiTranslateBatch(cfg, texts, fetchImpl = fetchWithTimeout, context = null) {
  const url = `${cfg.aiBaseUrl}/chat/completions`;
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: JSON.stringify(buildUserPayload(cfg, texts, context)) },
  ];
  const sleepFn = typeof cfg._sleep === 'function' ? cfg._sleep : sleep;

  // نداء واحد لموديل واحد، مع إعادة محاولة عند 429/5xx فقط.
  // أخطاء 400/401/403 لا تُعاد: لن تتصلح بالانتظار.
  async function callModel(model) {
    let useResponseFormat = true;
    for (let attempt = 1; attempt <= AI_MAX_ATTEMPTS; attempt++) {
      const payload = { model, temperature: 0.3, messages };
      if (useResponseFormat) payload.response_format = { type: 'json_object' };
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.aiApiKey}` },
          body: JSON.stringify(payload),
        }, 120000);
      } catch (e) {
        // خطأ شبكة/مهلة: يعامل كعطل مؤقت ويعاد بنفس الانتظار المتصاعد.
        if (attempt < AI_MAX_ATTEMPTS) { await sleepFn(retryDelayMs(cfg, attempt, null)); continue; }
        e.status = e.status || 503;
        throw e;
      }
      const raw = await res.text();
      let json = null;
      try { json = JSON.parse(raw); } catch { /* ignore */ }
      if (res.ok) return json;
      const msg = (json && json.error && json.error.message) || raw.slice(0, 200);
      const err = new Error(`فشل API الذكاء الاصطناعي HTTP ${res.status}: ${msg}`);
      err.status = res.status;
      if (res.status === 400 && useResponseFormat) {
        // بعض المزودين المتوافقين مع OpenAI يرفضون response_format: إعادة فورية بدونه،
        // ولا تُحسب من محاولات الأعطال المؤقتة.
        useResponseFormat = false;
        attempt--;
        continue;
      }
      if (AI_RETRYABLE_STATUSES.has(res.status) && attempt < AI_MAX_ATTEMPTS) {
        await sleepFn(retryDelayMs(cfg, attempt, res));
        continue;
      }
      throw err;
    }
    throw new Error('فشل API الذكاء الاصطناعي: استنفدت المحاولات'); // لا يُوصل إليه عملياً
  }

  let json;
  try {
    json = await callModel(cfg.aiModel);
  } catch (e) {
    const fallback = (cfg.aiFallbackModel || '').trim();
    // الموديل الأساسي مشغول/محدود المعدل رغم كل المحاولات: نفس الدفعة على الاحتياطي.
    if ((e.status === 503 || e.status === 429) && fallback
      && fallback.toLowerCase() !== 'none' && fallback !== cfg.aiModel) {
      json = await callModel(fallback);
    } else throw e;
  }
  const content = json && json.choices && json.choices[0] && json.choices[0].message
    ? json.choices[0].message.content : '';
  const cleaned = String(content).replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  let parsed;
  try { parsed = JSON.parse(cleaned); } catch {
    throw new Error('رد الذكاء الاصطناعي ليس JSON صالحاً');
  }
  const arr = Array.isArray(parsed) ? parsed : parsed.translations;
  if (!Array.isArray(arr) || arr.length !== texts.length) {
    throw new Error(`عدد الترجمات الراجعة (${Array.isArray(arr) ? arr.length : '?'}) لا يساوي عدد الأسطر (${texts.length})`);
  }
  return arr.map((s) => String(s).trim());
}

async function translateTexts(cfg, texts, batchFn) {
  const fn = batchFn || ((t, ctx) => aiTranslateBatch(cfg, t, fetchWithTimeout, ctx));
  const out = new Array(texts.length);
  const batches = [];
  let cur = [], curChars = 0, start = 0;
  texts.forEach((t, i) => {
    // دفعات صغيرة (20 سطراً / 3000 حرف): أخف على الموديل المجاني وأقل عرضة لـ 503،
    // والسياق المنزلق والقاموس يعوضان اتساق الدفعات الأكبر.
    if (cur.length >= 20 || (curChars + t.length > 3000 && cur.length)) {
      batches.push({ start, items: cur }); cur = []; curChars = 0; start = i;
    }
    cur.push(t); curChars += t.length;
  });
  if (cur.length) batches.push({ start, items: cur });

  const CONTEXT_LINES = 8;
  async function runBatch(items, previous) {
    try {
      return await fn(items, { previous });
    } catch (e) {
      if (items.length > 1 && /عدد الترجمات|JSON/.test(e.message)) {
        const mid = Math.ceil(items.length / 2);
        const a = await runBatch(items.slice(0, mid), previous);
        const midCtx = items.slice(0, mid).map((en, i) => ({ en, ar: a[i] }));
        const b = await runBatch(items.slice(mid), [...previous, ...midCtx].slice(-CONTEXT_LINES));
        return [...a, ...b];
      }
      throw e;
    }
  }
  // دفعات متسلسلة عمداً: كل دفعة تستلم آخر أسطر مترجمة كسياق منزلق للاتساق.
  let previous = [];
  for (const b of batches) {
    const translated = await runBatch(b.items, previous);
    translated.forEach((t, i) => { out[b.start + i] = t || b.items[i]; });
    previous = b.items.map((en, i) => ({ en, ar: out[b.start + i] })).slice(-CONTEXT_LINES);
  }
  return out;
}

async function translateCues(cfg, cues, batchFn) {
  const translated = await translateTexts(cfg, cues.map((c) => c.text), batchFn);
  return buildSrt(cues.map((c, i) => ({ timing: c.timing, text: translated[i] })));
}

// ---------------------------------------------------------------- cache
function cacheKey(parts) {
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}
function cacheGet(key) {
  if (memoryCache.has(key)) return memoryCache.get(key);
  const file = path.join(CACHE_DIR, key + '.srt');
  try {
    const data = fs.readFileSync(file, 'utf8');
    memoryCache.set(key, data);
    return data;
  } catch { return null; }
}
function cacheSet(key, data) {
  memoryCache.set(key, data);
  try { fs.writeFileSync(path.join(CACHE_DIR, key + '.srt'), data); } catch { /* disk cache optional */ }
}
async function withCache(key, producer) {
  const hit = cacheGet(key);
  if (hit) return hit;
  if (inFlight.has(key)) return inFlight.get(key);
  const p = (async () => {
    const data = await producer();
    cacheSet(key, data);
    return data;
  })();
  inFlight.set(key, p);
  try { return await p; } finally { inFlight.delete(key); }
}

// ---------------------------------------------------------------- embedded
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224;
  }
  const lower = ip.toLowerCase();
  return lower === '::1' || lower.startsWith('fe80') || lower.startsWith('fc') || lower.startsWith('fd');
}
async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('رابط الفيديو غير صالح'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('رابط الفيديو يجب أن يكون http أو https');
  if (process.env.ALLOW_PRIVATE_VIDEO_URL === '1') return u.toString();
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((r) => r.address);
  if (!ips.length || ips.some(isPrivateIp)) throw new Error('رابط الفيديو يشير إلى عنوان داخلي/خاص ومرفوض لأسباب أمنية');
  return u.toString();
}
function runFfprobe(url) {
  return new Promise((resolve, reject) => {
    execFile('ffprobe', [
      '-v', 'error', '-select_streams', 's',
      '-show_entries', 'stream=index,codec_name:stream_tags=language,title',
      '-of', 'json', url,
    ], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') return reject(new Error('ffprobe غير مثبت على الخادم — ثبّت ffmpeg'));
        return reject(new Error('تعذر فحص مسارات الفيديو بـ ffprobe: ' + String(stderr || err.message).slice(0, 300)));
      }
      try { resolve(JSON.parse(stdout).streams || []); }
      catch { reject(new Error('رد ffprobe غير صالح')); }
    });
  });
}
async function listEmbeddedTracks(rawUrl) {
  const url = await assertPublicUrl(rawUrl);
  const streams = await runFfprobe(url);
  return streams.map((s) => ({
    index: s.index,
    codec: s.codec_name,
    language: (s.tags && s.tags.language) || '',
    title: (s.tags && s.tags.title) || '',
    textBased: TEXT_SUB_CODECS.has(s.codec_name),
    bitmap: BITMAP_SUB_CODECS.has(s.codec_name),
  }));
}
function extractEmbeddedSrt(url, streamIndex) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-i', url, '-map', `0:${streamIndex}`, '-f', 'srt', 'pipe:1'];
    const proc = spawn('ffmpeg', args);
    const chunks = [];
    let size = 0, errText = '';
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error('انتهت مهلة استخراج الترجمة المدمجة (10 دقائق)')); }, 10 * 60 * 1000);
    proc.stdout.on('data', (d) => {
      size += d.length;
      if (size > 20 * 1024 * 1024) { proc.kill('SIGKILL'); clearTimeout(timer); reject(new Error('ملف الترجمة المستخرج كبير جداً')); return; }
      chunks.push(d);
    });
    proc.stderr.on('data', (d) => { errText += d; });
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error('ffmpeg غير مثبت على الخادم') : e);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('فشل ffmpeg في استخراج الترجمة: ' + errText.slice(0, 300)));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}
async function embeddedToArabic(cfg, rawUrl, streamParam) {
  const url = await assertPublicUrl(rawUrl);
  const tracks = await listEmbeddedTracks(url);
  if (!tracks.length) throw new Error('لا توجد مسارات ترجمة مدمجة في هذا الفيديو');
  let track;
  if (streamParam != null && streamParam !== '') {
    track = tracks.find((t) => t.index === Number(streamParam));
    if (!track) throw new Error(`لا يوجد مسار ترجمة برقم ${streamParam}`);
  } else {
    track = tracks.find((t) => t.textBased && /^(eng|en)$/i.test(t.language))
      || tracks.find((t) => t.textBased);
    if (!track) throw new Error('مسارات الترجمة المدمجة صورية (PGS/VobSub) وتحتاج OCR — غير مدعومة حالياً');
  }
  if (!track.textBased) throw new Error(`المسار ${track.index} ترجمة صورية (${track.codec}) وتحتاج OCR — غير مدعومة حالياً`);
  const key = cacheKey(['embedded', url, track.index, cfg.aiModel, cfg.aiFallbackModel || '', STYLE_VERSION, effectiveGlossary(cfg)]);
  return withCache(key, async () => {
    const srt = await extractEmbeddedSrt(url, track.index);
    const cues = parseSrt(srt);
    if (!cues.length) throw new Error('المسار المدمج فارغ أو غير قابل للقراءة');
    if (/^(ara|ar)$/i.test(track.language)) return buildSrt(cues);
    return translateCues(cfg, cues, cfg._batchFn);
  });
}

// ---------------------------------------------------------------- pages
function manifest() {
  return {
    id: 'com.ai.arabic.subtitles',
    version: '1.3.0',
    name: 'AI Arabic Subtitles',
    description: 'ترجمة عربية بالذكاء الاصطناعي من الترجمة الإنجليزية الموجودة (OpenSubtitles/SubDL/Wyzie)',
    logo: 'https://www.stremio.com/website/stremio-logo-small.png',
    resources: ['subtitles'],
    types: ['movie', 'series', 'anime'],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}
function configurePage() {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>إعداد AI Arabic Subtitles</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;line-height:1.7}
label{display:block;margin:.8rem 0 .2rem;font-weight:600}input,textarea{width:100%;padding:.55rem;box-sizing:border-box}textarea{min-height:7rem;font-family:inherit}
button{margin-top:1.2rem;padding:.7rem 1.4rem;font-size:1rem;cursor:pointer}
.note{background:#f4f4f4;padding:.8rem;border-radius:8px}code{word-break:break-all;direction:ltr;display:block;text-align:left}</style>
</head><body>
<h1>ترجمة عربية بالذكاء الاصطناعي لـ Stremio</h1>
<p class="note">داخل Stremio: الإضافة تبحث تلقائياً عن ترجمة إنجليزية في OpenSubtitles ثم SubDL ثم Wyzie، وتترجمها للعربية.
الترجمة المدمجة داخل ملف الفيديو لا تصلها إضافات Stremio؛ لها أداة منفصلة أسفل الصفحة تستقبل رابط فيديو مباشراً.
مفاتيحك تُحفظ داخل رابط التثبيت نفسه ولا تُرسل لأي خادم غير خادم هذه الإضافة ومزود الذكاء الاصطناعي الذي تختاره.</p>
<label>مفتاح OpenSubtitles API</label><input id="os" autocomplete="off">
<label>اسم مستخدم OpenSubtitles (اختياري، للتحميل)</label><input id="osu" autocomplete="off">
<label>كلمة مرور OpenSubtitles (اختياري)</label><input id="osp" type="password" autocomplete="off">
<label>مفتاح SubDL API (اختياري)</label><input id="subdl" autocomplete="off">
<label>مفتاح Wyzie API (اختياري)</label><input id="wyzie" autocomplete="off">
<label>مفتاح AI API (OpenAI أو متوافق)</label><input id="ai" autocomplete="off">
<label>رابط AI الأساسي</label><input id="base" value="https://generativelanguage.googleapis.com/v1beta/openai">
<label>النموذج</label><input id="model" value="gemini-3.5-flash-lite">
<label>النموذج الاحتياطي (عند انشغال الأساسي 503/429)</label><input id="fallbackmodel" value="gemini-3.1-flash-lite">
<label>قاموس مصطلحات خاص بالعمل (اختياري)</label>
<textarea id="glossary" placeholder="سطر لكل مصطلح بصيغة: English = العربية&#10;مثال: Seven-Blood Pupil = حدقة الدماء السبعة"></textarea>
<p class="note">يوجد قاموس افتراضي لمصطلحات الزراعة العامة (glossary.txt) يُستخدم دائماً، وأسطرك هنا تُضاف فوقه وتتقدم عليه عند التعارض. الترجمة بأسلوب دونغهوا: فصحى طبيعية، إصلاح ركاكة الترجمة الإنجليزية الآلية من السياق، وأسماء الأعلام تبقى بالإنجليزية.</p>
<button id="gen">توليد رابط التثبيت</button>
<p id="out"></p>
<hr>
<h2>الترجمة المدمجة في الفيديو</h2>
<p>الصق رابط فيديو مباشراً (mkv/mp4) فيه مسار ترجمة إنجليزي نصي، وسيُستخرج ويُترجم ويرجع ملف SRT عربياً.
يحتاج ffmpeg على الخادم. المسارات الصورية PGS/VobSub غير مدعومة.</p>
<label>رابط الفيديو المباشر</label><input id="vurl" dir="ltr">
<button id="tracks">عرض مسارات الترجمة</button>
<button id="dl">تنزيل الترجمة العربية SRT</button>
<pre id="tout" dir="ltr" style="text-align:left;white-space:pre-wrap"></pre>
<script>
function cfgSegment(){
  const cfg={};
  const map={os:'opensubtitlesApiKey',osu:'opensubtitlesUsername',osp:'opensubtitlesPassword',
    subdl:'subdlApiKey',wyzie:'wyzieApiKey',ai:'aiApiKey',base:'aiBaseUrl',model:'aiModel',fallbackmodel:'aiFallbackModel',glossary:'glossary'};
  for(const [id,key] of Object.entries(map)){
    const v=document.getElementById(id).value.trim(); if(v) cfg[key]=v;
  }
  const bytes=new TextEncoder().encode(JSON.stringify(cfg));
  let bin=''; bytes.forEach(b=>bin+=String.fromCharCode(b));
  return btoa(bin).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
}
document.getElementById('gen').onclick=()=>{
  const seg=cfgSegment();
  const https=location.origin+'/'+seg+'/manifest.json';
  const stremio='stremio://'+location.host+'/'+seg+'/manifest.json';
  document.getElementById('out').innerHTML=
    '<a href="'+stremio+'">تثبيت في Stremio</a><br><br>أو الصق هذا الرابط في Stremio &gt; Addons:<code>'+https+'</code>';
};
document.getElementById('tracks').onclick=async()=>{
  const u=document.getElementById('vurl').value.trim();
  const r=await fetch('/'+cfgSegment()+'/embedded/tracks?url='+encodeURIComponent(u));
  document.getElementById('tout').textContent=await r.text();
};
document.getElementById('dl').onclick=()=>{
  const u=document.getElementById('vurl').value.trim();
  location.href='/'+cfgSegment()+'/embedded.srt?url='+encodeURIComponent(u);
};
</script></body></html>`;
}

// ---------------------------------------------------------------- server
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
  });
  res.end(body);
}
function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
  res.end(text);
}
function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (req.method === 'OPTIONS') return sendText(res, 204, '');
  if (parts.length === 0 || (parts.length === 1 && parts[0] === 'configure')) {
    return sendText(res, 200, configurePage(), 'text/html; charset=utf-8');
  }
  // Optional config segment: a segment that is not a known route word.
  let configSegment = '';
  const known = ['manifest.json', 'subtitles', 'translate', 'embedded.srt', 'embedded', 'configure'];
  if (parts.length && !known.includes(parts[0])) configSegment = parts.shift();
  const cfg = mergeConfig(configSegment);
  if (!cfg) return sendJson(res, 400, { error: 'إعدادات غير صالحة في الرابط' });
  const prefix = configSegment ? `/${configSegment}` : '';

  if (parts.length === 1 && parts[0] === 'manifest.json') return sendJson(res, 200, manifest());
  if (parts.length === 1 && parts[0] === 'configure') {
    return sendText(res, 200, configurePage(), 'text/html; charset=utf-8');
  }
  if (parts[0] === 'subtitles' && (parts.length === 3 || parts.length === 4)) {
    const type = parts[1];
    let id = parts[2].replace(/\.json$/, '');
    let filename = '';
    let videoHash = '';
    let videoSize = '';
    if (parts.length === 4) {
      const extra = new URLSearchParams(parts[3].replace(/\.json$/, ''));
      id = extra.get('videoID') || extra.get('videoId') || id;
      filename = extra.get('filename') || '';
      // بصمة ملف الفيديو وحجمه: تمرران لرابط translate للبحث بالهاش
      // في OpenSubtitles قبل البحث بالاسم.
      videoHash = normalizeVideoHash(extra.get('videoHash') || extra.get('video_hash'));
      videoSize = normalizeVideoSize(extra.get('videoSize') || extra.get('video_size'));
    }
    if (!parseStremioId(id)) return sendJson(res, 200, { subtitles: [] });
    const extraParams = new URLSearchParams();
    if (filename) extraParams.set('filename', filename);
    if (videoHash) extraParams.set('videoHash', videoHash);
    if (videoHash && videoSize) extraParams.set('videoSize', videoSize);
    const fnQuery = extraParams.toString() ? `?${extraParams}` : '';
    return sendJson(res, 200, {
      subtitles: [{
        id: `ai-arabic-${id}`,
        url: `${baseUrl(req)}${prefix}/translate/${type}/${encodeURIComponent(id)}.srt${fnQuery}`,
        lang: 'ara',
      }],
    });
  }
  if (parts[0] === 'translate' && parts.length === 3) {
    const id = parts[2].replace(/\.srt$/, '');
    const q = parseStremioId(id);
    if (!q) return sendText(res, 400, 'معرّف غير صالح');
    q.filename = url.searchParams.get('filename') || '';
    q.videoHash = normalizeVideoHash(url.searchParams.get('videoHash'));
    q.videoSize = normalizeVideoSize(url.searchParams.get('videoSize'));
    if (!cfg.aiApiKey) return sendText(res, 400, 'مفتاح AI غير مضبوط — افتح صفحة /configure');
    if (!cfg.opensubtitlesApiKey && !cfg.subdlApiKey && !cfg.wyzieApiKey) {
      return sendText(res, 400, 'لا يوجد مفتاح لأي مصدر ترجمة — افتح صفحة /configure');
    }
    try {
      // الهاش في مفتاح الكاش: ترجمة مطابقة لملف بعينه توقيتها خاص به،
      // فلا تُقدَّم لملف آخر لنفس الحلقة ولا العكس.
      const key = cacheKey(['title', parts[1], id, q.videoHash || '', cfg.aiModel, cfg.aiFallbackModel || '', STYLE_VERSION, effectiveGlossary(cfg)]);
      const srt = await withCache(key, async () => {
        const { cues } = await fetchEnglishSubtitle(cfg, q);
        return translateCues(cfg, cues);
      });
      return sendText(res, 200, srt, 'application/x-subrip; charset=utf-8');
    } catch (e) {
      return sendText(res, 502, 'تعذرت الترجمة: ' + e.message);
    }
  }
  if (parts[0] === 'embedded' && parts[1] === 'tracks') {
    try {
      const tracks = await listEmbeddedTracks(url.searchParams.get('url') || '');
      return sendJson(res, 200, { tracks });
    } catch (e) { return sendJson(res, 502, { error: e.message }); }
  }
  if (parts[0] === 'embedded.srt') {
    if (!cfg.aiApiKey) return sendText(res, 400, 'مفتاح AI غير مضبوط — افتح صفحة /configure');
    try {
      const srt = await embeddedToArabic(cfg, url.searchParams.get('url') || '', url.searchParams.get('stream'));
      res.writeHead(200, {
        'Content-Type': 'application/x-subrip; charset=utf-8',
        'Content-Disposition': 'attachment; filename="arabic.srt"',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(srt);
    } catch (e) { return sendText(res, 502, 'تعذر استخراج/ترجمة الترجمة المدمجة: ' + e.message); }
  }
  return sendJson(res, 404, { error: 'not found' });
}

function createServer() {
  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      try { sendText(res, 500, 'خطأ داخلي: ' + e.message); } catch { /* socket closed */ }
    });
  });
}

if (require.main === module) {
  createServer().listen(PORT, () => {
    console.log(`AI Arabic Subtitles addon: http://localhost:${PORT}/configure`);
    console.log(`Manifest: http://localhost:${PORT}/manifest.json`);
  });
}

module.exports = {
  createServer, parseSrt, parseAss, parseSubtitleText, buildSrt,
  translateCues, translateTexts, aiTranslateBatch, extractFromZip,
  parseStremioId, listEmbeddedTracks, embeddedToArabic, manifest,
  titleFromFilename, resolveTitles, normalizeVideoHash, normalizeVideoSize, fromOpenSubtitles,
  SYSTEM_PROMPT, DEFAULT_GLOSSARY, STYLE_VERSION, effectiveGlossary, buildUserPayload,
  AI_MAX_ATTEMPTS, AI_RETRYABLE_STATUSES, retryDelayMs,
};
