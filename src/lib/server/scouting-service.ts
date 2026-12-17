import type { ScoutingStore, MatchEntry, PitEntry } from "@/lib/types";
import { CORRECTABLE_FIELDS, type EntryCorrections, type EntryTransfer, type ScoutingEventScope } from "@/lib/types/db/entries";
import { hasPermission, PERMISSIONS } from "@/lib/auth/roles";

function requireUnchangedIdentity(entry: MatchEntry | PitEntry, updates: Partial<MatchEntry | PitEntry>) {
  for (const field of ["id", "userId", "eventCode", "eventName", "year", "competitionType"] as const) {
    if (Object.hasOwn(updates, field) && updates[field] !== entry[field]) {
      throw new ScoutingError(400, `Cannot change ${field} through an edit; use an event transfer to move entries`);
    }
  }
  if (Object.hasOwn(updates, "transferHistory")) throw new ScoutingError(400, "Transfer history is server-controlled");
}

function editableFields(updates: Partial<MatchEntry | PitEntry>) {
  const safe = { ...updates };
  // Do not write even unchanged scope fields: a concurrent transfer must not be undone.
  for (const field of ["id", "userId", "eventCode", "eventName", "year", "competitionType", "transferHistory"] as const) delete safe[field];
  return safe;
}

export type EventResolver = (scope: ScoutingEventScope & { eventCode: string }) => Promise<string | undefined>;

export class ScoutingError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "ScoutingError";
  }
}

function requireOwnership(entry: { userId?: string } | undefined, actor: {
  userId: string;
  canEditAny: boolean;
}) {
  if (!entry) throw new ScoutingError(404, "Entry not found");
  if (entry.userId !== actor.userId && !actor.canEditAny) {
    throw new ScoutingError(403, "Forbidden - can only edit your own entries");
  }
}

/** Scouting rules are independent of HTTP and the selected database provider. */
export class ScoutingService {
  constructor(private readonly db: ScoutingStore, private readonly resolveEvent?: EventResolver) {}

  async transfer(kind: "match" | "pit", id: number, destination: ScoutingEventScope & { eventCode: string }, actor: { userId: string; role: string }, corrections: EntryCorrections = {}): Promise<void> {
    if (!hasPermission(actor.role, PERMISSIONS.TRANSFER_SCOUTING)) throw new ScoutingError(403, "Only lead scouts can transfer entries");
    if (!Number.isSafeInteger(id) || id <= 0 || !destination.eventCode?.trim() || destination.eventCode.length > 120 || !Number.isInteger(destination.year) || destination.year < 1992 || destination.year > 2100 || !["FRC", "FTC"].includes(destination.competitionType)) {
      throw new ScoutingError(400, "Invalid transfer destination");
    }
    if (kind === "pit" && CORRECTABLE_FIELDS.some((field) => field !== "teamNumber" && corrections[field] !== undefined)) {
      throw new ScoutingError(400, "Pit entries only have a team number to correct");
    }
    const entry = kind === "match"
      ? (this.db.getMatchEntryById ? await this.db.getMatchEntryById(id) : (await this.db.getAllMatchEntries()).find((e) => e.id === id))
      : (this.db.getPitEntryById ? await this.db.getPitEntryById(id) : (await this.db.getAllPitEntries()).find((e) => e.id === id));
    if (!entry) throw new ScoutingError(404, "Entry not found");
    // Game data cannot safely move between different games or seasons.
    if (entry.year !== destination.year || entry.competitionType !== destination.competitionType || entry.eventCode === destination.eventCode) {
      throw new ScoutingError(400, "Choose a different event in the same season and competition");
    }
    const eventName = await this.resolveEvent?.(destination);
    if (!eventName) throw new ScoutingError(400, "Destination event does not exist");
    const changes: NonNullable<EntryTransfer["corrections"]> = {};
    for (const field of CORRECTABLE_FIELDS) {
      const value = corrections[field];
      const current = (entry as Partial<MatchEntry>)[field] ?? null;
      if (value !== undefined && value !== current) changes[field] = { from: current, to: value };
    }
    // Check the slot the entry will actually occupy, not the one it was autofilled into.
    const teamNumber = corrections.teamNumber ?? entry.teamNumber;
    const occupied = kind === "match"
      ? await this.db.checkMatchScoutExists(teamNumber, corrections.matchNumber ?? (entry as MatchEntry).matchNumber, destination.eventCode, destination.year, destination.competitionType)
      : await this.db.checkPitScoutExists(teamNumber, destination.eventCode, destination.year, destination.competitionType);
    if (occupied) throw new ScoutingError(409, "A scouting entry already exists at the destination");
    const transfer: EntryTransfer = {
      from: { eventCode: entry.eventCode, eventName: entry.eventName, year: entry.year, competitionType: entry.competitionType },
      to: { eventCode: destination.eventCode, eventName, year: destination.year, competitionType: destination.competitionType },
      userId: actor.userId, transferredAt: new Date().toISOString(),
      ...(Object.keys(changes).length ? { corrections: changes } : {}),
    };
    await this.db.transferScoutingEntry(kind, id, transfer);
  }

