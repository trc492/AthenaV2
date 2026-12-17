import { NextResponse } from "next/server";
import { PERMISSIONS } from "@/lib/auth/roles";
import { getDbService } from "@/lib/server/db-service";
import { scoutingRoute } from "@/lib/server/scouting-route";
import { parseScoutingBody, transferEntrySchema } from "@/lib/server/scouting-schema";
import { ScoutingService } from "@/lib/server/scouting-service";
import { scoutingEventResolver } from "@/lib/server/scouting-transfer";

export const POST = scoutingRoute(PERMISSIONS.TRANSFER_SCOUTING, "Failed to transfer entry", async (request, session) => {
  const parsed = await parseScoutingBody(request, transferEntrySchema);
  if (parsed.error) return parsed.error;
  const db = getDbService();
  await new ScoutingService(db, scoutingEventResolver(db)).transfer("match", parsed.data.id, parsed.data.destination, {
    userId: session.user.id, role: session.user.role,
  }, parsed.data.corrections);
  return NextResponse.json({ success: true });
});
