import { Navigate, useLocation } from "react-router-dom";
import { settingsNavigationId } from "@/lib/settings-prerender";

/** A paint probe in the native host waits for the content of this route. */
export function SettingsContentReady() {
  const { pathname, search, hash, state } = useLocation();
  return (
    <span
      hidden
      data-rome-settings-ready={`${pathname}${search}${hash}`}
      data-rome-settings-navigation-id={settingsNavigationId(state)}
    />
  );
}

/** Carry the native request through an intentional settings redirect. */
export function SettingsRedirect({ to }: { to: string }) {
  const id = settingsNavigationId(useLocation().state);
  return <Navigate to={to} state={id ? { settingsNavigationId: id } : undefined} replace />;
}
