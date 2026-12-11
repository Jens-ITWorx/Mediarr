import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { Toggle } from "./ui/index.js";

/** OM095: opt-in box art from thumbnails.libretro.com for games without any other image. */
export function LibretroBoxartToggle() {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: ["games-libretro-boxart"], queryFn: () => api<{ enabled: boolean }>("/games/libretro-boxart") });
  const save = useMutation({
    mutationFn: (enabled: boolean) =>
      api<{ enabled: boolean }>("/games/libretro-boxart", { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: (data) => qc.setQueryData(["games-libretro-boxart"], data),
  });
  if (!query.data) return null;
  return (
    <div className="mt-3 space-y-1">
      <Toggle
        id="games-libretro-boxart"
        label={t("om095.label")}
        checked={query.data.enabled}
        onChange={(value) => save.mutate(value)}
        disabled={save.isPending}
      />
      <p className="text-meta text-ink-3">{t("om095.hint")}</p>
      {save.isError && <p role="alert" className="text-meta text-danger">{t("om095.failed")}</p>}
    </div>
  );
}
