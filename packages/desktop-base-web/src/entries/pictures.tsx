import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// The dashboard's own viewer, so this window and the dashboard in a browser
// show a picture the same way.
import { PictureWindow } from "../../../web/src/components/chat/PictureWindow";
import { buildThemeCss, getThemeDefinitions } from "../../../web/src/lib/theme";
import "@/pictures.css";

const style = document.createElement("style");
style.textContent = buildThemeCss(getThemeDefinitions());
document.head.append(style);

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root not found");

createRoot(rootEl).render(
  <StrictMode>
    <PictureWindow />
  </StrictMode>,
);
