// ==UserScript==
// @name         Open-Definition Card Downloader (Janitor + Saucepan)
// @namespace    https://github.com/howardsierra/card-downloader
// @version      1.3.0
// @description  Adds a "Download card" button to Janitor AI and Saucepan character pages. It only works when the creator left the definition OPEN. Saves a SillyTavern-ready PNG (Character Card V2) or JSON.
// @match        https://janitorai.com/*
// @match        https://www.janitorai.com/*
// @match        https://saucepan.ai/*
// @match        https://www.saucepan.ai/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      ella.janitorai.com
// @connect      janitorai.com
// @connect      saucepan.ai
// @run-at       document-start
// ==/UserScript==

/*
 * Hard rule of this script: closed definitions are never fetched or saved.
 *
 *   Janitor  : GET /hampter/characters/<id>. A card is used only if `showdefinition === true`.
 *   Saucepan : GET /api/v2/companions/<id>. The definition endpoint is called only
 *              when its `hidden_fields` (or `open_definition`) says at least part of
 *              the definition is open. Parts the creator hid are left out of the card.
 *
 * A missing, false, or ambiguous flag counts as closed. In that case the button
 * stays disabled and no definition request is made.
 */

(function () {
  'use strict';

  // ===================================================================
  // CORE (pure functions, no DOM; also loaded by the Node tests)
  // ===================================================================

  const JANITOR_AVATAR_BASE = 'https://ella.janitorai.com/bot-avatars/';
  const SAUCEPAN_ORIGIN = 'https://saucepan.ai';

  class ClosedDefinitionError extends Error {
    constructor(message) {
      super(message);
      this.name = 'ClosedDefinitionError';
    }
  }

  /** Figure out which site and which character a URL points at. */
  function parseCharacterUrl(href) {
    let u;
    try { u = new URL(href); } catch (_) { return null; }
    const host = u.hostname.replace(/^www\./, '');
    if (host === 'janitorai.com') {
      const m = u.pathname.match(/^\/characters\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      return m ? { site: 'janitor', id: m[1].toLowerCase() } : null;
    }
    if (host === 'saucepan.ai') {
      const m = u.pathname.match(/^\/companion\/([a-f0-9-]{8,64})\/?$/i);
      return m ? { site: 'saucepan', id: m[1].toLowerCase() } : null;
    }
    return null;
  }

  function str(v) { return v == null ? '' : String(v); }

  /** Decode HTML entities (&amp; &#39; ...) without needing a DOM. */
  function decodeEntities(s) {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
    return str(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, ent) => {
      if (ent[0] === '#') {
        const code = ent[1].toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : all;
      }
      const v = named[ent.toLowerCase()];
      return v === undefined ? all : v;
    });
  }

  /** A greeting has real content (not only nulls or invisible padding). */
  function isRealText(s) { return /[\p{L}\p{N}]/u.test(str(s)); }

  function tagNames(list) {
    return (Array.isArray(list) ? list : [])
      .map((t) => (typeof t === 'string' ? t : (t && (t.name || t.display_name || t.slug)) || ''))
      .map((t) => decodeEntities(t).trim())
      .filter(Boolean);
  }

  function uniq(arr) { return [...new Set(arr)]; }

  // ---------- Janitor ----------

  function isJanitorDefinitionOpen(detail) {
    return !!detail && detail.showdefinition === true;
  }

  /**
   * Build a Character Card V2 from a /hampter/characters/<id> response.
   * Janitor's field names don't match their meaning: `personality` holds the
   * definition and `description` holds the public blurb (the creator notes).
   * Throws ClosedDefinitionError unless the definition is open.
   */
  function buildJanitorCard(detail, sourceUrl) {
    if (!isJanitorDefinitionOpen(detail)) {
      throw new ClosedDefinitionError('This Janitor character has a closed definition. Skipping it.');
    }
    const definition = str(detail.personality).trim();
    const scenario = str(detail.scenario).trim();
    if (!definition && !scenario) {
      throw new Error('The definition is marked open, but Janitor returned an empty definition.');
    }

    const greetings = [];
    const push = (g) => {
      const text = typeof g === 'string' ? g : (g && (g.first_message || g.message || g.text)) || '';
      if (isRealText(text) && !greetings.includes(text)) greetings.push(text);
    };
    push(detail.first_message);
    (Array.isArray(detail.first_messages) ? detail.first_messages : []).forEach(push);
    (Array.isArray(detail.alternate_greetings) ? detail.alternate_greetings : []).forEach(push);

    const creator = decodeEntities(detail.creator_name || '');
    return {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: decodeEntities(detail.chat_name || detail.name || 'Unknown'),
        description: definition,
        personality: '',
        scenario,
        first_mes: greetings[0] || '',
        mes_example: str(detail.example_dialogs).trim(),
        creator_notes: decodeEntities(detail.description || ''),
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: greetings.slice(1),
        tags: uniq([...tagNames(detail.tags), ...tagNames(detail.custom_tags)]),
        creator,
        character_version: '',
        extensions: {
          source: {
            site: 'janitorai',
            id: str(detail.id),
            url: sourceUrl || (detail.id ? `https://janitorai.com/characters/${detail.id}` : ''),
            creator_id: str(detail.creator_id),
            downloaded_at: new Date().toISOString(),
          },
        },
      },
    };
  }

  function janitorAvatarUrl(detail) {
    const av = str(detail && (detail.avatar || detail.profile_image));
    if (!av) return '';
    return /^https?:\/\//i.test(av) ? av : `${JANITOR_AVATAR_BASE}${av}`;
  }

  // ---------- Saucepan ----------

  // Saucepan's "Definition Visibility" setting is a bitmask called `hidden_fields`.
  // Each bit hides one part of the definition (these values come from Saucepan's
  // own web page code):
  const SAUCEPAN_SECTIONS = [
    { title: 'Companion Core', flag: 16 },
    { title: 'Example Dialogue', flag: 8 },
    { title: 'Advanced Prompt', flag: 4 },
    { title: 'Response Formatting Instructions', flag: 2 },
  ];
  const SAUCEPAN_ALL_HIDDEN = 16 | 8 | 4 | 2;

  /**
   * Work out which parts of a Saucepan definition the creator left open, using
   * the same rule as Saucepan's own page:
   *   no bits set        -> "open"
   *   all four bits set  -> "closed"
   *   anything between   -> "partial" (Saucepan calls it "Partially Open" or "Mostly Closed")
   * If the site doesn't say clearly, or its two flags disagree, the stricter answer wins.
   */
  function saucepanVisibility(companion) {
    const closed = { mode: 'closed', open: [], hidden: SAUCEPAN_SECTIONS.map((x) => x.title) };
    if (!companion) return closed;
    let hf;
    if (typeof companion.hidden_fields === 'number' && Number.isInteger(companion.hidden_fields) && companion.hidden_fields >= 0) {
      hf = companion.hidden_fields & 31;
      // The two flags disagree (bits say open, open_definition says not): treat as closed.
      if (hf === 0 && companion.open_definition === false) hf = SAUCEPAN_ALL_HIDDEN;
    } else if (companion.open_definition === true) {
      hf = 0;
    } else {
      return closed; // false, missing, or unclear
    }
    const open = SAUCEPAN_SECTIONS.filter((x) => (hf & x.flag) === 0).map((x) => x.title);
    const hidden = SAUCEPAN_SECTIONS.filter((x) => (hf & x.flag) !== 0).map((x) => x.title);
    if (!open.length) return closed;
    return { mode: hidden.length ? 'partial' : 'open', open, hidden };
  }

  /** Fully open (every part of the definition). */
  function isSaucepanDefinitionOpen(companion) {
    return saucepanVisibility(companion).mode === 'open';
  }

  // Saucepan's web client sends prose as shuffled fragments mixed with decoys.
  // Each real fragment has a `proof` hash and decoys fail it. This is the same
  // reassembly the site's own page runs to show you an open definition.
  const FNV_OFFSET = 2166136261;
  const FNV_PRIME = 16777619;
  function rotl32(v, b) { return ((v << b) | (v >>> (32 - b))) >>> 0; }
  function fragmentProof(mask, slot, text) {
    let h = (FNV_OFFSET ^ rotl32(mask, 7) ^ rotl32(slot, 13)) >>> 0;
    for (const byte of new TextEncoder().encode(text)) h = Math.imul(h ^ byte, FNV_PRIME) >>> 0;
    return h >>> 0;
  }
  function assembleFragments(content) {
    if (typeof content === 'string') return content;
    if (!content || !Array.isArray(content.fragments)) return '';
    const mask = (content.mask || 0) >>> 0;
    const placed = [];
    for (const f of content.fragments) {
      if (!f || typeof f.text !== 'string') continue;
      const slot = ((f.key >>> 0) ^ mask) >>> 0;
      if (fragmentProof(mask, slot, f.text) === (f.proof >>> 0)) placed.push({ slot, text: f.text });
    }
    placed.sort((a, b) => a.slot - b.slot);
    return placed.map((p) => p.text).join('');
  }

  /**
   * Build a Character Card V2 from Saucepan's companion detail plus its definition.
   * Throws ClosedDefinitionError unless `companion.open_definition === true`.
   */
  /**
   * Build a Character Card V2 from Saucepan's companion detail plus its definition.
   * Fully open: everything. Partially open: only the parts the creator left open.
   * A part the creator hid is never put in the card, even if the server sent its text.
   * Throws ClosedDefinitionError for closed definitions.
   */
  function buildSaucepanCard(companion, definition, sourceUrl) {
    const vis = saucepanVisibility(companion);
    if (vis.mode === 'closed') {
      throw new ClosedDefinitionError('This Saucepan companion has a closed definition. Skipping it.');
    }
    const sections = {};
    for (const s of (definition && Array.isArray(definition.sections) ? definition.sections : [])) {
      if (s && s.title && vis.open.includes(s.title)) sections[s.title] = str(assembleFragments(s.content)).trim();
    }
    const core = sections['Companion Core'] || '';
    if (vis.mode === 'open' && !core) {
      throw new Error('The definition is marked open, but Saucepan returned no "Companion Core" text.');
    }

    const greetings = [];
    for (const sc of (Array.isArray(companion.starting_scenarios_fragments) ? companion.starting_scenarios_fragments : [])) {
      const text = assembleFragments(sc && sc.message);
      if (isRealText(text)) greetings.push(text);
    }

    if (vis.mode === 'partial' && !Object.values(sections).some(Boolean) && !greetings.length) {
      throw new Error(`The open parts (${vis.open.join(', ')}) came back empty from Saucepan, so there's nothing to save.`);
    }

    let notes = assembleFragments(companion.full_description_fragments) || str(companion.short_description);
    if (vis.mode === 'partial') {
      notes = `[Partially open definition. Hidden by the creator, so not included: ${vis.hidden.join(', ')}.]\n\n${notes}`.trim();
    }

    return {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: str(companion.name || companion.display_name || 'Unknown'),
        description: core,
        personality: '',
        scenario: '',
        first_mes: greetings[0] || '',
        mes_example: sections['Example Dialogue'] || '',
        creator_notes: notes,
        system_prompt: sections['Advanced Prompt'] || '',
        post_history_instructions: sections['Response Formatting Instructions'] || '',
        alternate_greetings: greetings.slice(1),
        tags: uniq(tagNames(companion.tags)),
        creator: str(companion.author_handle),
        character_version: '',
        extensions: {
          source: {
            site: 'saucepan',
            id: str(companion.id),
            url: sourceUrl || (companion.id ? `${SAUCEPAN_ORIGIN}/companion/${companion.id}` : ''),
            creator_id: str(companion.author_id),
            tagline: str(companion.short_description),
            definition: vis.mode,
            hidden_sections: vis.hidden,
            downloaded_at: new Date().toISOString(),
          },
        },
      },
    };
  }

  function saucepanAvatarUrl(companion) {
    const img = companion && companion.image;
    if (!img) return '';
    return img.highres_url || img.url || (img.id ? `${SAUCEPAN_ORIGIN}/cdn/${encodeURIComponent(img.id)}/highres` : '');
  }

  // ---------- PNG card writer ----------

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function utf8ToBase64(s) {
    const bytes = new TextEncoder().encode(s);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

  /** Yield { type, start, end } for each chunk (start = length field, end = after CRC). */
  function* pngChunks(png) {
    for (let i = 0; i < 8; i++) if (png[i] !== PNG_SIG[i]) throw new Error('Not a PNG file');
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    let p = 8;
    while (p + 12 <= png.length) {
      const len = dv.getUint32(p);
      const type = String.fromCharCode(png[p + 4], png[p + 5], png[p + 6], png[p + 7]);
      const end = p + 12 + len;
      yield { type, start: p, dataStart: p + 8, dataEnd: p + 8 + len, end };
      p = end;
      if (type === 'IEND') break;
    }
  }

  /** Return a new PNG holding `card` as tEXt "chara" (base64 JSON), the SillyTavern format. */
  function embedCardInPng(pngBytes, card) {
    const png = pngBytes instanceof Uint8Array ? pngBytes : new Uint8Array(pngBytes);
    const keyword = 'chara';
    const text = utf8ToBase64(JSON.stringify(card));
    const data = new Uint8Array(keyword.length + 1 + text.length);
    for (let i = 0; i < keyword.length; i++) data[i] = keyword.charCodeAt(i);
    data[keyword.length] = 0;
    for (let i = 0; i < text.length; i++) data[keyword.length + 1 + i] = text.charCodeAt(i);

    const chunk = new Uint8Array(12 + data.length);
    const cdv = new DataView(chunk.buffer);
    cdv.setUint32(0, data.length);
    chunk.set([116, 69, 88, 116], 4); // "tEXt"
    chunk.set(data, 8);
    cdv.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));

    // Copy every chunk except old chara/ccv3 text chunks. Put ours right before IEND.
    const parts = [new Uint8Array(PNG_SIG)];
    for (const c of pngChunks(png)) {
      if (c.type === 'tEXt' || c.type === 'iTXt' || c.type === 'zTXt') {
        let kw = '';
        for (let i = c.dataStart; i < c.dataEnd && png[i] !== 0 && kw.length < 80; i++) kw += String.fromCharCode(png[i]);
        if (kw === 'chara' || kw === 'ccv3') continue;
      }
      if (c.type === 'IEND') parts.push(chunk);
      parts.push(png.subarray(c.start, c.end));
    }
    const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
    let o = 0;
    for (const a of parts) { out.set(a, o); o += a.length; }
    return out;
  }

  /** Read the card back out of a PNG (used by tests and as a sanity check). */
  function readCardFromPng(pngBytes) {
    const png = pngBytes instanceof Uint8Array ? pngBytes : new Uint8Array(pngBytes);
    for (const c of pngChunks(png)) {
      if (c.type !== 'tEXt') continue;
      const body = png.subarray(c.dataStart, c.dataEnd);
      const z = body.indexOf(0);
      const kw = String.fromCharCode(...body.subarray(0, z));
      if (kw !== 'chara') continue;
      const b64 = String.fromCharCode(...body.subarray(z + 1));
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      return JSON.parse(new TextDecoder().decode(bytes));
    }
    return null;
  }

  function safeFilename(name) {
    const s = str(name).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100);
    return s || 'character';
  }

  const Core = {
    ClosedDefinitionError, parseCharacterUrl, decodeEntities,
    isJanitorDefinitionOpen, buildJanitorCard, janitorAvatarUrl,
    isSaucepanDefinitionOpen, saucepanVisibility, assembleFragments, fragmentProof, buildSaucepanCard, saucepanAvatarUrl,
    crc32, embedCardInPng, readCardFromPng, safeFilename,
  };

  if (typeof module === 'object' && module && module.exports) {
    module.exports = Core;
  } else if (typeof window !== 'undefined') {
    startUserscript(Core);
  }

  // ===================================================================
  // BROWSER PART (runs only inside Tampermonkey or Violentmonkey)
  // ===================================================================

  function startUserscript(C) {
    const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;

    // --- Auth: remember the Bearer token the site's own page sends, so our
    // requests come from your logged-in session. The token stays in this tab
    // and is only sent back to the same site.
    let sniffedToken = '';
    function remember(headers) {
      try {
        let v = '';
        if (!headers) return;
        if (typeof headers.get === 'function') v = headers.get('authorization') || '';
        else if (Array.isArray(headers)) { const h = headers.find((x) => /^authorization$/i.test(x[0])); v = h ? h[1] : ''; }
        else { for (const k in headers) if (/^authorization$/i.test(k)) v = headers[k]; }
        const m = /^Bearer\s+(.+)$/i.exec(str(v));
        if (m) sniffedToken = m[1].trim();
      } catch (_) { /* ignore */ }
    }
    try {
      const origFetch = pageWin.fetch;
      pageWin.fetch = function (input, init) {
        try {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (!/^https?:/i.test(url) || new URL(url, location.href).origin === location.origin) {
            remember(init && init.headers);
            if (input && typeof input === 'object' && input.headers) remember(input.headers);
          }
        } catch (_) { /* ignore */ }
        return origFetch.apply(this, arguments);
      };
      const XHR = pageWin.XMLHttpRequest && pageWin.XMLHttpRequest.prototype;
      if (XHR) {
        const origSet = XHR.setRequestHeader;
        XHR.setRequestHeader = function (k, v) {
          if (/^authorization$/i.test(k)) remember({ authorization: v });
          return origSet.apply(this, arguments);
        };
      }
    } catch (_) { /* some managers block this; we fall back below */ }

    // On iPhone (the Userscripts extension) and with some other managers, this
    // script runs apart from the page, so the hook above can't see the page's
    // requests. A tiny helper placed in the page itself can. It only notes the
    // site's own login token in an attribute on the page, for this script to read.
    try {
      const helper = function () {
        var note = function (v) {
          var m = /^Bearer\s+(.+)$/i.exec(String(v || ''));
          if (m) document.documentElement.setAttribute('data-odcd-token', m[1].trim());
        };
        var grab = function (h) {
          try {
            if (!h) return;
            if (typeof h.get === 'function') { note(h.get('authorization')); return; }
            if (Array.isArray(h)) { h.forEach(function (x) { if (/^authorization$/i.test(x[0])) note(x[1]); }); return; }
            for (var k in h) if (/^authorization$/i.test(k)) note(h[k]);
          } catch (e) { /* ignore */ }
        };
        var sameSite = function (u) { try { return new URL(u, location.href).origin === location.origin; } catch (e) { return false; } };
        var f = window.fetch;
        if (f && !f.__odcd) {
          var w = function (input, init) {
            var u = typeof input === 'string' ? input : (input && input.url) || '';
            if (sameSite(u)) { grab(init && init.headers); if (input && typeof input === 'object') grab(input.headers); }
            return f.apply(this, arguments);
          };
          w.__odcd = 1; window.fetch = w;
        }
        var X = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
        if (X && !X.__odcd) {
          var o = X.open, sh = X.setRequestHeader;
          X.open = function (m, u) { this.__odcdSame = sameSite(u); return o.apply(this, arguments); };
          X.setRequestHeader = function (k, v) { if (this.__odcdSame && /^authorization$/i.test(k)) note(v); return sh.apply(this, arguments); };
          X.__odcd = 1;
        }
      };
      const inject = () => {
        try {
          const el = document.createElement('script');
          el.textContent = '(' + helper.toString() + ')();';
          (document.head || document.documentElement).appendChild(el);
          el.remove();
        } catch (_) { /* the page may block inline scripts; other methods below */ }
      };
      // Very early on, the page may not have its <html> element yet. Wait for it.
      if (document.documentElement) inject();
      else {
        const mo = new MutationObserver(() => { if (document.documentElement) { mo.disconnect(); inject(); } });
        mo.observe(document, { childList: true });
      }
    } catch (_) { /* other methods below */ }

    function pageToken() {
      try { return document.documentElement.getAttribute('data-odcd-token') || ''; } catch (_) { return ''; }
    }

    /** Look through the site's saved data (storage and cookies) for things that look like a login token. */
    function storageTokens() {
      const out = [];
      const add = (t) => {
        t = str(t).trim().replace(/^"(.*)"$/, '$1').replace(/^Bearer\s+/i, '');
        if (t.length >= 16 && t.length <= 4096 && !/\s/.test(t) && !out.includes(t)) out.push(t);
      };
      const skip = /refresh|csrf|xsrf|push|fcm|device|analytics|_ga|consent|odcd_/i;
      const dig = (v, depth) => {
        if (depth > 4 || v == null) return;
        if (typeof v === 'string') {
          const t = v.trim();
          if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(t)) add(t);
          else if (/^[[{]/.test(t)) { try { dig(JSON.parse(t), depth + 1); } catch (_) { /* not JSON */ } }
          return;
        }
        if (typeof v === 'object') {
          for (const k of Object.keys(v)) {
            const val = v[k];
            if (typeof val === 'string' && /token|jwt|bearer/i.test(k) && !skip.test(k)) add(val);
            else dig(val, depth + 1);
          }
        }
      };
      const look = (k, v) => {
        if (!v || skip.test(k)) return;
        if (/token|auth|session|jwt/i.test(k) && !/^[[{]/.test(v.trim())) add(v);
        dig(v, 0);
      };
      for (const name of ['localStorage', 'sessionStorage']) {
        try {
          const st = window[name];
          for (let i = 0; i < st.length; i++) { const k = st.key(i); look(k, st.getItem(k)); }
        } catch (_) { /* storage blocked */ }
      }
      for (const c of (document.cookie || '').split('; ')) {
        const eq = c.indexOf('=');
        if (eq < 0) continue;
        let v = c.slice(eq + 1);
        try { v = decodeURIComponent(v); } catch (_) { /* keep raw */ }
        look(c.slice(0, eq), v);
      }
      return out;
    }

    /** Janitor keeps a Supabase session in sb-*-auth-token cookies (sometimes split into .0/.1 parts). */
    function janitorCookieToken() {
      const extract = (raw) => {
        if (!raw) return '';
        try { raw = decodeURIComponent(raw); } catch (_) { /* */ }
        if (raw.startsWith('base64-')) raw = raw.slice(7);
        if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(raw)) return raw;
        for (const s of [(() => { try { return atob(raw.replace(/-/g, '+').replace(/_/g, '/')); } catch (_) { return ''; } })(), raw]) {
          const m = s && s.match(/"access_token":"(eyJ[^"]+)"/);
          if (m) return m[1];
        }
        return '';
      };
      const parts = {};
      for (const c of (document.cookie || '').split('; ')) {
        const eq = c.indexOf('=');
        if (eq < 0) continue;
        const m = c.slice(0, eq).match(/^(sb-.*-auth-token)(?:\.(\d+))?$/);
        if (!m) continue;
        (parts[m[1]] = parts[m[1]] || {})[m[2] ? +m[2] : 0] = c.slice(eq + 1);
      }
      for (const base in parts) {
        const joined = Object.keys(parts[base]).map(Number).sort((a, b) => a - b).map((i) => parts[base][i]).join('');
        const t = extract(joined);
        if (t) return t;
      }
      return '';
    }

    const LOGIN_KEY = 'odcd_saucepan_token';
    let workingToken = '';

    class AuthError extends Error {}

    /** Every login token we could find, best guess first. */
    function candidates(site) {
      const list = [];
      const add = (t) => { if (t && !list.includes(t)) list.push(t); };
      add(workingToken);
      if (site === 'janitor') add(janitorCookieToken());
      add(sniffedToken);
      add(pageToken());
      if (site === 'saucepan') { try { add(localStorage.getItem(LOGIN_KEY)); } catch (_) { /* */ } }
      storageTokens().forEach(add);
      return list.slice(0, 8);
    }

    /** The page sends its first logged-in request a moment after it loads. Give it a few seconds. */
    async function waitForToken(site, ms) {
      const ready = () => workingToken || sniffedToken || pageToken() || (site === 'janitor' && janitorCookieToken());
      const until = Date.now() + ms;
      while (!ready() && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
    }

    async function getJson(path, site) {
      await waitForToken(site, site === 'saucepan' ? 5000 : 1500);
      const toks = candidates(site);
      let last = null;
      // Try each token we found. Last, try with no token (cookies only).
      for (const t of [...toks, '']) {
        const headers = { Accept: 'application/json' };
        if (t) headers.Authorization = `Bearer ${t}`;
        if (site === 'saucepan') headers['x-saucepan-client-version'] = '1';
        const r = await fetch(path, { credentials: 'include', headers });
        let data = null;
        try { data = await r.json(); } catch (_) { /* not JSON */ }
        if (r.ok) { if (t) workingToken = t; return data; }
        last = { status: r.status, data };
        if (r.status !== 401 && r.status !== 403) break;
      }
      const msg = (last.data && last.data.error && (last.data.error.message || last.data.error)) || '';
      if (last.status === 401 || last.status === 403) {
        const err = new AuthError(`The site says you're not logged in (HTTP ${last.status}; tried ${toks.length} saved login${toks.length === 1 ? '' : 's'}).${msg ? ' ' + msg : ''}`);
        err.site = site;
        throw err;
      }
      throw new Error(`HTTP ${last.status} from ${path}${msg ? ': ' + msg : ''}`);
    }

    /** Last resort: log in to Saucepan directly. Your handle and password go only to saucepan.ai. */
    async function saucepanLogin(handle, password) {
      const r = await fetch('/api/v1/auth/sign_in_password', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-saucepan-client-version': '1' },
        body: JSON.stringify({ handle: str(handle).trim(), password: str(password) }),
      });
      let data = {};
      try { data = await r.json(); } catch (_) { /* */ }
      if (!r.ok) throw new Error((data && data.error && (data.error.message || data.error)) || `Login failed (HTTP ${r.status})`);
      const t = data && (data.token || data.access_token || data.session_token || data.sessionToken);
      if (!t) throw new Error('Login worked, but Saucepan sent back no token.');
      workingToken = t;
      try { localStorage.setItem(LOGIN_KEY, t); } catch (_) { /* */ }
    }

    // --- Step 1: check only whether the definition is open. ---
    async function inspect(target) {
      if (target.site === 'janitor') {
        const detail = await getJson(`/hampter/characters/${target.id}`, 'janitor');
        return { open: C.isJanitorDefinitionOpen(detail), name: detail && (detail.chat_name || detail.name), detail };
      }
      const res = await getJson(`/api/v2/companions/${encodeURIComponent(target.id)}`, 'saucepan');
      const companion = res && (res.companion || res);
      const vis = C.saucepanVisibility(companion);
      return { open: vis.mode !== 'closed', vis, name: companion && (companion.name || companion.display_name), companion };
    }

    // --- Step 2: build the card. This runs only after step 1 said "open". ---
    async function buildCard(target, info) {
      if (!info.open) throw new C.ClosedDefinitionError('Closed definition. Not downloading.');
      if (target.site === 'janitor') {
        return { card: C.buildJanitorCard(info.detail, location.href.split('?')[0]), avatar: C.janitorAvatarUrl(info.detail) };
      }
      const def = await getJson(`/api/v1/companion/definition?companion_id=${encodeURIComponent(target.id)}`, 'saucepan');
      return { card: C.buildSaucepanCard(info.companion, def, location.href.split('?')[0]), avatar: C.saucepanAvatarUrl(info.companion) };
    }

    function gmBlob(url) {
      return new Promise((resolve, reject) => {
        if (typeof GM_xmlhttpRequest !== 'function') {
          fetch(url).then((r) => (r.ok ? r.blob() : Promise.reject(new Error('HTTP ' + r.status)))).then(resolve, reject);
          return;
        }
        GM_xmlhttpRequest({
          method: 'GET', url, responseType: 'blob', timeout: 30000,
          onload: (r) => (r.status >= 200 && r.status < 300 ? resolve(r.response) : reject(new Error('HTTP ' + r.status))),
          onerror: () => reject(new Error('network error')),
          ontimeout: () => reject(new Error('timeout')),
        });
      });
    }

    /** Get the avatar as PNG bytes. If that fails, use a plain placeholder. */
    async function avatarPng(url) {
      const canvas = document.createElement('canvas');
      try {
        if (!url) throw new Error('no avatar');
        const blob = await gmBlob(url);
        const bmp = await createImageBitmap(blob);
        canvas.width = bmp.width; canvas.height = bmp.height;
        canvas.getContext('2d').drawImage(bmp, 0, 0);
      } catch (e) {
        console.warn('[card-downloader] avatar unavailable, using placeholder:', e && e.message);
        canvas.width = 400; canvas.height = 600;
        const g = canvas.getContext('2d');
        g.fillStyle = '#2b2b33'; g.fillRect(0, 0, 400, 600);
      }
      const png = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      return new Uint8Array(await png.arrayBuffer());
    }

    function saveBytes(bytes, filename, type) {
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      const a = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    // --- UI ---
    let panel, statusEl, pngBtn, jsonBtn, loginForm, current = null, state = null;

    function ensurePanel() {
      if (panel && document.body.contains(panel)) return;
      panel = document.createElement('div');
      panel.id = 'odcd-panel';
      panel.innerHTML = `
        <style>
          #odcd-panel{position:fixed;right:12px;bottom:calc(12px + env(safe-area-inset-bottom, 0px));z-index:2147483647;font:13px/1.35 system-ui,sans-serif;
            background:#1d1d24;color:#eee;border:1px solid #444;border-radius:10px;padding:10px 12px;box-shadow:0 4px 18px #0008;
            max-width:min(300px, calc(100vw - 24px));box-sizing:border-box}
          #odcd-panel button{font:inherit;margin:6px 6px 0 0;padding:6px 10px;min-height:36px;min-width:44px;border-radius:6px;border:1px solid #666;background:#3a3a48;color:#fff;cursor:pointer;touch-action:manipulation}
          @media (pointer:coarse){#odcd-panel{font-size:15px}#odcd-panel button{min-height:44px;padding:8px 14px}}
          #odcd-panel button:disabled{opacity:.45;cursor:not-allowed}
          #odcd-panel .t{font-weight:600;margin-bottom:2px}
          #odcd-panel .s{opacity:.85;word-wrap:break-word}
          #odcd-panel .hint{opacity:.85}
          #odcd-panel .lg{margin-top:8px;border-top:1px solid #444;padding-top:6px}
          #odcd-panel input{display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:8px;font-size:16px;border-radius:6px;border:1px solid #666;background:#111;color:#fff}
        </style>
        <div class="t">Card Downloader</div>
        <div class="s"></div>
        <button data-k="png" disabled>Download PNG</button><button data-k="json" disabled>JSON</button><button data-k="retry" title="Check again">↻</button>
        <form class="lg" hidden>
          <div class="hint">Log in to Saucepan for the downloader. Your details are sent only to saucepan.ai.</div>
          <input name="h" placeholder="Handle" autocomplete="username" autocapitalize="off" autocorrect="off">
          <input name="p" type="password" placeholder="Password" autocomplete="current-password">
          <button type="submit">Log in</button>
        </form>`;
      statusEl = panel.querySelector('.s');
      pngBtn = panel.querySelector('[data-k=png]');
      jsonBtn = panel.querySelector('[data-k=json]');
      pngBtn.onclick = () => download('png');
      jsonBtn.onclick = () => download('json');
      panel.querySelector('[data-k=retry]').onclick = () => { current = null; onRoute(); };
      loginForm = panel.querySelector('.lg');
      loginForm.onsubmit = async (ev) => {
        ev.preventDefault();
        const btn = loginForm.querySelector('button');
        btn.disabled = true;
        statusEl.textContent = 'Logging in…';
        try {
          await saucepanLogin(loginForm.h.value, loginForm.p.value);
          loginForm.p.value = '';
          loginForm.hidden = true;
          current = null; onRoute();
        } catch (e) {
          statusEl.textContent = '⚠️ ' + (e && e.message ? e.message : e);
        } finally { btn.disabled = false; }
      };
      document.body.appendChild(panel);
    }

    function setStatus(text, enabled, showLogin) {
      ensurePanel();
      statusEl.textContent = text;
      loginForm.hidden = !showLogin;
      pngBtn.disabled = jsonBtn.disabled = !enabled;
    }

    async function onRoute() {
      const target = C.parseCharacterUrl(location.href);
      const key = target ? `${target.site}:${target.id}` : '';
      if (key === current) return;
      current = key; state = null;
      if (!target) { if (panel) panel.remove(); return; }
      setStatus('Checking whether the definition is open…', false);
      try {
        const info = await inspect(target);
        if (current !== key) return;
        state = { target, info };
        if (info.vis && info.vis.mode === 'partial') {
          setStatus(`🟡 "${info.name || 'Character'}": partially open. You'll get: ${info.vis.open.join(', ')} (plus greetings). Hidden by the creator: ${info.vis.hidden.join(', ')}.`, true);
        } else if (info.open) setStatus(`✅ "${info.name || 'Character'}": the definition is open.`, true);
        else setStatus('🔒 Closed definition. Downloading is disabled for this character.', false);
      } catch (e) {
        if (current !== key) return;
        const needLogin = e instanceof AuthError && e.site === 'saucepan';
        setStatus('⚠️ ' + (e && e.message ? e.message : e) + (needLogin ? ' You can log in below.' : ''), false, needLogin);
      }
    }

    async function download(kind) {
      if (!state || !state.info.open) return;
      const { target, info } = state;
      pngBtn.disabled = jsonBtn.disabled = true;
      statusEl.textContent = 'Building card…';
      try {
        const { card, avatar } = await buildCard(target, info);
        const base = C.safeFilename(card.data.name);
        if (kind === 'json') {
          saveBytes(new TextEncoder().encode(JSON.stringify(card, null, 2)), `${base}.json`, 'application/json');
        } else {
          const png = C.embedCardInPng(await avatarPng(avatar), card);
          saveBytes(png, `${base}.png`, 'image/png');
        }
        statusEl.textContent = `Saved "${card.data.name}" (${kind.toUpperCase()}).`;
      } catch (e) {
        statusEl.textContent = '⚠️ ' + (e && e.message ? e.message : e);
      } finally {
        if (state && state.info.open) pngBtn.disabled = jsonBtn.disabled = false;
      }
    }

    function boot() {
      onRoute();
      // Both sites are single-page apps, so check the URL for changes after navigation.
      let last = location.href;
      setInterval(() => { if (location.href !== last) { last = location.href; onRoute(); } }, 700);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})();
