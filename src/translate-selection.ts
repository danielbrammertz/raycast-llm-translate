import { Clipboard, Toast, getPreferenceValues, showToast } from "@raycast/api";
import { Attempt, describeApiKey } from "./diagnostics";
import { emptyResultError, failureKind, failureMessage, postChatCompletion } from "./openrouter";
import {
  CONFIG_PATH,
  DEFAULT_MODEL,
  Preferences,
  getInputText,
  modelRouting,
  parseQuickTranslateResult,
  quickTranslateSystemPrompt,
  resolveApiKey,
} from "./translate-core";
import { pillText, showPillOverlay, showSplitPillOverlay } from "./pill";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function TranslateSelectionQuick() {
  // Immediate feedback FIRST — before the (slow) selected-text grab, so the pill
  // area reacts the moment the hotkey is pressed.
  const toast = await showToast({ style: Toast.Style.Animated, title: "Translating…" });
  const diag = new Attempt("translate-selection");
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
  const pillSeconds = parseInt(prefs.pillDuration ?? "6", 10) || 6;

  const apiKey = resolveApiKey(prefs.apiKey);
  if (!apiKey) {
    const message = `Set it in the extension preferences or ${CONFIG_PATH}`;
    await fail("No OpenRouter API key", message, 5000, diag.fail("no-key", message));
    return;
  }
  diag.set("key", describeApiKey(prefs.apiKey, apiKey));

  const input = await getInputText(diag);
  diag.captureFrontmostApp();
  if (!input) {
    await fail("No text selected", "And the clipboard is empty", 5000, diag.fail("no-input", "No text selected"));
    return;
  }

  try {
    const result = await postChatCompletion(
      apiKey,
      {
        ...modelRouting(model),
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: quickTranslateSystemPrompt(primary, secondary) },
          { role: "user", content: input.text },
        ],
      },
      diag,
    );
    const raw = result.content;
    if (!raw) throw emptyResultError("translation", result);

    const parsed = parseQuickTranslateResult(raw);
    const translation = parsed?.translation ?? raw; // never lose a good translation over a formatting hiccup
    diag.set("result", { json: !!parsed, targetLanguage: parsed?.targetLanguage, chars: translation.length });

    if (prefs.copyQuickResult) await Clipboard.copy(translation);

    // Interactive split pill (original text + click-to-explain-a-word) only when translating
    // INTO the primary language — that's the "explain this English word" direction. Falls
    // through to the plain pill for the reverse direction, and if the split pill can't be shown.
    const isPrimaryTarget = parsed?.targetLanguage.trim().toLowerCase() === primary.trim().toLowerCase();
    if (
      isPrimaryTarget &&
      showSplitPillOverlay(
        { originalText: input.text, translation, primaryLanguage: primary, secondaryLanguage: secondary, apiKey, ...modelRouting(model) },
        pillSeconds,
      )
    ) {
      diag.set("display", "split-pill");
      await toast.hide();
    } else if (showPillOverlay(translation, pillSeconds)) {
      diag.set("display", "pill");
      await toast.hide();
    } else {
      // fallback: Raycast toast is single-line, held open for the configured duration
      diag.set("display", "toast");
      toast.style = Toast.Style.Success;
      toast.title = pillText(translation);
      await diag.ok();
      await sleep(pillSeconds * 1000);
      await toast.hide();
      return;
    }
    await diag.ok();
  } catch (e) {
    const message = failureMessage(e);
    await fail("Translation failed", message, 6000, diag.fail(failureKind(e), message, e, { apiKey }));
  }
}
