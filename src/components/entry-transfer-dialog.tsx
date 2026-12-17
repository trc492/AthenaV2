"use client";

import { useState } from "react";
import { SquareArrowRightExit } from "lucide-react";
import { toast } from "sonner";
import { requestJSON } from "@/lib/fetcher";
import type { EntryCorrections, ScoutingEventScope } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useEventConfig } from "@/hooks/use-event-config";
import { useGameConfig } from "@/hooks/use-game-config";
import { useMatchScheduleTeams } from "@/hooks/use-match-schedule-teams";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type TransferableEntry = ScoutingEventScope & EntryCorrections & { id?: number; teamNumber: number };

export function EntryTransferDialog({ kind, entry, onClose, onTransferred }: {
  kind: "match" | "pit";
  entry: TransferableEntry;
  onClose: () => void;
  onTransferred?: () => void;
}) {
  const [eventCode, setEventCode] = useState("");
  const [busy, setBusy] = useState(false);
  // Autofill can file an entry under the wrong slot, so the move can fix it at the same time.
  const [teamNumber, setTeamNumber] = useState(String(entry.teamNumber));
  const [matchNumber, setMatchNumber] = useState(String(entry.matchNumber ?? ""));
  const [alliance, setAlliance] = useState(entry.alliance ?? "red");
  const [position, setPosition] = useState(String(entry.alliancePosition ?? 1));
  const { events, isLoading, error } = useEventConfig();
  const { currentYear, competitionType } = useGameConfig();
  const matchingScope = currentYear === entry.year && competitionType === entry.competitionType;
  const destinations = matchingScope ? events.filter((event) => event.eventCode !== entry.eventCode) : [];
  const selectedDestination = destinations.find((event) => event.eventCode === eventCode);
  const { getTeamForPosition } = useMatchScheduleTeams("qual", {
    eventCode: kind === "match" ? selectedDestination?.eventCode : undefined,
    year: entry.year, competitionType: entry.competitionType,
  });
  const scheduledTeam = kind === "match" ? getTeamForPosition(Number(matchNumber), alliance, Number(position)) : null;

  const team = Number(teamNumber);
  const match = Number(matchNumber);
  const validSlot = Number.isInteger(team) && team > 0 && team <= 999_999 &&
    (kind === "pit" || (Number.isInteger(match) && match > 0 && match <= 500));
  const corrections: EntryCorrections = {
    ...(team !== entry.teamNumber ? { teamNumber: team } : {}),
    ...(kind === "match" && match !== entry.matchNumber ? { matchNumber: match } : {}),
    ...(kind === "match" && alliance !== entry.alliance ? { alliance } : {}),
    ...(kind === "match" && Number(position) !== (entry.alliancePosition ?? 1) ? { alliancePosition: Number(position) } : {}),
  };

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent>
      <form onSubmit={async (event) => {
        event.preventDefault();
        if (busy || isLoading || !selectedDestination || !validSlot) return;
        setBusy(true);
        try {
          await requestJSON(`/api/scouting/entries/${kind}/transfer`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: entry.id,
              destination: { eventCode: eventCode.trim(), year: entry.year, competitionType: entry.competitionType },
              ...(Object.keys(corrections).length ? { corrections } : {}),
            }),
          });
          toast.success("Entry transferred");
          onTransferred?.();
          onClose();
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "Transfer failed");
        } finally { setBusy(false); }
      }}>
        <DialogHeader>
          <DialogTitle>Transfer entry</DialogTitle>
          <DialogDescription>
            Move Team {entry.teamNumber}’s entry from {entry.eventName || entry.eventCode || "no event"} to another {entry.year} {entry.competitionType} event. The owner stays the same and this transfer is recorded.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-4">
          <div className="space-y-2">
            <Label htmlFor="transfer-event">Destination event</Label>
            <Select value={selectedDestination?.eventCode ?? ""} onValueChange={setEventCode} disabled={busy || isLoading || !destinations.length}>
              <SelectTrigger id="transfer-event" className="w-full">
                <SelectValue placeholder={isLoading ? "Loading events…" : "Select an event"} />
              </SelectTrigger>
              <SelectContent>
                {destinations.map((event) => <SelectItem key={event.eventCode} value={event.eventCode}>{event.name}{event.isCustom ? " (custom)" : ""}</SelectItem>)}
              </SelectContent>
            </Select>
            {!matchingScope ? <p className="text-sm text-muted-foreground">Switch back to {entry.year} {entry.competitionType} to choose a destination.</p>
              : error ? <p role="status" className="text-sm text-muted-foreground">{error}</p>
                : !isLoading && !destinations.length && <p className="text-sm text-muted-foreground">No other events are available for this season.</p>}
          </div>
          <fieldset className="space-y-3" disabled={busy}>
            <legend className="mb-1 text-sm font-medium">Correct the entry (optional)</legend>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="transfer-team">Team</Label>
                <Input id="transfer-team" type="number" inputMode="numeric" min={1} value={teamNumber} onChange={(e) => setTeamNumber(e.target.value)} />
              </div>
              {kind === "match" && <>
                <div className="space-y-1">
                  <Label htmlFor="transfer-match">Match</Label>
                  <Input id="transfer-match" type="number" inputMode="numeric" min={1} max={500} value={matchNumber} onChange={(e) => setMatchNumber(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="transfer-alliance">Alliance</Label>
                  <Select value={alliance} onValueChange={(value) => setAlliance(value as "red" | "blue")}>
                    <SelectTrigger id="transfer-alliance" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="red">Red</SelectItem>
                      <SelectItem value="blue">Blue</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="transfer-position">Position</Label>
                  <Select value={position} onValueChange={setPosition}>
                    <SelectTrigger id="transfer-position" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {["1", "2", "3"].map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </>}
            </div>
            {scheduledTeam !== null && scheduledTeam !== team && (
              <p role="status" className="text-sm text-muted-foreground">
                The destination schedule has Team {scheduledTeam} in this slot.{" "}
                <Button type="button" variant="link" className="h-auto p-0" onClick={() => setTeamNumber(String(scheduledTeam))}>Use it</Button>
              </p>
            )}
            {!validSlot && <p role="alert" className="text-sm text-destructive">Enter a valid team{kind === "match" ? " and match" : ""} number.</p>}
          </fieldset>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" disabled={busy || isLoading || !selectedDestination || !validSlot}><SquareArrowRightExit className="size-4" />{busy ? "Transferring…" : "Transfer"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
