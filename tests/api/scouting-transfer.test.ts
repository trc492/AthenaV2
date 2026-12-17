import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  session: { user: { id: "scout", role: "scout" } } as { user: { id: string; role: string } } | null,
  get: vi.fn(), update: vi.fn(), transfer: vi.fn(), custom: vi.fn(), exists: vi.fn(), frc: vi.fn(), ftc: vi.fn(),
}));
vi.mock("@/lib/auth/config", () => ({ auth: async () => mocks.session }));
vi.mock("@/lib/server/db-service", () => ({ getDbService: () => ({
  getMatchEntryById: mocks.get, getPitEntryById: mocks.get,
  updateMatchEntry: mocks.update, updatePitEntry: mocks.update,
  transferScoutingEntry: mocks.transfer, getCustomEvent: mocks.custom,
  checkMatchScoutExists: mocks.exists, checkPitScoutExists: mocks.exists,
}) }));
vi.mock("@/lib/api/tba", () => ({ getEventDetails: mocks.frc }));
vi.mock("@/lib/api/ftcevents", () => ({ getSeasonEvents: mocks.ftc }));
import { POST as matchTransfer } from "@/app/api/scouting/entries/match/transfer/route";
import { POST as pitTransfer } from "@/app/api/scouting/entries/pit/transfer/route";
import { PUT as matchEdit } from "@/app/api/scouting/entries/match/route";
import { PUT as pitEdit } from "@/app/api/scouting/entries/pit/route";
import { HttpError } from "@/lib/fetcher";

const entry = { id: 1, userId: "scout", year: 2026, competitionType: "FRC", eventCode: "old", eventName: "Old", teamNumber: 492, matchNumber: 1 };
const destination = { eventCode: "2026new", year: 2026, competitionType: "FRC" };
const request = (body: unknown, method = "POST") => new NextRequest("http://test/api/scouting/entries/match/transfer", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session = { user: { id: "scout", role: "scout" } };
  mocks.get.mockResolvedValue(entry);
  mocks.exists.mockResolvedValue(false);
  mocks.frc.mockResolvedValue({ key: "2026new", name: "Official event", year: 2026 });
  mocks.ftc.mockResolvedValue({ events: [{ code: "2026new", name: "FTC event" }] });
});

