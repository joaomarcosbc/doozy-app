import type { MetadataRoute } from "next";

/** Web app manifest (T2.11, PRD RF-33): installable, opening on Hoje. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Doozy",
    short_name: "Doozy",
    description: "Quadro de tarefas pessoal do João, operável por agentes.",
    lang: "pt-BR",
    start_url: "/today",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      { name: "Hoje", url: "/today" },
      { name: "Inbox", url: "/inbox" },
    ],
  };
}
