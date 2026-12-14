import { describe, expect, it } from "vitest";
import { suggestEvent, suggestionScopes, type SuggestedEvent } from "@/lib/event-suggestion";
import type { GameConfig } from "@/lib/types";

const now = new Date(2026, 0, 10, 12);
const current = { competitionType: "FRC" as const, year: 2026, eventCode: "old" };
const event = (overrides: Partial<SuggestedEvent> = {}): SuggestedEvent => ({
  competitionType: "FTC", year: 2026, eventCode: "ftc", name: "FTC Meet",
  startDate: "2026-01-10T00:00:00", endDate: "2026-01-11T00:00:00", ...overrides,
});

describe("event suggestions across programs", () => {
  it("suggests an active FTC event while FRC is selected", () => {
    expect(suggestEvent([event()], current, now)?.eventCode).toBe("ftc");
  });
  it("prefers an ongoing event over an upcoming event", () => {
    expect(suggestEvent([event({ eventCode: "future", startDate: "2026-01-12", endDate: "2026-01-12" }), event()], current, now)?.eventCode).toBe("ftc");
  });
  it("does not interrupt a currently selected active event", () => {
    expect(suggestEvent([event(), event({ ...current })], current, now)).toBeNull();
  });
  it("keeps the selected event when it is already the best upcoming choice", () => {
    expect(suggestEvent([event({ ...current, startDate: "2026-01-12", endDate: "2026-01-12" })], current, now)).toBeNull();
  });
  it("ignores past, distant, missing, invalid and reversed dates", () => {
    const events = [
      event({ endDate: "2026-01-09" }),
      event({ startDate: "2026-01-14", endDate: "2026-01-14" }),
      event({ startDate: "" }),
      event({ startDate: "2026-02-30" }),
      event({ startDate: "2026-01-12", endDate: "2026-01-11" }),
    ];
    expect(suggestEvent(events, current, now)).toBeNull();
  });
  it("includes the final event day and the third upcoming day", () => {
    expect(suggestEvent([event({ startDate: "2026-01-08", endDate: "2026-01-10" })], current, now)).not.toBeNull();
    expect(suggestEvent([event({ startDate: "2026-01-13", endDate: "2026-01-13" })], current, now)).not.toBeNull();
  });
  it("checks supported FTC overlap seasons and handles the FRC year boundary", () => {
    const config = { FRC: { 2026: {}, 2027: {} }, FTC: { 2025: {}, 2026: {}, 2027: {} } } as unknown as GameConfig;
    expect(suggestionScopes(config, now)).toEqual([
      { competitionType: "FRC", year: 2026 }, { competitionType: "FTC", year: 2026 }, { competitionType: "FTC", year: 2027 },
    ]);
    expect(suggestionScopes(config, new Date(2026, 11, 30))).toContainEqual({ competitionType: "FRC", year: 2027 });
  });
});
