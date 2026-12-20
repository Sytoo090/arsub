'use strict';
/* Self-test without real API keys: node test.js */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const addon = require('./server');

async function main() {
  // 1) SRT parse/build round-trip
  const srt = '1\n00:00:01,000 --> 00:00:03,000\nHello <i>world</i>.\n\n2\n00:00:04,000 --> 00:00:06,500\n- Hi there.\n- General Kenobi.\n';
  const cues = addon.parseSrt(srt);
  assert.strictEqual(cues.length, 2);
  assert.strictEqual(cues[0].timing, '00:00:01,000 --> 00:00:03,000');
  assert.ok(addon.buildSrt(cues).includes('General Kenobi'));
  console.log('ok SRT parse/build');

  // 2) ASS parse
  const ass = '[Script Info]\nTitle: x\n[Events]\nDialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,Hello {\\i1}there\\Nfriend\n';
  const assCues = addon.parseSubtitleText(ass);
  assert.strictEqual(assCues.length, 1);
  assert.strictEqual(assCues[0].timing, '00:00:01,000 --> 00:00:03,500');
  assert.strictEqual(assCues[0].text, 'Hello there\nfriend');
  console.log('ok ASS parse');

  // 3) Mock AI translation (batch fn injected, no keys)
  const mockBatch = async (texts) => texts.map((t) => 'AR: ' + t);
  const translated = await addon.translateCues({}, cues, mockBatch);
  assert.ok(translated.includes('AR: Hello <i>world</i>.'));
  assert.ok(translated.includes('00:00:04,000 --> 00:00:06,500'));
  console.log('ok mock AI translation');

  // 4) aiTranslateBatch against a local mock OpenAI-compatible server
  const captured = [];
  const mockAi = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      captured.push(parsed);
      const payload = JSON.parse(parsed.messages[1].content);
      const texts = payload.lines;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ translations: texts.map((t) => 'مترجم: ' + t) }) } }],
      }));
    });
  });
  await new Promise((r) => mockAi.listen(0, '127.0.0.1', r));
  const aiPort = mockAi.address().port;
  const out = await addon.aiTranslateBatch(
    { aiApiKey: 'test', aiBaseUrl: `http://127.0.0.1:${aiPort}/v1`, aiModel: 'mock', glossary: 'Xu Qing = Xu Qing\nGhost Market = سوق الأشباح' },
    ['Hello', 'Bye'],
    undefined,
    { previous: [{ en: 'Earlier line', ar: 'سطر سابق' }] },
  );
  assert.deepStrictEqual(out, ['مترجم: Hello', 'مترجم: Bye']);
  // البرومبت الجديد: أسلوب دونغهوا + إصلاح الركاكة + أسماء الأعلام بالإنجليزية
  const sys = captured[0].messages[0].content;
  assert.ok(sys.includes('donghua') && sys.includes('machine-translated'));
  assert.ok(sys.includes('Proper names') && sys.includes('stay in English'));
  assert.ok(sys.includes('previous_context') && sys.includes('never repeat'));
  // القاموس: الافتراضي + الخاص بالعمل، والخاص بعد الافتراضي
  const payload0 = JSON.parse(captured[0].messages[1].content);
  assert.ok(payload0.glossary.includes('cultivation = الزراعة'));
  assert.ok(payload0.glossary.includes('Ghost Market = سوق الأشباح'));
  assert.ok(payload0.glossary.indexOf('Ghost Market = سوق الأشباح') > payload0.glossary.indexOf('cultivation'));
  assert.deepStrictEqual(payload0.previous_context, [{ en: 'Earlier line', ar: 'سطر سابق' }]);
  assert.deepStrictEqual(payload0.lines, ['Hello', 'Bye']);
  mockAi.close();
  console.log('ok aiTranslateBatch vs mock AI server (prompt + glossary + context)');

  // 4b) السياق المنزلق بين الدفعات: الدفعة الثانية تستلم آخر أسطر مترجمة ولا تعيدها
  const seenContexts = [];
  const many = Array.from({ length: 50 }, (_, i) => 'Line ' + (i + 1));
  const ctxBatch = async (texts, ctx) => {
    seenContexts.push(ctx.previous);
    return texts.map((t) => 'AR ' + t);
  };
  const manyOut = await addon.translateTexts({}, many, ctxBatch);
  assert.strictEqual(manyOut.length, 50);
  assert.strictEqual(manyOut[49], 'AR Line 50');
  assert.strictEqual(seenContexts.length, 3); // 20 + 20 + 10 (دفعات أخف على الموديل المجاني)
  assert.deepStrictEqual(seenContexts[0], []);
  assert.strictEqual(seenContexts[1].length, 8);
  assert.deepStrictEqual(seenContexts[1][7], { en: 'Line 20', ar: 'AR Line 20' });
  assert.deepStrictEqual(seenContexts[1][0], { en: 'Line 13', ar: 'AR Line 13' });
  assert.deepStrictEqual(seenContexts[2][7], { en: 'Line 40', ar: 'AR Line 40' });
  console.log('ok sliding context between batches');

  // 4c) القاموس الافتراضي من ملف glossary.txt
  assert.ok(addon.DEFAULT_GLOSSARY.includes("Beyond Time's Gaze"));
  assert.ok(addon.DEFAULT_GLOSSARY.includes('sect = طائفة'));
  console.log('ok default glossary file');

  // 4d) إعادة محاولة عند 503 ثم نجاح، وموديل احتياطي عند استنفاد الأساسي
  const fakeRes = (status, payload) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(payload),
  });
  const okPayload = (texts) => ({
    choices: [{ message: { content: JSON.stringify({ translations: texts.map((t) => 'AR ' + t) }) } }],
  });
  const errPayload = { error: { message: 'high demand' } };

  // 503 مرتين ثم نجاح على الموديل الأساسي نفسه
  {
    let calls = 0;
    const sleeps = [];
    const fetch503ThenOk = async (url, options) => {
      calls++;
      const payload = JSON.parse(JSON.parse(options.body).messages[1].content);
      return calls <= 2 ? fakeRes(503, errPayload) : fakeRes(200, okPayload(payload.lines));
    };
    const retryOut = await addon.aiTranslateBatch(
      { aiApiKey: 'test', aiBaseUrl: 'http://mock/v1', aiModel: 'primary', aiFallbackModel: 'fallback', aiRetryBaseMs: 100, _sleep: async (ms) => sleeps.push(ms) },
      ['Hello'], fetch503ThenOk,
    );
    assert.deepStrictEqual(retryOut, ['AR Hello']);
    assert.strictEqual(calls, 3);
    assert.strictEqual(sleeps.length, 2);
    assert.ok(sleeps[0] >= 100 && sleeps[1] >= 200); // انتظار متصاعد
  }

  // الأساسي 503 في كل محاولاته الخمس، فينجح الاحتياطي لنفس الدفعة
  {
    const models = [];
    const fetchPrimaryDown = async (url, options) => {
      const body = JSON.parse(options.body);
      models.push(body.model);
      const payload = JSON.parse(body.messages[1].content);
      return body.model === 'primary' ? fakeRes(503, errPayload) : fakeRes(200, okPayload(payload.lines));
    };
    const fallbackOut = await addon.aiTranslateBatch(
      { aiApiKey: 'test', aiBaseUrl: 'http://mock/v1', aiModel: 'primary', aiFallbackModel: 'fallback', aiRetryBaseMs: 1, _sleep: async () => {} },
      ['Hello', 'Bye'], fetchPrimaryDown,
    );
    assert.deepStrictEqual(fallbackOut, ['AR Hello', 'AR Bye']);
    assert.deepStrictEqual(models, ['primary', 'primary', 'primary', 'primary', 'primary', 'fallback']);
  }

  // 429 على الأساسي يستنفد محاولاته ثم ينتقل للاحتياطي أيضاً
  {
    let primaryCalls = 0;
    const fetch429 = async (url, options) => {
      const body = JSON.parse(options.body);
      if (body.model === 'primary') { primaryCalls++; return fakeRes(429, errPayload); }
      const payload = JSON.parse(body.messages[1].content);
      return fakeRes(200, okPayload(payload.lines));
    };
    const out429 = await addon.aiTranslateBatch(
      { aiApiKey: 'test', aiBaseUrl: 'http://mock/v1', aiModel: 'primary', aiFallbackModel: 'fallback', aiRetryBaseMs: 1, _sleep: async () => {} },
      ['Hi'], fetch429,
    );
    assert.deepStrictEqual(out429, ['AR Hi']);
    assert.strictEqual(primaryCalls, addon.AI_MAX_ATTEMPTS);
  }

  // 401 لا يُعاد ولا ينتقل للاحتياطي
  {
    let calls = 0;
    const fetch401 = async () => { calls++; return fakeRes(401, errPayload); };
    await assert.rejects(
      addon.aiTranslateBatch(
        { aiApiKey: 'bad', aiBaseUrl: 'http://mock/v1', aiModel: 'primary', aiFallbackModel: 'fallback', aiRetryBaseMs: 1, _sleep: async () => {} },
        ['Hi'], fetch401,
      ),
      /401/,
    );
    assert.strictEqual(calls, 1);
  }
  console.log('ok AI retry on 503/429 + fallback model + no retry on 401');

  // 5) Stremio endpoints
  const server = addon.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const manifest = await (await fetch(base + '/manifest.json')).json();
  assert.strictEqual(manifest.resources[0], 'subtitles');
  const cfgSeg = Buffer.from(JSON.stringify({ aiApiKey: 'x', opensubtitlesApiKey: 'y' })).toString('base64url');
  const manifest2 = await (await fetch(`${base}/${cfgSeg}/manifest.json`)).json();
  assert.strictEqual(manifest2.id, manifest.id);
  const subs = await (await fetch(`${base}/${cfgSeg}/subtitles/series/tt1234567:1:2.json`)).json();
  assert.strictEqual(subs.subtitles[0].lang, 'ara');
  assert.ok(subs.subtitles[0].url.includes('/translate/series/tt1234567%3A1%3A2.srt'));
  const configure = await (await fetch(base + '/configure')).text();
  assert.ok(configure.includes('stremio://') || configure.includes('توليد رابط التثبيت'));
  assert.ok(configure.includes('id="glossary"')); // حقل القاموس في صفحة الإعداد
  assert.ok(configure.includes('id="fallbackmodel"')); // حقل الموديل الاحتياطي
  assert.ok(configure.includes('gemini-3.1-flash-lite'));
  const noKey = await fetch(base + '/translate/movie/tt1234567.srt');
  assert.strictEqual(noKey.status, 400);
  console.log('ok manifest/subtitles/configure endpoints');

  // 6) Embedded subtitle extraction with ffmpeg (if available)
  let ffmpegOk = true;
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpegOk = false; }
  if (ffmpegOk) {
    process.env.ALLOW_PRIVATE_VIDEO_URL = '1';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emb-'));
    const subFile = path.join(dir, 'en.srt');
    const mkv = path.join(dir, 'video.mkv');
    fs.writeFileSync(subFile, srt);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x240:d=8',
      '-i', subFile, '-map', '0:v', '-map', '1:s', '-c:v', 'libx264', '-c:s', 'srt',
      '-metadata:s:s:0', 'language=eng', '-shortest', mkv]);
    const fileServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/x-matroska' });
      fs.createReadStream(mkv).pipe(res);
    });
    await new Promise((r) => fileServer.listen(0, '127.0.0.1', r));
    const videoUrl = `http://127.0.0.1:${fileServer.address().port}/video.mkv`;
    const tracks = await addon.listEmbeddedTracks(videoUrl);
    assert.strictEqual(tracks.length, 1);
    assert.strictEqual(tracks[0].textBased, true);
    const arabic = await addon.embeddedToArabic(
      { aiModel: 'mock', _batchFn: mockBatch }, videoUrl, null,
    );
    assert.ok(arabic.includes('AR: Hello'));
    fileServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('ok embedded extraction + translation (ffmpeg, local file over HTTP)');
  } else {
    console.log('skip embedded test: ffmpeg not available');
  }

  server.close();
  console.log('\nAll tests passed.');
}
main().catch((e) => { console.error('TEST FAILED:', e); process.exit(1); });
