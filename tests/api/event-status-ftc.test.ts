import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/events/[eventCode]/status/route";
import { fetchJSON } from "@/lib/fetcher";

vi.mock("@/lib/server/require-permission", () => ({ requirePermission: vi.fn(async () => null) }));
vi.mock("@/lib/server/api-keys", () => ({ loadApiKeys: () => ({ ftcApiKey: "test" }) }));
vi.mock("@/lib/api/nexus", () => ({ getEventStatus: vi.fn() }));
vi.mock("@/lib/api/tba", () => ({ getEventMatches: vi.fn() }));
vi.mock("@/lib/fetcher", () => ({ fetchJSON: vi.fn() }));
vi.mock("@/lib/server/db-service", () => ({ getDbService: () => ({ getCustomEvent: async () => null }) }));

const qual = { tournamentLevel: "QUALIFICATION", series: 0, matchNumber: 1, description: "Qualification" };
const playoff = { tournamentLevel: "FINAL", series: 1, matchNumber: 1, description: "Final" };

async function status() {
  const response = await GET(new NextRequest("http://test/api/events/USWATUM2/status?competitionType=FTC&season=2027"), {
    params: Promise.resolve({ eventCode: "USWATUM2" }),
  });
  return response.json();
}

describe("FTC event status", () => {
  beforeEach(() => {
    vi.mocked(fetchJSON).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/schedule/")) {
        const level = url.searchParams.get("tournamentLevel");
        if (level !== "qual" && level !== "playoff") throw new Error("Missing required schedule filter");
        return { schedule: level === "qual" ? [qual] : [playoff] };
      }
      return { matches: [] };
    });
  });

  it("uses valid FIRST schedule filters and converts the app's ending year once", async () => {
    expect(await status()).toEqual({ label: "Qualification 1", complete: false, source: "first" });
    expect(fetchJSON).toHaveBeenCalledWith("https://ftc-api.firstinspires.org/v2.0/2026/schedule/USWATUM2?tournamentLevel=qual", expect.anything());
    expect(fetchJSON).toHaveBeenCalledWith("https://ftc-api.firstinspires.org/v2.0/2026/schedule/USWATUM2?tournamentLevel=playoff", expect.anything());
  });

  it("moves to playoffs after all scheduled qualifications have results", async () => {
    vi.mocked(fetchJSON).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("tournamentLevel=qual")) return { schedule: [qual] };
      if (url.includes("tournamentLevel=playoff")) return { schedule: [playoff] };
      return { matches: [qual] };
    });
    expect(await status()).toEqual({ label: "Final 1", complete: false, source: "first" });
  });

  it("handles unpublished schedules without inventing a next match", async () => {
    vi.mocked(fetchJSON).mockResolvedValue({ schedule: [], matches: [] });
    expect(await status()).toEqual({ label: null, complete: false, source: "first" });
  });
});
