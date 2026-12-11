# LLM Translate for Raycast

Select text in **any app**, press a hotkey, and the translation appears as a sleek pill at the
bottom of your screen — then fades away. Translation is done by a fast, cheap LLM via
[OpenRouter](https://openrouter.ai). Built as a personal replacement for Raycast's built-in
(Google-based) translator.

## Features

- **Pill overlay** — a native macOS panel, not a notification: wraps long translations over
  multiple lines, shows a thin **countdown line** that drains until the pill fades,
  **pauses while you hover** it, never steals keyboard focus. (Raycast's own HUD/toast is
  single-line with a fixed duration, hence the tiny Swift helper.)
- **Explain a word while translating English → German** — when the hotkey command translates
  *into* your primary language, the pill splits: the original text on top (smaller font,
  selectable), the translation below. Double-click or drag-select a word/phrase in the original
  text and the bottom area swaps to an elaborate, learner-dictionary-style explanation of it —
  meaning in context, other senses, origin, and a few translations — with the full sentence sent
  along as context. Deselect to go back to the plain translation.
- **Instant feedback** — an animated "Translating…" indicator appears the moment the hotkey
  is pressed.
- **Auto language direction** between two configurable languages (default **German ↔ English**):
  text in the primary language is translated to the secondary one, everything else to the
  primary.
- **Clipboard fallback** when no text is selected.
- Second command **"Translate Selection (Window)"** — full Raycast window with streaming
  output and paste / copy / force-direction actions; useful for very long texts.
- Third command **"Dictionary Lookup"** — press its hotkey and a native input prompt appears (no
  Raycast window, same look as the pill); type a German word or short phrase and get back its
  distinct English meanings/senses (with part of speech and a short disambiguating gloss) in the
  same pill — e.g. "Schloss" → castle / lock / clasp. Direction is fixed (primary → secondary
  language), unlike the auto-detecting hotkey command.
- Configurable pill duration and model (defaults to `google/gemini-2.5-flash-lite` — a typical
  sentence costs around $0.00001).
- **Automatic fallback** — when the selected model can't answer, OpenRouter answers with
  `openai/gpt-4.1-nano` instead (same price, different upstream). Google rate-limits the Gemini
  Flash Lite capacity OpenRouter shares across its users in bursts of ~15–20 s (HTTP 429
  "rate-limited upstream"); without the fallback, every translation in such a burst failed.

## Install

Requires [Raycast](https://raycast.com) 2 or later, Node.js 22.22.2 or later, and the Xcode
Command Line Tools (for the native helpers).

```bash
git clone https://github.com/danielbrammertz/raycast-llm-translate.git
cd raycast-llm-translate
npm install
npx ray build      # compiles the extension straight into Raycast and reloads it
bash scripts/build-helpers.sh   # compiles the pill + input prompt to ~/.config/raycast-llm-translate/bin/
```

Without the pill helper, `Translate Selection` still works and falls back to a single-line
Raycast toast. `Dictionary Lookup` needs the input-prompt helper to have anywhere to type into —
without it, it shows a clear error toast telling you to run the build script above.

**Commands stopped working after a Raycast upgrade?** The upgrade to Raycast 2 kept locally built
extensions registered (hotkeys included) but dropped their compiled code, so every launch failed
with "Missing executable. You might need to build the extension." in Raycast's log
(`~/Library/Logs/com.raycast.macos/`). Run `npx ray build` in this folder again to restore them.

## API key

Get an OpenRouter API key and provide it either

- in the extension preferences (password field), or
- in `~/.config/raycast-llm-translate/config.json`:

```json
{ "apiKey": "sk-or-v1-…" }
```

(`chmod 600` recommended.) Tip: create a dedicated key with a monthly spend limit and a model
allow-list — a few dollars per month covers heavy everyday use.

## Use

Assign a hotkey in Raycast Settings → Extensions → **LLM Translate → Translate Selection**.
Select text anywhere, press it, read the pill. Hover the pill to keep it; move away and it
fades after the configured duration.

**Dictionary Lookup** works differently since there's nothing to select: assign it its own hotkey
(same Settings page), press it, and a native input prompt appears — no Raycast window, just the
prompt. Type a word or phrase and press Enter; its meanings show up in the same pill — hover to
keep it up, move away and it fades. Escape, or clicking away from the prompt, cancels it.

## Diagnostics

Every run appends JSON lines to `~/Library/Logs/raycast-llm-translate/diagnostics.jsonl` (rotated
once at 5 MB to `diagnostics.jsonl.1`; Console.app shows it under Log Reports):

- **`start` / `end`** per attempt, sharing an `attempt` id. `end` has the outcome and, on failure,
  the error kind and full cause chain (e.g. `ECONNRESET` behind fetch's generic "fetch failed"),
  HTTP status, body and headers (`cf-ray`, `x-generation-id`, `retry-after`), OpenRouter's
  generation id, provider, the model that answered (`fallback: true` when it was the fallback
  model) and finish reasons, per-phase timings, the connection trace (IPv4 or
  IPv6 address, when the request was sent, when headers arrived), network interfaces and the time
  since the Mac last woke from sleep. A `start` without an `end` means the command was killed
  before it finished.
- **`probe`** after a failed API call: DNS, a TLS handshake over IPv6 and IPv4, a general internet
  check (captive.apple.com) and the API key's status — run while the error toast is showing.
- **`pill-explain`**: the pill's word-explanation lookups, logged by the native helper.

Never logged: the API key, the selected text or the translation. The input appears only as its
length and a SHA-256 prefix, so repeated attempts on the same text are recognizable.

```bash
# one line per attempt
jq -r 'select(.event=="end") | [.ts, .cmd, .outcome, .error.kind // "", .error.message // ""] | @tsv' \
  ~/Library/Logs/raycast-llm-translate/diagnostics.jsonl | tail -30
```

## License

MIT
