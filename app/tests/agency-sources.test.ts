import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { safeFetchText } from "../src/domain/connectors.js";
import { assessOpportunity } from "../src/domain/rules.js";
import { fetchAgencyOpenings } from "../src/server/agency-sources.js";
import { demoWorkspace } from "./fixtures.js";

vi.mock("../src/domain/connectors.js", async (original) => ({
  ...await original<typeof import("../src/domain/connectors.js")>(),
  safeFetchText: vi.fn(),
}));

const id = "11111111-2222-4333-8444-555555555555";
const pool = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const silverUrl = "https://jobs.ashbyhq.com/Silver/" + id;
const description = "Fully remote in Latin America. Required qualifications: Build software.";

function posting(board: string, title: string, key = id) {
  return {
    id: key, title, descriptionPlain: description,
    jobUrl: "https://jobs.ashbyhq.com/" + board + "/" + key,
    location: "Latin America", isRemote: true, isListed: true,
    publishedAt: "2026-11-20T12:00:00Z",
  };
}

function mockBoards(failSierra = false, sierraDescription = "Our clients are US-based.") {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input);
    const board = url.pathname.split("/").at(-1)!;
    if (board === "silver") return Response.json({ jobs: [
      posting("Silver", "Client Inc - Platform Engineer"),
      posting("Silver", "Fullstack Engineers who want to move to SF", "358d6295-e81b-4dea-9d4c-b695aabe1459"),
    ] });
    if (board === "sierra-studio") {
      if (failSierra) return new Response(null, { status: 503 });
      return Response.json({ jobs: [
        posting(board, "Future Opportunities", pool),
        { ...posting(board, "Engineer"), jobUrl: "https://jobs.ashbyhq.com/sierra-studio" },
        { ...posting(board, "Designer"), jobUrl: silverUrl },
        { ...posting(board, "Team Lead"), descriptionPlain: description + " " + sierraDescription },
      ] });
    }
    if (board === "bluecoding") return Response.json([{
      id, text: "Software Engineer", hostedUrl: "https://jobs.lever.co/bluecoding/" + id,
      descriptionPlain: description + " Join one of our US clients, a life insurance company.",
      categories: { location: "Remote Latam" }, workplaceType: "remote",
    }]);
    return Response.json(url.hostname === "api.lever.co" ? [] : { jobs: [] });
  }));
}

describe("agency opening sources", () => {
  beforeEach(() => {
    vi.mocked(safeFetchText).mockResolvedValue({
      url: "https://silver.dev/api/v1/jobs",
      text: JSON.stringify({ jobs: [{
        company: "Client Inc", role: "Platform Engineer", silverDev: false,
        applyUrl: silverUrl + "/application?utm_source=silver-api",
      }] }),
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it("imports role-specific vacancies, preserves real ATS keys, and keeps recruiter and client facts separate", async () => {
    mockBoards();
    const boards = await fetchAgencyOpenings(demoWorkspace().preferences);
    expect(boards.flatMap((board) => board.jobs)).toHaveLength(3);
    expect(boards.find((board) => board.agencyId === "silver-dev")?.jobs[0]).toMatchObject({
      source: "Silver.dev", sourceKey: "ashby:silver:" + id, sourceId: "",
      title: "Platform Engineer", company: "Client Inc", companyCountry: "Unknown",
      url: silverUrl, publishedAt: "2026-11-20T12:00:00.000Z",
      agency: { id: "silver-dev", name: "Silver.dev", clientName: "Client Inc", exclusive: true },
    });
    const sierra = boards.find((board) => board.agencyId === "sierra-studio")!.jobs[0];
    expect(sierra.agency?.clientCountry).toBeUndefined();
    expect(sierra.companyCountry).toBe("Unknown");
    const blue = boards.find((board) => board.agencyId === "blue-coding")!.jobs[0];
    expect(blue.agency?.clientCountry).toBe("United States");
    expect(blue.companyCountrySource).toBe(blue.url);
    expect(blue.agency?.clientName).toBeUndefined();
  });

  it("uses expressly stated client headquarters for country preferences independently of hiring eligibility", async () => {
    mockBoards(false, "Our client is headquartered in Canada. They hire remotely in Latin America.");
    const workspace = demoWorkspace();
    const boards = await fetchAgencyOpenings(workspace.preferences);
    const job = boards.find((board) => board.agencyId === "sierra-studio")!.jobs[0];
    expect(job.agency?.clientCountry).toBe("Canada");
    expect(job.companyCountrySource).toBe(job.url);
    const us = assessOpportunity(job, workspace.profile, workspace.preferences);
    expect(us.blockers).toContain("Company country (Canada) does not match United States.");
    const canada = assessOpportunity(job, workspace.profile, { ...workspace.preferences, companyCountry: "Canada" });
    expect(canada.blockers).toEqual([]);
    expect(canada.geography?.status).toBe("eligible");
  });

  it.each([
    ["Our client is a Netherlands-based company.", "Netherlands"],
    ["Our client is based in the U.K.", "United Kingdom"],
    ["Our client is based in the U.S. They hire engineering teams in Ecuador.", "United States"],
    ["Our client is an American company.", undefined],
    ["Our agency is headquartered in Canada. Our client hires in Germany.", undefined],
    ["Our client is headquartered in CA.", undefined],
    ["Our client is based in Canada. The client is headquartered in Germany.", undefined],
  ])("attributes a single explicit country to the role's client: %s", async (prose, expected) => {
    mockBoards(false, prose);
    const boards = await fetchAgencyOpenings(demoWorkspace().preferences);
    const job = boards.find((board) => board.agencyId === "sierra-studio")!.jobs[0];
    expect(job.agency?.clientCountry).toBe(expected);
    expect(job.companyCountry).toBe(expected ?? "Unknown");
  });

  it("preserves real openings when optional client enrichment fails and distinguishes board failure from zero openings", async () => {
    mockBoards(true);
    vi.mocked(safeFetchText).mockRejectedValue(new Error("Role publisher unavailable"));
    const boards = await fetchAgencyOpenings(demoWorkspace().preferences);
    expect(boards.find((board) => board.agencyId === "sierra-studio")).toMatchObject({
      jobs: [], error: expect.stringContaining("503"),
    });
    expect(boards.find((board) => board.agencyId === "silver-dev")).toMatchObject({
      jobs: [expect.objectContaining({ url: silverUrl, companyCountry: "Unknown" })],
      warning: expect.stringContaining("client details"),
    });
    const silver = boards.find((board) => board.agencyId === "silver-dev")!;
    expect(silver.error).toBeUndefined();
    expect(silver.jobs[0].agency?.clientName).toBeUndefined();
    expect(boards.find((board) => board.agencyId === "devsavant")).toEqual({
      agencyId: "devsavant", label: "DevSavant", jobs: [],
    });
    expect(boards.find((board) => board.agencyId === "blue-coding")!.jobs).toHaveLength(1);
  });
});
