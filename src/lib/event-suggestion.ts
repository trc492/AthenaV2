import type { CompetitionType, GameConfig, Event } from "@/lib/types";

export interface EventScope {
  competitionType: CompetitionType;
  year: number;
}

export interface SuggestedEvent extends Event, EventScope {
  startDate: string;
  endDate: string;
}

export function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// Athena labels FTC seasons by END year; the FTC API adapter subtracts one.
// Check both seasons overlapping this calendar year, if supported by the app.
export function suggestionScopes(config: GameConfig, now: Date): EventScope[] {
  const year = now.getFullYear();
  const horizon = new Date(now);
  horizon.setDate(horizon.getDate() + 3);
  const scopes: EventScope[] = [
    { competitionType: "FRC", year },
    { competitionType: "FTC", year },
    { competitionType: "FTC", year: year + 1 },
  ];
  if (horizon.getFullYear() !== year) scopes.push({ competitionType: "FRC", year: year + 1 });
  return scopes.filter((scope) => config[scope.competitionType]?.[scope.year]);
}

function eventDay(value: string): string | null {
  // API dates are venue calendar dates, including FTC's timestamp-shaped dates.
  // Do not convert midnight UTC into the previous day in the user's timezone.
  const day = value?.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day ? day : null;
}

export function suggestEvent(
  events: SuggestedEvent[],
  current: EventScope & { eventCode?: string },
  now: Date,
): SuggestedEvent | null {
  const today = localDay(now);
  const horizon = new Date(now);
  horizon.setDate(horizon.getDate() + 3);
  const latest = localDay(horizon);
  const candidates = events.flatMap((event) => {
    const start = eventDay(event.startDate);
    const end = eventDay(event.endDate || event.startDate);
    return start && end && end >= start && end >= today && start <= latest
      ? [{ event, start, active: start <= today }] : [];
  });
  const isCurrent = (event: SuggestedEvent) => event.competitionType === current.competitionType
    && event.year === current.year && event.eventCode === current.eventCode;
  // Never interrupt someone already scouting an event happening today.
  if (candidates.some(({ event, active }) => active && isCurrent(event))) return null;
  candidates.sort((a, b) => Number(b.active) - Number(a.active)
    || a.start.localeCompare(b.start)
    || Number(b.event.competitionType === current.competitionType) - Number(a.event.competitionType === current.competitionType)
    || a.event.eventCode.localeCompare(b.event.eventCode));
  const best = candidates[0]?.event;
  return best && !isCurrent(best) ? best : null;
}
