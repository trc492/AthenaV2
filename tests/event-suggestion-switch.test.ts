// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GameConfigProvider, useGameConfig } from "@/hooks/use-game-config";
import { EventProvider, useEventConfig } from "@/hooks/use-event-config";
import type { GameConfig } from "@/lib/types";

vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "user" } } }) }));
vi.mock("@/lib/indexeddb-service", () => ({ indexedDBService: {
  cacheEventList: vi.fn(async () => {}), getCachedEventList: vi.fn(async () => null),
} }));
vi.mock("@/lib/active-polling", () => ({ startActivePolling: () => () => {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

it("preserves the accepted event across the destination program and season fetch", async () => {
  localStorage.clear();
  localStorage.setItem("selectedCompetitionType", "FRC");
  localStorage.setItem("selectedGameYear", "2026");
  const config = { FRC: { 2026: {} }, FTC: { 2025: {}, 2026: {} } } as unknown as GameConfig;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
    ok: true,
    json: async () => {
      if (url === "/api/scouting/config") return { config };
      if (url.includes("custom-events")) return [];
      if (url.includes("competitionType=FTC")) return [
        { code: "first", name: "Other FTC Event" }, { code: "meet", name: "FTC Meet" },
      ];
      return [{ key: "frc", name: "FRC Event", event_code: "frc", year: 2026 }];
    },
  })));
  // These providers require children in their props type; this .ts test uses createElement.
  // eslint-disable-next-line react/no-children-prop
  const wrapper = ({ children }: { children: ReactNode }) => createElement(GameConfigProvider, { initialConfig: config, children: createElement(EventProvider, { children }) });
  const { result } = renderHook(() => ({ events: useEventConfig(), game: useGameConfig() }), { wrapper });
  await waitFor(() => expect(result.current.events.selectedEvent?.eventCode).toBe("frc"));
  act(() => result.current.events.switchToEvent({ eventCode: "meet", name: "FTC Meet" }, { competitionType: "FTC", year: 2025 }));
  await waitFor(() => {
    expect(result.current.events.isLoading).toBe(false);
    expect(result.current.game.competitionType).toBe("FTC");
    expect(result.current.game.currentYear).toBe(2025);
    expect(result.current.events.selectedEvent?.eventCode).toBe("meet");
    expect(result.current.events.events).toHaveLength(2);
  });
  expect(JSON.parse(localStorage.getItem("selectedEvent")!).eventCode).toBe("meet");
  expect(fetch).toHaveBeenCalledWith("/api/teams/3543/events/2025?competitionType=FTC");
});
