import { Clipboard, Toast, getPreferenceValues, showToast } from "@raycast/api";
import { Attempt, describeApiKey, shortHash } from "./diagnostics";
import { emptyResultError, failureKind, failureMessage, postChatCompletion } from "./openrouter";
import {
  CONFIG_PATH,
  DEFAULT_MODEL,
  Preferences,
  dictionarySystemPrompt,
  formatDictionaryPill,
  modelRouting,
  parseDictionarySenses,
  resolveApiKey,
} from "./translate-core";
import { pillText, showPillOverlay } from "./pill";
import { inputBoxAvailable, showInputBox } from "./input-box";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function DictionaryLookup() {
  const diag = new Attempt("dictionary-lookup");
  if (!inputBoxAvailable()) {
    const message = "Run scripts/build-helpers.sh, then try again";
    await showToast({ style: Toast.Style.Failure, title: "Input helper not built", message });
    await diag.fail("other", `Input helper not built — ${message}`);
    return;
  }

  // Shown BEFORE any toast — Raycast's own window never appears in this flow, just the native
  // prompt, so there's nothing to show a toast over yet.
  const term = await showInputBox("German word or phrase…");
  if (!term) {
    await diag.cancelled(); // Escape, clicked away, or left empty
    return;
  }
  diag.set("input", { source: "input-box", chars: term.length, sha256: shortHash(term) });
  diag.mark("input");

  const toast = await showToast({ style: Toast.Style.Animated, title: "Looking up…" });
  // `logging` (the diagnostic record, plus a network re-check after API failures) runs while the
  // failure toast is on screen, so it adds no time.
  const fail = async (title: string, message: string, holdMs: number, logging: Promise<void>) => {
    toast.style = Toast.Style.Failure;
    toast.title = title;
    toast.message = message;
    await Promise.all([sleep(holdMs), logging]);
    await toast.hide();
  };

  const prefs = getPreferenceValues<Preferences>();
  const primary = prefs.primaryLanguage?.trim() || "German";
  const secondary = prefs.secondaryLanguage?.trim() || "English";
  const model = prefs.model || DEFAULT_MODEL;
  const pillSeconds = parseInt(prefs.pillDuration ?? "20", 10) || 20;

  const apiKey = resolveApiKey(prefs.apiKey);
  if (!apiKey) {
    const message = `Set it in the extension preferences or ${CONFIG_PATH}`;
    await fail("No OpenRouter API key", message, 5000, diag.fail("no-key", message));
    return;
  }
  diag.set("key", describeApiKey(prefs.apiKey, apiKey));

  try {
    const result = await postChatCompletion(
      apiKey,
      {
        ...modelRouting(model),
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: dictionarySystemPrompt(primary, secondary) },
          { role: "user", content: term },
        ],
      },
      diag,
    );
    const raw = result.content;
    if (!raw) throw emptyResultError("response", result);

    const senses = parseDictionarySenses(raw);
    const pill = senses ? formatDictionaryPill(term, senses) : raw;
    diag.set("result", { json: !!senses, senses: senses?.length });

    if (prefs.copyQuickResult) await Clipboard.copy(pill);

    if (showPillOverlay(pill, pillSeconds)) {
      diag.set("display", "pill");
      await toast.hide();
      await diag.ok();
    } else {
      diag.set("display", "toast");
      toast.style = Toast.Style.Success;
      toast.title = pillText(pill);
      await diag.ok();
      await sleep(pillSeconds * 1000);
      await toast.hide();
    }
  } catch (e) {
    const message = failureMessage(e);
    await fail("Dictionary lookup failed", message, 6000, diag.fail(failureKind(e), message, e, { apiKey }));
  }
}
