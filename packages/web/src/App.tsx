import { clearAllChatDrafts } from "./lib/chat-draft-storage";
import { clearAllPinnedMessages } from "./lib/pinned-message-storage";
import { hasSession, useAuthStateSnapshot } from "./lib/auth-state";
import { invalidateNewChatDrafts } from "./lib/new-chat-draft-storage";
import { Suspense, use, useEffect, useRef } from "react";
import { lazy } from "./lib/lazy-with-reload";
import { Navigate, Route, Routes } from "react-router-dom";
import { Toaster } from "./components/ui/sonner";
import { SlotProvider } from "./components/slot";
import { SettingsRedirect } from "./components/settings-content-ready";
import { AuthGate } from "./shell/AuthGate";
import { RomeShellLayout } from "./shell/RomeShellLayout";
import { useHostNavigation } from "./hooks/use-host-navigation";
import { useAppRemixResume } from "./hooks/use-app-remix-resume";
import { useCloudLoginReturn } from "./hooks/use-cloud-login-return";
import { useRereadAiToolsForNativeApp } from "./hooks/use-ai-tools-status";
import { useGuardianLanguageSync } from "./hooks/use-guardian-language-sync";
import { useInvalidateSettings } from "./hooks/use-settings";
import { useSettingsBackdrop } from "./hooks/use-settings-backdrop";
import { useSettingsPrerender } from "./lib/settings-prerender";
import FreePage, { HomeRedirect, MainChatRedirect } from "./pages/free/FreePage";
import AppEmbeddedPage from "./pages/AppEmbeddedPage";
import AppFullPage from "./pages/AppFullPage";
import { DEV_ROUTES } from "./pages/dev/dev-routes";

