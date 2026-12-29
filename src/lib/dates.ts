/** João's time zone: "today", "overdue" and "due soon" are computed here (PRD RF-12). */
export const APP_TIME_ZONE = "America/Sao_Paulo";

/** Today's date (`YYYY-MM-DD`) in the app's time zone. */
export function todayISO(now: Date = new Date(), timeZone = APP_TIME_ZONE): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(now);
}

/** The zone's UTC offset at `at`, in minutes (São Paulo: -180). */
function offsetMinutes(at: Date, timeZone: string): number {
  const name =
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

/** The instant a day (`YYYY-MM-DD`) starts in the app's time zone. */
export function zonedMidnight(day: string, timeZone = APP_TIME_ZONE): Date {
  const utc = Date.parse(`${day}T00:00:00Z`);
  const guess = utc - offsetMinutes(new Date(utc), timeZone) * 60_000;
  // Across an offset change, the offset at the guess is the right one.
  return new Date(utc - offsetMinutes(new Date(guess), timeZone) * 60_000);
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

/**
 * A duration in PT-BR, the two largest units: "45 min", "2 h 15 min", "3 d 4 h", "< 1 min"
 * (agent sessions, T3.6).
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return "< 1 min";
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`;
  return `${mins} min`;
}
