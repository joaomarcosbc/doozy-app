"use client";

import { WifiOff } from "lucide-react";
import { useOffline } from "next/offline";
import { useEffect } from "react";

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

/**
 * Shown while there's no connection (experimental.useOffline). Navigations and Server Actions wait
 * and retry on their own when it comes back; this tells João why nothing is moving.
 */
export function OfflineBanner() {
  const offline = useOffline();
  return (
    <div role="status" aria-live="polite">
      {offline ? (
        <p className="flex items-center justify-center gap-2 bg-foreground px-4 py-1.5 text-sm text-background">
          <WifiOff aria-hidden className="size-4" />
          Sem conexão. Mantenha o Doozy aberto: o que estiver pendente será enviado quando a
          internet voltar.
        </p>
      ) : null}
    </div>
  );
}
