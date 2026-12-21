import { Navigate, useLocation } from "react-router-dom";
import { settingsNavigation } from "@/lib/settings-prerender";

/** A paint probe in the native host waits for the content of this route. */
export function SettingsContentReady() {
  const { pathname, search, hash, state } = useLocation();
  return (
    <span
      hidden
      data-rome-settings-ready={`${pathname}${search}${hash}`}
      data-rome-settings-navigation-id={settingsNavigation(state)?.settingsNavigationId}
    />
  );
}

/** Carry the native request through an intentional settings redirect. */
export function SettingsRedirect({ to }: { to: string }) {
  return <Navigate to={to} state={settingsNavigation(useLocation().state)} replace />;
}
