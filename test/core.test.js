'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const C = require('../card-downloader.user.js');

// ---------- helpers ----------

/** A minimal valid PNG (1x1 RGBA) built from scratch. */
function tinyPng() {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(C.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0, 255]));
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]));
}

/** Encode text the way Saucepan does: shuffled real fragments plus decoys. */
function scramble(pieces, mask = 0x5a5a1234) {
  const real = pieces.map((text, slot) => ({ key: (slot ^ mask) >>> 0, proof: C.fragmentProof(mask, slot, text), text }));
  const decoys = [{ key: 7 ^ mask, proof: 12345, text: 'DECOY' }, { key: 1 ^ mask, proof: 1, text: 'NOPE' }];
  return { mask, fragments: [real[2], decoys[0], real[0], decoys[1], real[1]].filter(Boolean) };
}

// ---------- URL parsing ----------

test('parses Janitor and Saucepan character URLs', () => {
  assert.deepEqual(
    C.parseCharacterUrl('https://janitorai.com/characters/0a1b2c3d-1111-2222-3333-444455556666_character-some-bot'),
    { site: 'janitor', id: '0a1b2c3d-1111-2222-3333-444455556666' });
  assert.deepEqual(
    C.parseCharacterUrl('https://saucepan.ai/companion/abcdef12-3456-7890-abcd-ef1234567890'),
    { site: 'saucepan', id: 'abcdef12-3456-7890-abcd-ef1234567890' });
  assert.equal(C.parseCharacterUrl('https://janitorai.com/profiles/x'), null);
  assert.equal(C.parseCharacterUrl('https://example.com/characters/0a1b2c3d-1111-2222-3333-444455556666'), null);
});

// ---------- Janitor ----------

const janitorOpen = {
  id: 'j1', name: 'Mira', chat_name: 'Mira &amp; Co', showdefinition: true,
  personality: 'Mira is a cartographer.', scenario: 'A storm at sea.',
  first_message: 'Hello!', first_messages: ['Hello!', 'Alt greeting', '\u200b', null],
  example_dialogs: '<START>\n{{char}}: Hi', description: '<p>Creator &#39;notes&#39;</p>',
  tags: [{ name: 'Fantasy' }], custom_tags: ['ocean', 'Fantasy'], creator_name: 'someone', avatar: 'abc.webp',
};

test('Janitor: open definition becomes a V2 card', () => {
  const card = C.buildJanitorCard(janitorOpen);
  assert.equal(card.spec, 'chara_card_v2');
  assert.equal(card.data.name, 'Mira & Co');
  assert.equal(card.data.description, 'Mira is a cartographer.');
  assert.equal(card.data.scenario, 'A storm at sea.');
  assert.equal(card.data.first_mes, 'Hello!');
  assert.deepEqual(card.data.alternate_greetings, ['Alt greeting']);
  assert.equal(card.data.creator_notes, "<p>Creator 'notes'</p>");
  assert.deepEqual(card.data.tags, ['Fantasy', 'ocean']);
  assert.equal(C.janitorAvatarUrl(janitorOpen), 'https://ella.janitorai.com/bot-avatars/abc.webp');
});

test('Janitor: closed, missing, or ambiguous flag is refused', () => {
  for (const flag of [false, undefined, null, 'true', 1]) {
    const d = { ...janitorOpen, showdefinition: flag };
    assert.equal(C.isJanitorDefinitionOpen(d), false, `flag=${String(flag)}`);
    assert.throws(() => C.buildJanitorCard(d), C.ClosedDefinitionError);
  }
});

test('Janitor: open flag with empty body is an error, not an empty card', () => {
  assert.throws(() => C.buildJanitorCard({ ...janitorOpen, personality: '', scenario: '' }), /empty definition/);
});

// ---------- Saucepan ----------

test('Saucepan: fragment reassembly drops decoys and restores order', () => {
  assert.equal(C.assembleFragments(scramble(['Hello ', 'brave ', 'world'])), 'Hello brave world');
  assert.equal(C.assembleFragments(null), '');
  assert.equal(C.assembleFragments('plain'), 'plain');
});

const saucepanOpen = {
  id: 's1', name: 'Rook', display_name: 'The Tower | Rook', open_definition: true,
  author_handle: 'maker', author_id: 'u1', tags: ['Sci-fi', { name: 'Robot' }],
  short_description: 'A tagline', full_description_fragments: scramble(['Profile ', 'text ', 'here']),
  starting_scenarios_fragments: [{ title: 'A', message: scramble(['First ', 'greet', '!']) }, { message: scramble(['Second', ' one', '']) }],
  image: { id: 'img1' },
};
const saucepanDef = {
  sections: [
    { title: 'Companion Core', content: scramble(['Rook is ', 'a robot ', 'knight.']) },
    { title: 'Example Dialogue', content: scramble(['{{char}}: ', 'Beep', '.']) },
    { title: 'Advanced Prompt', content: 'Stay in character.' },
  ],
};

test('Saucepan: open definition becomes a V2 card', () => {
  const card = C.buildSaucepanCard(saucepanOpen, saucepanDef);
  assert.equal(card.data.name, 'Rook');
  assert.equal(card.data.description, 'Rook is a robot knight.');
  assert.equal(card.data.mes_example, '{{char}}: Beep.');
  assert.equal(card.data.system_prompt, 'Stay in character.');
  assert.equal(card.data.first_mes, 'First greet!');
  assert.deepEqual(card.data.alternate_greetings, ['Second one']);
  assert.equal(card.data.creator_notes, 'Profile text here');
  assert.deepEqual(card.data.tags, ['Sci-fi', 'Robot']);
  assert.equal(C.saucepanAvatarUrl(saucepanOpen), 'https://saucepan.ai/cdn/img1/highres');
});

