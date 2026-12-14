"use client";

import { useEffect, useState } from "react";
import type { CustomEvent } from "@/lib/types";
import { useSession } from "next-auth/react";
import { useGameConfig } from "@/hooks/use-game-config";
import { useEventConfig } from "@/hooks/use-event-config";
import { localDay, suggestEvent, suggestionScopes, type EventScope, type SuggestedEvent } from "@/lib/event-suggestion";
import type { TbaEvent } from "@/lib/api/tba-types";
import type { FtcEvent } from "@/lib/api/ftcevents-types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export function EventSuggestion({ enabled }: { enabled: boolean }) {
  const { data: session } = useSession();
  const { config, currentYear, competitionType, isInitialized } = useGameConfig();
  const { selectedEvent, switchToEvent, isLoading } = useEventConfig();
  const [suggestion, setSuggestion] = useState<{ event: SuggestedEvent; context: string } | null>(null);
  const userId = session?.guestEvent ? undefined : session?.user?.id;
  const eventCode = selectedEvent?.eventCode;
  const context = `${userId}:${competitionType}:${currentYear}:${eventCode}`;

  useEffect(() => {
    if (!enabled || !userId || !isInitialized || isLoading) return;
    const storageKey = `event-suggestion:last-prompt:v2:${userId}`;
    let disposed = false;
    let inFlight = false;
    let checkedDay: string | undefined;
    let controller: AbortController | undefined;

    const check = async () => {
      if (inFlight || disposed || !navigator.onLine || document.visibilityState === "hidden") return;
      const now = new Date();
      const day = localDay(now);
      if (checkedDay === day) return;
      try {
        if (localStorage.getItem(storageKey) === day) return;
      } catch { /* Still check once this mount if browser storage is unavailable. */ }
      const scopes = suggestionScopes(config, now);
      if (!scopes.length) return;
      inFlight = true;
      const request = new AbortController();
      controller = request;
      const timeout = window.setTimeout(() => request.abort(), 15_000);
      try {
        const results = await Promise.allSettled([...scopes.map(async (scope: EventScope): Promise<SuggestedEvent[]> => {
          const team = scope.competitionType === "FRC" ? 492 : 3543;
          const response = await fetch(`/api/teams/${team}/events/${scope.year}?competitionType=${scope.competitionType}`, { signal: request.signal });
          if (!response.ok) throw new Error("Could not load events for suggestion");
          const data = await response.json();
          if (!Array.isArray(data)) throw new Error("Invalid event list");
          return scope.competitionType === "FRC"
            ? (data as TbaEvent[]).map((event) => ({ ...scope, name: event.name, eventCode: event.key, startDate: event.start_date, endDate: event.end_date }))
            : (data as FtcEvent[]).map((event) => ({ ...scope, name: event.name || "Unknown Event", eventCode: event.code || event.eventId, startDate: event.dateStart, endDate: event.dateEnd }));
        }), (async (): Promise<SuggestedEvent[]> => {
          const response = await fetch("/api/events/custom-events", { signal: request.signal });
          if (!response.ok) throw new Error("Could not load custom events");
          const data: CustomEvent[] = await response.json();
          return data.filter((event) => scopes.some((scope) => scope.competitionType === event.competitionType && scope.year === event.year))
            .map((event) => ({ ...event, isCustom: true, startDate: String(event.date), endDate: String(event.endDate || event.date) }));
        })()]);
        if (disposed) return;
        const events = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
        const event = suggestEvent(events, { competitionType, year: currentYear, eventCode }, now);
        const failed = results.some((result) => result.status === "rejected");
        if (!event) {
          if (!failed) checkedDay = day;
          return;
        }
        // Recheck storage after fetching so another tab's completed check wins.
        try {
          if (localStorage.getItem(storageKey) === day) return;
          localStorage.setItem(storageKey, day);
        } catch { /* The in-memory guard still prevents repeat prompts. */ }
        checkedDay = day;
        setSuggestion({ event, context });
      } catch {
        // Leave the daily check available after an unsuccessful request.
      } finally {
        window.clearTimeout(timeout);
        inFlight = false;
      }
    };
    void check();
    window.addEventListener("focus", check);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      disposed = true;
      controller?.abort();
      window.removeEventListener("focus", check);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [enabled, userId, isInitialized, isLoading, config, competitionType, currentYear, eventCode, context]);

  const event = enabled && suggestion?.context === context ? suggestion.event : null;
  return <Dialog open={!!event} onOpenChange={(open) => { if (!open) setSuggestion(null); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Switch to {event?.name}?</DialogTitle>
        <DialogDescription>
          {event?.competitionType} {event?.year} · {event?.startDate?.slice(0, 10)} – {event?.endDate?.slice(0, 10)}
          <br />This event is happening now or starts within the next three days. Switch your program, season, and event to scout it?
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" onClick={() => setSuggestion(null)}>Not now</Button>
        <Button onClick={() => {
          if (event) switchToEvent(event, event);
          setSuggestion(null);
        }}>Switch event</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
