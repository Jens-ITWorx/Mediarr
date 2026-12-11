import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, FormField, SectionLabel, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface Settings {
  enabled: boolean;
  keyPresent: boolean;
  model: string;
}
interface Answer {
  answer: string;
  model: string;
  draft: true;
  evidence: string[];
}

/**
 * Optional operations assistant (master TODO 360). Off until an administrator adds their own
 * Anthropic API key. It explains Mediarr's health evidence in plain words; every answer is a
 * draft — it has no tools, changes nothing, and is never the source of truth.
 */
export function OperationsAssistant() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [question, setQuestion] = useState("");
  const settings = useQuery({
    queryKey: ["assistant", "settings"],
    queryFn: () => api<Settings>("/assistant/settings"),
    enabled: open,
  });
  const save = useMutation({
    mutationFn: (body: { enabled: boolean; apiKey?: string }) =>
      api<Settings>("/assistant/settings", { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: async () => {
      setApiKey("");
      await qc.invalidateQueries({ queryKey: ["assistant", "settings"] });
    },
  });
  const ask = useMutation({
    mutationFn: (text: string) =>
      api<Answer>("/assistant/ask", { method: "POST", body: JSON.stringify({ question: text }) }),
  });
  const state = settings.data;
  return (
    <details
      className="mt-8 border-t border-rule pt-4"
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer">
        <SectionLabel>{t("operationsAssistant.assistantOptional")}</SectionLabel>
      </summary>
      <p className="mt-1 text-ui text-ink-3">{t("operationsAssistant.askQuestionsAboutTheHealth")}</p>
      {settings.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">
          {settings.error.message}
        </p>
      )}
      {state && (
        <div className="mt-3 space-y-3 text-ui">
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate({ enabled: true, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
            }}
          >
            <FormField
              label={state.keyPresent ? t("operationsAssistant.replaceAnthropicApiKey") : t("operationsAssistant.anthropicApiKey")}
              htmlFor="assistant-key"
            >
              <TextInput
                id="assistant-key"
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
              />
            </FormField>
            <Button
              type="submit"
              disabled={save.isPending || (!state.keyPresent && !apiKey.trim())}
            >
              {state.enabled ? t("operationsAssistant.saveKey") : t("operationsAssistant.turnOn")}
            </Button>
            {state.enabled && (
              <Button
                type="button"
                disabled={save.isPending}
                onClick={() => save.mutate({ enabled: false, apiKey: "" })}
              >{t("operationsAssistant.turnOffAndRemoveKey")}</Button>
            )}
          </form>
          {save.isError && (
            <p role="alert" className="text-danger">
              {save.error.message}
            </p>
          )}
          {state.enabled && (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (question.trim().length >= 3) ask.mutate(question.trim());
              }}
            >
              <FormField label={t("operationsAssistant.question")} htmlFor="assistant-question">
                <TextInput
                  id="assistant-question"
                  className="w-full"
                  value={question}
                  maxLength={2000}
                  onChange={(event) => setQuestion(event.target.value)}
                  placeholder={t("operationsAssistant.whyAreMyDownloadsNot")}
                />
              </FormField>
              <Button type="submit" disabled={ask.isPending || question.trim().length < 3}>
                {ask.isPending ? t("operationsAssistant.thinking") : t("operationsAssistant.ask")}
              </Button>
            </form>
          )}
          {ask.isError && (
            <p role="alert" className="text-danger">
              {ask.error.message}
            </p>
          )}
          {ask.data && (
            <div role="status" className="rounded-control border border-rule p-3">
              <p className="mb-2 text-label uppercase tracking-label text-ink-3">{t("operationsAssistant.draftAnswerFrom", { model: ask.data.model, evidence: ask.data.evidence.join(", ") || t("residual.no_evidence_173b32") })}
              </p>
              <p className="whitespace-pre-wrap text-ink">{ask.data.answer}</p>
            </div>
          )}
        </div>
      )}
    </details>
  );
}
