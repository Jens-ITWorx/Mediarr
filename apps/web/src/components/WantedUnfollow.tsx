import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { invalidateVideoMonitoring } from "../lib/video-monitoring-cache.js";
import { followRequest, followResponseProves, type FollowRequest } from "../lib/wanted-unfollow.js";
import { toast } from "./ToastHost.js";
import { Button } from "./ui/index.js";

async function setFollow(item: { resourceRef: string | null; href: string }, monitored: boolean): Promise<FollowRequest["target"]> {
  const request = followRequest(item, monitored);
  if (!request) throw new Error(t("fs121.failed"));
  const response = await api<unknown>(request.path, { method: request.method, body: JSON.stringify(request.body) });
  if (!followResponseProves(request, response, monitored)) throw new Error(t("fs121.failed"));
  return request.target;
}

/**
 * FS121: "Stop following" on a Wanted row for a title you no longer want, with Undo in the toast.
 * Admin only and closed while Observe is on or its state is unknown.
 */
export function WantedUnfollow({ item }: { item: { resourceRef: string | null; href: string; title: string } }) {
  const session = useSession();
  const qc = useQueryClient();
  const admin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: admin });
  const unfollow = useMutation({
    mutationFn: () => setFollow(item, false),
    onSuccess: ({ kind, id }) => {
      void invalidateVideoMonitoring(qc, kind, id);
      toast({
        title: t("fs121.done", { title: item.title }),
        action: {
          label: t("fs121.undo"),
          run: () => {
            void setFollow(item, true).then(
              (target) => invalidateVideoMonitoring(qc, target.kind, target.id),
              () => toast({ title: t("fs121.undoFailed", { title: item.title }), tone: "danger" })
            );
          },
        },
      });
    },
    onError: () => toast({ title: t("fs121.failed"), tone: "danger" }),
  });
  if (!admin || !followRequest(item, false)) return null;
  const blocked = !observe.mutationsAllowed;
  return (
    <Button
      variant="ghost"
      className="px-2 text-meta"
      disabled={blocked || unfollow.isPending}
      // the shared Button turns this reason into its tooltip and Observe lock (VI122)
      {...(blocked ? { title: t("ux.observe.mutationsDenied") } : {})}
      aria-label={t("fs121.unfollowLabel", { title: item.title })}
      onClick={() => unfollow.mutate()}
    >
      {t("fs121.unfollow")}
    </Button>
  );
}
