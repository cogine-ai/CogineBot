import { Trans, useLingui } from "@lingui/react/macro";
import {
  credentialIssue,
  signupRequiresEmailVerification,
  spaceInvitationToken,
} from "@rakazo/core";
import { Button, Input, Label } from "@rakazo/ui-web";
import { Eye, EyeOff, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { authClient } from "../lib/auth";
import type { AuthCapabilities } from "../lib/auth-capabilities";
import { fetchAuthCapabilities } from "../lib/auth-capabilities";
import {
  authDestination,
  isNativeAuthDestination,
  isSlackAuthDestination,
  isTransferAuthDestination,
} from "../lib/auth-destination";
import { clearSpaceSelection } from "../lib/rpc";
import { runSsoFlow } from "../lib/sso-flow";
import { authErrorText, credentialIssueText } from "../lib/user-error";

type AuthMode = "in" | "up" | "forgot";

const fieldClass = "mt-2 h-12 rounded-xl px-4 text-base md:text-base";
export const submitClass = "mt-3 h-12 w-full rounded-xl text-base";

export function AuthPage({
  mode,
  embedded = false,
  emailDraft,
}: {
  mode: AuthMode;
  embedded?: boolean;
  emailDraft?: { email: string; setEmail: (email: string) => void };
}) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { hash } = useLocation();
  const invitation = spaceInvitationToken(hash) ? hash : "";
  const [localEmail, setLocalEmail] = useState("");
  const { email, setEmail } = emailDraft ?? { email: localEmail, setEmail: setLocalEmail };
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(() => {
    const code = searchParams.get("error");
    if (!code) return null;
    return authErrorText({ code }, t`Could not continue`);
  });
  const [pending, setPending] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  // Signup triggers a session refresh that remounts the anonymous auth page.
  const sent = resetSent || searchParams.get("verify") === "email";
  const [reset, setReset] = useState<AuthCapabilities | null>(null);
  const [capabilityError, setCapabilityError] = useState(false);
  const [capabilityAttempt, setCapabilityAttempt] = useState(0);
  const passwordFieldId = mode === "in" ? "current-password" : "new-password";
  const title = sent ? (
    <Trans>Check your email</Trans>
  ) : mode === "in" ? (
    <Trans>Sign in to CogineBot</Trans>
  ) : mode === "up" ? (
    <Trans>Create your CogineBot</Trans>
  ) : (
    <Trans>Reset your password</Trans>
  );

  useEffect(() => {
    setReset(null);
    setCapabilityError(false);
    let active = true;
    void fetchAuthCapabilities()
      .then((capabilities) => {
        if (active) setReset(capabilities);
      })
      .catch(() => {
        if (active) setCapabilityError(true);
      });
    return () => {
      // Do not abort on unmount: a guard redirect that bounces through this
      // page only mounts it for a render or two, and the cancelled fetch then
      // surfaces as a failed request. `active` drops the result; the request
      // keeps its own time bound.
      active = false;
    };
  }, [mode, capabilityAttempt]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!reset?.passwordAuth || pending) return;
    const issue = credentialIssue({ email, password: mode === "forgot" ? undefined : password });
    if (issue) {
      setError(credentialIssueText(issue));
      return;
    }
    setPending(true);
    setError(null);
    try {
      if (mode === "forgot") {
        if (!reset?.passwordReset || !reset.resetUrl) {
          setError(t`Password recovery is not configured for this server`);
          return;
        }
        const result = await authClient.requestPasswordReset({
          email: email.trim(),
          redirectTo: reset.resetUrl,
        });
        if (result.error) {
          setError(authErrorText(result.error, t`Could not send reset email`));
          return;
        }
        setResetSent(true);
        return;
      }
      const trimmedEmail = email.trim();
      const credentials = {
        email: trimmedEmail,
        password,
        ...(invitation ? { callbackURL: `/${invitation}` } : {}),
      };
      const result =
        mode === "up"
          ? await authClient.signUp.email({
              ...credentials,
              name: name || trimmedEmail.split("@")[0] || "User",
            })
          : await authClient.signIn.email(credentials);
      if (result.error) {
        setError(authErrorText(result.error, t`Could not continue`));
        return;
      }
      if (mode === "up" && signupRequiresEmailVerification(result.data)) {
        navigate(`/sign-up?verify=email${invitation}`);
        return;
      }
      const destination = mode === "up" ? "/onboarding" : authDestination(searchParams.get("next"));
      // Native kickoff checks the initiating user and keeps its original Space.
      // Clearing shared selection here would cancel that attempt in its opening tab.
      if (!isNativeAuthDestination(destination)) clearSpaceSelection();
      // Better Auth follows the invitation callback itself on successful password sign-in.
      if (mode === "in" && invitation) return;
      // The authenticated route performs the one full-page kickoff after session routing catches up.
      if (isNativeAuthDestination(destination))
        navigate(`/sign-in?next=${encodeURIComponent(destination)}`, { replace: true });
      else navigate(invitation ? `/${invitation}` : destination);
    } catch {
      setError(t`Could not reach the server`);
    } finally {
      setPending(false);
    }
  }

  async function signInWithSso() {
    setError(null);
    try {
      const destination = invitation ? `/${invitation}` : authDestination(searchParams.get("next"));
      const newUserDestination = invitation ? destination : "/onboarding";
      const errorDestination =
        isNativeAuthDestination(destination) ||
        isSlackAuthDestination(destination) ||
        isTransferAuthDestination(destination)
          ? `/sign-in?next=${encodeURIComponent(destination)}`
          : `/sign-in${invitation}`;
      const result = await runSsoFlow(
        (disableRedirect, callbackURL) =>
          authClient.signIn.social({
            disableRedirect,
            provider: "oidc",
            newUserCallbackURL: callbackURL(newUserDestination),
            callbackURL: callbackURL(destination),
            errorCallbackURL: callbackURL(errorDestination),
          }),
        [destination, newUserDestination, errorDestination],
      );
      if (result.error) setError(authErrorText(result.error, t`Could not continue`));
    } catch {
      setError(t`Could not continue`);
    }
  }

  return (
    <AuthFrame onSubmit={submit} title={title} embedded={embedded} confirmation={sent}>
      {sent ? (
        <Link to={`/sign-in${invitation}`} className="first-run-primary first-run-download w-full">
          <Trans>Back to sign in</Trans>
        </Link>
      ) : (
        <>
          {capabilityError ? (
            <div role="alert" className="w-full text-center">
              <p>
                <Trans>Could not load sign-in options</Trans>
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCapabilityAttempt((attempt) => attempt + 1)}
              >
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : !reset ? (
            <p role="status">
              <Trans>Loading…</Trans>
            </p>
          ) : null}
          {reset?.sso && !reset.passwordAuth && mode !== "forgot" ? (
            <Button
              type="button"
              disabled={pending}
              className="first-run-primary w-full"
              onClick={() => void signInWithSso()}
            >
              <Trans>Continue with {reset.sso.name}</Trans>
            </Button>
          ) : null}
          {error && !reset?.passwordAuth ? (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {reset?.passwordAuth ? (
            <>
              {mode === "up" ? (
                <div className="first-run-auth-field">
                  <Label htmlFor="name" className="text-muted-foreground">
                    <Trans>Name</Trans>
                  </Label>
                  <Input
                    id="name"
                    name="name"
                    autoComplete="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t`Your name`}
                    className={fieldClass}
                  />
                </div>
              ) : null}
              <div className="first-run-auth-field">
                <Label htmlFor="email" className="text-muted-foreground">
                  <Trans>Email</Trans>
                </Label>
                <Input
                  id="email"
                  name="email"
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t`Your email address`}
                  type="email"
                  required
                  className={fieldClass}
                />
              </div>
              {mode !== "forgot" ? (
                <div className="first-run-auth-field">
                  <div className="first-run-password-label">
                    <Label htmlFor={passwordFieldId}>
                      <Trans>Password</Trans>
                    </Label>
                    {mode === "in" && reset?.passwordReset && (
                      <Link to="/forgot-password">
                        <Trans>Forgot password?</Trans>
                      </Link>
                    )}
                  </div>
                  <div className="first-run-password-input">
                    <Input
                      id={passwordFieldId}
                      name="password"
                      autoComplete={mode === "in" ? "current-password" : "new-password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={t`Password`}
                      type={showPassword ? "text" : "password"}
                      aria-invalid={Boolean(error)}
                      required
                      minLength={8}
                      className={`${fieldClass} pr-12`}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => setShowPassword((shown) => !shown)}
                      aria-label={showPassword ? t`Hide password` : t`Show password`}
                      aria-pressed={showPassword}
                      className="first-run-password-toggle"
                    >
                      {showPassword ? <EyeOff /> : <Eye />}
                    </Button>
                  </div>
                </div>
              ) : null}
              {error ? (
                <p role="alert" className="first-run-auth-error">
                  {error}
                </p>
              ) : null}
              <Button
                type="submit"
                size="lg"
                disabled={pending}
                className="first-run-primary w-full"
              >
                {pending ? (
                  <>
                    <LoaderCircle className="first-run-spinner" aria-hidden="true" />
                    <Trans>Working…</Trans>
                  </>
                ) : mode === "in" ? (
                  <Trans>Continue with email</Trans>
                ) : mode === "forgot" ? (
                  <Trans>Send reset link</Trans>
                ) : (
                  <Trans>Create account</Trans>
                )}
              </Button>
              {reset.sso && mode !== "forgot" ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  className="first-run-auth-sso w-full"
                  onClick={() => void signInWithSso()}
                >
                  <Trans>Continue with {reset.sso.name}</Trans>
                </Button>
              ) : null}
              <p className="first-run-auth-footer">
                {mode === "in" ? (
                  <>
                    <Trans>Don’t have an account?</Trans>{" "}
                    <Link to={`/sign-up${invitation}`}>
                      <Trans>Sign up</Trans>
                    </Link>
                  </>
                ) : mode === "up" ? (
                  <>
                    <Trans>Already have an account?</Trans>{" "}
                    <Link to={`/sign-in${invitation}`}>
                      <Trans>Sign in</Trans>
                    </Link>
                  </>
                ) : (
                  <Link to="/sign-in" className="first-run-muted-link">
                    <Trans>Back to sign in</Trans>
                  </Link>
                )}
              </p>
            </>
          ) : null}
        </>
      )}
    </AuthFrame>
  );
}

