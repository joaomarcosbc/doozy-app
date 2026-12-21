"use client";

import { WifiOff } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

/** Registers the service worker (public/sw.js), which shows an offline page when a page can't load. */
export function ServiceWorker() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch((error) => console.warn("Service worker registration failed", error));
  }, []);
  return null;
}

function subscribe(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

/**
 * Shown while the browser reports no connection. There's no offline data mode (T2.11): actions made
 * now fail and say so, as they always did, so nothing looks saved when it isn't.
 */
export function OfflineBanner() {
  const offline = useSyncExternalStore(
    subscribe,
    () => !navigator.onLine,
    () => false,
  );
  return (
    <div role="status" aria-live="polite">
      {offline ? (
        <p className="flex items-center justify-center gap-2 bg-foreground px-4 py-1.5 text-sm text-background">
          <WifiOff aria-hidden className="size-4" />
          Sem conexão. Nada será salvo até a internet voltar.
        </p>
      ) : null}
    </div>
  );
}
