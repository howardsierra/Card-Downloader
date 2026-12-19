# Card Downloader (open definitions only)

A personal userscript that adds a **Download card** button to character pages on
**Janitor AI** and **Saucepan**. It saves the character as a SillyTavern-ready
PNG (Character Card V2) or as JSON.

**It only works on characters whose creator left the definition open.**
For closed bots the button stays disabled, and no definition request is made.

| Site | How "open" is checked |
|---|---|
| Janitor AI | `GET /hampter/characters/<id>` must return `showdefinition: true` |
| Saucepan | `GET /api/v2/companions/<id>` must say at least part of the definition is open (see below). Only then does the script call the definition endpoint. |

A missing, false, or odd-looking flag (for example the string `"true"`) counts as closed.

### Saucepan "Partially Open" definitions

Saucepan lets creators hide individual parts of a definition. The companion data has a
`hidden_fields` number in which each bit hides one part:

| Bit | Part | Goes into the card as |
|---|---|---|
| 16 | Companion Core | description |
| 8 | Example Dialogue | example messages |
| 4 | Advanced Prompt | system prompt |
| 2 | Response Formatting Instructions | post-history instructions |

No bits set means fully open, and all four set means closed. Anything in between is
partially open (Saucepan shows "Partially Open" or "Mostly Closed"). For those, the panel
shows 🟡 and lists what you'll get and what's hidden. The card contains only the open parts,
plus greetings. A hidden part is never saved, even if the server happens to send its text.
The card's creator notes start with a line naming the hidden parts, and
`extensions.source.hidden_sections` lists them too. This follows the same rule Saucepan's own
page uses to decide which parts to show.

## Install

1. Install a userscript manager such as [Violentmonkey](https://violentmonkey.github.io/) or Tampermonkey.
2. Open `card-downloader.user.js` from this repo (the "Raw" view) and click **Install**.
   Or create a new script in the manager and paste the file in.
3. Log in to Janitor and/or Saucepan as you normally do.

### On a phone

The same script works on mobile. You only need a browser that can run userscripts:

- **Android:** Firefox for Android with the **Violentmonkey** or **Tampermonkey** add-on.
  Microsoft Edge for Android also accepts Tampermonkey.
- **iPhone / iPad:** the free **Userscripts** Safari extension (by quoid) from the App Store, or
  Tampermonkey for Safari. Turn the extension on under Settings → Safari → Extensions, then
  allow it on janitorai.com and saucepan.ai.

The script's panel is sized for touch screens. On iOS, saved cards go to the Files app
(Downloads). From there, import them into SillyTavern.

> Why not a GitHub Pages site? A page hosted on github.io isn't allowed to read janitorai.com
> or saucepan.ai (browsers block cross-site reads), and it can't use your login there.
> So it can't download cards by itself. The script has to run on the character page.

## Use

1. Open a character page:
   - `janitorai.com/characters/<id>_character-…`
   - `saucepan.ai/companion/<id>`
2. A small panel appears in the bottom-right corner:
   - ✅ **definition is open**: click **Download PNG** (or **JSON**).
   - 🔒 **closed definition**: nothing to download.
   - ⚠️ error: usually means you're not logged in. Log in, reload the page, and press **↻**.
     On Saucepan, if the script still can't find your login, a small **Log in** form appears
     in the panel. Your handle and password go only to saucepan.ai, and the script keeps the
     login token it gets back in that site's storage, so you only do this once.
3. In SillyTavern, open **Character Management → Import Character from File** and pick the PNG.

All requests come from your own browser with your own login, at one character per click.
Nothing is sent anywhere else.

## How fields map into the card

**Janitor:** `personality` → description (Janitor stores the definition there), `scenario` → scenario,
`first_message` / `first_messages` → first message and alternate greetings,
`example_dialogs` → example messages, `description` (the public blurb) → creator notes,
`tags` + `custom_tags` → tags.

**Saucepan:** "Companion Core" → description, "Example Dialogue" → example messages,
"Advanced Prompt" → system prompt, "Response Formatting Instructions" → post-history
instructions, starting scenarios → first message and alternate greetings, profile
text → creator notes.

The avatar becomes the PNG image. If the avatar can't be loaded, the card is saved on a
plain placeholder image. The card's `extensions.source` records the site, the character id,
the page URL and the download time.

Not included yet: attached lorebooks (Janitor "scripts").

## Tests

```bash
node --test test/core.test.js          # card building, open/closed gate, PNG writer
NODE_PATH=$(npm root -g) node test/browser.e2e.js   # userscript in headless Chromium against mocked sites (needs Playwright)
```

The site API details were taken from open-source SillyTavern tools
(SillyTavern-CharacterLibrary, JAR). The tests use mocked responses, so if either site
changes its API, the script may need updating.
