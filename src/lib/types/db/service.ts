import type { CompetitionType } from "../competition/competition";
import type { CustomEvent, MatchEntry, PitEntry, EntryTransfer } from "./entries";
import type { GuestLinkRecord } from "../events/guest-links";
import type {
  Picklist,
  PicklistEntry,
  PicklistNote,
} from "../picklist/picklist";

export type ScheduleAssignmentChange = {
  startMatch: number;
  endMatch: number;
  alliance: "red" | "blue";
  position: number;
  userId: string | null;
};

export type ScheduleAssignmentScope = {
  eventCode: string;
  year: number;
  competitionType: CompetitionType;
};

export type ScheduleAssignmentRecord = {
  matchNumber: number;
  alliance: "red" | "blue";
  position: number;
  userId: string;
};

export interface UserRecord {
  id: string;
  name: string;
  username: string;
  role: string;
  preferredPartners: string | null;
  avatarUrl: string | null;
  deactivatedAt: string | null;
  sessionVersion: number;
  created_at: string;
  updated_at: string;
}

export interface UserCredentials extends UserRecord {
  password_hash: string;
}

/** Account persistence used by the application's credentials authentication. */
export interface UserStore {
  list(includeInactive?: boolean): Promise<UserRecord[]>;
  getById(id: string): Promise<UserCredentials | undefined>;
  getByUsername(username: string): Promise<UserCredentials | undefined>;
  getByIds(ids: string[], activeOnly?: boolean): Promise<UserRecord[]>;
  hasAdmin(): Promise<boolean>;
  create(user: {
    id: string;
    name: string;
    username: string;
    passwordHash: string;
    role: string;
  }): Promise<void>;
  setActive(id: string, active: boolean): Promise<void>;
  getAvatar(
    id: string,
  ): Promise<
    { avatarData: Buffer | null; avatarMimeType: string | null } | undefined
  >;
  getSubscriptions(
    id?: string,
  ): Promise<{ id: string; push_subscriptions: string | null }[]>;
}

export interface ScoutingStore {
  /** Atomically move the entry and append audit history; reject a stale source event. */
  transferScoutingEntry(kind: "match" | "pit", id: number, transfer: EntryTransfer): Promise<void>;
  addPitEntry(entry: Omit<PitEntry, "id">): Promise<number>;
  /** Pass eventCode whenever it is known: teams attend several events a year. */
  getPitEntry(
    teamNumber: number,
    year: number,
    competitionType?: CompetitionType,
    eventCode?: string,
  ): Promise<PitEntry | undefined>;
  /** Single-row lookups; callers fall back to scanning when absent. */
  getPitEntryById?(id: number): Promise<PitEntry | undefined>;
  getMatchEntryById?(id: number): Promise<MatchEntry | undefined>;
  getAllPitEntries(
    year?: number,
    eventCode?: string,
    competitionType?: CompetitionType,
  ): Promise<PitEntry[]>;
  updatePitEntry(id: number, updates: Partial<PitEntry>): Promise<void>;
  deletePitEntry(id: number): Promise<void>;
  checkPitScoutExists(
    teamNumber: number,
    eventCode: string,
    year: number,
    competitionType: CompetitionType,
  ): Promise<boolean>;

  addMatchEntry(entry: Omit<MatchEntry, "id">): Promise<number>;
  getMatchEntries(
    teamNumber: number,
    year?: number,
    competitionType?: CompetitionType,
  ): Promise<MatchEntry[]>;
  getAllMatchEntries(
    year?: number,
    eventCode?: string,
    competitionType?: CompetitionType,
  ): Promise<MatchEntry[]>;
  updateMatchEntry(id: number, updates: Partial<MatchEntry>): Promise<void>;
  deleteMatchEntry(id: number): Promise<void>;
  checkMatchScoutExists(
    teamNumber: number,
    matchNumber: number,
    eventCode: string,
    year: number,
    competitionType: CompetitionType,
  ): Promise<boolean>;
}

export interface CustomEventStore {
  addCustomEvent(event: Omit<CustomEvent, "id">): Promise<number>;
  getCustomEvent(
    eventCode: string,
    competitionType?: CompetitionType,
  ): Promise<CustomEvent | undefined>;
  getAllCustomEvents(
    year?: number,
    competitionType?: CompetitionType,
  ): Promise<CustomEvent[]>;
  updateCustomEvent(
    eventCode: string,
    updates: Partial<CustomEvent>,
  ): Promise<void>;
  deleteCustomEvent(eventCode: string): Promise<void>;
}

export interface PicklistStore {
  addPicklist(
    picklist: Omit<Picklist, "id" | "created_at" | "updated_at">,
  ): Promise<number>;
  getPicklist(id: number): Promise<Picklist | undefined>;
  getPicklistByEvent(
    eventCode: string,
    year: number,
    competitionType: CompetitionType,
    picklistType?: string,
  ): Promise<Picklist | undefined>;
  getPicklistsByEvent(
    eventCode: string,
    year: number,
    competitionType: CompetitionType,
  ): Promise<Picklist[]>;
  updatePicklist(id: number, updates: Partial<Picklist>): Promise<void>;
  deletePicklist(id: number): Promise<void>;

