// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ScoutingTable } from "@/components/tables/scouting-table";

const session = vi.hoisted(() => ({ user: { id: "owner", role: "scout" } }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: session }) }));

const entries = ["owner", "other"].map((userId, index) => ({
  id: index + 1, userId, teamNumber: 492 + index, year: 2026, competitionType: "FRC" as const,
}));
beforeEach(() => { session.user = { id: "owner", role: "scout" }; });
afterEach(cleanup);

for (const kind of ["match", "pit"] as const) describe(`${kind} table permissions`, () => {
  function show() {
    return render(createElement(ScoutingTable<(typeof entries)[number]>, {
      kind, data: entries, columns: [{ accessorKey: "teamNumber", header: "Team" }],
      emptyMessage: "No entries", onEdit: vi.fn(), onDelete: vi.fn(), onDeleteSelected: vi.fn(),
    }));
  }

  it("shows scouts only their own edit action, without selection or delete controls", async () => {
    show();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Open menu" })).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("button", { name: "Open menu" }), { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Transfer" })).toBeNull();
  });

  it.each(["viewer", "guest"])("shows no mutation controls for %s", (role) => {
    session.user.role = role;
    show();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Open menu" })).toBeNull();
  });

  it.each(["lead_scout", "admin"])("retains edit, transfer and delete for %s", async (role) => {
    session.user.role = role;
    show();
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    fireEvent.click(screen.getAllByRole("checkbox", { name: "Select row" })[0]);
    expect(screen.getByRole("button", { name: "Delete 1 selected" })).toBeTruthy();
    fireEvent.keyDown(screen.getAllByRole("button", { name: "Open menu" })[1], { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Transfer" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeTruthy();
  });
});