test('Saucepan: closed, missing, or ambiguous flag is refused', () => {
  for (const flag of [false, undefined, null, 'true', 1]) {
    const c = { ...saucepanOpen, open_definition: flag };
    assert.equal(C.isSaucepanDefinitionOpen(c), false, `flag=${String(flag)}`);
    assert.throws(() => C.buildSaucepanCard(c, saucepanDef), C.ClosedDefinitionError);
  }
});

test('Saucepan: never swaps in the public profile when Companion Core is missing', () => {
  assert.throws(() => C.buildSaucepanCard(saucepanOpen, { sections: [] }), /Companion Core/);
});

// ---------- PNG ----------

test('PNG: card is embedded as tEXt "chara" and reads back, including unicode', () => {
  const card = C.buildJanitorCard({ ...janitorOpen, personality: 'Émilie 🌊 説明' });
  const out = C.embedCardInPng(tinyPng(), card);
  assert.deepEqual(C.readCardFromPng(out), card);
  // Embedding again replaces the old chunk instead of adding a second one.
  const card2 = { ...card, data: { ...card.data, name: 'Renamed' } };
  const twice = C.embedCardInPng(out, card2);
  assert.equal(C.readCardFromPng(twice).data.name, 'Renamed');
  assert.equal(Buffer.from(twice).toString('latin1').split('tEXtchara').length - 1, 1);
});

test('PNG: every chunk CRC is valid', () => {
  const out = Buffer.from(C.embedCardInPng(tinyPng(), C.buildJanitorCard(janitorOpen)));
  let p = 8;
  while (p < out.length) {
    const len = out.readUInt32BE(p);
    const crc = out.readUInt32BE(p + 8 + len);
    assert.equal(zlib.crc32(out.subarray(p + 4, p + 8 + len)), crc);
    p += 12 + len;
  }
});

test('safe filenames', () => {
  assert.equal(C.safeFilename('A/B:C*?'), 'A_B_C_');
  assert.equal(C.safeFilename(''), 'character');
});

// ---------- Saucepan: partially open ----------

test('Saucepan visibility follows the hidden_fields bits', () => {
  const v = (c) => C.saucepanVisibility(c);
  assert.equal(v({ hidden_fields: 0 }).mode, 'open');
  assert.equal(v({ hidden_fields: 1 }).mode, 'open'); // bit 1 isn't a definition part
  assert.equal(v({ hidden_fields: 30 }).mode, 'closed');
  assert.equal(v({ hidden_fields: 31 }).mode, 'closed');
  assert.deepEqual(v({ hidden_fields: 28 }), { mode: 'partial', open: ['Response Formatting Instructions'], hidden: ['Companion Core', 'Example Dialogue', 'Advanced Prompt'] });
  assert.deepEqual(v({ hidden_fields: 16 }).hidden, ['Companion Core']);
  // Without hidden_fields, fall back to open_definition, as Saucepan's page does.
  assert.equal(v({ open_definition: true }).mode, 'open');
  assert.equal(v({ open_definition: false }).mode, 'closed');
  assert.equal(v({}).mode, 'closed');
  // Unclear or contradictory values: the stricter answer wins.
  assert.equal(v({ hidden_fields: '0', open_definition: false }).mode, 'closed');
  assert.equal(v({ hidden_fields: 0, open_definition: false }).mode, 'closed');
  assert.equal(v({ hidden_fields: -1 }).mode, 'closed');
  assert.equal(v(null).mode, 'closed');
});

const fullDef = {
  sections: [
    { title: 'Companion Core', content: scramble(['Secret ', 'core ', 'text']) },
    { title: 'Example Dialogue', content: scramble(['{{char}}: ', 'Beep', '.']) },
    { title: 'Advanced Prompt', content: 'Secret prompt' },
    { title: 'Response Formatting Instructions', content: 'Use short replies.' },
  ],
};

test('Saucepan partial: hidden parts stay out even if the server sent them', () => {
  // Core (16) and Advanced Prompt (4) hidden.
  const card = C.buildSaucepanCard({ ...saucepanOpen, open_definition: false, hidden_fields: 20 }, fullDef);
  assert.equal(card.data.description, '');
  assert.equal(card.data.system_prompt, '');
  assert.equal(card.data.mes_example, '{{char}}: Beep.');
  assert.equal(card.data.post_history_instructions, 'Use short replies.');
  assert.equal(card.data.first_mes, 'First greet!');
  assert.doesNotMatch(JSON.stringify(card), /Secret/);
  assert.match(card.data.creator_notes, /^\[Partially open definition\. Hidden by the creator, so not included: Companion Core, Advanced Prompt\.\]/);
  assert.equal(card.data.extensions.source.definition, 'partial');
  assert.deepEqual(card.data.extensions.source.hidden_sections, ['Companion Core', 'Advanced Prompt']);
});

test('Saucepan partial: nothing usable is an error', () => {
  const c = { ...saucepanOpen, hidden_fields: 28, starting_scenarios_fragments: [] };
  assert.throws(() => C.buildSaucepanCard(c, { sections: [] }), /came back empty/);
});

test('Saucepan closed by bits is refused', () => {
  assert.throws(() => C.buildSaucepanCard({ ...saucepanOpen, hidden_fields: 30 }, fullDef), C.ClosedDefinitionError);
});
