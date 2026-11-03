import {
  Action,
  ActionPanel,
  Detail,
  Icon,
  Toast,
  getPreferenceValues,
  openExtensionPreferences,
  showToast,
} from "@raycast/api";
import { useEffect, useMemo, useRef, useState } from "react";
import { Attempt, describeApiKey } from "./diagnostics";
import { emptyResultError, failureKind, failureMessage, streamChatCompletion } from "./openrouter";
import {
  CONFIG_PATH,
  DEFAULT_MODEL,
  Preferences,
  getInputText,
  modelRouting,
  resolveApiKey,
  systemPrompt,
} from "./translate-core";

interface State {
  loading: boolean;
  inputSource?: "selection" | "clipboard";
  output: string;
  error?: string;
}

export default function TranslateSelectionWindow() {
  const prefs = useMemo(() => getPreferenceValues<Preferences>(), []);
  const [state, setState] = useState<State>({ loading: true, output: "" });
  const abortRef = useRef<AbortController | null>(null);

  const primary = prefs.primaryLanguage?.trim() || "German";
  const secondary = prefs.secondaryLanguage?.trim() || "English";
  const model = prefs.model || DEFAULT_MODEL;

  async function translate(forcedTarget?: string) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const diag = new Attempt("translate-selection-window");
    if (forcedTarget) diag.set("forcedTarget", forcedTarget);

    const apiKey = resolveApiKey(prefs.apiKey);
    if (!apiKey) {
      setState({
        loading: false,
        output: "",
        error: `No OpenRouter API key found. Add one in the extension preferences or in ${CONFIG_PATH}.`,
      });
      void diag.fail("no-key", "No OpenRouter API key found");
      return;
    }
    diag.set("key", describeApiKey(prefs.apiKey, apiKey));

    const input = await getInputText(diag);
    diag.captureFrontmostApp();
    if (!input) {
      setState({ loading: false, output: "", error: "No text selected — and the clipboard is empty." });
      void diag.fail("no-input", "No text selected");
      return;
    }

    setState({ loading: true, output: "", inputSource: input.source });

    try {
      const result = await streamChatCompletion(
        apiKey,
        {
          ...modelRouting(model),
          temperature: 0.2,
          messages: [
            { role: "system", content: systemPrompt(primary, secondary, forcedTarget) },
            { role: "user", content: input.text },
          ],
        },
        diag,
        controller.signal,
        (acc) => setState((s) => ({ ...s, output: acc })),
      );
      const acc = result.content;
      const emptyError = acc.length > 0 ? undefined : emptyResultError("translation", result);
      setState((s) => ({ ...s, loading: false, output: acc, error: emptyError?.message }));
      if (emptyError) void diag.fail("empty", emptyError.message, undefined, { apiKey });
      else void diag.ok({ result: { chars: acc.length } });
    } catch (e) {
      const err = e as Error;
      if (err.name === "AbortError") {
        void diag.cancelled();
        return;
      }
      const message = failureMessage(e);
      setState((s) => ({ ...s, loading: false, error: message }));
      const logging = diag.fail(failureKind(e), message, e, { apiKey });
      await showToast({ style: Toast.Style.Failure, title: "Translation failed", message });
      await logging;
    }
  }

  useEffect(() => {
    void translate();
    return () => abortRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const markdown = state.error
    ? `⚠️ ${state.error}`
    : state.output.length > 0
      ? state.output
      : state.loading
        ? "*Translating…*"
        : "";

  return (
    <Detail
      isLoading={state.loading}
      markdown={markdown}
      navigationTitle={state.inputSource === "clipboard" ? "LLM Translate (from clipboard)" : "LLM Translate"}
      actions={
        <ActionPanel>
          <Action.Paste title="Paste Translation" content={state.output} />
          <Action.CopyToClipboard title="Copy Translation" content={state.output} />
          <Action
            title={`Force Translate to ${primary}`}
            icon={Icon.ArrowRightCircle}
            shortcut={{ modifiers: ["cmd"], key: "d" }}
            onAction={() => void translate(primary)}
          />
          <Action
            title={`Force Translate to ${secondary}`}
            icon={Icon.ArrowLeftCircle}
            shortcut={{ modifiers: ["cmd"], key: "e" }}
            onAction={() => void translate(secondary)}
          />
          <Action
            title="Open Extension Preferences"
            icon={Icon.Gear}
            shortcut={{ modifiers: ["cmd"], key: "," }}
            onAction={() => void openExtensionPreferences()}
          />
        </ActionPanel>
      }
    />
  );
}
