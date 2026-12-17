import { useEffect, useRef, useState, type ReactNode } from "react";
import { useForm } from "@tanstack/react-form";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { z } from "zod";
import { AuthActionButton, AuthError, AuthScreen } from "@/components/auth-screen";
import { GoogleIcon } from "@/components/brand-icons/google-icon";
import { Button } from "@/components/ui/button";
import { CloudLoginButton, cloudErrorReasonKey } from "@/components/cloud-login-button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { AUTH_QUERY_KEY, useAuthStateSnapshot } from "@/lib/auth-state";
import { type DesktopAccountBridge, desktopAccount } from "@/lib/electron-shell";
import { claimAutoStart, clearSignedOut, markAutoStarted } from "@/lib/login-autostart";
import { takeLoginReturn } from "@/lib/login-return";
import { beginDashboardVisitorLogin, visitorErrorReasonKey } from "@/lib/visitor-login";

function envFlagEnabled(value: unknown): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(value ?? "")
      .trim()
      .toLowerCase(),
  );
}

const showGoogleOAuth = envFlagEnabled(import.meta.env.SHOW_GOOGLE_OAUTH);

// How long an automatic start may show nothing but "Signing in…".
const QUIET_START_MS = 8_000;

// Messages are translation keys, translated where they show, so an error
// already on screen follows a change of language.
const loginSchema = z.object({
  userId: z.string().min(1, "login.errorUsernameRequired"),
  password: z.string().min(1, "login.errorPasswordRequired"),
});

/** A server's own sentence shows as sent; a known refusal is a key. */
type ServerError = { text: string } | { key: string } | null;
const INVALID_CREDENTIALS = "login.errorInvalidCredentials";

export default function LoginPage() {
  const [account] = useState(desktopAccount);
  return account ? <MacAppLogin account={account} /> : <WebLogin />;
}

/**
 * Sign-in inside the Mac app, which holds this Rome's session. The app renews
 * it; Rome Cloud's own sign-in never opens in its window.
 */
function MacAppLogin({ account }: { account: DesktopAccountBridge }) {
  const { t } = useTranslation("auth");
  const [renewing, setRenewing] = useState(false);
  const [failed, setFailed] = useState(false);
  const started = useRef(false);

  const renew = async () => {
    setRenewing(true);
    setFailed(false);
    const renewed = await account.renewSession().catch(() => false);
    // A full load, so every request starts on the new session.
    if (renewed) window.location.replace(takeLoginReturn());
    else {
      setRenewing(false);
      setFailed(true);
    }
  };

  // The ref survives StrictMode's double effect run. A renewal that came back
  // here a moment ago waits for the click, so a session the Rome keeps
  // refusing never loops.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    clearSignedOut();
    if (claimAutoStart()) void renew();
    else setFailed(true);
  });

  if (!failed) return <AuthScreen title={t("login.signingIn")}>{null}</AuthScreen>;
  return (
    <AuthScreen title={t("login.title")}>
      <AuthActionButton
        busy={renewing}
        busyLabel={t("login.signingIn")}
        onClick={() => void renew()}
      >
        {t("macApp.retry")}
      </AuthActionButton>
      <AuthError>{t("macApp.renewFailed")}</AuthError>
    </AuthScreen>
  );
}

