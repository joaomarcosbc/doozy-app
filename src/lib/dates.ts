/** João's time zone: "today", "overdue" and "due soon" are computed here (PRD RF-12). */
export const APP_TIME_ZONE = "America/Sao_Paulo";

/** Today's date (`YYYY-MM-DD`) in the app's time zone. */
export function todayISO(now: Date = new Date(), timeZone = APP_TIME_ZONE): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(now);
}

/** Whole days from `today` to `date`, both `YYYY-MM-DD` (negative = past). */
export function daysBetween(today: string, date: string): number {
  return Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000,
  );
}

const SHORT = new Intl.DateTimeFormat("pt-BR", { day: "numeric", month: "short", timeZone: "UTC" });
const WITH_YEAR = new Intl.DateTimeFormat("pt-BR", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** "25 de dez." (adds the year when it isn't the current one). */
export function formatDate(date: string, today: string = todayISO()): string {
  const d = new Date(`${date}T00:00:00Z`);
  return (date.slice(0, 4) === today.slice(0, 4) ? SHORT : WITH_YEAR).format(d);
}

const DATE_TIME = new Intl.DateTimeFormat("pt-BR", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: APP_TIME_ZONE,
});

/** "21 de dez. de 2026, 14:03", in João's time zone (the same on server and client). */
export function formatDateTime(at: Date | string): string {
  return DATE_TIME.format(typeof at === "string" ? new Date(at) : at);
}
