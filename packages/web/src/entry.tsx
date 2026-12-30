import { dashboardRenders } from "./hooks/use-dashboard-activity";
import { renderApp } from "./main";

if (dashboardRenders(window.navigator.userAgent, window.self !== window.top)) renderApp();
