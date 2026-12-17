import { useEffect, useState } from "react";
import { useForm } from "@tanstack/react-form";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff } from "lucide-react";
import { z } from "zod";

import { AuthActionButton, AuthScreen } from "@/components/auth-screen";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { AUTH_QUERY_KEY, useAuthStateSnapshot } from "@/lib/auth-state";

// Local-first setup, and the whole of it: the username and password that lock
// this Rome to its guardian. Creating the account also finishes setup
// server-side (the username becomes the display name, the agent gets a preset
// identity), so no name is asked for here. A cloud box never reaches this
// page — its sign-in callback creates the seat and finishes setup.
export default function OnboardPage() {
  const { t } = useTranslation("onboard");
  const { bootstrap } = useAuthStateSnapshot();
  const queryClient = useQueryClient();

  // Repair path for an instance that was signed in but mid-onboarding when this
  // version landed: there is no profile step left to finish, so mark setup
  // complete and let the gate route on. Without this the phase would hold at
  // `needs-onboarding` against a page that only creates accounts.
  const stranded = bootstrap?.phase === "needs-onboarding";
  useEffect(() => {
    if (!stranded) return;
    void (async () => {
      await fetch("/api/onboard/complete", { method: "POST", credentials: "include" }).catch(
        () => {},
      );
      await queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
    })();
  }, [stranded, queryClient]);

  if (stranded) return null;

  return (
    <AuthScreen title={t("page.title")}>
      <AccountStep />
    </AuthScreen>
  );
}

// Messages are translation keys, translated where they show, so an error
// already on screen follows a change of language.
const accountSchema = z.object({
  userId: z.string().trim().min(1, "account.errorUsernameRequired"),
  password: z.string().min(8, "account.errorPasswordTooShort"),
});

/** A server's own sentence shows as sent; a local failure is a key. */
type ServerError = { text: string } | { key: string } | null;

function AccountStep() {
  const { t } = useTranslation("onboard");
  const queryClient = useQueryClient();
  const [serverError, setServerError] = useState<ServerError>(null);
  const [showPassword, setShowPassword] = useState(false);
  const schema = accountSchema;
  const translated = (errors: ({ message?: string } | undefined)[] | undefined) =>
    errors?.map((error) => (error?.message ? { message: t(error.message) } : error));
  const serverMessage = serverError
    ? "text" in serverError
      ? serverError.text
      : t(serverError.key)
    : null;

  const form = useForm({
    defaultValues: { userId: "", password: "" },
    validators: { onChange: schema, onSubmit: schema },
    onSubmit: async ({ value }) => {
      setServerError(null);
      try {
        const response = await fetch("/api/onboard/create-account", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ userId: value.userId, password: value.password }),
        });

        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          setServerError(data.error ? { text: data.error } : { key: "account.errorFallback" });
          return;
        }

        // Setup is complete server-side, so refreshing the auth state flips the
        // phase to `ready` and AuthGate redirects home. Navigating
        // here too would race that redirect.
        await queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
      } catch {
        setServerError({ key: "account.networkError" });
      }
    },
  });

  return (
    <form
      className="w-full text-left"
      noValidate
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
                <FieldLabel htmlFor={field.name}>{t("account.username")}</FieldLabel>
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
            // A refused account belongs to what the reader just typed, so it
            // shows under the last field, not under the button.
            const invalid = fieldInvalid || serverMessage !== null;
            const hintId = `${field.name}-hint`;
            const errorId = `${field.name}-error`;
            return (
              <Field data-invalid={invalid || undefined}>
                <FieldLabel htmlFor={field.name}>{t("account.password")}</FieldLabel>
                <div className="relative">
                  <Input
                    id={field.name}
                    name={field.name}
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    value={field.state.value}
                    onChange={(event) => {
                      setServerError(null);
                      field.handleChange(event.target.value);
                    }}
                    onBlur={field.handleBlur}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? errorId : hintId}
                    className="h-[var(--control-h-lg)] rounded-[var(--control-r-lg)] pr-12"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={
                      showPassword ? t("account.hidePassword") : t("account.showPassword")
                    }
                    aria-pressed={showPassword}
                    className="absolute inset-y-0 right-0 flex w-[var(--control-h-lg)] items-center justify-center text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring focus:ring-offset-0 rounded-8"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden />
                    )}
                  </button>
                </div>
                {invalid ? (
                  <FieldError
                    id={errorId}
                    errors={
                      fieldInvalid
                        ? translated(field.state.meta.errors)
                        : [{ message: serverMessage ?? "" }]
                    }
                  />
                ) : (
                  <p id={hintId} className="text-ui text-muted-foreground">
                    {t("account.passwordHint")}
                  </p>
                )}
              </Field>
            );
          }}
        </form.Field>

        <form.Subscribe<boolean> selector={(state) => state.isSubmitting}>
          {(isSubmitting) => (
            <AuthActionButton busy={isSubmitting} busyLabel={t("account.submitting")}>
              {t("account.submit")}
            </AuthActionButton>
          )}
        </form.Subscribe>
      </FieldGroup>
    </form>
  );
}
