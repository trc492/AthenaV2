"use client";

import { useState, useEffect, useEffectEvent } from "react";
import { useSession } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import { useGameConfig, useCurrentGameConfig } from "@/hooks/use-game-config";
import { useSelectedEvent } from "@/hooks/use-event-config";
import { useEventTeamNumbers, useEventTeams } from "@/hooks/use-event-teams";
import { useUnscoutedEventTeamNumbers } from "@/hooks/use-unscouted-event-teams";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { CheckCircle, Clock, AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { pitApi } from "@/lib/api/database-client";
import { HttpError } from "@/lib/fetcher";
import { ScoutSelector } from "@/components/scout-selector";
import { FieldDrawingCanvas } from "@/components/forms/field-drawing-canvas";
import { useFormDraft } from "@/hooks/use-form-draft";
import { draftKey, draftOwner, sameFormValues } from "@/lib/form-drafts";
import { driveTrainSlug, normalizeDriveTrain, type PitEntry, type ScoutingEventScope } from "@/lib/types";
import type {
  DynamicPitData,
  PitScoutingFieldDefinition,
  YearConfig,
} from "@/lib/types";

export function DynamicPitScoutForm() {
  const { data: session } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const editId = searchParams.get("editId");
  const gameConfig = useCurrentGameConfig();
  const hasGameConfig = !!gameConfig;
  const { competitionType, currentYear } = useGameConfig();
  const selectedEvent = useSelectedEvent();
  // An edited entry may belong to another event than the sidebar's (e.g. after a transfer).
  const [editScope, setEditScope] = useState<ScoutingEventScope | null>(null);
  const teamScope = editId ? editScope ?? { year: currentYear, competitionType } : undefined;
  const eventTeamNumbers = useEventTeamNumbers(teamScope);
  const { loading: teamsLoading } = useEventTeams(teamScope);
  const { teamNumbers: unscoutedTeamNumbers, loading: unscoutedLoading } =
    useUnscoutedEventTeamNumbers();
  const [selectedScoutId, setSelectedScoutId] = useState<string | null>(null);
  const [isEditMode, setIsEditMode] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState<number | null>(null);
  const [isLoadingEdit, setIsLoadingEdit] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [lastSavedEntry, setLastSavedEntry] = useState<{
    teamNumber: number;
    queued: boolean;
  } | null>(null);

  // Function to initialize form data with all pit scouting fields
  const initializePitFormData = (config: YearConfig): DynamicPitData => {
    const data: DynamicPitData = {
      team: 0,
      drivetrain: "",
      weight: "",
      length: "",
      width: "",
      hasAuto: false,
      autoDrawing: "",
      notes: "",
      gameSpecificData: {},
    };

    // Initialize fields for each category
    (["autonomous", "teleoperated", "driveTeam", "endgame"] as const).forEach(
      (category) => {
        const fields: Record<string, PitScoutingFieldDefinition> | undefined =
          config?.pitScouting?.[category];
        if (fields) {
          Object.entries(fields).forEach(
            ([fieldName, fieldConfig]) => {
              switch (fieldConfig.type) {
                case "text":
                  data.gameSpecificData[`${category}_${fieldName}`] = "";
                  break;
                case "number":
                  data.gameSpecificData[`${category}_${fieldName}`] = 0;
                  break;
                case "boolean":
                  data.gameSpecificData[`${category}_${fieldName}`] = false;
                  break;
                case "select":
                  data.gameSpecificData[`${category}_${fieldName}`] =
                    fieldConfig.options && fieldConfig.options.length > 0
                      ? fieldConfig.options[0]
                      : "";
                  break;
                case "multiselect":
                  data.gameSpecificData[`${category}_${fieldName}`] = [];
                  break;
                default:
                  data.gameSpecificData[`${category}_${fieldName}`] = "";
              }
            },
          );
        }
      },
    );

    return data;
  };

  const [formData, setFormData] = useState<DynamicPitData>(() =>
    gameConfig
      ? initializePitFormData(gameConfig)
      : {
          team: 0,
          drivetrain: "",
          weight: "",
          length: "",
          width: "",
          hasAuto: false,
          autoDrawing: "",
          notes: "",
          gameSpecificData: {},
        },
  );

  // Fetch entry for editing
  useEffect(() => {
    let isMounted = true;

    const fetchEntryForEdit = async () => {
      if (!editId || !hasGameConfig) return;

      setIsLoadingEdit(true);
      try {
        const response = await fetch(`/api/scouting/entries/pit?id=${editId}`);
        if (!response.ok) {
          throw new Error("Failed to fetch entry for editing");
        }

        const entry: PitEntry = await response.json();

        if (!isMounted) return;

        // Populate form with existing data
        const gameData = { ...entry.gameSpecificData };
        const hasAuto = Boolean(gameData.hasAuto);
        delete gameData.hasAuto; // Remove hasAuto from gameSpecificData

        const populatedData: DynamicPitData = {
          team: entry.teamNumber,
          drivetrain: driveTrainSlug(entry.driveTrain),
          weight:
            entry.weight !== null && entry.weight !== undefined
              ? String(entry.weight)
              : "",
          length:
            entry.length !== null && entry.length !== undefined
              ? String(entry.length)
              : "",
          width:
            entry.width !== null && entry.width !== undefined
              ? String(entry.width)
              : "",
          hasAuto,
          autoDrawing: entry.autoDrawing || "",
          notes: typeof entry.notes === "string" ? entry.notes : "",
          gameSpecificData: gameData as DynamicPitData["gameSpecificData"],
        };

        setFormData(populatedData);
        setEditScope({ eventCode: entry.eventCode, year: entry.year, competitionType: entry.competitionType });
        setIsEditMode(true);
        setEditingEntryId(entry.id ?? null);

        toast.info("Editing entry", {
          description: `Team ${entry.teamNumber}`,
        });
      } catch (error) {
        if (!isMounted) return;
        console.error("Error fetching entry for edit:", error);
        toast.error("Failed to load entry for editing");
      } finally {
        if (isMounted) {
          setIsLoadingEdit(false);
        }
      }
    };

    fetchEntryForEdit();

    return () => {
      isMounted = false;
    };
  }, [editId, hasGameConfig]);

  // Reset for a different season; preserve entered values on live config edits.
  const season = `${competitionType}-${currentYear}`;
  const [formSource, setFormSource] = useState({ gameConfig, isEditMode, season });
  if (
    formSource.gameConfig !== gameConfig ||
    formSource.isEditMode !== isEditMode || formSource.season !== season
  ) {
    setFormSource({ gameConfig, isEditMode, season });
    if (gameConfig && !isEditMode) {
      const defaults = initializePitFormData(gameConfig);
      const preserve = formSource.season === season && formSource.isEditMode === isEditMode;
      setFormData((previous) => preserve ? {
        ...defaults, ...previous,
        gameSpecificData: { ...defaults.gameSpecificData, ...previous.gameSpecificData },
      } : defaults);
    }
  }

  // Keep an unsubmitted entry across reloads and remounts.
  const draftUser = draftOwner(session?.user, !!session?.guestEvent, selectedScoutId);
  const pitDraftKey =
    editId || !gameConfig
      ? null
      : draftKey("pit", [draftUser, season, selectedEvent?.eventCode]);
  const isPitDraftDirty =
    !!gameConfig && !sameFormValues(formData, initializePitFormData(gameConfig));
  const restoredDraft = useFormDraft<DynamicPitData>({
    key: pitDraftKey,
    data: formData,
    isDirty: isPitDraftDirty,
    onReset: () => {
      if (gameConfig) setFormData(initializePitFormData(gameConfig));
    },
    onRestore: (draft) => {
      if (!gameConfig) return;
      const defaults = initializePitFormData(gameConfig);
      setFormData({
        ...defaults,
        ...draft,
        gameSpecificData: { ...defaults.gameSpecificData, ...draft.gameSpecificData },
      });
    },
  });

  // Announce each restore once; later config changes must not re-show it.
  const announceRestoredDraft = useEffectEvent((id: string) => {
    if (!gameConfig) return;
    toast.info("Recovered your unsaved pit entry", {
      id,
      description: "Your in-progress data was restored after the page reloaded.",
      action: {
        label: "Discard",
        onClick: () => setFormData(initializePitFormData(gameConfig)),
      },
    });
  });
  useEffect(() => {
    if (restoredDraft) announceRestoredDraft(restoredDraft.key);
  }, [restoredDraft]);

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    const { name, value } = e.target;
    if (name === "team") {
      setFormData((f) => ({ ...f, [name]: Number(value) }));
    } else {
      setFormData((f) => ({ ...f, [name]: value }));
    }
  };

  const handleSelectChange = (name: string, value: string) => {
    if (name === "team") {
      setFormData((f) => ({ ...f, [name]: Number(value) }));
    } else {
      setFormData((f) => ({ ...f, [name]: value }));
    }
  };

  const handleGameSpecificChange = (
    field: string,
    value: number | string | boolean | string[],
  ) => {
    setFormData((f) => ({
      ...f,
      gameSpecificData: { ...f.gameSpecificData, [field]: value },
    }));
  };

  const handleToggleAuto = (checked: boolean) => {
    setFormData((f) => ({ ...f, hasAuto: checked }));
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (isSubmitting) {
      return;
    }

    // For tablet accounts, ensure a scout is selected
    if (session?.user?.role === "tablet" && !selectedScoutId && !isEditMode) {
      toast.error("Please select which scout you're entering data for");
      return;
    }

    const teamNumber = Number(formData.team);
    if (!Number.isInteger(teamNumber) || teamNumber <= 0) {
      toast.error("Please enter a valid team number");
      return;
    }
    const driveTrain = normalizeDriveTrain(formData.drivetrain);
    if (!driveTrain) {
      toast.error("Please select a drivetrain");
      return;
    }
    const dimension = (value: string | number) => {
      const n = parseFloat(String(value));
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    // Entries loaded for editing may carry nulls the API rejects.
    const gameSpecificData = Object.fromEntries(
      Object.entries(formData.gameSpecificData).filter(([, v]) => v != null),
    );

    setIsSubmitting(true);

    try {
      if (isEditMode && editingEntryId) {
        // Update existing entry
        const response = await fetch("/api/scouting/entries/pit", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            id: editingEntryId,
            teamNumber,
            driveTrain,
            weight: dimension(formData.weight),
            length: dimension(formData.length),
            width: dimension(formData.width),
            notes: formData.notes || "",
            autoDrawing: formData.autoDrawing || "",
            gameSpecificData: {
              hasAuto: formData.hasAuto,
              ...gameSpecificData,
            },
          }),
        });

        if (!response.ok) {
          throw new Error("Failed to update pit entry");
        }

        toast("Pit entry updated!", {
          description: `Team ${formData.team} updated successfully.`,
          icon: <CheckCircle className="h-4 w-4" />,
        });

        // Navigate back to dashboard
        router.push("/dashboard/pitscouting");
      } else {
        // Create new entry
        const entryToSave = {
          teamNumber,
          year: currentYear,
          competitionType: competitionType,
          driveTrain,
          weight: dimension(formData.weight),
          length: dimension(formData.length),
          width: dimension(formData.width),
          eventName: selectedEvent?.name || "Unknown Event",
          eventCode: selectedEvent?.eventCode || "Unknown Code",
          notes: formData.notes || "",
          autoDrawing: formData.autoDrawing || "",
          gameSpecificData: {
            hasAuto: formData.hasAuto,
            ...gameSpecificData,
          },
          // Include scout ID for tablet accounts
          ...(session?.user?.role === "tablet" && selectedScoutId
            ? { scoutingForUserId: selectedScoutId }
            : {}),
        };

        const result = session?.guestEvent ? await (async () => {
          const response = await fetch("/api/scouting/entries/pit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(entryToSave) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || "Unable to save scouting data");
          return { id: data.id, isQueued: false };
        })() : await pitApi.create(entryToSave);

        if (result.isQueued) {
          toast("Data queued for sync", {
            description: `Team ${formData.team} entry saved offline. Will sync when online.`,
            icon: <Clock className="h-4 w-4" />,
          });
        } else {
          toast("Scouting data saved!", {
            description: `Team ${formData.team} entry stored successfully.`,
            icon: <CheckCircle className="h-4 w-4" />,
          });
        }

        setLastSavedEntry({
          teamNumber: entryToSave.teamNumber,
          queued: result.isQueued,
        });

        // Reset form
        setFormData(
          gameConfig
            ? initializePitFormData(gameConfig)
            : {
                team: 0,
                drivetrain: "",
                weight: "",
                length: "",
                width: "",
                hasAuto: false,
                autoDrawing: "",
                notes: "",
                gameSpecificData: {},
              },
        );
        // Notify local listeners (including our hook) that a pit entry was created so dropdown updates
        try {
          if (typeof window !== "undefined") {
            const ev = new CustomEvent("pitEntryCreated", {
              detail: { teamNumber: entryToSave.teamNumber },
            });
            window.dispatchEvent(ev);
          }
        } catch {
          // ignore
        }
      }
    } catch (error) {
      // The server rejects duplicates, so no separate check request is needed.
      if (error instanceof HttpError && error.status === 409) {
        toast.error("Duplicate entry detected", {
          description: `Team ${formData.team} has already been pit scouted for this event. Please check existing entries or edit the existing entry.`,
          icon: <AlertCircle className="h-4 w-4" />,
        });
        return;
      }
      toast("Failed to save data", {
        description: error instanceof Error ? error.message : "Unknown error",
        icon: <AlertCircle className="h-4 w-4" />,
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const renderCustomField = (field: {
    name: string;
    label: string;
    type: string;
    options?: string[];
  }) => {
    const value = formData.gameSpecificData[field.name] || "";
    const row = "flex flex-wrap items-center justify-between gap-3 border-b border-border/60 py-2.5";
    const chip = (active: boolean) =>
      `min-h-11 rounded-full px-4 py-2 text-sm transition-colors ${active ? "bg-primary text-primary-foreground" : "border bg-card hover:bg-accent"}`;

    switch (field.type) {
      case "text":
      case "number":
        return (
          <div key={field.name} className={row}>
            <Label htmlFor={field.name} className="text-[15px] font-normal text-foreground">
              {field.label}
            </Label>
            <Input
              id={field.name}
              name={field.name}
              type={field.type}
              value={String(value || "")}
              onChange={(e) =>
                handleGameSpecificChange(
                  field.name,
                  field.type === "number" && e.target.value !== ""
                    ? Number(e.target.value)
                    : e.target.value,
                )
              }
              className={`h-11 rounded-xl bg-card text-base ${field.type === "number" ? "w-28 text-center" : "w-full sm:w-64"}`}
            />
          </div>
        );

      case "boolean":
        return (
          <div key={field.name} className={row}>
            <Label htmlFor={field.name} className="cursor-pointer text-[15px] font-normal text-foreground">
              {field.label}
            </Label>
            <Switch
              id={field.name}
              checked={Boolean(value)}
              onCheckedChange={(checked) =>
                handleGameSpecificChange(field.name, checked)
              }
              className="shrink-0"
            />
          </div>
        );

      case "select":
      case "multiselect": {
        const multi = field.type === "multiselect";
        const selected = multi ? (Array.isArray(value) ? (value as string[]) : []) : [String(value || "")];
        return (
          <div key={field.name} className={row}>
            <span id={`${field.name}-label`} className="text-[15px]">{field.label}</span>
            <div role="group" aria-labelledby={`${field.name}-label`} className="flex flex-wrap justify-end gap-1.5">
              {field.options?.map((option) => {
                const active = selected.includes(option);
                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={active}
                    className={chip(active)}
                    onClick={() =>
                      handleGameSpecificChange(
                        field.name,
                        multi
                          ? active
                            ? selected.filter((o) => o !== option)
                            : [...selected, option]
                          : option,
                      )
                    }
                  >
                    {option}
                  </button>
                );
              })}
            </div>
          </div>
        );
      }

      default:
        return null;
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 space-y-6">
      {/* Game Title */}
      <div className="flex flex-col gap-1">
        <span className="font-mono text-xs text-muted-foreground">
          {gameConfig?.gameName || "Unknown game"} · {isEditMode ? "edit pit entry" : "pit scouting"}
        </span>
        <h1 className="text-[34px] font-bold leading-none tracking-[-0.03em]">
          {formData.team ? formData.team : "New pit entry"}
        </h1>
      </div>

      {/* Loading indicator for edit mode */}
      {isLoadingEdit && (
        <Card variant="panel">
          <CardContent className="pt-6 text-center">
            <div className="text-muted-foreground">
              Loading entry for editing...
            </div>
          </CardContent>
        </Card>
      )}

      {lastSavedEntry && (
        <div
          role="status"
          className="flex items-start gap-3 rounded-xl border border-primary/25 bg-primary/5 p-4"
        >
          {lastSavedEntry.queued ? (
            <Clock className="mt-0.5 size-5 shrink-0 text-primary" />
          ) : (
            <CheckCircle className="mt-0.5 size-5 shrink-0 text-primary" />
          )}
          <div>
            <p className="font-semibold">
              Team {lastSavedEntry.teamNumber}{" "}
              {lastSavedEntry.queued ? "saved on this device" : "saved successfully"}
            </p>
            <p className="text-sm text-muted-foreground">
              {lastSavedEntry.queued
                ? "It will sync automatically when a connection is available."
                : "The form is ready for the next team."}
            </p>
          </div>
        </div>
      )}

      {/* Scout Selector (for tablet accounts only) */}
      {session?.user && !isEditMode && (
        <ScoutSelector
          selectedScoutId={selectedScoutId}
          onScoutChange={setSelectedScoutId}
          currentUserId={session.user.id || ""}
          currentUserRole={session.user.role || null}
        />
      )}

      {/* Main Form */}
      <Card className="border-0 bg-transparent py-0 shadow-none">
        <CardContent className="px-0">
          <form onSubmit={handleSubmit} className="space-y-8">
            {/* Team Information */}
            <div className="space-y-6">
              <div>
                <h2 className="mb-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">Team Information</h2>
                <div className="grid grid-cols-1 gap-x-6 gap-y-4 pt-2 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="team">
                      Team Number
                    </Label>
                    {isEditMode ? (
                      // In edit mode, show the team number as read-only or allow selection from all teams
                      eventTeamNumbers.length > 0 ? (
                        <Select
                          value={
                            formData.team === 0 ? "" : String(formData.team)
                          }
                          onValueChange={(value) =>
                            handleSelectChange("team", value)
                          }
                        >
                          <SelectTrigger className="h-12! w-full rounded-xl bg-card text-base">
                            <SelectValue placeholder="Select team number" />
                          </SelectTrigger>
                          <SelectContent>
                            {eventTeamNumbers.map((teamNumber) => (
                              <SelectItem
                                key={teamNumber}
                                value={String(teamNumber)}
                              >
                                Team {teamNumber}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <Input
                          name="team"
                          type="number"
                          value={formData.team}
                          onChange={handleChange}
                          placeholder="Enter team number (e.g. 254)"
                          required
                          min="1"
                          className="h-12 rounded-xl bg-card text-base"
                        />
                      )
                    ) : unscoutedTeamNumbers.length > 0 ? (
                      <Select
                        value={formData.team === 0 ? "" : String(formData.team)}
                        onValueChange={(value) =>
                          handleSelectChange("team", value)
                        }
                      >
                        <SelectTrigger className="h-12! w-full rounded-xl bg-card text-base">
                          <SelectValue placeholder="Select team number" />
                        </SelectTrigger>
                        <SelectContent>
                          {unscoutedTeamNumbers.map((teamNumber) => (
                            <SelectItem
                              key={teamNumber}
                              value={String(teamNumber)}
                            >
                              Team {teamNumber}
                            </SelectItem>
                          ))}
                          {unscoutedTeamNumbers.length === 0 &&
                            eventTeamNumbers.length > 0 && (
                              <SelectItem value="-" disabled>
                                All teams have pit entries
                              </SelectItem>
                            )}
                        </SelectContent>
                      </Select>
                    ) : unscoutedLoading || teamsLoading ? (
                      <Select disabled>
                        <SelectTrigger className="h-12! w-full rounded-xl bg-card text-base">
                          <SelectValue placeholder="Loading teams..." />
                        </SelectTrigger>
                      </Select>
                    ) : (
                      <Input
                        name="team"
                        type="number"
                        value={formData.team}
                        onChange={handleChange}
                        placeholder="Enter team number (e.g. 254)"
                        required
                        min="1"
                        max="9999"
                        className="h-12 rounded-xl bg-card text-base"
                      />
                    )}
                  </div>
                </div>
              </div>

              {/* Robot Information */}
              <div>
                <h3 className="mb-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                  Robot Information
                </h3>
                <div className="grid grid-cols-1 gap-x-6 gap-y-4 pt-2 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="drivetrain">
                      Drivetrain
                    </Label>
                    <Select
                      value={formData.drivetrain}
                      onValueChange={(value) =>
                        handleSelectChange("drivetrain", value)
                      }
                    >
                      <SelectTrigger className="h-12! w-full rounded-xl bg-card text-base">
                        <SelectValue placeholder="Select drivetrain" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="tank">Tank Drive</SelectItem>
                          <SelectItem value="mecanum">Mecanum Drive</SelectItem>
                          <SelectItem value="swerve">Swerve Drive</SelectItem>
                          <SelectItem value="west-coast">
                            West Coast Drive
                          </SelectItem>
                          <SelectItem value="omni">Omni Drive</SelectItem>
                          <SelectItem value="other">Other</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>

              {/* Robot Specifications */}
              <div>
                <h3 className="mb-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                  Robot Specifications
                </h3>
                <div className="grid grid-cols-1 gap-x-6 gap-y-4 pt-2 md:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="length">
                      Length (inches)
                    </Label>
                    <Input
                      name="length"
                      type="number"
                      step="0.01"
                      value={formData.length}
                      onChange={handleChange}
                      placeholder="30"
                      className="h-12 rounded-xl bg-card text-base"
                      min={0}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="width">
                      Width (inches)
                    </Label>
                    <Input
                      name="width"
                      type="number"
                      step="0.01"
                      value={formData.width}
                      onChange={handleChange}
                      placeholder="30"
                      className="h-12 rounded-xl bg-card text-base"
                      min={0}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="weight">
                      Weight (lbs)
                    </Label>
                    <Input
                      name="weight"
                      type="number"
                      step="0.01"
                      value={formData.weight}
                      onChange={handleChange}
                      placeholder="125"
                      className="h-12 rounded-xl bg-card text-base"
                      min={0}
                    />
                  </div>
                </div>
              </div>

              {/* Autonomous Capabilities */}
              <div>
                <div className="flex items-center justify-between gap-4 border-y border-border/60 py-2.5">
                  <Label htmlFor="hasAuto" className="cursor-pointer text-[15px] font-normal text-foreground">
                    Has autonomous
                  </Label>
                  <Switch
                    id="hasAuto"
                    checked={formData.hasAuto}
                    onCheckedChange={handleToggleAuto}
                    className="shrink-0"
                  />
                </div>
              </div>

              {/* Game-Specific Fields by Category */}
              {gameConfig?.pitScouting && (
                <>
                  {/* Autonomous */}
                  {gameConfig.pitScouting.autonomous &&
                    Object.keys(gameConfig.pitScouting.autonomous).length > 0 &&
                    formData.hasAuto && (
                      <div>
                        <h3 className="mb-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                          Autonomous Capabilities
                        </h3>
                        <div className="flex flex-col border-t">
                          {Object.entries(
                            gameConfig.pitScouting.autonomous,
                          ).map(([name, field]) =>
                            renderCustomField({
                              name: `autonomous_${name}`,
                              label: field.label,
                              type: field.type,
                              options: field.options,
                            }),
                          )}
                        </div>
                        {/* Field Drawing Canvas for Autonomous Path */}
                        <div className="mt-6">
                          <FieldDrawingCanvas
                            fieldImageSrc={gameConfig.fieldImage}
                            initialData={formData.autoDrawing}
                            onChange={(strokeJson) =>
                              setFormData((f) => ({
                                ...f,
                                autoDrawing: strokeJson,
                              }))
                            }
                          />
                        </div>
                      </div>
                    )}

                  {/* Autonomous path drawing when no autonomous fields configured */}
                  {(!gameConfig.pitScouting.autonomous ||
                    Object.keys(gameConfig.pitScouting.autonomous).length ===
                      0) &&
                    formData.hasAuto && (
                      <div>
                        <h3 className="mb-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                          Autonomous Path
                        </h3>
                        <FieldDrawingCanvas
                          fieldImageSrc={gameConfig.fieldImage}
                          initialData={formData.autoDrawing}
                          onChange={(strokeJson) =>
                            setFormData((f) => ({
                              ...f,
                              autoDrawing: strokeJson,
                            }))
                          }
                        />
                      </div>
                    )}

                  {/* Teleoperated */}
                  {gameConfig.pitScouting.teleoperated &&
                    Object.keys(gameConfig.pitScouting.teleoperated).length >
                      0 && (
                      <div>
                        <h3 className="mb-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                          Teleop Capabilities
                        </h3>
                        <div className="flex flex-col border-t">
                          {Object.entries(
                            gameConfig.pitScouting.teleoperated,
                          ).map(([name, field]) =>
                            renderCustomField({
                              name: `teleoperated_${name}`,
                              label: field.label,
                              type: field.type,
                              options: field.options,
                            }),
                          )}
                        </div>
                      </div>
                    )}

                  {/* Drive Team */}
                  {gameConfig.pitScouting.driveTeam &&
                    Object.keys(gameConfig.pitScouting.driveTeam).length >
                      0 && (
                      <div>
                        <h3 className="mb-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                          Drive Team
                        </h3>
                        <div className="flex flex-col border-t">
                          {Object.entries(gameConfig.pitScouting.driveTeam).map(
                            ([name, field]) =>
                              renderCustomField({
                                name: `driveTeam_${name}`,
                                label: field.label,
                                type: field.type,
                                options: field.options,
                              }),
                          )}
                        </div>
                      </div>
                    )}

                  {/* Endgame */}
                  {gameConfig.pitScouting.endgame &&
                    Object.keys(gameConfig.pitScouting.endgame).length > 0 && (
                      <div>
                        <h3 className="mb-1 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                          Endgame Capabilities
                        </h3>
                        <div className="flex flex-col border-t">
                          {Object.entries(gameConfig.pitScouting.endgame)
                            .filter(([, field]) => {
                              if (!field.dependsOn) return true;
                              const dependencyValue =
                                formData.gameSpecificData[
                                  `endgame_${field.dependsOn}`
                                ];
                              return Boolean(dependencyValue);
                            })
                            .map(([name, field]) =>
                              renderCustomField({
                                name: `endgame_${name}`,
                                label: field.label,
                                type: field.type,
                                options: field.options,
                              }),
                            )}
                        </div>
                      </div>
                    )}
                </>
              )}

              {/* Notes */}
              <div className="space-y-4">
                <Label htmlFor="notes">
                  Additional Notes
                </Label>
                <Textarea
                  id="notes"
                  name="notes"
                  value={formData.notes || ""}
                  onChange={handleChange}
                  placeholder="Any additional observations about this team..."
                  className="min-h-24 rounded-xl bg-card"
                />
              </div>

              {/* Submit Button */}
              <div className="pt-4">
                {isEditMode ? (
                  <div className="flex flex-col md:flex-row gap-3">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => router.push("/dashboard/pitscouting")}
                      size="lg"
                      disabled={isSubmitting}
                      className="h-12 flex-1 rounded-full text-base"
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      size="lg"
                      disabled={isSubmitting}
                      className="h-12 flex-1 rounded-full text-base"
                    >
                      {isSubmitting ? (
                        "Updating..."
                      ) : (
                        <>
                          <CheckCircle className="mr-2 h-5 w-5" />
                          Update Entry
                        </>
                      )}
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="submit"
                    size="lg"
                    disabled={isSubmitting}
                    className="h-12 w-full rounded-full text-base"
                  >
                    {isSubmitting ? (
                      "Saving..."
                    ) : (
                      <>
                        <CheckCircle className="mr-2 h-5 w-5" />
                        Save Scouting Data
                      </>
                    )}
                  </Button>
                )}
              </div>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
