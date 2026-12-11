import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ApiMessageDescriptor } from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { applicationDisplayMessage } from "../i18n/application-message.js";

interface Answer {
  verdict:
    | "match"
    | "mismatch"
    | "unknown"
    | "no-recording"
    | "no-file"
    | "outside-library"
    | "unavailable";
  reason?: string;
  reasonMessage?: ApiMessageDescriptor;
  expectedRecordingId?: string | null;
  candidates?: { recordingId: string; score: number }[];
}

const TEXT: Record<Answer["verdict"], string> = {
  get match() {
    return t("trackFingerprintCheck.theAudioMatchesTheRecording");
  },
  get mismatch() {
    return t("trackFingerprintCheck.theAudioFingerprintPointsTo");
  },
  get unknown() {
    return t("trackFingerprintCheck.acoustidDoesNotKnowThis");
  },
  get "no-recording"() {
    return t("trackFingerprintCheck.thisTrackHasNoMusicbrainz");
  },
  get "no-file"() {
    return t("trackFingerprintCheck.noFileIsMappedTo");
  },
  get "outside-library"() {
    return t("trackFingerprintCheck.theMappedFileIsOutside");
  },
  get unavailable() {
    return t("trackFingerprintCheck.fingerprintVerificationIsUnavailable");
  },
};

/** Optional AcoustID check of one track (TODO 149); runs only when asked, never changes anything. */
export function TrackFingerprintCheck({ trackId }: { trackId: string }) {
  const session = useSession();
  const [asked, setAsked] = useState(false);
  const check = useQuery({
    queryKey: ["music", "track-fingerprint", trackId],
    queryFn: () => api<Answer>(`/music/tracks/${encodeURIComponent(trackId)}/fingerprint`),
    enabled: asked,
    staleTime: Infinity,
  });
  if (session.data?.user.role !== "admin") return null;
  return (
    <div className="mt-2 grid gap-1 text-xs">
      <div>
        <Button
          variant="ghost"
          onClick={() => {
            if (asked) void check.refetch();
            else setAsked(true);
          }}
          disabled={check.isFetching}
        >
          {check.isFetching
            ? t("trackFingerprintCheck.fingerprinting")
            : t("trackFingerprintCheck.verifyRecordingByFingerprint")}
        </Button>
      </div>
      {check.error && (
        <p role="alert">
          {t("trackFingerprintCheck.couldNotVerify", { message: check.error.message })}
        </p>
      )}
      {check.data && (
        <p
          role="status"
          className={check.data.verdict === "mismatch" ? "text-warning" : "text-ink-2"}
        >
          {TEXT[check.data.verdict]}
          {check.data.reason
            ? ` ${applicationDisplayMessage(check.data.reason, check.data.reasonMessage)}`
            : ""}
          {check.data.verdict === "mismatch" && check.data.candidates?.[0] && (
            <span className="block break-all text-ink-3">
              {t("trackFingerprintCheck.bestMatchScore", {
                recordingId: check.data.candidates[0].recordingId,
                round: Math.round(check.data.candidates[0].score * 100),
              })}
            </span>
          )}
        </p>
      )}
    </div>
  );
}