function WebLogin() {
  const { t } = useTranslation("auth");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const { hash } = useLocation();
  const { bootstrap } = useAuthStateSnapshot();
  const [serverError, setServerError] = useState<ServerError>(null);
  const [cloudError, setCloudError] = useState("");
  const [visitorError, setVisitorError] = useState("");
  const [visitorStarting, setVisitorStarting] = useState(false);
  const visitorInFlight = useRef(false);

  // The sign-in view is driven entirely by the bootstrap state's
  // needs-signin arm. Cloud-primary boxes show the cloud button; the local
  // password form is the fallback (offline / Rome Cloud unreachable), swapped in
  // by a link — and that link only appears when a real local password actually
  // exists (`localPasswordAvailable`). Local-first boxes show the form outright.
  // Either way one method shows at a time, so the page has one primary action.
  const signin = bootstrap?.phase === "needs-signin" ? bootstrap : null;
  const cloudPrimary = signin?.method === "cloud";
  const localPasswordAvailable = signin?.method === "cloud" ? signin.localPasswordAvailable : true;
  const dashboardVisitorAccess = signin?.dashboardVisitorAccess === true;
  const [showLocalForm, setShowLocalForm] = useState(!cloudPrimary);

  // The sign-in callback sends failures back here: the guardian's attempt as
  // ?cloud=error&reason=… and a member's as ?visitor=error&reason=…. One
  // button, one error slot: surface whichever arrived until the next attempt
  // clears it.
  const cloudCallbackError =
    searchParams.get("cloud") === "error" ? t(cloudErrorReasonKey(searchParams.get("reason"))) : "";
  const rejectedEmail = new URLSearchParams(hash.slice(1)).get("email")?.trim();
  const visitorCallbackError =
    searchParams.get("visitor") === "error"
      ? searchParams.get("reason") === "forbidden" && rejectedEmail
        ? t("visitorDashboard.errorForbiddenAccount", { email: rejectedEmail })
        : t(visitorErrorReasonKey(searchParams.get("reason")))
      : "";
  const cloudErrorMessage =
    cloudError || visitorError || cloudCallbackError || visitorCallbackError;

  // Rome Cloud's "Open your Rome" links land here with `?via=cloud`: the owner
  // arrives signed in to Rome Cloud, which approves the owner without a
  // consent screen, so the sign-in starts without waiting for the click. The
  // hint is read once and dropped from the URL, so Back never restarts it. A
  // failed attempt returns as `?cloud=error`, which shows the button instead.
  //
  // Its "Open" link for a Rome shared with you lands here with `?via=visitor`:
  // the visitor sign-in starts the same way, and goes straight to the visitor
  // flow instead of first trying the owner sign-in and being refused.
  //
  // Without a hint the page still goes straight to Rome Cloud, which signs in
  // the account the browser already holds there. It waits for the click after
  // a failed attempt, after a sign-out here, and when an automatic start just
  // came back to this page, so a sign-in that cannot finish never loops.
  const [hint] = useState(() => searchParams.get("via"));
  const callbackFailed = Boolean(cloudCallbackError || visitorCallbackError);
  const autoStartVisitor = hint === "visitor" && dashboardVisitorAccess && !callbackFailed;
  const [unprompted] = useState(
    () => cloudPrimary && !callbackFailed && !autoStartVisitor && claimAutoStart(),
  );
  const autoStartCloud = (hint === "cloud" || unprompted) && !cloudError && !callbackFailed;
  // Rome Cloud's link is the person asking to sign in, the same as a click.
  // A start from either of its links counts as the automatic one, so Back from
  // it waits for the click. A Rome with a local password has no cloud start.
  const startsFromLink = (hint === "cloud" && autoStartCloud && cloudPrimary) || autoStartVisitor;
  useEffect(() => {
    if (hint === "cloud") clearSignedOut();
    if (startsFromLink) markAutoStarted();
  }, [hint, startsFromLink]);
  useEffect(() => {
    if (!searchParams.has("via")) return;
    const next = new URLSearchParams(searchParams);
    next.delete("via");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  const visitorErrorMessage = visitorError || visitorCallbackError;
  const visitorAutoStarted = useRef(false);

  // An automatic start leaves for Rome Cloud within a moment, so the page
  // shows only that it is signing in: buttons nobody is asked to press would
  // flash by. They come back when the start fails, when Back restores the
  // page, and when the trip has not begun after a few seconds.
  const [waitingQuietly, setWaitingQuietly] = useState(
    (autoStartCloud && cloudPrimary) || autoStartVisitor,
  );
  useEffect(() => {
    if (!waitingQuietly) return;
    const show = () => setWaitingQuietly(false);
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) show();
    };
    const timer = window.setTimeout(show, QUIET_START_MS);
    window.addEventListener("pageshow", restored);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", restored);
    };
  }, [waitingQuietly]);
  const quiet = waitingQuietly && !cloudErrorMessage;

  const schema = loginSchema;
  const translated = (errors: ({ message?: string } | undefined)[] | undefined) =>
    errors?.map((error) => (error?.message ? { message: t(error.message) } : error));
  const serverMessage = serverError
    ? "text" in serverError
      ? serverError.text
      : t(serverError.key)
    : null;
  // Only a refused password is about a field; a lockout, an outage or a lost
  // connection is not, so it sits under the button and leaves the field alone.
  const passwordRefused =
    serverError !== null && "key" in serverError && serverError.key === INVALID_CREDENTIALS;

  const form = useForm({
    defaultValues: { userId: "", password: "" },
    validators: { onChange: schema, onSubmit: schema },
    onSubmit: async ({ value }) => {
      setServerError(null);
      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(value),
        });

        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          // The fields stay editable while the request is out; a refusal of
          // what was sent says nothing about what the reader has typed since.
          const current = form.state.values;
          if (
            res.status === 401 &&
            (current.userId !== value.userId || current.password !== value.password)
          )
            return;
          setServerError(
            res.status === 401
              ? { key: INVALID_CREDENTIALS }
              : res.status === 429
                ? { key: "login.errorTooManyAttempts" }
                : data.error
                  ? { text: data.error }
                  : { key: "login.errorFallback" },
          );
          return;
        }

        clearSignedOut();
        await queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
        navigate(takeLoginReturn());
      } catch {
        setServerError({ key: "networkError" });
      }
    },
  });

  async function startDashboardVisitorLogin() {
    if (visitorInFlight.current) return;
    visitorInFlight.current = true;
    clearSignedOut();
    setVisitorStarting(true);
    setVisitorError("");
    const result = await beginDashboardVisitorLogin();
    if (!result.ok) {
      visitorInFlight.current = false;
      setVisitorError(
        result.reason === "network" ? t("networkError") : t("visitorDashboard.errorStart"),
      );
      setVisitorStarting(false);
    }
  }

  // The ref survives StrictMode's double effect run, so one visit starts one attempt.
  useEffect(() => {
    if (!autoStartVisitor || visitorAutoStarted.current) return;
    visitorAutoStarted.current = true;
    void startDashboardVisitorLogin();
  });

  const passwordForm = (
    <form
      noValidate
      className="w-full text-left"
      onSubmit={(event) => {
        event.preventDefault();
        if (!form.state.isSubmitting) void form.handleSubmit();
      }}
    >
      <FieldGroup>
        <form.Field name="userId">
          {(field) => {
            const invalid = field.state.meta.isTouched && field.state.meta.errors.length > 0;
            return (
              <Field data-invalid={invalid || undefined}>
                <FieldLabel htmlFor={field.name}>{t("login.username")}</FieldLabel>
                <Input
                  id={field.name}
                  className="h-[var(--control-h-lg)] rounded-[var(--control-r-lg)]"
                  name={field.name}
                  type="text"
                  autoComplete="username"
                  value={field.state.value}
                  onChange={(event) => {
                    setServerError(null);
                    field.handleChange(event.target.value);
                  }}
                  onBlur={field.handleBlur}
                  aria-invalid={invalid || undefined}
                  aria-describedby={invalid ? `${field.name}-error` : undefined}
                />
                <FieldError
                  id={`${field.name}-error`}
                  errors={invalid ? translated(field.state.meta.errors) : undefined}
                />
              </Field>
            );
          }}
        </form.Field>

        <form.Field name="password">
          {(field) => {
            const fieldInvalid = field.state.meta.isTouched && field.state.meta.errors.length > 0;
            const invalid = fieldInvalid || passwordRefused;
            return (
              <Field data-invalid={invalid || undefined}>
                <FieldLabel htmlFor={field.name}>{t("login.password")}</FieldLabel>
                <Input
                  id={field.name}
                  className="h-[var(--control-h-lg)] rounded-[var(--control-r-lg)]"
                  name={field.name}
                  type="password"
                  autoComplete="current-password"
                  value={field.state.value}
                  onChange={(event) => {
                    setServerError(null);
                    field.handleChange(event.target.value);
                  }}
                  onBlur={field.handleBlur}
                  aria-invalid={invalid || undefined}
                  aria-describedby={invalid ? `${field.name}-error` : undefined}
                />
                <FieldError
                  id={`${field.name}-error`}
                  errors={
                    fieldInvalid
                      ? translated(field.state.meta.errors)
                      : passwordRefused && serverMessage
                        ? [{ message: serverMessage }]
                        : undefined
                  }
                />
              </Field>
            );
          }}
        </form.Field>

        {/* The button and its error stay together, closer than the fields. */}
        <div className="flex flex-col">
          <form.Subscribe<boolean> selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <AuthActionButton busy={isSubmitting} busyLabel={t("login.submitting")}>
                {t("login.submit")}
              </AuthActionButton>
            )}
          </form.Subscribe>
          {serverMessage && !passwordRefused && <AuthError>{serverMessage}</AuthError>}
        </div>
      </FieldGroup>
    </form>
  );

  // The quiet link that swaps between the cloud button and the password form.
  const switchMethod = (label: string, onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      className="mt-2 min-h-[var(--control-h-lg)] text-ui text-primary-text underline-offset-4 hover:underline focus:outline-none focus-visible:underline"
    >
      {label}
    </button>
  );

  let body: ReactNode;
  if (cloudPrimary) {
    // One Rome Cloud button for guardian and invited emails alike — the cloud
    // callback dispatches a non-owner into the visitor flow. The password form
    // swaps in by hiding the cloud block, not unmounting it: a start still in
    // flight keeps its busy state and auto-start guard, so swapping back can
    // never begin a second attempt that overwrites the first one's state cookie.
    body = (
      <>
        <div hidden={showLocalForm} className="w-full">
          {/* Signing out of this Rome keeps the Rome Cloud session, so the
              button alone would sign the same account in again. */}
          <CloudLoginButton
            onStartError={(message) => {
              setCloudError(message);
              setVisitorError("");
            }}
            autoStart={autoStartCloud}
            onClickStart={clearSignedOut}
            busy={visitorStarting}
            error={cloudErrorMessage}
            chooseAccount
          />
          {localPasswordAvailable &&
            switchMethod(t("login.useLocalPassword"), () => setShowLocalForm(true))}
        </div>
        {showLocalForm && (
          <>
            {passwordForm}
            {switchMethod(t("login.useCloud"), () => setShowLocalForm(false))}
          </>
        )}
      </>
    );
  } else {
    body = (
      <>
        {passwordForm}
        {/* The explicit visitor button survives only for the local-method arm,
            which has no cloud button to dispatch from. */}
        {dashboardVisitorAccess && (
          <>
            <AuthActionButton
              variant="outline"
              className="mt-3"
              busy={visitorStarting}
              busyLabel={t("visitorDashboard.connecting")}
              onClick={() => void startDashboardVisitorLogin()}
            >
              {t("visitorDashboard.signIn")}
            </AuthActionButton>
            {visitorErrorMessage && <AuthError>{visitorErrorMessage}</AuthError>}
          </>
        )}
      </>
    );
  }

  return (
    <AuthScreen title={quiet ? t("login.signingIn") : t("login.title")}>
      {/* Hidden, not unmounted: the cloud button inside owns the start. */}
      <div hidden={quiet} className="flex w-full flex-col items-center">
        {body}
        {showGoogleOAuth && (
          <Button asChild variant="outline" size="lg" className="mt-3 w-full touch-target">
            <a href="/api/oauth/google/start?intent=sign-in">
              <GoogleIcon />
              {t("login.google")}
            </a>
          </Button>
        )}
      </div>
    </AuthScreen>
  );
}