  async createPit(entry: Omit<PitEntry, "id">): Promise<number> {
    // A targeted existence query avoids reading the whole event's entries.
    const exists = entry.eventCode
      ? await this.db.checkPitScoutExists(entry.teamNumber, entry.eventCode, entry.year, entry.competitionType)
      : (await this.db.getAllPitEntries(entry.year, entry.eventCode, entry.competitionType)).some((existing) =>
        existing.teamNumber === entry.teamNumber && existing.eventCode === entry.eventCode &&
        existing.year === entry.year && existing.competitionType === entry.competitionType);
    if (exists) {
      throw new ScoutingError(409, `Pit scouting entry already exists for team ${entry.teamNumber} at this event`);
    }
    return this.db.addPitEntry(entry);
  }

  async createMatch(entry: Omit<MatchEntry, "id">): Promise<number> {
    const exists = entry.eventCode
      ? await this.db.checkMatchScoutExists(entry.teamNumber, entry.matchNumber, entry.eventCode, entry.year, entry.competitionType)
      : (await this.db.getAllMatchEntries(entry.year, entry.eventCode, entry.competitionType)).some((existing) =>
        existing.teamNumber === entry.teamNumber && existing.matchNumber === entry.matchNumber &&
        existing.eventCode === entry.eventCode && existing.year === entry.year &&
        existing.competitionType === entry.competitionType);
    if (exists) {
      throw new ScoutingError(409, `Match scouting entry already exists for team ${entry.teamNumber} in match ${entry.matchNumber}`);
    }
    return this.db.addMatchEntry(entry);
  }

  async updatePit(id: number, updates: Partial<PitEntry>, actor: { userId: string; canEditAny: boolean }): Promise<void> {
    const entry = this.db.getPitEntryById
      ? await this.db.getPitEntryById(id)
      : (await this.db.getAllPitEntries()).find((entry) => entry.id === id);
    requireOwnership(entry, actor);
    requireUnchangedIdentity(entry!, updates);
    const teamNumber = updates.teamNumber ?? entry!.teamNumber;
    if (entry!.eventCode && teamNumber !== entry!.teamNumber &&
      await this.db.checkPitScoutExists(teamNumber, entry!.eventCode, entry!.year, entry!.competitionType)) {
      throw new ScoutingError(409, `Pit scouting entry already exists for team ${teamNumber} at this event`);
    }
    await this.db.updatePitEntry(id, editableFields(updates));
  }

  async updateMatch(id: number, updates: Partial<MatchEntry>, actor: { userId: string; canEditAny: boolean }): Promise<void> {
    const entry = this.db.getMatchEntryById
      ? await this.db.getMatchEntryById(id)
      : (await this.db.getAllMatchEntries()).find((entry) => entry.id === id);
    requireOwnership(entry, actor);
    requireUnchangedIdentity(entry!, updates);
    const teamNumber = updates.teamNumber ?? entry!.teamNumber;
    const matchNumber = updates.matchNumber ?? entry!.matchNumber;
    if (entry!.eventCode && (teamNumber !== entry!.teamNumber || matchNumber !== entry!.matchNumber) &&
      await this.db.checkMatchScoutExists(teamNumber, matchNumber, entry!.eventCode, entry!.year, entry!.competitionType)) {
      throw new ScoutingError(409, `Match scouting entry already exists for team ${teamNumber} in match ${matchNumber}`);
    }
    await this.db.updateMatchEntry(id, editableFields(updates));
  }
}
