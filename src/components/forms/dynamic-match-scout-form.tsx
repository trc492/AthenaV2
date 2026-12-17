"use client";

import { useState, useEffect, useEffectEvent, useRef } from "react";
import { useSession } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import { useGameConfig, useCurrentGameConfig } from "@/hooks/use-game-config";
import { useSelectedEvent } from "@/hooks/use-event-config";
import { useEventTeamNumbers, useEventTeams } from "@/hooks/use-event-teams";
import { useMatchScheduleTeams } from "@/hooks/use-match-schedule-teams";
import { useScoutingAssignment } from "@/hooks/use-scouting-assignment";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Zap,
  Award,
  AlertTriangle,
  CheckCircle,
  Clock,
  AlertCircle,
} from "lucide-react";
import { toast } from "sonner";
import { matchApi } from "@/lib/api/database-client";
import { HttpError } from "@/lib/fetcher";
import { ScoutSelector } from "@/components/scout-selector";
import { MatchInfoSection } from "@/components/forms/match-info-section";
import { ScoringSection } from "@/components/forms/scoring-section";
import { FormSubmitButtons } from "@/components/forms/form-submit-buttons";
import {
  defaultData,
  hideSpinnersStyle,
  initializeFormData,
  getLastSubmittedMatch,
  setLastSubmittedMatch,
} from "@/components/forms/match-form-utils";
import { useFormDraft } from "@/hooks/use-form-draft";
import { draftKey, draftOwner, sameFormValues } from "@/lib/form-drafts";
import type { MatchEntry, ScoutingEventScope } from "@/lib/types";
import type { DynamicMatchData } from "@/lib/types";
export function DynamicMatchScoutForm() {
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
  const {
    isLoading: scheduleLoading,
    hasScheduleData,
    getTeamForPosition,
  } = useMatchScheduleTeams("qual", teamScope);
  const {
    isLoading: assignmentLoading,
    hasAssignments,
    recommendedStartMatch,
    recommendedAlliance,
    recommendedPosition,
    getNextAssignment,
    getAssignmentForMatch,
  } = useScoutingAssignment();
  const [formData, setFormData] = useState<DynamicMatchData>(() =>
    gameConfig ? initializeFormData(gameConfig) : defaultData,
  );
  const [hasAppliedInitialAssignment, setHasAppliedInitialAssignment] =
    useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [selectedScoutId, setSelectedScoutId] = useState<string | null>(null);
  const [isEditMode, setIsEditMode] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState<number | null>(null);
  const [isLoadingEdit, setIsLoadingEdit] = useState(false);
  const [lastSavedEntry, setLastSavedEntry] = useState<{
    matchNumber: number;
    teamNumber: number;
    nextMatchNumber: number;
    queued: boolean;
  } | null>(null);

  // Tabs state for swipeable interface
  const [activeTab, setActiveTab] = useState("auto");
  const touchStartX = useRef<number>(0);
  const touchEndX = useRef<number>(0);
  const submitInFlightRef = useRef(false);
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [swipeDirection, setSwipeDirection] = useState<"left" | "right" | null>(
    null,
  );
  const contentRef = useRef<HTMLDivElement>(null);

  const tabs = [
    { id: "auto", label: "Auto", icon: <Zap className="h-4 w-4" /> },
    { id: "teleop", label: "Teleop", icon: <Award className="h-4 w-4" /> },
    {
      id: "endgame",
      label: "Endgame",
      icon: <AlertTriangle className="h-4 w-4" />,
    },
  ];

  // Fetch entry for editing
  useEffect(() => {
    let isMounted = true;

    const fetchEntryForEdit = async () => {
      if (!editId || !hasGameConfig) return;

      setIsLoadingEdit(true);
      try {
        const response = await fetch(`/api/scouting/entries/match?id=${editId}`);
        if (!response.ok) {
          throw new Error("Failed to fetch entry for editing");
        }

        const entry: MatchEntry = await response.json();

        if (!isMounted) return;

        // Populate form with existing data
        const populatedData: DynamicMatchData = {
          matchNumber: entry.matchNumber,
          teamNumber: entry.teamNumber,
          alliance: entry.alliance,
          alliancePosition: entry.alliancePosition,
          autonomous:
            (entry.gameSpecificData?.autonomous as Record<
              string,
              number | string | boolean
            >) || {},
          teleop:
            (entry.gameSpecificData?.teleop as Record<
              string,
              number | string | boolean
            >) || {},
          endgame:
            (entry.gameSpecificData?.endgame as Record<
              string,
              number | string | boolean
            >) || {},
          fouls:
            (entry.gameSpecificData?.fouls as Record<
              string,
              number | string | boolean
            >) || {},
          notes: entry.notes || "",
        };

        setFormData(populatedData);
        setEditScope({ eventCode: entry.eventCode, year: entry.year, competitionType: entry.competitionType });
        setIsEditMode(true);
        setEditingEntryId(entry.id ?? null);

        toast.info("Editing entry", {
          description: `Match ${entry.matchNumber} - Team ${entry.teamNumber}`,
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
      const defaults = initializeFormData(gameConfig);
      const preserve = formSource.season === season && formSource.isEditMode === isEditMode;
      setFormData((previous) => preserve ? {
        ...defaults, ...previous,
        autonomous: { ...defaults.autonomous, ...previous.autonomous },
        teleop: { ...defaults.teleop, ...previous.teleop },
        endgame: { ...defaults.endgame, ...previous.endgame },
        fouls: { ...defaults.fouls, ...previous.fouls },
      } : defaults);
    }
  }

  // Apply initial scouting assignment on first load, using persistent
  // last-submitted match. Runs during render, once the assignments load.
  if (
    !hasAppliedInitialAssignment &&
    !isEditMode &&
    !assignmentLoading &&
    hasAssignments
  ) {
    const eventCode = selectedEvent?.eventCode;
    const lastSubmitted = eventCode ? getLastSubmittedMatch(eventCode) : 0;

    // A "match coming up" notification links to its match. Ignore it once that
    // match has been submitted, so an old notification cannot move the form back.
    const linkedMatch = Number(searchParams.get("match"));
    const linkedAssignment =
      Number.isInteger(linkedMatch) && linkedMatch > lastSubmitted
        ? getAssignmentForMatch(linkedMatch)
        : null;

    if (linkedAssignment) {
      setFormData((prev) => ({
        ...prev,
        matchNumber: linkedAssignment.matchNumber,
        alliance: linkedAssignment.alliance,
        alliancePosition: linkedAssignment.position,
      }));
    } else if (lastSubmitted > 0) {
      // We have a previously submitted match – jump to the next scheduled assignment
      const nextAssignment = getNextAssignment(lastSubmitted);
      const nextMatch = lastSubmitted + 1;

      if (nextAssignment) {
        const resolvedMatch = nextAssignment.matchNumber;

        setFormData((prev) => ({
          ...prev,
          matchNumber: resolvedMatch,
          alliance: nextAssignment.alliance,
          alliancePosition: nextAssignment.position,
        }));
      } else {
        // No upcoming scheduled assignment – just bump the number
        setFormData((prev) => ({
          ...prev,
          matchNumber: nextMatch,
        }));
      }
    } else {
      // No history – fall back to the first assignment (original behaviour)
      setFormData((prev) => ({
        ...prev,
        matchNumber: recommendedStartMatch || prev.matchNumber,
        alliance: recommendedAlliance || prev.alliance,
        alliancePosition: recommendedPosition || prev.alliancePosition,
      }));
    }

    setHasAppliedInitialAssignment(true);
  }

  // Keep an unsubmitted entry across reloads and remounts. Placed after the
  // assignment step so a restored draft wins over the schedule prefill.
  const draftUser = draftOwner(session?.user, !!session?.guestEvent, selectedScoutId);
  const matchDraftKey =
    editId || !gameConfig
      ? null
      : draftKey("match", [draftUser, season, selectedEvent?.eventCode]);
  const pristineMatch = gameConfig ? initializeFormData(gameConfig) : defaultData;
  // A team number the schedule would not have filled in was entered by hand.
  const teamNumber = Number(formData.teamNumber);
  const hasManualTeam =
    !scheduleLoading &&
    teamNumber > 0 &&
    teamNumber !==
      getTeamForPosition(Number(formData.matchNumber), formData.alliance, formData.alliancePosition || 1);
  const isMatchDraftDirty =
    hasManualTeam ||
    !sameFormValues(
      [formData.autonomous, formData.teleop, formData.endgame, formData.fouls, formData.notes],
      [pristineMatch.autonomous, pristineMatch.teleop, pristineMatch.endgame, pristineMatch.fouls, pristineMatch.notes],
    );
  const restoredDraft = useFormDraft<DynamicMatchData>({
    key: matchDraftKey,
    data: formData,
    isDirty: isMatchDraftDirty,
    onReset: () => {
      setFormData(gameConfig ? initializeFormData(gameConfig) : defaultData);
      setHasAppliedInitialAssignment(false);
    },
    onRestore: (draft) => {
      const defaults = gameConfig ? initializeFormData(gameConfig) : defaultData;
      setFormData({
        ...defaults,
        ...draft,
        autonomous: { ...defaults.autonomous, ...draft.autonomous },
        teleop: { ...defaults.teleop, ...draft.teleop },
        endgame: { ...defaults.endgame, ...draft.endgame },
        fouls: { ...defaults.fouls, ...draft.fouls },
      });
      setHasAppliedInitialAssignment(true);
    },
  });

  // Reset scoring and notes but keep the match/team/alliance selection.
  const clearScoring = () => {
    const freshData = gameConfig ? initializeFormData(gameConfig) : defaultData;
    setFormData((prev) => ({
      ...freshData,
      matchNumber: prev.matchNumber,
      teamNumber: prev.teamNumber,
      alliance: prev.alliance,
      alliancePosition: prev.alliancePosition,
    }));
  };

  // Announce each restore once; later config changes must not re-show it.
  const announceRestoredDraft = useEffectEvent((id: string) => {
    toast.info("Recovered your unsaved match entry", {
      id,
      description: "Your in-progress data was restored after the page reloaded.",
      action: { label: "Discard", onClick: clearScoring },
    });
  });
  useEffect(() => {
    if (restoredDraft) announceRestoredDraft(restoredDraft.key);
  }, [restoredDraft]);

  // Determine if current values match the scouting schedule assignment
  const isMatchFromScoutingSchedule =
    hasAppliedInitialAssignment &&
    hasAssignments &&
    recommendedStartMatch !== null &&
    Number(formData.matchNumber) === recommendedStartMatch;

  const isAllianceFromScoutingSchedule =
    hasAppliedInitialAssignment &&
    hasAssignments &&
    recommendedAlliance !== null &&
    recommendedPosition !== null &&
    formData.alliance === recommendedAlliance &&
    formData.alliancePosition === recommendedPosition;

  const handleInputChange = (
    section: string,
    field: string,
    value: number | string | boolean,
  ) => {
    setFormData((prev) => ({
      ...prev,
      [section]: {
        ...((prev[section as keyof DynamicMatchData] as Record<
          string,
          number | string | boolean
        >) || {}),
        [field]: value,
      },
    }));
  };

  const handleBasicInputChange = (
    field: keyof DynamicMatchData,
    value: string | number,
  ) => {
    setFormData((prev) => ({
      ...prev,
      [field]: value,
    }));
  };

  const handleAllianceChange = (alliance: "red" | "blue", position: number) => {
    setFormData((prev) => ({
      ...prev,
      alliance,
      alliancePosition: position,
    }));
  };

  const handleNumberChange = (
    section: string,
    field: string,
    increment: boolean,
  ) => {
    const currentValue =
      ((
        formData[section as keyof DynamicMatchData] as Record<
          string,
          number | string | boolean
        >
      )[field] as number) || 0;
    const newValue = Math.max(0, currentValue + (increment ? 1 : -1));
    handleInputChange(section, field, newValue);
  };

  const handleSubmit = async () => {
    if (submitInFlightRef.current || isSubmitting) {
      return;
    }

    if (!formData.matchNumber || !formData.teamNumber) {
      toast.error("Please fill in match number and team number");
      return;
    }

    // For tablet accounts, ensure a scout is selected
    if (session?.user?.role === "tablet" && !selectedScoutId && !isEditMode) {
      toast.error("Please select which scout you're entering data for");
      return;
    }

    submitInFlightRef.current = true;
    setIsSubmitting(true);

    try {
      if (isEditMode && editingEntryId) {
        // Update existing entry
        const response = await fetch("/api/scouting/entries/match", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            id: editingEntryId,
            matchNumber: Number(formData.matchNumber),
            teamNumber: Number(formData.teamNumber),
            alliance: formData.alliance,
            alliancePosition: Number(formData.alliancePosition),
            gameSpecificData: {
              autonomous: formData.autonomous,
              teleop: formData.teleop,
              endgame: formData.endgame,
              fouls: formData.fouls,
            },
            notes: formData.notes,
          }),
        });

        if (!response.ok) {
          throw new Error("Failed to update match entry");
        }

        toast.success("Match entry updated!", {
          description: `Match ${formData.matchNumber} for Team ${formData.teamNumber} updated successfully`,
          icon: <CheckCircle className="h-4 w-4" />,
        });

        router.push("/dashboard/matchscouting");
      } else {
        // Create new entry
        const entryToSave = {
          matchNumber: Number(formData.matchNumber),
          teamNumber: Number(formData.teamNumber),
          year: currentYear,
          competitionType: competitionType,
          alliance: formData.alliance,
          alliancePosition: Number(formData.alliancePosition),
          eventName: selectedEvent?.name || "Unknown Event",
          eventCode: selectedEvent?.eventCode || "Unknown Code",
          gameSpecificData: {
            autonomous: formData.autonomous,
            teleop: formData.teleop,
            endgame: formData.endgame,
            fouls: formData.fouls,
          },
          notes: formData.notes,
          timestamp: new Date(),
          ...(session?.user?.role === "tablet" && selectedScoutId
            ? { scoutingForUserId: selectedScoutId }
            : {}),
        };

        const result = session?.guestEvent ? await (async () => {
          const response = await fetch("/api/scouting/entries/match", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(entryToSave) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || "Unable to save scouting data");
          return { id: data.id, isQueued: false };
        })() : await matchApi.create(entryToSave);

        if (result.isQueued) {
          toast.success("Data queued for sync", {
            description: `Match ${formData.matchNumber} for Team ${formData.teamNumber} saved offline. Will sync when online.`,
            icon: <Clock className="h-4 w-4" />,
          });
        } else {
          toast.success("Match data saved!", {
            description: `Match ${formData.matchNumber} for Team ${formData.teamNumber} saved successfully`,
            icon: <CheckCircle className="h-4 w-4" />,
          });
        }

        // Persist last submitted match number for this event
        const submittedMatch = Number(formData.matchNumber);
        if (selectedEvent?.eventCode) {
          setLastSubmittedMatch(selectedEvent.eventCode, submittedMatch);
        }

        // Compute next scheduled assignment from scouting schedule
        const nextMatch = submittedMatch + 1;
        const nextAssignment = hasAssignments
          ? getNextAssignment(submittedMatch)
          : null;

        const newFormData = gameConfig
          ? initializeFormData(gameConfig)
          : defaultData;
        newFormData.matchNumber = nextAssignment?.matchNumber ?? nextMatch;

        let nextAlliance = formData.alliance;
        let nextAlliancePosition = formData.alliancePosition || 1;

        if (nextAssignment) {
          nextAlliance = nextAssignment.alliance;
          nextAlliancePosition = nextAssignment.position;
        }

        // Keep current alliance/position when there's no assignment for the next match
        newFormData.alliance = nextAlliance;
        newFormData.alliancePosition = nextAlliancePosition;

        // Auto-populate team number for the next selected match/alliance/position when schedule data is available
        const nextTeamNumber = getTeamForPosition(
          newFormData.matchNumber,
          nextAlliance,
          nextAlliancePosition,
        );
        if (nextTeamNumber !== null) {
          newFormData.teamNumber = nextTeamNumber;
        }

        setLastSavedEntry({
          matchNumber: submittedMatch,
          teamNumber: Number(formData.teamNumber),
          nextMatchNumber: Number(newFormData.matchNumber),
          queued: result.isQueued,
        });
        setFormData(newFormData);
        setActiveTab("auto");
      }
    } catch (error) {
      // The server rejects duplicates, so no separate check request is needed.
      if (error instanceof HttpError && error.status === 409) {
        toast.error("Duplicate entry detected", {
          description: `Team ${formData.teamNumber} has already been scouted for Match ${formData.matchNumber}. Please check existing entries or edit the existing entry.`,
          icon: <AlertCircle className="h-4 w-4" />,
        });
        return;
      }
      toast.error("Failed to save data", {
        description: error instanceof Error ? error.message : "Unknown error",
        icon: <AlertCircle className="h-4 w-4" />,
      });
    } finally {
      setIsSubmitting(false);
      submitInFlightRef.current = false;
    }
  };

  // Swipe handlers with animation
  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
    touchEndX.current = e.touches[0].clientX;
    setIsTransitioning(false);
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!contentRef.current) return;

    touchEndX.current = e.touches[0].clientX;
    const diff = touchStartX.current - touchEndX.current;
    const currentIndex = tabs.findIndex((tab) => tab.id === activeTab);

    // Prevent swiping beyond boundaries
    if (
      (currentIndex === 0 && diff < 0) ||
      (currentIndex === tabs.length - 1 && diff > 0)
    ) {
      // Allow a small rubber band effect at boundaries
      setSwipeOffset(diff * 0.1);
    } else {
      // Normal swipe
      setSwipeOffset(diff);
    }
  };

  const handleTouchEnd = () => {
    const swipeThreshold = 75;
    const diff = touchStartX.current - touchEndX.current;
    const currentIndex = tabs.findIndex((tab) => tab.id === activeTab);

    if (Math.abs(diff) > swipeThreshold) {
      if (diff > 0 && currentIndex < tabs.length - 1) {
        // Swipe left - go to next tab
        setSwipeDirection("left");
        setIsTransitioning(true);
        setActiveTab(tabs[currentIndex + 1].id);
      } else if (diff < 0 && currentIndex > 0) {
        // Swipe right - go to previous tab
        setSwipeDirection("right");
        setIsTransitioning(true);
        setActiveTab(tabs[currentIndex - 1].id);
      } else {
        // Swipe didn't reach threshold or at boundary - snap back
        setIsTransitioning(true);
      }
    } else {
      // Swipe didn't reach threshold - snap back
      setIsTransitioning(true);
    }

    // Reset swipe offset immediately
    setSwipeOffset(0);

    // Clear transition state after animation completes
    setTimeout(() => {
      setIsTransitioning(false);
      setSwipeDirection(null);
    }, 300);

    touchStartX.current = 0;
    touchEndX.current = 0;
  };

  const goToNextTab = () => {
    const currentIndex = tabs.findIndex((tab) => tab.id === activeTab);
    if (currentIndex < tabs.length - 1) {
      setSwipeDirection("left");
      setIsTransitioning(true);
      setActiveTab(tabs[currentIndex + 1].id);
      setTimeout(() => {
        setIsTransitioning(false);
        setSwipeDirection(null);
      }, 300);
    }
  };

  const goToPreviousTab = () => {
    const currentIndex = tabs.findIndex((tab) => tab.id === activeTab);
    if (currentIndex > 0) {
      setSwipeDirection("right");
      setIsTransitioning(true);
      setActiveTab(tabs[currentIndex - 1].id);
      setTimeout(() => {
        setIsTransitioning(false);
        setSwipeDirection(null);
      }, 300);
    }
  };

  return (
    <>
      <style>{hideSpinnersStyle}</style>
      <style>{`
        .swipe-container {
          transform: translateX(${-swipeOffset}px);
          transition: ${isTransitioning ? "transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)" : "none"};
          will-change: transform;
        }
        
        .tab-content-wrapper {
          overflow-x: hidden;
          position: relative;
        }
        
        @keyframes slideInFromRight {
          from {
            opacity: 0.5;
            transform: translateX(100%);
          }
          to {
            opacity: 1;
            transform: translateX(0);
          }
        }
        
        @keyframes slideInFromLeft {
          from {
            opacity: 0.5;
            transform: translateX(-100%);
          }
          to {
            opacity: 1;
            transform: translateX(0);
          }
        }
        
        ${
          swipeDirection
            ? `
          .tab-slide-animation[data-state="active"] {
            animation: ${swipeDirection === "left" ? "slideInFromRight" : "slideInFromLeft"} 0.3s cubic-bezier(0.4, 0, 0.2, 1);
          }
        `
            : ""
        }
      `}</style>
      <div className="max-w-4xl mx-auto px-4 py-6 space-y-6">
        <div className="flex flex-col gap-1">
          <span className="font-mono text-xs text-muted-foreground">
            {gameConfig?.gameName || "Unknown game"} · {isEditMode ? "edit entry" : "match scouting"}
          </span>
          <h1 className="text-[34px] font-bold leading-none tracking-[-0.03em]">
            {formData.matchNumber ? `Q${formData.matchNumber}` : "Match"}
            {formData.teamNumber ? <span className="text-muted-foreground"> · {formData.teamNumber}</span> : null}
            <span className={`ml-3 inline-block rounded-full px-2.5 py-1 align-middle text-[13px] font-semibold tracking-normal ${formData.alliance === "red" ? "bg-[#FBE9E9] text-[#C2272D]" : "bg-[#E8EFFE] text-[#2563EB]"}`}>
              {formData.alliance === "red" ? "Red" : "Blue"}{formData.alliancePosition ? ` ${formData.alliancePosition}` : ""}
            </span>
          </h1>
        </div>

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
            <div className="min-w-0">
              <p className="font-semibold">
                Match {lastSavedEntry.matchNumber} · Team {lastSavedEntry.teamNumber}{" "}
                {lastSavedEntry.queued ? "saved on this device" : "saved successfully"}
              </p>
              <p className="text-sm text-muted-foreground">
                {lastSavedEntry.queued
                  ? "It will sync automatically when a connection is available."
                  : `Match ${lastSavedEntry.nextMatchNumber} is ready below.`}
              </p>
            </div>
          </div>
        )}

        {session?.user && (
          <ScoutSelector
            selectedScoutId={selectedScoutId}
            onScoutChange={setSelectedScoutId}
            currentUserId={session.user.id || ""}
            currentUserRole={session.user.role || null}
          />
        )}

        <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
          <div className="sticky top-[3px] z-10 mb-5 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80">
            <TabsList className="grid h-auto w-full grid-cols-3 rounded-none bg-transparent p-0">
              {tabs.map((tab) => (
                <TabsTrigger
                  key={tab.id}
                  value={tab.id}
                  className="rounded-none border-0 py-3.5 text-[15px] text-muted-foreground shadow-none data-[state=active]:bg-transparent data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-[inset_0_-2px_0_var(--primary)]"
                >
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <div className="tab-content-wrapper">
            <div
              ref={contentRef}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              className="swipe-container relative touch-pan-y"
            >
              <TabsContent
                value="auto"
                className="space-y-6 mt-0 tab-slide-animation"
              >
                <MatchInfoSection
                  // Remount once the edited entry loads so its saved team is not replaced by schedule autofill.
                  key={editingEntryId ?? "new"}
                  formData={formData}
                  competitionType={competitionType}
                  eventTeamNumbers={eventTeamNumbers}
                  teamsLoading={teamsLoading}
                  onBasicInputChange={handleBasicInputChange}
                  onAllianceChange={handleAllianceChange}
                  scheduleLoading={scheduleLoading}
                  hasScheduleData={hasScheduleData}
                  getTeamForPosition={getTeamForPosition}
                  isMatchFromScoutingSchedule={isMatchFromScoutingSchedule}
                  isAllianceFromScoutingSchedule={
                    isAllianceFromScoutingSchedule
                  }
                  assignmentLoading={assignmentLoading}
                />

                {gameConfig?.scoring?.autonomous && (
                  <ScoringSection
                    title="Autonomous Period"
                    description="Performance during the autonomous period"
                    icon={<Zap className="h-5 w-5" />}
                    section="autonomous"
                    scoringConfig={gameConfig.scoring.autonomous}
                    formData={formData}
                    gameConfig={gameConfig}
                    showStartPosition={true}
                    onInputChange={handleInputChange}
                    onNumberChange={handleNumberChange}
                  />
                )}
              </TabsContent>

              <TabsContent
                value="teleop"
                className="space-y-6 mt-0 tab-slide-animation"
              >
                {gameConfig?.scoring?.teleop && (
                  <ScoringSection
                    title="Teleop Period"
                    description="Driver-controlled period performance"
                    icon={<Award className="h-5 w-5" />}
                    section="teleop"
                    scoringConfig={gameConfig.scoring.teleop}
                    formData={formData}
                    onInputChange={handleInputChange}
                    onNumberChange={handleNumberChange}
                  />
                )}
              </TabsContent>

              <TabsContent
                value="endgame"
                className="space-y-6 mt-0 tab-slide-animation"
              >
                {gameConfig?.scoring?.endgame && (
                  <ScoringSection
                    title="Endgame"
                    icon={<AlertTriangle className="h-5 w-5" />}
                    section="endgame"
                    scoringConfig={gameConfig.scoring.endgame}
                    formData={formData}
                    onInputChange={handleInputChange}
                    onNumberChange={handleNumberChange}
                  />
                )}

                {gameConfig?.scoring?.fouls && (
                  <ScoringSection
                    title="Fouls & Penalties"
                    description="Track penalties and fouls committed"
                    icon={<AlertTriangle className="h-5 w-5" />}
                    section="fouls"
                    scoringConfig={gameConfig.scoring.fouls}
                    formData={formData}
                    onInputChange={handleInputChange}
                    onNumberChange={handleNumberChange}
                  />
                )}

                <Card variant="panel">
                  <CardContent className="space-y-2">
                    <label htmlFor="match-notes" className="font-semibold">
                      Quick note
                    </label>
                    <Textarea
                      id="match-notes"
                      placeholder="Any additional observations about this match..."
                      value={formData.notes}
                      onChange={(e) =>
                        handleBasicInputChange("notes", e.target.value)
                      }
                      className="mt-2 min-h-[160px] rounded-xl bg-background"
                      required={true}
                    />
                  </CardContent>
                </Card>
              </TabsContent>
            </div>
          </div>

          {/* Navigation buttons */}
          <div className="flex justify-between items-center pt-4">
            <Button
              variant="outline"
              size="lg"
              onClick={goToPreviousTab}
              disabled={activeTab === tabs[0].id}
              className="h-12 rounded-full px-5"
            >
              ← {tabs[Math.max(0, tabs.findIndex((t) => t.id === activeTab) - 1)].label}
            </Button>

            <div className="flex gap-1">
              {tabs.map((tab) => (
                <div
                  key={tab.id}
                  className={`h-2 w-2 rounded-full transition-all ${
                    activeTab === tab.id
                      ? "bg-primary w-6"
                      : "bg-muted-foreground/30"
                  }`}
                />
              ))}
            </div>

            <Button
              size="lg"
              onClick={goToNextTab}
              disabled={activeTab === tabs[tabs.length - 1].id}
              className="h-12 rounded-full px-5"
            >
              {tabs[Math.min(tabs.length - 1, tabs.findIndex((t) => t.id === activeTab) + 1)].label} →
            </Button>
          </div>
        </Tabs>

        <FormSubmitButtons
          isEditMode={isEditMode}
          isSubmitting={isSubmitting}
          onCancel={() => router.push("/dashboard/matchscouting")}
          onClear={clearScoring}
          onSubmit={handleSubmit}
          submitText="Save Data"
          updateText="Update Entry"
        />
      </div>
    </>
  );
}
