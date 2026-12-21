import { useLocation } from "react-router-dom";

/** A paint probe in the native host waits for the content of this route. */
export function SettingsContentReady() {
  const { pathname, search, hash } = useLocation();
  return <span hidden data-rome-settings-ready={`${pathname}${search}${hash}`} />;
}
