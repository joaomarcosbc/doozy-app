"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { isTheme, nextTheme, resolveDark, THEME_STORAGE_KEY, type Theme } from "@/lib/theme";

const LABELS: Record<Theme, string> = {
  light: "Tema claro",
  dark: "Tema escuro",
  system: "Tema do sistema",
};

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function getSnapshot(): Theme {
  const saved = localStorage.getItem(THEME_STORAGE_KEY);
  return isTheme(saved) ? saved : "system";
}

// The server can't know the saved theme; hydration starts from "system" and React
// re-renders with the real value right after, without a hydration mismatch.
function getServerSnapshot(): Theme {
  return "system";
}

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  function cycle() {
    const next = nextTheme(theme);
    localStorage.setItem(THEME_STORAGE_KEY, next);
    const prefersDark = matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.classList.toggle("dark", resolveDark(next, prefersDark));
    listeners.forEach((l) => l());
  }

  const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  return (
    <Button variant="ghost" size="icon" onClick={cycle} aria-label={`${LABELS[theme]} (trocar)`}>
      <Icon aria-hidden />
    </Button>
  );
}
