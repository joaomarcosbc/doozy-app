/** The keyboard shortcuts (PRD RF-14), as the `?` help lists them. */
export const SHORTCUTS: ReadonlyArray<{ keys: string[]; label: string }> = [
  { keys: ["c"], label: "Capturar uma tarefa" },
  { keys: ["/"], label: "Buscar" },
  { keys: ["g", "h"], label: "Ir para Hoje" },
  { keys: ["g", "i"], label: "Ir para a Inbox" },
  { keys: ["g", "p"], label: "Ir para Projetos" },
  { keys: ["?"], label: "Mostrar os atalhos" },
];

/** Where `g` + key goes. */
export const GO_TO: Readonly<Record<string, string>> = { h: "/today", i: "/inbox", p: "/projects" };

/** How long `g` waits for its second key. */
export const SEQUENCE_TIMEOUT_MS = 1500;