// /chat is the home route and what the first-load trace targets, so FreePage +
// the shell stay eager. So do the two app pages: a page in its own chunk is
// shown at least 300 ms after its Suspense fallback (React's reveal throttle),
// and the phone opens every app straight at its page. Every other route is
// split into its own chunk so the initial bundle for /chat doesn't ship
// Settings, Memory, etc.
const LoginPage = lazy(() => import("./pages/LoginPage"));
const ConnectPage = lazy(() => import("./pages/ConnectPage"));
const OnboardPage = lazy(() => import("./pages/OnboardPage"));
const CallbackPage = lazy(() => import("./pages/CallbackPage"));
const SharePage = lazy(() => import("./pages/share/SharePage"));
const JoinPage = lazy(() => import("./pages/JoinPage"));
const AssistantsPage = lazy(() => import("./pages/AssistantsPage"));
const MemoryPage = lazy(() => import("./pages/MemoryPage"));
const ProjectsPage = lazy(() => import("./pages/ProjectsPage"));
const RoutinesPage = lazy(() => import("./pages/RoutinesPage"));
const RoutineDetailPage = lazy(() => import("./pages/RoutineDetailPage"));
const SessionsPage = lazy(() => import("./pages/SessionsPage"));
const AppsIndexPage = lazy(() => import("./pages/AppsIndexPage"));
const AppDetailPage = lazy(() => import("./pages/AppDetailPage"));
const AppInstallConfirmPage = lazy(() => import("./pages/AppInstallConfirmPage"));
const AppRemixConfirmPage = lazy(() => import("./pages/AppRemixConfirmPage"));
const DesktopPage = lazy(() => import("./pages/DesktopPage"));
const DeviceConnectPage = lazy(() => import("./pages/DeviceConnectPage"));
const ConnectAccountPage = lazy(() => import("./pages/ConnectAccountPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const SettingsDialog = lazy(() => import("./pages/SettingsDialog"));
const SettingsTabPage = lazy(() => import("./pages/SettingsTabPage"));
const ConnectionDetailPage = lazy(() => import("./pages/ConnectionDetailPage"));
const DeviceActivityPage = lazy(() => import("./pages/DeviceActivityPage"));
// Dev-only pages (src/pages/dev/). import.meta.env.DEV is statically false in
// production builds, so the route entries below are dropped AND — because each
// registry entry's lazy() dynamic import is only referenced from inside the
// dead `import.meta.env.DEV` branch — the page chunks are never emitted.
// DEV_ROUTES is the single source of truth shared with the /dev index page:
// add a dev page by adding one entry there, nothing here.
const DevIndexPage = import.meta.env.DEV
  ? lazy(() => import("./pages/dev/DevIndexPage"))
  : () => null;

function SettingsLanguageSync() {
  useGuardianLanguageSync({ saveBeforeLoad: true });
  return null;
}

function DashboardShell({ pendingChatDrafts }: { pendingChatDrafts?: Promise<void> }) {
  if (pendingChatDrafts) use(pendingChatDrafts);
  return <RomeShellLayout />;
}

export default function App({ pendingChatDrafts }: { pendingChatDrafts?: Promise<void> }) {
  const auth = useAuthStateSnapshot();
  const prerendering = useSettingsPrerender();
  useEffect(() => {
    if (
      !prerendering &&
      auth.ready &&
      auth.backendReachable &&
      auth.bootstrap &&
      !hasSession(auth.bootstrap)
    ) {
      invalidateNewChatDrafts();
      clearAllChatDrafts();
      clearAllPinnedMessages();
    }
  }, [auth, prerendering]);
  // One root-level bridge turns SDK `navigateRome`/`startChat` events into
  // react-router navigations for every surface (shell, full-mode apps, auth).
  useHostNavigation();
  useRereadAiToolsForNativeApp();
  const { backdrop, hideBackdrop, settingsOpen, close: closeSettings } = useSettingsBackdrop();
  // Native Chat can rename the agent while this document prepares.
  const refreshSettingsOnReveal = useRef(prerendering);
  const invalidateSettings = useInvalidateSettings();
  useEffect(() => {
    if (prerendering || !refreshSettingsOnReveal.current) return;
    refreshSettingsOnReveal.current = false;
    if (hideBackdrop) void invalidateSettings({ cancelInFlight: true, exact: true });
  }, [hideBackdrop, invalidateSettings, prerendering]);
  const resumeRemix = useAppRemixResume();
  const cloudLoginReturn = useCloudLoginReturn();
  // Resume before mounting AuthGate so its login-to-home redirect cannot race us.
  if (resumeRemix) return <Navigate to={resumeRemix} replace />;
  if (cloudLoginReturn) return <Navigate to={cloudLoginReturn} replace />;

  return (
    <SlotProvider>
      <Toaster position="top-right" />
      <Suspense fallback={null}>
        {/* A route that only redirects also goes in REDIRECT_ONLY in
            use-settings-backdrop.ts, or it would close Settings from behind. */}
        <Routes location={backdrop}>
          <Route
            path="/login"
            element={
              <AuthGate>
                <LoginPage />
              </AuthGate>
            }
          />
          <Route
            path="/connect"
            element={
              <AuthGate>
                <ConnectPage />
              </AuthGate>
            }
          />
          <Route
            path="/onboard"
            element={
              <AuthGate>
                <OnboardPage />
              </AuthGate>
            }
          />
          <Route path="/callback" element={<CallbackPage />} />

          {/* Public, login-free shared chat — outside AuthGate (no session). */}
          <Route path="/share/:token" element={<SharePage />} />
          {/* An invite link: public, the link is the credential. */}
          <Route path="/join/:token" element={<JoinPage />} />

          {/* Dev-only /dev index + one route per DEV_ROUTES entry. Whole block
              compiles out of production (import.meta.env.DEV is statically
              false), taking the lazy page chunks with it. */}
          {import.meta.env.DEV && <Route path="/dev" element={<DevIndexPage />} />}
          {import.meta.env.DEV &&
            DEV_ROUTES.map(({ path, Component }) => (
              <Route key={path} path={path} element={<Component />} />
            ))}

          {/* Rome has no Inbox app; old links to the page it had land on the
              home page. */}
          <Route path="/apps/inbox/*" element={<Navigate to="/" replace />} />
          <Route path="/full/apps/inbox/*" element={<Navigate to="/" replace />} />
          {/* Sessions is a host-owned app. show_app addresses it through the
              same /full/apps/:appId/:route shape as installed apps so it can
              be mounted as a workspace tile for background fork processing. */}
          <Route
            path="/full/apps/sessions/*"
            element={
              <AuthGate>
                <SessionsPage />
              </AuthGate>
            }
          />
          <Route
            path="/full/apps/:appId/*"
            element={
              <AuthGate>
                <AppFullPage />
              </AuthGate>
            }
          />

          <Route
            element={
              prerendering || hideBackdrop ? (
                <></>
              ) : (
                <AuthGate>
                  <DashboardShell pendingChatDrafts={pendingChatDrafts} />
                </AuthGate>
              )
            }
          >
            <Route path="/" element={<HomeRedirect />} />
            <Route path="/chat/concierge" element={<MainChatRedirect />} />
            <Route path="/chat/*" element={<FreePage />} />
            {/* The signed-in person's main Concierge chat. It shares FreePage
                with /chat/*, so moving between it and a topic chat keeps the
                workspace mounted. */}
            <Route path="/message" element={<FreePage />} />
            {/* The Activity page keeps the Sessions address. */}
            <Route path="/activity" element={<Navigate to="/sessions" replace />} />
            <Route path="/assistants" element={<AssistantsPage />} />
            <Route path="/memory/*" element={<MemoryPage />} />
            <Route path="/projects/*" element={<ProjectsPage />} />
            <Route path="/sessions/*" element={<SessionsPage />} />
            <Route path="/routines" element={<RoutinesPage />} />
            <Route path="/routines/:id" element={<RoutineDetailPage />} />
            <Route path="/events" element={<Navigate to="/routines" replace />} />
            <Route path="/apps" element={<AppsIndexPage />} />
            <Route path="/install-app/:handle" element={<AppInstallConfirmPage />} />
            <Route path="/install-app/:handle/:slug" element={<AppInstallConfirmPage />} />
            <Route path="/remix-app" element={<AppRemixConfirmPage />} />
            {/* Deliberately OUTSIDE /apps/:appId/* — AuthGate classifies
                /apps/<segment> via getRoutedAppId, so a details route in that
                namespace would be treated as embedded app "detail" (public-app
                visitor exemptions could then apply to this guardian-only host
                page, and a real app with id "detail" would be shadowed). */}
            <Route path="/app-details/:appId" element={<AppDetailPage />} />
            <Route path="/apps/:appId/*" element={<AppEmbeddedPage />} />
            <Route path="/desktop" element={<DesktopPage />} />
            {/* Where a connect card's Connect leads for a device capability;
                the device's own app opens its flow at this path. */}
            <Route path="/connections/device/:capability" element={<DeviceConnectPage />} />
            {/* The link Rome sends a sender it does not know. Not /connect, which
                is the instance-enroll page. */}
            <Route path="/connect-account" element={<ConnectAccountPage />} />
            {/* Guide merged into the Showcases app; keep the old path working. */}
            <Route path="/guide" element={<Navigate to="/apps/showcases" replace />} />
          </Route>

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        {settingsOpen ? (
          <AuthGate>
            {hideBackdrop && !prerendering && <SettingsLanguageSync />}
            <SettingsDialog onClose={closeSettings}>
              <Suspense fallback={null}>
                <Routes>
                  <Route path="/settings" element={<SettingsPage />} />
                  {/* App keys moved from its own page into a sheet on the Advanced
                      tab; keep the old path working. The static segment outranks
                      `:serviceId`, so it never reaches ConnectionDetailPage's
                      unknown-id redirect. */}
                  <Route
                    path="/settings/connections/app-keys"
                    element={<SettingsRedirect to="/settings/advanced" />}
                  />
                  <Route
                    path="/settings/connections/:serviceId"
                    element={<ConnectionDetailPage />}
                  />
                  <Route path="/settings/devices/:deviceId" element={<DeviceActivityPage />} />
                  <Route path="/settings/:tab" element={<SettingsTabPage />} />
                </Routes>
              </Suspense>
            </SettingsDialog>
          </AuthGate>
        ) : null}
      </Suspense>
    </SlotProvider>
  );
}
