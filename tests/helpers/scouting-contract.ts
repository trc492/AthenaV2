import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService, MatchEntry, PitEntry, ScoutingEventScope } from "@/lib/types";
import { ScoutingService } from "@/lib/server/scouting-service";

/** Run the same rules and read-after-write assertions against each actual adapter. */
export function scoutingContract(database: () => DatabaseService) {
  for (const kind of ["match", "pit"] as const) describe(`${kind} edit and transfer contract`, () => {
    let sequence = 0;
    const created: number[] = [];
    afterEach(async () => {
      const db = database();
      for (const id of created.splice(0)) {
        if (kind === "match") await db.deleteMatchEntry(id);
        else await db.deletePitEntry(id);
      }
      if (await db.users?.getById("scout")) await db.users!.setActive("scout", false);
    });
    async function setup() {
      const db = database();
      if (!await db.users!.getById("scout")) await db.users!.create({ id: "scout", username: "contract-scout", name: "Scout", role: "scout", passwordHash: "test" });
      const eventCode = `contract-${kind}-${++sequence}`;
      const original = { teamNumber: 492, year: 2026, competitionType: "FRC" as const, eventCode, eventName: "Original", userId: "scout", gameSpecificData: { score: 3 }, notes: "Original notes" };
      const id = kind === "match"
        ? await db.addMatchEntry({ ...original, matchNumber: 1, alliance: "red", timestamp: new Date("2026-01-01") })
        : await db.addPitEntry({ ...original, driveTrain: "Swerve" });
      created.push(id);
      const resolve = vi.fn(async ({ eventCode: code }: { eventCode: string }) => code.startsWith("valid-") ? "Destination" : undefined);
      const service = new ScoutingService(db, resolve);
      const read = () => kind === "match" ? db.getMatchEntryById!(id) : db.getPitEntryById!(id);
      const edit = (updates: Partial<MatchEntry & PitEntry>, userId = "scout", canEditAny = false) => kind === "match"
        ? service.updateMatch(id, updates, { userId, canEditAny })
        : service.updatePit(id, updates, { userId, canEditAny });
      const destination = { eventCode: `valid-${eventCode}`, year: 2026, competitionType: "FRC" as const };
      const transfer = (role = "lead_scout", target: ScoutingEventScope & { eventCode: string } = destination) => service.transfer(kind, id, target, { userId: "lead", role });
      return { db, id, original, read, edit, destination, transfer, resolve, service };
    }

    it("persists owner edits and preserves owner and event", async () => {
      const { original, edit, read } = await setup();
      await edit({ notes: "Edited", gameSpecificData: { score: 7 }, eventCode: original.eventCode });
      expect(await read()).toMatchObject({ ...original, notes: "Edited", gameSpecificData: { score: 7 } });
    });

    it("denies another scout and protects identity even from ordinary lead edits", async () => {
      const { original, edit, read } = await setup();
      await expect(edit({ notes: "Forbidden" }, "other")).rejects.toMatchObject({ status: 403 });
      for (const updates of [{ userId: "other" }, { eventCode: "other" }, { eventName: "other" }, { year: 2025 }, { competitionType: "FTC" as const }, { transferHistory: [] }]) {
        await expect(edit(updates)).rejects.toMatchObject({ status: 400 });
        await expect(edit(updates, "lead", true)).rejects.toMatchObject({ status: 400 });
      }
      expect(await read()).toMatchObject(original);
    });

    it("persists a lead transfer and an append-only audit trail, retaining scouting data", async () => {
      const { original, transfer, destination, read, edit } = await setup();
      await transfer();
      const first = await read();
      expect(first).toMatchObject({ ...original, ...destination, eventName: "Destination", transferHistory: [{ from: { eventCode: original.eventCode, eventName: "Original" }, to: { ...destination, eventName: "Destination" }, userId: "lead", transferredAt: expect.any(String) }] });
      await edit({ notes: "Edited after transfer" });
      await transfer("lead_scout", { ...destination, eventCode: `${destination.eventCode}-again` });
      const second = await read();
      expect(second?.transferHistory).toHaveLength(2);
      expect(second?.transferHistory?.[0]).toEqual(first?.transferHistory?.[0]);
      expect(second?.transferHistory?.[1].from.eventCode).toBe(destination.eventCode);
      expect(second?.notes).toBe("Edited after transfer");
      expect(second?.userId).toBe("scout");
    });

    it("denies non-leads and invalid destinations without changing persistence", async () => {
      const { original, transfer, destination, read, resolve } = await setup();
      for (const role of ["scout", "tablet", "guest", "viewer"]) await expect(transfer(role)).rejects.toMatchObject({ status: 403 });
      expect(resolve).not.toHaveBeenCalled();
      for (const target of [
        { ...destination, eventCode: "missing" }, { ...destination, eventCode: "" },
        { ...destination, eventCode: original.eventCode }, { ...destination, year: 2025 },
        { ...destination, competitionType: "FTC" as const },
      ]) await expect(transfer("lead_scout", target)).rejects.toMatchObject({ status: 400 });
      expect(await read()).toMatchObject(original);
      expect((await read())?.transferHistory).toBeUndefined();
    });

    it("applies slot corrections during a transfer and records only what changed", async () => {
      const { db, original, transfer, destination, read, service, id } = await setup();
      // The autofilled slot is taken at the destination; the corrected one is free.
      created.push(kind === "match"
        ? await db.addMatchEntry({ ...original, ...destination, matchNumber: 1, alliance: "red", timestamp: new Date() })
        : await db.addPitEntry({ ...original, ...destination, driveTrain: "Swerve" }));
      await expect(transfer()).rejects.toMatchObject({ status: 409 });
      const corrections = kind === "match" ? { teamNumber: 254, matchNumber: 7, alliance: "blue" as const, alliancePosition: 2 } : { teamNumber: 254 };
      await service.transfer(kind, id, destination, { userId: "lead", role: "lead_scout" }, corrections);
      const moved = await read();
      expect(moved).toMatchObject({ ...destination, ...corrections, notes: "Original notes", userId: "scout" });
      expect(moved?.transferHistory?.[0].corrections).toEqual(kind === "match"
        ? { teamNumber: { from: 492, to: 254 }, matchNumber: { from: 1, to: 7 }, alliance: { from: "red", to: "blue" }, alliancePosition: { from: null, to: 2 } }
        : { teamNumber: { from: 492, to: 254 } });
    });

    it("rejects pit match fields and stale corrections without changing the entry", async () => {
      const { db, original, destination, read, service, id } = await setup();
      if (kind === "pit") {
        await expect(service.transfer("pit", id, destination, { userId: "lead", role: "lead_scout" }, { matchNumber: 2 })).rejects.toMatchObject({ status: 400 });
      }
      await expect(db.transferScoutingEntry(kind, id, {
        from: original, to: { ...destination, eventName: "Destination" }, userId: "lead", transferredAt: new Date().toISOString(),
        corrections: { teamNumber: { from: 1, to: 254 } },
      })).rejects.toMatchObject({ status: 409 });
      expect(await read()).toMatchObject(original);
    });

    it("refuses an edit onto another entry's slot and frees a slot an entry is edited away from", async () => {
      const { db, original, edit, read, service, transfer, destination } = await setup();
      const add = async (fields: typeof original) => {
        const added = kind === "match"
          ? await db.addMatchEntry({ ...fields, matchNumber: 1, alliance: "red", timestamp: new Date() })
          : await db.addPitEntry({ ...fields, driveTrain: "Swerve" });
        created.push(added);
        return added;
      };
      await add({ ...original, teamNumber: 254 });
      await expect(edit({ teamNumber: 254 })).rejects.toMatchObject({ status: 409 });
      expect(await read()).toMatchObject(original);
      // An entry autofilled into this entry's destination slot is corrected to another team.
      const holder = await add({ ...original, eventCode: destination.eventCode });
      const actor = { userId: "scout", canEditAny: false };
      await (kind === "match" ? service.updateMatch(holder, { teamNumber: 1678 }, actor) : service.updatePit(holder, { teamNumber: 1678 }, actor));
      await transfer();
      expect(await read()).toMatchObject({ ...destination, teamNumber: 492 });
    });

    it("rejects occupied destinations and stale transfers without adding audit records", async () => {
      const { db, original, transfer, destination, read, id } = await setup();
      created.push(kind === "match"
        ? await db.addMatchEntry({ ...original, ...destination, matchNumber: 1, alliance: "red", timestamp: new Date() })
        : await db.addPitEntry({ ...original, ...destination, driveTrain: "Swerve" }));
      await expect(transfer()).rejects.toMatchObject({ status: 409 });
      await expect(db.transferScoutingEntry(kind, id, {
        from: { ...original, eventCode: "stale" }, to: { ...destination, eventName: "Destination" }, userId: "lead", transferredAt: new Date().toISOString(),
      })).rejects.toMatchObject({ status: 409 });
      expect(await read()).toMatchObject(original);
      expect((await read())?.transferHistory).toBeUndefined();
    });
  });
}
