import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as status } from "@/app/api/events/[eventCode]/status/route";
import { GET as matches } from "@/app/api/events/[eventCode]/matches/route";
import { getEventSchedule, getEventMatches } from "@/lib/api/ftcevents";
import { getEventMatches as tbaMatches } from "@/lib/api/tba";
import { getEventStatus } from "@/lib/api/nexus";

vi.mock("@/lib/server/require-permission", () => ({ requirePermission: vi.fn(async () => null) }));
vi.mock("@/lib/server/db-service", () => ({ getDbService: () => ({ getCustomEvent: async () => ({ matchCount: 12 }) }) }));
vi.mock("@/lib/api/ftcevents", () => ({ getEventSchedule: vi.fn(), getEventMatches: vi.fn() }));
vi.mock("@/lib/api/tba", () => ({ getEventMatches: vi.fn() }));
vi.mock("@/lib/api/nexus", () => ({ getEventStatus: vi.fn() }));

it.each(["FTC", "FRC"])("serves custom %s status and match counts without official API requests", async (program) => {
  const params = { params: Promise.resolve({ eventCode: "TEsting!!!??what" }) };
  const request = new NextRequest(`http://test/api/events/test/status?competitionType=${program}&season=2027`);
  expect(await (await status(request, params)).json()).toEqual({ label: null, complete: false, source: "custom" });
  expect(await (await matches(request, params)).json()).toMatchObject({ matches: [], qualMatchesCount: 12 });
  for (const api of [getEventSchedule, getEventMatches, tbaMatches, getEventStatus]) expect(api).not.toHaveBeenCalled();
});
