import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./themes.css";
import { App } from "./App";
import { loadFontsAfterPaint } from "./lib/fonts";

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

loadFontsAfterPaint();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
