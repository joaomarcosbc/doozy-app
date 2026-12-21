"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { isTheme, nextTheme, resolveDark, THEME_STORAGE_KEY, type Theme } from "@/lib/theme";

const LABELS: Record<Theme, string> = {
  light: "Tema claro",
  dark: "Tema escuro",
  system: "Tema do sistema",
};

const DARK_QUERY = "(prefers-color-scheme: dark)";
const listeners = new Set<() => void>();

function readSaved(): Theme {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(saved) ? saved : "system";
  } catch {
    return "system"; // storage blocked (privacy mode)
  }
}

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle(
    "dark",
    resolveDark(theme, matchMedia(DARK_QUERY).matches),
  );
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

// The server can't know the saved theme; hydration starts from "system" and React
// re-renders with the real value right after, without a hydration mismatch.
function getServerSnapshot(): Theme {
  return "system";
}

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, readSaved, getServerSnapshot);

  // Keep <html class="dark"> in sync when another tab changes the theme or, in "system" mode,
  // when the OS preference changes.
  useEffect(() => {
    applyTheme(theme);
    if (theme !== "system") return;
    const media = matchMedia(DARK_QUERY);
    const onChange = () => applyTheme("system");
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [theme]);

  function cycle() {
    const next = nextTheme(theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Not persisted; still applied below for this page view.
    }
    applyTheme(next);
    listeners.forEach((l) => l());
  }

  const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={cycle}
      aria-label={`${LABELS[theme]} (trocar)`}
      data-theme-choice={theme}
    >
      <Icon aria-hidden />
    </Button>
  );
}
