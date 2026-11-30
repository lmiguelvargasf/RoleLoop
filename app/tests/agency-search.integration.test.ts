import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assessOpportunity } from "../src/domain/rules.js";
import type { Opportunity, Run } from "../src/shared/types.js";
import { applicationProgressFor } from "../src/shared/application-board.js";
import { demoOpportunities, demoWorkspace } from "./fixtures.js";

const integration =
  process.env.ROLELOOP_INTEGRATION === "1" ? describe : describe.skip;
afterEach(() => vi.restoreAllMocks());

integration("private agency search", () => {
  async function setup() {
    const { db, createWorkspaceStore } = await import("../src/server/store.js");
    const { processRun, bootstrap } = await import("../src/server/service.js");
    const sources = await import("../src/server/agency-sources.js");
    const fit = await import("../src/server/fit.js");
    const workspaceId = `agency-search-${randomUUID()}`;
    const workspace = demoWorkspace();
    const { error } = await db
      .from("workspace")
      .insert({ id: workspaceId, payload: workspace });
    if (error) throw error;
    const store = createWorkspaceStore({ workspaceId, client: db });
    const openings = vi.spyOn(sources, "fetchAgencyOpenings");
    const evaluate = vi
      .spyOn(fit, "assessWithAI")
      .mockImplementation(async (job, ws) => {
        const { matches } = assessOpportunity(job, ws.profile, ws.preferences);
        return assessOpportunity(
          job,
          ws.profile,
          ws.preferences,
          new Date(),
          matches,
        );
      });
    const role = (key: string): Opportunity => ({
      ...demoOpportunities()[0],
      id: randomUUID(),
      company: `Client ${key}`,
      url: `https://jobs.ashbyhq.com/example/${key}`,
      source: "Example Recruiting",
      sourceId: "",
      sourceKey: `ashby:example:${key}`,
      agency: {
        id: "example",
        name: "Example Recruiting",
        exclusive: true,
        clientName: `Client ${key}`,
        clientCountry: "United States",
      },
    });
    const run = (): Run => {
      const now = new Date().toISOString();
      return {
        id: randomUUID(),
        workspaceId,
        action: "discover",
        discoveryScope: "agencies",
        status: "running",
        progress: 0,
        message: "",
        createdAt: now,
        updatedAt: now,
      };
    };
    const board = (jobs: Opportunity[]) => [
      { agencyId: "example", label: "Example Recruiting", jobs },
    ];
    const search = (
      progress = async (_amount: number, _message: string) => {},
    ) => processRun(store, run(), progress);
    const cleanup = async () => {
      const { error } = await db
        .from("workspace")
        .delete()
        .eq("id", workspaceId);
      if (error) throw error;
    };
    return {
      store,
      openings,
      evaluate,
      role,
      search,
      board,
      bootstrap,
      cleanup,
    };
  }

  it("publishes five distinct eligible roles, preserves normal-source identity and suppresses tracked history on refresh", async () => {
    const t = await setup();
    try {
      const all = Array.from({ length: 8 }, (_, index) =>
        t.role(String(index)),
      );
      const normal = {
        ...all[0],
        agency: undefined,
        source: "ashby",
        sourceKey: "manual:normal",
      };
      await t.store.save("opportunities", normal);
      const tracked = {
        ...all[1],
        application: applicationProgressFor(all[1], "applied"),
      };
      await t.store.save("opportunities", tracked);
      const wrongCountry = {
        ...t.role("wrong-country"),
        location: "Remote · United States only",
        remoteScope: "us" as const,
        salaryMin: 30000,
        salaryMax: 40000,
      };
      const expired = {
        ...t.role("expired"),
        sourceExpiresAt: "2001-01-01T00:00:00Z",
      };
      t.openings.mockResolvedValue(
        t.board([wrongCountry, expired, all[0], ...all]),
      );
      await expect(t.search()).resolves.toContain("5 agency roles");
      const snapshot = await t.bootstrap(t.store);
      expect(snapshot.runs[0].summary?.agencyScan).toEqual({
        boards: [{ id: "example", name: "Example Recruiting", openings: 11 }],
        titleMatches: 11,
        eligible: 7,
        conflicts: { hiringLocation: 1, salary: 1 },
        shortlisted: 5,
      });
      expect(snapshot.agencyShortlist).toHaveLength(5);
      expect(new Set(snapshot.agencyShortlist).size).toBe(5);
      expect(snapshot.agencyShortlist).not.toContain(tracked.id);
      expect(await t.store.runtime("agency-shortlist")).toEqual({
        ids: snapshot.agencyShortlist,
      });
      expect(
        snapshot.opportunities.filter(
          (job) => job.id !== normal.id && job.id !== tracked.id,
        ),
      ).toHaveLength(snapshot.agencyShortlist!.includes(normal.id) ? 4 : 5);
      t.openings.mockResolvedValue(
        t.board(all.map((job) => ({ ...job, id: randomUUID() }))),
      );
      t.evaluate.mockClear();
      await t.search();
      expect(t.evaluate).not.toHaveBeenCalled();
      expect((await t.bootstrap(t.store)).agencyShortlist).toEqual(
        snapshot.agencyShortlist,
      );

      t.openings.mockResolvedValue(t.board([all[0]]));
      await expect(t.search()).resolves.toContain("1 agency role");
      const narrowed = await t.bootstrap(t.store);
      expect(narrowed.agencyShortlist).toEqual([normal.id]);
      const shared = narrowed.opportunities.find(
        (item) => item.id === normal.id,
      );
      expect(shared).toMatchObject({
        sourceKey: normal.sourceKey,
        source: "ashby",
        agency: { exclusive: false, id: "example" },
      });
      expect(
        narrowed.opportunities.find((item) => item.id === tracked.id)
          ?.application,
      ).toEqual(tracked.application);

      t.openings.mockResolvedValue(t.board([]));
      await expect(t.search()).resolves.toContain("No open agency roles");
      expect((await t.bootstrap(t.store)).agencyShortlist).toEqual([]);
    } finally {
      await t.cleanup();
    }
  });

  it("keeps the last usable results through source and evaluation outages and reuses stable records", async () => {
    const t = await setup();
    try {
      const initial = t.role("retained");
      t.openings.mockResolvedValue(t.board([initial]));
      await t.search();
      const first = (await t.bootstrap(t.store)).agencyShortlist;
      expect(first).toEqual([initial.id]);

      t.openings.mockResolvedValue([
        { ...t.board([])[0], error: "Unavailable" },
      ]);
      await expect(t.search()).rejects.toThrow("previous shortlist was kept");
      const outage = await t.bootstrap(t.store);
      expect(outage.agencyShortlist).toEqual(first);
      expect(outage.runs[0].summary?.agencyScan?.boards).toEqual([
        { id: "example", name: "Example Recruiting" },
      ]);

      const changed = {
        ...initial,
        id: randomUUID(),
        description: initial.description + " A new responsibility.",
      };
      t.openings.mockResolvedValue(
        t.board([changed, t.role("new-local-match")]),
      );
      t.evaluate.mockImplementation(async (job, ws) => {
        const fallback = assessOpportunity(job, ws.profile, ws.preferences);
        return {
          ...fallback,
          fitEvaluation: {
            ...fallback.fitEvaluation!,
            failureReason: "Evaluation timed out",
          },
        };
      });
      await expect(t.search()).resolves.toContain(
        "1 from the previous shortlist",
      );
      expect((await t.bootstrap(t.store)).agencyShortlist).toEqual(first);

      // Normal discovery adopts the same ATS posting without losing its private
      // record or confusing the agency office with the client headquarters.
      const normal = {
        ...initial,
        id: randomUUID(),
        agency: undefined,
        source: "ashby",
        companyCountry: "Brazil",
      };
      const adopted = await t.store.importOpportunityWithStatus(normal);
      expect(adopted).toMatchObject({
        created: false,
        opportunity: {
          id: initial.id,
          companyCountry: "United States",
          agency: { exclusive: false },
        },
      });
    } finally {
      await t.cleanup();
    }
  });

  it("retains a previous role when only its detail page is unreadable", async () => {
    const t = await setup();
    try {
      const first = t.role("unread"), closed = t.role("closed"), next = t.role("new");
      const noRequirements = { ...t.role("no-requirements"), requirements: [] };
      t.openings.mockResolvedValue(t.board([first, closed]));
      await t.search();
      t.openings.mockResolvedValue([{
        ...t.board([next, noRequirements])[0],
        warning: "One detail page could not be read.",
        unreadUrls: [first.url],
      }]);
      await t.search();
      const { runs, agencyShortlist } = await t.bootstrap(t.store);
      expect(agencyShortlist).toEqual([next.id, first.id]);
      expect(runs[0]).toMatchObject({
        outcome: "partial",
        summary: { sourcesFailed: 0, agencyScan: {
          boards: [{ id: "example", openings: 2, unread: 1 }], shortlisted: 2, withoutRequirements: 1,
        } },
      });
    } finally {
      await t.cleanup();
    }
  });

  it("retains a Silver client's name during a client lookup outage and accepts the next healthy refresh", async () => {
    const t = await setup();
    try {
      const job = t.role("silver-client");
      const silver = { id: "silver-dev", name: "Silver", exclusive: true };
      const board = { agencyId: silver.id, label: silver.name };
      const named = {
        ...job,
        source: silver.name,
        agency: { ...silver, clientName: job.company },
      };
      t.openings.mockResolvedValue([{ ...board, jobs: [named] }]);
      await t.search();

      const fallback = {
        ...named,
        agency: silver,
        company: silver.name,
        description: named.description + " Updated posting.",
      };
      t.openings.mockResolvedValue([
        { ...board, jobs: [fallback], warning: "Client metadata unavailable" },
      ]);
      t.evaluate.mockClear();
      await t.search();
      expect(t.evaluate.mock.calls[0][0]).toMatchObject({
        company: job.company,
        agency: { clientName: job.company },
      });
      expect(await t.store.get("opportunities", job.id)).toMatchObject({
        company: job.company,
        agency: { clientName: job.company },
      });

      t.openings.mockResolvedValue([{ ...board, jobs: [fallback] }]);
      await t.search();
      const refreshed = await t.store.get("opportunities", job.id);
      expect(refreshed.company).toBe(silver.name);
      expect(refreshed.agency?.clientName).toBeUndefined();
    } finally {
      await t.cleanup();
    }
  });

  it("preserves the published shortlist when preferences change mid-search and reports missing inputs before fetching", async () => {
    const t = await setup();
    try {
      const job = t.role("first");
      t.openings.mockResolvedValue(t.board([job]));
      await t.search();
      const { profile, preferences } = await t.store.getWorkspace();
      t.openings.mockResolvedValue(t.board([t.role("second")]));
      await expect(
        t.search(async (progress) => {
          if (progress === 30)
            await t.store.updateWorkspace({
              preferences: { ...preferences, roles: [] },
            });
        }),
      ).rejects.toThrow("preferences changed");
      expect(await t.store.runtime("agency-shortlist")).toEqual({
        ids: [job.id],
      });
      t.openings.mockClear();
      await expect(t.search()).rejects.toThrow(
        "target roles and working country",
      );
      await t.store.updateWorkspace({
        preferences,
        profile: { ...profile, cache: null },
      });
      await expect(t.search()).rejects.toThrow("Upload your CV");
      expect(t.openings).not.toHaveBeenCalled();
    } finally {
      await t.cleanup();
    }
  });
});
