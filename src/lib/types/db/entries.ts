import type { CompetitionType } from "../competition/competition";
import type { Event } from "../events/events";

export const DRIVE_TRAINS = [
  "Swerve",
  "Mecanum",
  "Tank",
  "West Coast",
  "Omni",
  "Other",
] as const;
export type DriveTrain = (typeof DRIVE_TRAINS)[number];

/** Map any casing/slug ("swerve", "west-coast", "WEST COAST") to its canonical label. */
export const normalizeDriveTrain = (value: unknown): DriveTrain | undefined => {
  const key = String(value ?? "").trim().toLowerCase().replace(/[-_\s]+/g, " ");
  return DRIVE_TRAINS.find((d) => d.toLowerCase() === key);
};

/** Inverse of normalizeDriveTrain: the slug used as the pit form's select value. */
export const driveTrainSlug = (value: string) =>
  value.trim().toLowerCase().replace(/\s+/g, "-");

type GameScalar = number | string | boolean;
type GameValue = GameScalar | GameScalar[];

export interface ScoutingEventScope {
  eventCode?: string;
  eventName?: string;
  year: number;
  competitionType: CompetitionType;
}

/** Slot fields a lead may fix while moving an entry (autofill can pick the wrong match or team). */
export const CORRECTABLE_FIELDS = ["teamNumber", "matchNumber", "alliance", "alliancePosition"] as const;
export type CorrectableField = (typeof CORRECTABLE_FIELDS)[number];
export type EntryCorrections = Partial<Pick<MatchEntry, CorrectableField>>;

export interface EntryTransfer {
  from: ScoutingEventScope;
  to: ScoutingEventScope & { eventCode: string; eventName: string };
  userId: string;
  transferredAt: string;
  /** Only the slot fields this transfer changed. */
  corrections?: Partial<Record<CorrectableField, { from: string | number | null; to: string | number }>>;
}

/** Corrections in fixed field order; storage code interpolates only these whitelisted names. */
export const transferCorrections = (transfer: EntryTransfer) =>
  CORRECTABLE_FIELDS.flatMap((field) => {
    const change = transfer.corrections?.[field];
    return change ? [{ field, ...change }] : [];
  });

export interface PitEntry {
  transferHistory?: EntryTransfer[];
  id?: number;
  teamNumber: number;
  year: number;
  competitionType: CompetitionType;
  driveTrain: DriveTrain;
  weight?: number;
  length?: number;
  width?: number;
  eventName?: string;
  eventCode?: string;
  userId?: string;
  gameSpecificData: Record<string, GameValue | Record<string, GameValue>>;
  autoDrawing?: string;
  notes?: string;
}

export interface MatchEntry {
  transferHistory?: EntryTransfer[];
  id?: number;
  matchNumber: number;
  teamNumber: number;
  year: number;
  competitionType: CompetitionType;
  alliance: "red" | "blue";
  alliancePosition?: number;
  eventName?: string;
  eventCode?: string;
  userId?: string;
  gameSpecificData: Record<string, GameValue | Record<string, GameValue>>;
  notes: string;
  timestamp: Date;
}

export interface CustomEvent extends Event {
  id?: number;
  date: Date;
  endDate?: Date;
  matchCount: number;
  location?: string;
  year: number;
  competitionType: CompetitionType;
}
