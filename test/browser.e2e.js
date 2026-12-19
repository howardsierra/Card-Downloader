'use strict';
// End-to-end check of the userscript in headless Chromium against MOCKED sites
// (no real requests to janitorai.com or saucepan.ai). Run: node test/browser.e2e.js
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const C = require('../card-downloader.user.js');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'card-downloader.user.js'), 'utf8');
const JID = '0a1b2c3d-1111-2222-3333-444455556666';
const SID = 'abcdef12-3456-7890-abcd-ef1234567890';

function png1x1() {
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(zlib.crc32(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(3, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(3 * (1 + 2 * 3), 200);
  for (let r = 0; r < 3; r++) raw[r * 7] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function frag(text, mask = 99) { return { mask, fragments: [{ key: 0 ^ mask, proof: C.fragmentProof(mask, 0, text), text }, { key: 5, proof: 0, text: 'decoy' }] }; }

async function run(site, open, opts = {}) {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: true });
  const hits = [];
  await ctx.route('**/*', async (route) => {
    const url = route.request().url();
    hits.push(url);
    const auth = route.request().headers().authorization || '';
    const json = (o) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/bot-avatars/') || url.includes('/cdn/')) return route.fulfill({ contentType: 'image/png', body: png1x1() });
    if (url.includes(`/hampter/characters/${JID}`)) {
      return json({ id: JID, name: 'Mira', showdefinition: open, personality: open ? 'Mira def' : '', scenario: '', first_message: 'Hi', avatar: 'm.webp' });
    }
    if (url.includes(`/api/v2/companions/${SID}`)) {
      if (auth !== 'Bearer site-token-0123456789abcdef') return route.fulfill({ status: 401, body: '{}' });
      const comp = { id: SID, name: 'Rook', open_definition: open, starting_scenarios_fragments: [{ message: frag('Beep!') }], image: { id: 'i1' } };
      if (opts.hiddenFields !== undefined) comp.hidden_fields = opts.hiddenFields;
      return json({ companion: comp });
    }
    if (url.includes('/api/v1/companion/definition')) {
      return json({ sections: [
        { title: 'Companion Core', content: frag(opts.hiddenFields ? 'SECRET core' : 'Rook def') },
        { title: 'Example Dialogue', content: frag('{{char}}: Beep.') },
        { title: 'Advanced Prompt', content: frag('SECRET prompt') },
      ] });
    }
    if (url.includes('/fake-site-call')) return json({});
    if (url.includes('/api/v1/auth/sign_in_password')) {
      const b = JSON.parse(route.request().postData() || '{}');
      return b.handle === 'me' && b.password === 'pw' ? json({ token: 'site-token-0123456789abcdef' }) : route.fulfill({ status: 401, body: '{"error":{"message":"Wrong password"}}' });
    }
    // The site's own page: makes one logged-in call the way the real app would.
    const pageJs = [
      opts.storage ? `localStorage.setItem('other_token','wrongwrongwrongwrongwrong'); localStorage.setItem('sp-auth', JSON.stringify({ state: { user: { token: 'site-token-0123456789abcdef' } } }));` : '',
      opts.noSiteCall ? '' : `setTimeout(() => fetch('/fake-site-call', { headers: { Authorization: 'Bearer site-token-0123456789abcdef' } }), 300);`,
    ].join('\n');
    return route.fulfill({ contentType: 'text/html', body: `<html><body><h1>page</h1><script>${pageJs}</script></body></html>` });
  });
  const uw = opts.isolated ? '({ fetch: function () {}, XMLHttpRequest: null })' : 'window';
  await ctx.addInitScript(`window.unsafeWindow = ${uw}; ${SCRIPT}`);
  const page = await ctx.newPage();
  const url = site === 'janitor'
    ? `https://janitorai.com/characters/${JID}_character-mira`
    : `https://saucepan.ai/companion/${SID}`;
  await page.goto(url);
  const status = page.locator('#odcd-panel .s');
  await page.waitForFunction(() => { const s = document.querySelector('#odcd-panel .s'); return s && !/Checking/.test(s.textContent); }, null, { timeout: 15000 });
  if (opts.login) {
    await page.waitForSelector('#odcd-panel .lg:not([hidden])');
    await page.fill('#odcd-panel input[name=h]', 'me');
    await page.fill('#odcd-panel input[name=p]', 'pw');
    await page.click('#odcd-panel .lg button');
    await page.waitForFunction(() => /definition is open|Closed/.test(document.querySelector('#odcd-panel .s').textContent), null, { timeout: 15000 });
  }
  const text = await status.textContent();
  const disabled = await page.locator('#odcd-panel [data-k=png]').isDisabled();
  let card = null;
  if (process.env.DEBUG) console.log('status before click:', text, 'disabled:', disabled);
  if (open || opts.hiddenFields === 20) {
    const dlP = page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
    await page.click('#odcd-panel [data-k=png]');
    const dl = await dlP;
    if (!dl) throw new Error('no download; panel says: ' + await status.textContent());
    card = C.readCardFromPng(fs.readFileSync(await dl.path()));
  }
  await browser.close();
  return { text, disabled, card, defRequested: hits.some((h) => h.includes('/companion/definition')) };
}

(async () => {
  let r = await run('janitor', true);
  assert.equal(r.disabled, false); assert.equal(r.card.data.description, 'Mira def'); assert.equal(r.card.data.first_mes, 'Hi');
  console.log('ok janitor open  ->', r.text, '| card:', r.card.data.name);

  r = await run('janitor', false);
  assert.equal(r.disabled, true); assert.match(r.text, /Closed definition/);
  console.log('ok janitor closed ->', r.text);

  r = await run('saucepan', true);
  assert.equal(r.disabled, false); assert.equal(r.card.data.description, 'Rook def'); assert.equal(r.card.data.first_mes, 'Beep!');
  console.log('ok saucepan open  ->', r.text, '| card:', r.card.data.name);

  r = await run('saucepan', false);
  assert.equal(r.disabled, true); assert.match(r.text, /Closed definition/);
  assert.equal(r.defRequested, false, 'definition endpoint must never be called for a closed companion');
  console.log('ok saucepan closed ->', r.text, '| definition requested:', r.defRequested);

  r = await run('saucepan', false, { hiddenFields: 20 });
  assert.match(r.text, /partially open/); assert.equal(r.disabled, false);
  assert.equal(r.card.data.description, ''); assert.equal(r.card.data.system_prompt, '');
  assert.equal(r.card.data.mes_example, '{{char}}: Beep.'); assert.equal(r.card.data.first_mes, 'Beep!');
  assert.doesNotMatch(JSON.stringify(r.card), /SECRET/);
  console.log('ok saucepan partial (Core + Advanced Prompt hidden) ->', r.text);

  r = await run('saucepan', false, { hiddenFields: 30 });
  assert.match(r.text, /Closed definition/); assert.equal(r.defRequested, false);
  console.log('ok saucepan all four parts hidden -> closed, definition requested:', r.defRequested);

  r = await run('saucepan', true, { isolated: true });
  assert.equal(r.disabled, false); assert.equal(r.card.data.description, 'Rook def');
  console.log('ok saucepan, script isolated from page (iPhone-like), page helper finds login ->', r.text);

  r = await run('saucepan', true, { isolated: true, noSiteCall: true, storage: true });
  assert.equal(r.disabled, false); assert.equal(r.card.data.description, 'Rook def');
  console.log('ok saucepan, login found in site storage (after skipping a wrong one) ->', r.text);

  r = await run('saucepan', true, { isolated: true, noSiteCall: true, login: true });
  assert.equal(r.disabled, false); assert.equal(r.card.data.description, 'Rook def');
  console.log('ok saucepan, nothing found -> login form -> download ->', r.text);
})().catch((e) => { console.error(e); process.exit(1); });
