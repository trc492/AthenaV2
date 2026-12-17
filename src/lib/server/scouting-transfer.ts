import type { CustomEventStore } from "@/lib/types";
import { getEventDetails } from "@/lib/api/tba";
import { getSeasonEvents } from "@/lib/api/ftcevents";
import type { EventResolver } from "./scouting-service";
import { HttpError } from "@/lib/fetcher";

/** Resolve names on the server; never trust a client-supplied event label. */
export function scoutingEventResolver(db: CustomEventStore): EventResolver {
  return async (scope) => {
    const custom = await db.getCustomEvent(scope.eventCode, scope.competitionType);
    if (custom) return custom.year === scope.year ? custom.name : undefined;
    if (scope.competitionType === "FTC") {
      const result = await getSeasonEvents(scope.year, scope.eventCode);
      return result.events?.find((event) => event.code === scope.eventCode)?.name ?? undefined;
    }
    try {
      const event = await getEventDetails(scope.eventCode);
      return event.key === scope.eventCode && event.year === scope.year ? event.name : undefined;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return undefined;
      throw error;
    }
  };
}
