import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useParams, useSearchParams } from "react-router-dom";
import { AuthActionButton, AuthError, AuthScreen } from "@/components/auth-screen";
import { beginAuthorizeRedirect } from "@/lib/authorize-redirect";
import { visitorErrorReasonKey } from "@/lib/visitor-login";

// An invite link's page. It says who invited the person and starts the Rome
// Cloud sign-in that makes them a member. Public: the link is the credential,
// and core checks it again when the sign-in returns.

interface InviteInfo {
  inviter: string | null;
  expiresAt: string;
}

async function fetchInvite(token: string): Promise<InviteInfo | null> {
  const response = await fetch(`/api/auth/visitor/invites/${encodeURIComponent(token)}`, {
    credentials: "include",
    cache: "no-store",
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`invite check failed: ${response.status}`);
  return (await response.json()) as InviteInfo;
}

export default function JoinPage() {
  const { t } = useTranslation("auth");
  const { token = "" } = useParams<{ token: string }>();
  const [searchParams] = useSearchParams();
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const invite = useQuery({
    queryKey: ["invite", token],
    queryFn: () => fetchInvite(token),
    retry: false,
  });

  // The sign-in came back refused: the link was used or ended meanwhile.
  const returnedReason =
    searchParams.get("visitor") === "error" ? searchParams.get("reason") : null;
  const linkGone = returnedReason === "invite" || invite.data === null;
  const callbackError =
    returnedReason && returnedReason !== "invite" ? t(visitorErrorReasonKey(returnedReason)) : "";

  async function start() {
    setStarting(true);
    setStartError("");
    const result = await beginAuthorizeRedirect("/api/auth/visitor/start", {
      scope: "join",
      token,
    });
    if (!result.ok) {
      setStarting(false);
      setStartError(result.reason === "network" ? t("networkError") : t("join.errorStart"));
      void invite.refetch();
    }
  }

  if (invite.isPending) return null;

  if (linkGone) {
    return (
      <AuthScreen title={t("join.goneTitle")}>
        <p className="self-stretch text-center text-ui [text-wrap:pretty] text-muted-foreground">
          {t("join.goneBody")}
        </p>
      </AuthScreen>
    );
  }

  const inviter = invite.data?.inviter;
  return (
    <AuthScreen title={inviter ? t("join.titleNamed", { inviter }) : t("join.title")}>
      <p className="mb-6 self-stretch text-center text-ui [text-wrap:pretty] text-muted-foreground">
        {t("join.body")}
      </p>
      <AuthActionButton
        busy={starting}
        busyLabel={t("cloud.connecting")}
        onClick={() => void start()}
      >
        {t("cloud.signIn")}
      </AuthActionButton>
      {(startError || callbackError || invite.isError) && (
        <AuthError>{startError || callbackError || t("join.errorStart")}</AuthError>
      )}
    </AuthScreen>
  );
}
