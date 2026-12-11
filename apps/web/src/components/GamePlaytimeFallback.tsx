import { gamePlaytimeSchema } from "@mediarr/contracts/requests/game-playtime";
import { t } from "../i18n/messages.js";
export function GamePlaytimeFallback({ value, gameId }: { value: unknown; gameId: string }) {
  const parsed = gamePlaytimeSchema.safeParse(value);
  if (!parsed.success || parsed.data.gameId !== gameId) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 text-meta">
      <span>{t("gamePlaytime.unavailable")}</span>
      <a
        className="underline decoration-rule underline-offset-4 focus-visible:outline focus-visible:outline-accent"
        href={parsed.data.link.url}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("gamePlaytime.open")}
      </a>
    </div>
  );
}