for (const [kind, edit, transfer] of [["match", matchEdit, matchTransfer], ["pit", pitEdit, pitTransfer]] as const) describe(`${kind} authorization and destination routes`, () => {
  it("lets owners edit and denies other scouts", async () => {
    expect((await edit(request({ id: 1, notes: "Updated", ...destination, eventCode: "old" }, "PUT"))).status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(1, { notes: "Updated" });
    mocks.update.mockClear();
    mocks.session!.user.id = "other";
    expect((await edit(request({ id: 1, notes: "Updated" }, "PUT"))).status).toBe(403);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it.each([{ userId: "other" }, { eventCode: "new" }, { eventName: "New" }, { year: 2025 }, { competitionType: "FTC" }, { transferHistory: [] }])("rejects protected edit fields: %j", async (updates) => {
    expect((await edit(request({ id: 1, ...updates }, "PUT"))).status).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it.each(["scout", "tablet", "viewer", "guest"])("denies %s transfers before persistence", async (role) => {
    mocks.session!.user.role = role;
    expect((await transfer(request({ id: 1, destination }))).status).toBe(403);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it("requires authentication", async () => {
    mocks.session = null;
    expect((await transfer(request({ id: 1, destination }))).status).toBe(401);
  });
  it.each(["lead_scout", "admin"])("allows %s transfers and uses the authenticated actor and canonical event name", async (role) => {
    mocks.session = { user: { id: "lead", role } };
    expect((await transfer(request({ id: 1, destination }))).status).toBe(200);
    expect(mocks.transfer).toHaveBeenCalledWith(kind, 1, {
      from: { eventCode: "old", eventName: "Old", year: 2026, competitionType: "FRC" },
      to: { ...destination, eventName: "Official event" }, userId: "lead", transferredAt: expect.any(String),
    });
  });
  it("validates custom events without calling an external API", async () => {
    mocks.session!.user.role = "lead_scout";
    mocks.custom.mockResolvedValue({ name: "Custom", year: 2026 });
    expect((await transfer(request({ id: 1, destination }))).status).toBe(200);
    expect(mocks.frc).not.toHaveBeenCalled();
    mocks.custom.mockResolvedValue({ name: "Custom", year: 2025 });
    mocks.transfer.mockClear();
    expect((await transfer(request({ id: 1, destination }))).status).toBe(400);
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it("rejects nonexistent official events and mismatched seasons", async () => {
    mocks.session!.user.role = "lead_scout";
    mocks.frc.mockRejectedValueOnce(new HttpError(404, "Not found"));
    expect((await transfer(request({ id: 1, destination }))).status).toBe(400);
    mocks.frc.mockResolvedValue({ key: "2026new", name: "Wrong season", year: 2025 });
    expect((await transfer(request({ id: 1, destination }))).status).toBe(400);
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it("validates FTC destinations using the requested season", async () => {
    mocks.session!.user.role = "lead_scout";
    mocks.get.mockResolvedValue({ ...entry, competitionType: "FTC" });
    const target = { ...destination, competitionType: "FTC" };
    expect((await transfer(request({ id: 1, destination: target }))).status).toBe(200);
    expect(mocks.ftc).toHaveBeenCalledWith(2026, "2026new");
    mocks.ftc.mockResolvedValue({ events: null });
    expect((await transfer(request({ id: 1, destination: target }))).status).toBe(400);
  });
  it("checks the corrected slot at the destination and records the correction", async () => {
    mocks.session = { user: { id: "lead", role: "lead_scout" } };
    const corrections = kind === "match" ? { teamNumber: 254, matchNumber: 7 } : { teamNumber: 254 };
    expect((await transfer(request({ id: 1, destination, corrections }))).status).toBe(200);
    expect(mocks.exists).toHaveBeenCalledWith(...(kind === "match" ? [254, 7] : [254]), "2026new", 2026, "FRC");
    expect(mocks.transfer).toHaveBeenCalledWith(kind, 1, expect.objectContaining({
      corrections: kind === "match"
        ? { teamNumber: { from: 492, to: 254 }, matchNumber: { from: 1, to: 7 } }
        : { teamNumber: { from: 492, to: 254 } },
    }));
  });
  it("omits unchanged corrections and rejects invalid ones", async () => {
    mocks.session = { user: { id: "lead", role: "lead_scout" } };
    expect((await transfer(request({ id: 1, destination, corrections: { teamNumber: 492 } }))).status).toBe(200);
    expect(mocks.transfer.mock.calls[0][2]).not.toHaveProperty("corrections");
    for (const corrections of [{ teamNumber: 0 }, { matchNumber: 501 }, { alliancePosition: 4 }, { eventCode: "x" }, { notes: "x" }]) {
      expect((await transfer(request({ id: 1, destination, corrections }))).status).toBe(400);
    }
    if (kind === "pit") expect((await transfer(request({ id: 1, destination, corrections: { alliance: "blue" } }))).status).toBe(400);
    expect(mocks.transfer).toHaveBeenCalledTimes(1);
  });
  it("refuses an edit onto an occupied team or match slot", async () => {
    mocks.exists.mockResolvedValue(true);
    expect((await edit(request({ id: 1, teamNumber: 254 }, "PUT"))).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
    mocks.exists.mockResolvedValue(false);
    expect((await edit(request({ id: 1, teamNumber: 254 }, "PUT"))).status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(1, { teamNumber: 254 });
  });
  it("rejects a transfer payload that smuggles general edits or an event name", async () => {
    mocks.session!.user.role = "lead_scout";
    for (const body of [{ id: 1, destination, notes: "other" }, { id: 1, destination: { ...destination, eventName: "Spoof" } }, { id: 1, destination: { ...destination, eventCode: " " } }]) {
      expect((await transfer(request(body))).status).toBe(400);
    }
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
});