export function PasswordResetPage() {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState<string | null>(
    params.get("error") || !params.get("token") ? t`This reset link is invalid or expired` : null,
  );

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const token = params.get("token");
    if (!token) return;
    if (password !== confirmation) {
      setError(t`Passwords do not match`);
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await authClient.resetPassword({ newPassword: password, token });
      if (result.error) {
        setError(authErrorText(result.error, t`Could not reset password`));
        return;
      }
      setComplete(true);
    } catch {
      setError(t`Could not reach the server`);
    } finally {
      setPending(false);
    }
  }

  return (
    <AuthFrame onSubmit={submit} title={<Trans>Choose a new password</Trans>}>
      {complete ? (
        <div role="status" className="w-full text-center">
          <p className="text-lg">
            <Trans>Password updated</Trans>
          </p>
          <Link to="/sign-in" className="mt-6 inline-block font-medium">
            <Trans>Sign in</Trans>
          </Link>
        </div>
      ) : (
        <>
          <PasswordField
            id="new-password"
            label={t`New password`}
            value={password}
            onChange={setPassword}
          />
          <PasswordField
            id="confirm-password"
            label={t`Confirm password`}
            value={confirmation}
            onChange={setConfirmation}
            className="mt-4"
          />
          {error ? (
            <p role="alert" className="mt-3 w-full text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <Button
            type="submit"
            size="lg"
            disabled={pending || !params.get("token")}
            className={submitClass}
          >
            {pending ? <Trans>Working…</Trans> : <Trans>Reset password</Trans>}
          </Button>
          <Link to="/sign-in" className="mt-6 font-medium">
            <Trans>Back to sign in</Trans>
          </Link>
        </>
      )}
    </AuthFrame>
  );
}

export function AuthFrame({
  title,
  onSubmit,
  children,
  embedded,
  confirmation,
}: {
  embedded?: boolean;
  confirmation?: boolean;
  title: React.ReactNode;
  onSubmit: (event: React.FormEvent) => void;
  children: React.ReactNode;
}) {
  if (embedded)
    return (
      <form onSubmit={onSubmit} className="first-run-auth-form" data-confirmation={confirmation}>
        <h1 aria-live="polite">{title}</h1>
        {children}
      </form>
    );
  return (
    <div className="flex min-h-full items-center justify-center bg-background px-6 py-16 text-foreground">
      <form onSubmit={onSubmit} className="flex w-[460px] flex-col items-center">
        <img src="/icon-192.png" alt="" className="size-[74px] shrink-0" />
        <h1 aria-live="polite" className="mb-9 mt-7 text-4xl font-medium tracking-tight">
          {title}
        </h1>
        {children}
      </form>
    </div>
  );
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  className = "",
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <div className={`w-full ${className}`}>
      <Label htmlFor={id} className="text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        name={id}
        autoComplete="new-password"
        type="password"
        required
        minLength={8}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={fieldClass}
      />
    </div>
  );
}
