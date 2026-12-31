"use client";
// Registers the service worker (public/sw.js) in production builds, after the page has loaded.
import { useEffect } from "react";

export function ServiceWorker() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    const go = () => navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
    if (document.readyState === "complete") go();
    else addEventListener("load", go, { once: true });
  }, []);
  return null;
}
