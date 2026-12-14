// @vitest-environment happy-dom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDashboardStats } from "@/hooks/use-dashboard-stats";

const state = vi.hoisted(() => ({ event: { eventCode: "TEsting!!!??what", name: "Practice", isCustom: true, matchCount: 12 }, config: {} }));
vi.mock("@/hooks/use-event-config", () => ({ useEventConfig: () => ({ selectedEvent: state.event, isLoading: false }) }));
vi.mock("@/hooks/use-game-config", () => ({ useGameConfig: () => ({ currentYear: 2027, competitionType: "FTC", isInitialized: true, getCurrentYearConfig: () => state.config }) }));
vi.mock("@/lib/api/database-client", () => ({ statsApi: { getDashboardStats: async () => ({
  totalTeams: 0, totalMatches: 0, totalPitScouts: 0, uniqueMatches: 0, teamStats: [], recentActivity: [],
}) } }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("uses the custom match count without fetching official matches or status", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { result } = renderHook(() => useDashboardStats());
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.stats.qualificationProgress.total).toBe(12);
  expect(fetch).not.toHaveBeenCalled();
});
