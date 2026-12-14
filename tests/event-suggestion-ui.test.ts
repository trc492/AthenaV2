// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventSuggestion } from "@/components/events/event-suggestion";

const state = vi.hoisted(() => ({
  session: { user: { id: "user-1" }, guestEvent: undefined as unknown },
  switchToEvent: vi.fn(),
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: state.session }) }));
vi.mock("@/hooks/use-game-config", () => ({ useGameConfig: () => ({
  config: config, competitionType: "FRC", currentYear: 2026, isInitialized: true,
}) }));
vi.mock("@/hooks/use-event-config", () => ({ useEventConfig: () => ({
  selectedEvent: { eventCode: "old" }, switchToEvent: state.switchToEvent, isLoading: false,
}) }));
const config = { FRC: { 2026: {} }, FTC: { 2026: {} } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 0, 10, 12));
  localStorage.clear();
  state.session.guestEvent = undefined;
  state.switchToEvent.mockClear();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => url.includes("FTC")
    ? [{ code: "meet", name: "FTC Meet", dateStart: "2026-01-10", dateEnd: "2026-01-11" }] : [],
  })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("daily event suggestion", () => {
  it("fetches both programs and switches to the FTC event and season on acceptance", async () => {
    render(createElement(EventSuggestion, { enabled: true }));
    await screen.findByText("Switch to FTC Meet?");
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("competitionType=FRC"), expect.anything());
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("competitionType=FTC"), expect.anything());
    expect(state.switchToEvent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Switch event"));
    expect(state.switchToEvent).toHaveBeenCalledWith(expect.objectContaining({ eventCode: "meet" }), expect.objectContaining({ competitionType: "FTC", year: 2026 }));
  });
  it("does not prompt again after dismissal and reload until the next day", async () => {
    const view = render(createElement(EventSuggestion, { enabled: true }));
    fireEvent.click(await screen.findByText("Not now"));
    view.unmount();
    vi.mocked(fetch).mockClear();
    render(createElement(EventSuggestion, { enabled: true }));
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => {
      vi.setSystemTime(new Date(2026, 0, 11, 12));
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByText("Switch to FTC Meet?");
  });
  it("suggests a fetched event even if the other program fails", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    render(createElement(EventSuggestion, { enabled: true }));
    await screen.findByText("Switch to FTC Meet?");
    await waitFor(() => expect(localStorage.getItem("event-suggestion:last-prompt:v2:user-1")).toBe("2026-01-10"));
  });
  it("includes dated custom events even when official requests fail", async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input) !== "/api/events/custom-events") throw new Error("offline");
      return { ok: true, json: async () => [{ eventCode: "practice", name: "Practice", competitionType: "FTC", year: 2026, date: "2026-01-10", matchCount: 10 }] } as Response;
    });
    render(createElement(EventSuggestion, { enabled: true }));
    await screen.findByText("Switch to Practice?");
    fireEvent.click(screen.getByText("Switch event"));
    expect(state.switchToEvent).toHaveBeenCalledWith(expect.objectContaining({ isCustom: true, matchCount: 10 }), expect.anything());
  });
  it("skips guest sessions", () => {
    state.session.guestEvent = { eventCode: "guest" };
    render(createElement(EventSuggestion, { enabled: true }));
    expect(fetch).not.toHaveBeenCalled();
  });
});