  addPicklistEntry(
    entry: Omit<PicklistEntry, "id" | "created_at" | "updated_at">,
  ): Promise<number>;
  getPicklistEntry(id: number): Promise<PicklistEntry | undefined>;
  getPicklistEntries(picklistId: number): Promise<PicklistEntry[]>;
  updatePicklistEntry(
    id: number,
    updates: Partial<PicklistEntry>,
  ): Promise<void>;
  deletePicklistEntry(id: number): Promise<void>;
  updatePicklistEntryRank(
    picklistId: number,
    teamNumber: number,
    rank: number,
  ): Promise<void>;
  reorderPicklistEntries(
    picklistId: number,
    entries: Array<{ teamNumber: number; rank: number }>,
  ): Promise<void>;

  addPicklistNote(
    note: Omit<PicklistNote, "id" | "created_at" | "updated_at">,
  ): Promise<number>;
  getPicklistNote(id: number): Promise<PicklistNote | undefined>;
  getPicklistNotes(
    picklistId: number,
    teamNumber?: number,
  ): Promise<PicklistNote[]>;
  updatePicklistNote(id: number, updates: Partial<PicklistNote>): Promise<void>;
  deletePicklistNote(id: number): Promise<void>;
}

export interface DatabaseMaintenance {
  exportData(
    year?: number,
    competitionType?: CompetitionType,
  ): Promise<{ pitEntries: PitEntry[]; matchEntries: MatchEntry[] }>;
  importData(data: {
    pitEntries?: PitEntry[];
    matchEntries?: MatchEntry[];
  }): Promise<void>;
  resetDatabase(): Promise<void>;
  syncToCloud?(): Promise<void>;
  syncFromCloud?(): Promise<void>;
}

export interface AccountStore {
  users?: UserStore;
  updateUserPreferredPartners(
    userId: string,
    preferredPartners: string[],
  ): Promise<void>;
  getUserPreferredPartners(userId: string): Promise<string[]>;

  /**
   * Updates one or more fields on a user record.
   * Each provider handles its own SQL dialect and timestamp logic internally —
   * callers never write SQL or worry about GETDATE() vs NOW().
   *
   * Only the fields present in `updates` are written; omitted fields are left
   * unchanged. `updated_at` is always refreshed automatically.
   */
  updateUser(id: string, updates: UserUpdates): Promise<void>;
}

export interface GuestLinkStore {
  addGuestLink(link: GuestLinkRecord): Promise<void>;
  getGuestLinks(): Promise<GuestLinkRecord[]>;
  getGuestLink(id: string): Promise<GuestLinkRecord | undefined>;
  updateGuestLinkAccess(id: string, access: { canAddScouting: boolean; canViewNotes: boolean }): Promise<void>;
  revokeGuestLink(id: string, revokedAt: number): Promise<void>;
}

/** Provider composition; features can depend on narrower persistence contracts. */
export interface DatabaseService extends ScoutingStore, CustomEventStore, PicklistStore,
  DatabaseMaintenance, AccountStore, GuestLinkStore {
  checkConnection?(): Promise<void>;
  getScheduleAssignments?(scope: ScheduleAssignmentScope): Promise<ScheduleAssignmentRecord[]>;
  getPool?(): Promise<unknown>;
  query?<T = unknown>(
    sql: string,
    params?: Record<string, unknown>,
  ): Promise<{ recordset: T[] }>;
  applyScheduleAssignmentChanges?(
    scope: ScheduleAssignmentScope,
    changes: ScheduleAssignmentChange[],
    replaceAll?: boolean,
    expectedAssignments?: ScheduleAssignmentRecord[],
  ): Promise<void>;
}

/**
 * The set of user fields that can be updated via DatabaseService.updateUser().
 * All fields are optional — only those provided will be written.
 */
export interface UserUpdates {
  name?: string;
  username?: string;
  /** Pre-hashed bcrypt password string. Hash before calling. */
  passwordHash?: string;
  role?: string;
  avatarData?: Buffer | null;
  avatarMimeType?: string | null;
  avatarUrl?: string | null;
  pushSubscriptions?: string | null;
}

export type DatabaseProvider = "azuresql" | "firebase" | "cosmos" | "mariadb";

export interface AzureSqlConfig {
  server?: string;
  database?: string;
  user?: string;
  password?: string;
  connectionString?: string;
  useManagedIdentity?: boolean;
}

export interface FirebaseConfig {
  serviceAccountPath?: string;
  serviceAccountJson?: Record<string, unknown>;
  databaseURL?: string;
}

export interface CosmosConfig {
  endpoint?: string;
  key?: string;
  databaseId?: string;
  containerId?: string;
}
export interface MariaDbConfig {
  connectionString?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
}
export interface DatabaseConfig {
  provider: DatabaseProvider;
  azuresql?: AzureSqlConfig;
  firebase?: FirebaseConfig;
  cosmos?: CosmosConfig;
  mariadb?: MariaDbConfig;
}
