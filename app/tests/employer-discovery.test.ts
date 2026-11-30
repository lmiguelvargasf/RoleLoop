import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  discoverEmployerBoards,
  employerBoardFromUrl,
} from "../src/domain/employer-discovery.js";
import { safeFetchText } from "../src/domain/connectors.js";
import { assessOpportunity } from "../src/domain/rules.js";
import { demoWorkspace } from "./fixtures.js";

const { publishedBoards } = vi.hoisted(() => ({
  publishedBoards: [] as Array<
    (typeof import("../src/domain/employer-board-leads.js").employerBoardLeads)[number]
  >,
}));
vi.mock("../src/domain/employer-board-leads.js", () => ({
  employerBoardLeads: publishedBoards,
}));

vi.mock("../src/domain/connectors.js", async (original) => ({
  ...(await original<typeof import("../src/domain/connectors.js")>()),
  safeFetchText: vi.fn(),
}));

function memoryCache() {
  const values = new Map<string, unknown>();
  return {
    values,
    async get<T>(key: string): Promise<T | null> {
      return (structuredClone(values.get(key)) ?? null) as T | null;
    },
    async set(key: string, value: unknown) {
      values.set(key, structuredClone(value));
    },
  };
}
const workspace = () => {
  const state = demoWorkspace();
  state.preferences.roles = ["Software Engineer"];
  return state;
};
const directoryJob = (slug = "acme") => ({
  companyName: slug === "acme" ? "Acme" : slug,
  companySlug: slug,
  title: "Software Engineer",
  expiryDate: Math.floor(Date.now() / 1000) + 86400,
  description: "Directory description must never become a saved job.",
  applicationLink: `https://himalayas.app/companies/${slug}/jobs/engineer?utm_source=api`,
});
const posting = (patch: Record<string, unknown> = {}) => ({
  id: "role-1",
  title: "Software Engineer",
  location: "Remote worldwide",
  workplaceType: "Remote",
  descriptionPlain: "Direct employer description. Work remotely worldwide.",
  jobUrl: "https://jobs.ashbyhq.com/acme/role-1",
  publishedAt: new Date().toISOString(),
  compensation: {
    summaryComponents: [
      {
        compensationType: "Salary",
        interval: "1 YEAR",
        currencyCode: "USD",
        minValue: 100000,
        maxValue: 140000,
      },
    ],
  },
  ...patch,
});
const companyResponse = (
  website = "https://acme.example/?utm_source=himalayas.app",
) =>
  new Response(
    `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: `# Acme\n\n## Links\n🌐 **Website:** ${website}\n`,
          },
        ],
      },
    })}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );

function setup(
  options: {
    jobs?: (page: string | null) => Record<string, unknown>[];
    company?: () => Response;
    listings?: () => Record<string, unknown>[];
    html?: string;
  } = {},
) {
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "himalayas.app") {
      const page = url.searchParams.get("page");
      return new Response(
        JSON.stringify({ jobs: options.jobs?.(page) ?? (page === "1" ? [directoryJob()] : []) }),
      );
    }
    if (url.hostname === "mcp.himalayas.app") {
      const body = JSON.parse(String(init?.body));
      expect(body.params.name).toBe("get_company_details");
      return options.company?.() ?? companyResponse();
    }
    if (url.hostname === "api.ashbyhq.com")
      return new Response(
        JSON.stringify({ jobs: options.listings?.() ?? [posting()] }),
      );
    throw new Error(`Unexpected network call: ${input}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(safeFetchText).mockImplementation(async (url) => ({
    url,
    text:
      options.html ??
      (new URL(url).pathname === "/"
        ? '<a href="/careers">Careers</a>'
        : '<a href="https://jobs.ashbyhq.com/acme">Open roles</a>'),
  }));
  return fetchMock;
}

beforeEach(() => {
  publishedBoards.length = 0;
  vi.mocked(safeFetchText).mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("employer discovery", () => {
  it("checks published Lever and Ashby boards even when the directory fails", async () => {
    publishedBoards.push(
      { name: "Acme", boardUrl: "https://jobs.ashbyhq.com/acme" },
      {
        name: "Direct employer",
        boardUrl: "https://jobs.lever.co/direct-employer",
        headquarters: { country: "United States", source: "https://direct.example/about" },
      },
    );
    const fetchMock = setup();
    const defaultFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "himalayas.app") return new Response(null, { status: 429 });
      if (url.hostname === "api.lever.co") {
        expect(url.pathname).toBe("/v0/postings/direct-employer");
        return Response.json([
          {
            id: "lever-one",
            text: "Software Engineer",
            workplaceType: "remote",
            categories: { location: "Remote worldwide" },
            hostedUrl: "https://jobs.lever.co/direct-employer/lever-one",
            createdAt: Date.now(),
          },
        ]);
      }
      return defaultFetch(input, init);
    });
    const state = workspace();
    state.preferences.minimumSalary = 0;
    const result = await discoverEmployerBoards(state, { cache: memoryCache() });
    expect(result).toMatchObject({
      companiesFound: 2,
      boardsChecked: 2,
      errors: ["Employer directory returned HTTP 429."],
    });
    expect(result.boards).toHaveLength(2);
    expect(result.boards).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: expect.objectContaining({
          provider: "ashby",
          discoveredFrom: "https://jobs.ashbyhq.com/acme",
        }),
      }),
      expect.objectContaining({
        source: expect.objectContaining({
          provider: "lever",
          companyCountry: "United States",
          countrySource: "https://direct.example/about",
        }),
        opportunities: [expect.objectContaining({ source: "lever" })],
      }),
    ]));
    expect(safeFetchText).not.toHaveBeenCalled();
  });

  it("rotates published boards and respects paused and removed sources", async () => {
    publishedBoards.push(...Array.from({ length: 9 }, (_, index) => ({
      name: `Employer ${index}`,
      boardUrl: `https://jobs.ashbyhq.com/employer-${index}`,
    })));
    const fetchMock = setup({ jobs: () => [], listings: () => [] });
    const state = workspace();
    state.sources.push({
      id: "paused-employer",
      label: "Custom label",
      provider: "ashby",
      board: "employer-3",
      enabled: false,
    });
    const result = await discoverEmployerBoards(state, {
      cache: memoryCache(),
      excludeIdentities: ["ashby:employer-4"],
      roleOffset: 3,
    });
    expect(result.boardsChecked).toBe(6);
    expect(fetchMock.mock.calls.flatMap(([input]) => {
      const url = new URL(input);
      return url.hostname === "api.ashbyhq.com" ? [url.pathname.split("/").at(-1)] : [];
    })).toEqual(["employer-5", "employer-6", "employer-7", "employer-8", "employer-0", "employer-1"]);
  });

  it("checks Wagmo and fal for Ecuador before the bounded rotating boards", async () => {
    const catalog = await vi.importActual<
      typeof import("../src/domain/employer-board-leads.js")
    >("../src/domain/employer-board-leads.js");
    publishedBoards.push(...catalog.employerBoardLeads);
    const fetchMock = setup({ jobs: () => [] });
    const checkedBoards: string[] = [];
    const defaultFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "himalayas.app") return defaultFetch(input, init);
      const board = url.pathname.split("/").at(-1)!;
      checkedBoards.push(board);
      if (board !== "wagmo" && board !== "fal-ai")
        return Response.json(url.hostname === "api.lever.co" ? [] : { jobs: [] });
      const wagmo = board === "wagmo";
      return Response.json({
        jobs: [posting({
          title: wagmo
            ? "Senior Software Engineer - LATAM"
            : "Software Engineer, Distributed Systems",
          location: wagmo ? "Remote - Latin America" : "Remote - Global",
          workplaceType: wagmo ? "Remote" : undefined,
          descriptionPlain: "Build production software.",
          jobUrl: `https://jobs.ashbyhq.com/${board}/role-1`,
          publishedAt: new Date(
            Date.now() - (wagmo ? 47 : 261) * 86400000,
          ).toISOString(),
        })],
      });
    });

    const state = workspace();
    state.preferences = {
      ...state.preferences,
      roles: ["Senior Software Engineer"],
      minimumSalary: 108000,
      lookback: 7,
      dateMode: "strict",
    };
    const options = { cache: memoryCache(), roleOffset: 9 };
    const strict = await discoverEmployerBoards(state, options);
    expect(strict.boards).toEqual([]);
    checkedBoards.length = 0;
    state.preferences.dateMode = "emphasize";
    const result = await discoverEmployerBoards(state, options);

    expect(checkedBoards.slice(0, 2)).toEqual(["wagmo", "fal-ai"]);
    expect(result.boardsChecked).toBe(6);
    expect(result.boards.map(({ source }) => source.board).sort()).toEqual([
      "fal-ai",
      "wagmo",
    ]);
    for (const { opportunities } of result.boards) {
      expect(assessOpportunity(opportunities[0], state.profile, state.preferences))
        .toMatchObject({ blockers: [], geography: { status: "eligible" } });
    }
  });

  it("rotates a bounded role window and interleaves employer research", async () => {
    const state = workspace();
    state.preferences.roles = ["Software Engineer", "Backend Engineer", "Frontend Engineer", "Mobile Engineer"];
    const requestedRoles: string[] = [];
    const inspected: string[] = [];
    setup();
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === "himalayas.app") {
        const role = url.searchParams.get("q")!;
        if (url.searchParams.get("page") === "2") return Response.json({ jobs: [] });
        requestedRoles.push(role);
        return new Response(JSON.stringify({ jobs: Array.from({ length: 8 }, (_, i) => ({
          ...directoryJob(`${role.toLowerCase().replaceAll(" ", "-")}-${i}`), title: role,
        })) }));
      }
      const slug = JSON.parse(String(init?.body)).params.arguments.company_slug;
      inspected.push(slug);
      return companyResponse(`https://${slug}.example/`);
    }));
    vi.mocked(safeFetchText).mockImplementation(async url => ({ url, text: "No public careers link." }));
    await discoverEmployerBoards(state, { cache: memoryCache(), roleOffset: 3 });
    expect(requestedRoles).toEqual(["Mobile Engineer", "Software Engineer", "Backend Engineer"]);
    expect(inspected).toHaveLength(12);
    expect(inspected.slice(0, 3)).toEqual(["mobile-engineer-0", "software-engineer-0", "backend-engineer-0"]);
    expect(inspected.filter(value => value.startsWith("mobile"))).toHaveLength(4);
  });

  it("checks the next directory page after a short page", async () => {
    setup({ jobs: (page) => page === "1"
      ? [{ ...directoryJob("unrelated"), title: "Accountant" }]
      : [directoryJob()] });
    const result = await discoverEmployerBoards(workspace(), { cache: memoryCache() });
    expect(result.companiesFound).toBe(1);
    expect(result.boards.map(({ source }) => source.board)).toEqual(["acme"]);
  });

  it("retains first-page employer leads when the second page is rate limited", async () => {
    const fetchMock = setup();
    const defaultFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "himalayas.app" && url.searchParams.get("page") === "2")
        return new Response(null, { status: 429 });
      return defaultFetch(input, init);
    });
    const result = await discoverEmployerBoards(workspace(), { cache: memoryCache() });
    expect(result.errors).toEqual(["Employer directory returned HTTP 429."]);
    expect(result.boards.map(({ source }) => source.board)).toEqual(["acme"]);
  });

  it("sends the optional key only to the Himalayas REST API", async () => {
    const fetchMock = setup();
    const cache = memoryCache();
    const apiKey = "test_himalayas_secret";
    const onProgress = vi.fn(async () => {});
    const result = await discoverEmployerBoards(workspace(), {
      cache,
      himalayasApiKey: apiKey,
      onProgress,
    });
    expect(result.errors).toEqual([]);
    expect(result.boards).toHaveLength(1);
    expect(fetchMock.mock.calls).toHaveLength(4);
    for (const [input, init] of fetchMock.mock.calls) {
      const url = new URL(input);
      const authorization = new Headers(init?.headers).get("Authorization");
      if (url.origin === "https://himalayas.app") {
        expect(url.pathname).toBe("/jobs/api/search");
        expect(authorization).toBe(`Bearer ${apiKey}`);
        expect(init?.redirect).toBe("error");
      } else {
        expect(authorization).toBeNull();
      }
      expect(url.href).not.toContain(apiKey);
    }
    expect(safeFetchText).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(safeFetchText).mock.calls)).not.toContain(
      apiKey,
    );
    expect(JSON.stringify([...cache.values])).not.toContain(apiKey);
    expect(JSON.stringify(result)).not.toContain(apiKey);
    expect(JSON.stringify(onProgress.mock.calls)).not.toContain(apiKey);
  });

  it.each([undefined, ""])(
    "keeps public discovery working without a key (%s)",
    async (apiKey) => {
      const fetchMock = setup();
      const result = await discoverEmployerBoards(workspace(), {
        cache: memoryCache(),
        himalayasApiKey: apiKey,
      });
      expect(result.errors).toEqual([]);
      expect(result.boards).toHaveLength(1);
      for (const [, init] of fetchMock.mock.calls)
        expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    },
  );

  it.each([
    { apiKey: undefined, status: 429 },
    { apiKey: "revoked_test_key", status: 401 },
  ])(
    "retries a cached HTTP $status after adding or replacing the key",
    async ({ apiKey, status }) => {
      const fetchMock = setup();
      const cache = memoryCache();
      fetchMock.mockResolvedValueOnce(new Response(null, { status }));
      const first = await discoverEmployerBoards(workspace(), {
        cache,
        himalayasApiKey: apiKey,
      });
      expect(first.errors).toEqual([
        `Employer directory returned HTTP ${status}.`,
      ]);
      expect(
        (
          await discoverEmployerBoards(workspace(), {
            cache,
            himalayasApiKey: apiKey,
          })
        ).errors,
      ).toEqual(first.errors);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const retried = await discoverEmployerBoards(workspace(), {
        cache,
        himalayasApiKey: "new_test_key",
      });
      expect(retried.errors).toEqual([]);
      expect(retried.boards).toHaveLength(1);
      expect(
        new Headers(fetchMock.mock.calls[1][1]?.headers).get("Authorization"),
      ).toBe("Bearer new_test_key");
    },
  );

  it("reuses successful public directory data after configuring a key", async () => {
    const fetchMock = setup();
    const cache = memoryCache();
    await discoverEmployerBoards(workspace(), { cache });
    fetchMock.mockClear();
    const result = await discoverEmployerBoards(workspace(), {
      cache,
      himalayasApiKey: "new_test_key",
    });
    expect(result.boards).toHaveLength(1);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([
      "api.ashbyhq.com",
    ]);
  });

  it("reports malformed keys without exposing their value", async () => {
    const fetchMock = setup();
    const cache = memoryCache();
    const apiKey = "private\nmalformed_key";
    const result = await discoverEmployerBoards(workspace(), {
      cache,
      himalayasApiKey: apiKey,
    });
    expect(result.errors).toEqual([
      "Himalayas API key has an invalid format. Update the server configuration.",
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.stringify([...cache.values])).not.toContain("malformed_key");
  });

  it("finds employers broadly but imports only independently fetched company jobs", async () => {
    const fetchMock = setup();
    const cache = memoryCache();
    const state = workspace();
    state.profile = { email: "private@example.com", source: null, cache: null };
    const result = await discoverEmployerBoards(state, { cache });
    expect(
      new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("sort"),
    ).toBe("salaryDesc");
    expect(result.errors).toEqual([]);
    expect(result.companiesFound).toBe(1);
    expect(result.boardsChecked).toBe(1);
    expect(result.boards).toHaveLength(1);
    expect(result.boards[0].source).toMatchObject({
      label: "Acme",
      provider: "ashby",
      board: "acme",
      companyCountry: "Unknown",
      discoveredFrom: "https://himalayas.app/companies/acme",
    });
    expect(result.boards[0].opportunities[0]).toMatchObject({
      source: "ashby",
      url: "https://jobs.ashbyhq.com/acme/role-1",
      companyCountry: "Unknown",
      companyUrl: "https://acme.example/",
      description: "Direct employer description. Work remotely worldwide.",
    });
    const calls = JSON.stringify(fetchMock.mock.calls);
    expect(calls).not.toContain("private@example.com");
    expect(calls).not.toContain("sample.pdf");
    expect(calls).not.toContain("minimumSalary");
    expect(
      new URL(fetchMock.mock.calls[0][0]).searchParams.get("country"),
    ).toBe("Ecuador");
    expect(
      fetchMock.mock.calls.every(([, init]) => init?.redirect === "error"),
    ).toBe(true);
    const retained = JSON.stringify([...cache.values]);
    expect(retained).not.toContain("Directory description");
    expect(retained).not.toContain("applicationLink");
    expect(retained).not.toContain("role-1");
    expect(retained).not.toContain("auto-");
  });

  it.each([
    {
      name: "Bangalore-only role",
      patch: {
        location: "Bangalore",
        descriptionPlain:
          "Fully remote role. Candidates must be based in India.",
      },
    },
    {
      name: "US-only role",
      patch: {
        location: "Remote United States only",
        descriptionPlain: "US-only remote role.",
      },
    },
    {
      name: "Brazil-only role advertised as LATAM",
      patch: {
        location: "Remote LATAM",
        descriptionPlain: "Remote Latin America. This role is Brazil-only.",
      },
    },
    {
      name: "US-only role advertised as worldwide",
      patch: {
        location: "Remote worldwide",
        descriptionPlain: "Remote worldwide. This role is US-only.",
      },
    },
    { name: "onsite role", patch: { workplaceType: "OnSite" } },
    {
      name: "below salary floor",
      patch: {
        compensation: {
          summaryComponents: [
            {
              compensationType: "Salary",
              interval: "1 YEAR",
              currencyCode: "USD",
              minValue: 20000,
              maxValue: 30000,
            },
          ],
        },
      },
    },
    { name: "unrelated title", patch: { title: "Accountant" } },
  ])("does not follow a company with only a $name", async ({ patch }) => {
    setup({ listings: () => [posting(patch)] });
    const result = await discoverEmployerBoards(workspace(), {
      cache: memoryCache(),
    });
    expect(result.boardsChecked).toBe(1);
    expect(result.boards).toEqual([]);
  });

  it("accepts a matching remote posting with an unresolved hiring country for review", async () => {
    setup({ listings: () => [posting({
      location: "Remote",
      descriptionPlain: "Build software for our global customers.",
    })] });
    const state = workspace();
    const result = await discoverEmployerBoards(state, { cache: memoryCache() });
    expect(result.boards).toHaveLength(1);
    const [job] = result.boards[0].opportunities;
    expect(assessOpportunity(job, state.profile, state.preferences)).toMatchObject({
      blockers: [],
      geography: { status: "review" },
    });
  });

  it("applies current strict date and missing-pay preferences before following", async () => {
    const fetchMock = setup({
      listings: () => [
        posting({ publishedAt: "2020-01-01T00:00:00Z", compensation: {} }),
      ],
    });
    const state = workspace();
    state.preferences.dateMode = "strict";
    state.preferences.missingSalary = "exclude";
    expect(
      (await discoverEmployerBoards(state, { cache: memoryCache() })).boards,
    ).toEqual([]);
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get("sort")).toBe("recent");
  });

  it("reuses metadata but checks live openings and changed preferences on every run", async () => {
    const fetchMock = setup();
    const cache = memoryCache();
    const state = workspace();
    const first = await discoverEmployerBoards(state, { cache });
    const second = await discoverEmployerBoards(state, { cache });
    expect(first.boards[0].source.id).toBe(second.boards[0].source.id);
    expect(first.boards[0].opportunities[0].id).not.toBe(
      second.boards[0].opportunities[0].id,
    );
    state.preferences.minimumSalary = 160000;
    expect((await discoverEmployerBoards(state, { cache })).boards).toEqual([]);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://himalayas.app/"),
      ),
    ).toHaveLength(2);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://mcp.himalayas.app/"),
      ),
    ).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://api.ashbyhq.com/"),
      ),
    ).toHaveLength(3);
    expect(safeFetchText).toHaveBeenCalledTimes(2);
  });

  it("clears board failures with a non-null expired runtime payload", async () => {
    setup();
    const memory = memoryCache();
    const cache = {
      get: memory.get,
      async set(key: string, value: unknown) {
        if (value === null)
          throw new Error("runtime.payload violates not-null constraint");
        await memory.set(key, value);
      },
    };
    const first = await discoverEmployerBoards(workspace(), { cache });
    expect(first.errors).toEqual([]);
    expect(first.boards).toHaveLength(1);
    const failureEntry = [...memory.values].find(([key]) =>
      key.startsWith("employers:board-error:"),
    );
    expect(failureEntry?.[1]).toEqual({ at: 0, error: "" });
    const repeated = await discoverEmployerBoards(workspace(), { cache });
    expect(repeated.errors).toEqual([]);
    expect(repeated.boards).toHaveLength(1);
    expect(repeated.boardsChecked).toBe(1);
  });

  it("keeps paused boards and explicitly excluded identities excluded", async () => {
    const fetchMock = setup();
    const state = workspace();
    state.sources.push({
      id: "paused",
      label: "Custom board label",
      provider: "ashby",
      board: "ACME",
      enabled: false,
    });
    expect(
      (await discoverEmployerBoards(state, { cache: memoryCache() })).boards,
    ).toEqual([]);
    expect(
      fetchMock.mock.calls.some(([url]) =>
        url.startsWith("https://api.ashbyhq.com/"),
      ),
    ).toBe(false);
    expect(
      (
        await discoverEmployerBoards(workspace(), {
          cache: memoryCache(),
          excludeIdentities: ["ASHBY:ACME"],
        })
      ).boards,
    ).toEqual([]);
  });

  it("backs off failed directory requests for an hour, then allows retry", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let fail = true;
    const fetchMock = setup({
      company: () => (fail ? new Response("invalid SSE") : companyResponse()),
    });
    const cache = memoryCache();
    const first = await discoverEmployerBoards(workspace(), { cache });
    expect(first.errors.join(" ")).toContain(
      "Company details could not be read",
    );
    fail = false;
    expect(
      (await discoverEmployerBoards(workspace(), { cache })).boards,
    ).toEqual([]);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://mcp.himalayas.app/"),
      ),
    ).toHaveLength(1);
    now += 3600001;
    expect(
      (await discoverEmployerBoards(workspace(), { cache })).boards,
    ).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://mcp.himalayas.app/"),
      ),
    ).toHaveLength(2);
  });

  it("backs off invalid board responses without caching workspace job IDs", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetchMock = setup();
    const original = fetchMock.getMockImplementation()!;
    let fail = true;
    fetchMock.mockImplementation(async (input, init) =>
      fail && input.startsWith("https://api.ashbyhq.com/")
        ? new Response("unavailable", { status: 503 })
        : original(input, init),
    );
    const cache = memoryCache();
    expect(
      (await discoverEmployerBoards(workspace(), { cache })).errors.join(" "),
    ).toContain("503");
    fail = false;
    expect(
      (await discoverEmployerBoards(workspace(), { cache })).boardsChecked,
    ).toBe(0);
    now += 3600001;
    expect(
      (await discoverEmployerBoards(workspace(), { cache })).boards,
    ).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://api.ashbyhq.com/"),
      ),
    ).toHaveLength(2);
  });

  it.each([
    "http://acme.example/",
    "https://127.0.0.1/careers",
    "https://[::1]/careers",
    "https://acme.local/careers",
    "https://user:password@acme.example/",
    "https://acme.example:8443/",
  ])(
    "rejects unsafe directory website %s before fetching it",
    async (website) => {
      setup({ company: () => companyResponse(website) });
      const result = await discoverEmployerBoards(workspace(), {
        cache: memoryCache(),
      });
      expect(result.boards).toEqual([]);
      expect(safeFetchText).not.toHaveBeenCalled();
      expect(result.errors.join(" ")).toContain("public HTTPS");
    },
  );

  it("does not guess a board from a platform marketing link or off-site careers page", async () => {
    const fetchMock = setup({
      html: '<a href="https://www.ashbyhq.com">Powered by Ashby</a><a href="https://jobs.lever.co/">Jobs</a><a href="https://unrelated.example/careers">Careers</a><a href="https://127.0.0.1/jobs">Jobs</a>',
    });
    const result = await discoverEmployerBoards(workspace(), {
      cache: memoryCache(),
    });
    expect(result.boards).toEqual([]);
    expect(result.boardsChecked).toBe(0);
    expect(safeFetchText).toHaveBeenCalledTimes(1);
    expect(
      fetchMock.mock.calls.some(([url]) =>
        url.startsWith("https://api.ashbyhq.com/"),
      ),
    ).toBe(false);
  });

  it("does not mistake a homepage customer link for the employer’s own board", async () => {
    setup({
      html: '<a href="https://jobs.ashbyhq.com/customer">Read our customer story</a>',
    });
    const result = await discoverEmployerBoards(workspace(), {
      cache: memoryCache(),
    });
    expect(result.boardsChecked).toBe(0);
    expect(result.boards).toEqual([]);
  });

  it("follows an observed careers subdomain and reads role links on that careers page", async () => {
    setup();
    vi.mocked(safeFetchText).mockImplementation(async (url) => ({
      url,
      text:
        new URL(url).hostname === "acme.example"
          ? '<a href="https://careers.acme.example">Careers</a>'
          : '<a href="https://jobs.ashbyhq.com/acme/role-1">Software Engineer</a>',
    }));
    const result = await discoverEmployerBoards(workspace(), {
      cache: memoryCache(),
    });
    expect(result.boards).toHaveLength(1);
    expect(safeFetchText).toHaveBeenCalledWith("https://careers.acme.example/");
  });

  it("reaches later employers after the first research budget found unsupported boards", async () => {
    const fetchMock = setup();
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "himalayas.app")
        return new Response(
          JSON.stringify({
            jobs: Array.from({ length: 20 }, (_, i) =>
              directoryJob(`employer-${i}`),
            ),
          }),
        );
      if (url.hostname === "mcp.himalayas.app") {
        const slug = JSON.parse(String(init?.body)).params.arguments
          .company_slug;
        return companyResponse(`https://${slug}.example/`);
      }
      return new Response(JSON.stringify({ jobs: [posting()] }));
    });
    vi.mocked(safeFetchText).mockImplementation(async (url) => {
      const slug = new URL(url).hostname.split(".")[0];
      return {
        url,
        text:
          Number(slug.split("-")[1]) < 12
            ? "No supported careers connection"
            : `<a href="https://jobs.ashbyhq.com/${slug}">Jobs</a>`,
      };
    });
    const cache = memoryCache();
    const first = await discoverEmployerBoards(workspace(), { cache });
    expect(first.companiesFound).toBe(20);
    expect(first.boards).toEqual([]);
    expect(safeFetchText).toHaveBeenCalledTimes(12);
    const second = await discoverEmployerBoards(workspace(), { cache });
    expect(second.boards).toHaveLength(5);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://himalayas.app/"),
      ),
    ).toHaveLength(2);
    expect(
      second.boards.every(
        ({ source }) => Number(source.board.split("-")[1]) >= 12,
      ),
    ).toBe(true);
  });

  it("reaches later employers when cached boards have no suitable roles", async () => {
    const fetchMock = setup();
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "himalayas.app")
        return new Response(
          JSON.stringify({
            jobs: Array.from({ length: 20 }, (_, i) =>
              directoryJob(`employer-${i}`),
            ),
          }),
        );
      if (url.hostname === "mcp.himalayas.app") {
        const slug = JSON.parse(String(init?.body)).params.arguments
          .company_slug;
        return companyResponse(`https://${slug}.example/`);
      }
      const index = Number(url.pathname.split("/").at(-1)!.split("-")[1]);
      return new Response(
        JSON.stringify({
          jobs: [posting(index < 12 ? { workplaceType: "OnSite" } : {})],
        }),
      );
    });
    vi.mocked(safeFetchText).mockImplementation(async (url) => ({
      url,
      text: `<a href="https://jobs.ashbyhq.com/${new URL(url).hostname.split(".")[0]}">Jobs</a>`,
    }));
    const cache = memoryCache();
    const first = await discoverEmployerBoards(workspace(), { cache });
    expect(first.boardsChecked).toBe(12);
    expect(first.boards).toEqual([]);
    const second = await discoverEmployerBoards(workspace(), { cache });
    expect(second.boards).toHaveLength(5);
    expect(second.boardsChecked).toBeLessThanOrEqual(7);
    expect(
      second.boards.every(
        ({ source }) => Number(source.board.split("-")[1]) >= 12,
      ),
    ).toBe(true);
  });

  it("fails closed when company links identify multiple different boards", async () => {
    setup({
      html: '<a href="https://jobs.ashbyhq.com/acme">Jobs</a><a href="https://jobs.lever.co/another-company">Jobs</a>',
    });
    const result = await discoverEmployerBoards(workspace(), {
      cache: memoryCache(),
    });
    expect(result.boards).toEqual([]);
    expect(result.boardsChecked).toBe(0);
    expect(result.errors.join(" ")).toContain("Multiple job boards");
  });

  it("does not infer a website from malformed or ambiguous company tool output", async () => {
    setup({
      company: () =>
        new Response(
          JSON.stringify({
            id: 1,
            result: {
              content: [
                {
                  type: "text",
                  text: "🌐 **Website:** https://acme.example/\n🌐 **Website:** https://other.example/",
                },
              ],
            },
          }),
        ),
    });
    const result = await discoverEmployerBoards(workspace(), {
      cache: memoryCache(),
    });
    expect(result.boards).toEqual([]);
    expect(result.errors.join(" ")).toContain("ambiguous");
    expect(safeFetchText).not.toHaveBeenCalled();
  });

  it("rejects malformed and oversized directory responses with bounded errors", async () => {
    const fetchMock = setup();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ vacancies: [] })),
    );
    expect(
      (await discoverEmployerBoards(workspace(), { cache: memoryCache() }))
        .errors,
    ).toEqual(["Employer directory returned an invalid jobs list."]);
    fetchMock.mockResolvedValue(
      new Response("{}", { headers: { "Content-Length": "4194305" } }),
    );
    expect(
      (await discoverEmployerBoards(workspace(), { cache: memoryCache() }))
        .errors,
    ).toEqual(["Employer directory response was too large."]);
    expect(safeFetchText).not.toHaveBeenCalled();
  });

  it("bounds directory pagination, employer research, and added companies", async () => {
    const state = workspace();
    state.preferences.roles = [
      "Software Engineer",
      "Backend Engineer",
      "Frontend Engineer",
      "Mobile Engineer",
    ];
    const fetchMock = setup();
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "himalayas.app")
        return new Response(
          JSON.stringify({
            jobs: Array.from({ length: 20 }, (_, i) => ({
              ...directoryJob(`employer-${url.searchParams.get("page")}-${i}`),
              title: url.searchParams.get("q"),
            })),
          }),
        );
      if (url.hostname === "mcp.himalayas.app") {
        const slug = JSON.parse(String(init?.body)).params.arguments
          .company_slug;
        return companyResponse(`https://${slug}.example/`);
      }
      return new Response(JSON.stringify({ jobs: [posting()] }));
    });
    vi.mocked(safeFetchText).mockImplementation(async (url) => ({
      url,
      text: `<a href="https://jobs.ashbyhq.com/${new URL(url).hostname.split(".")[0]}">Jobs</a>`,
    }));
    const result = await discoverEmployerBoards(state, {
      cache: memoryCache(),
    });
    expect(result.companiesFound).toBe(40);
    expect(result.boards).toHaveLength(5);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://himalayas.app/"),
      ),
    ).toHaveLength(6);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.startsWith("https://mcp.himalayas.app/"),
      ).length,
    ).toBeLessThanOrEqual(12);
    expect(new Set(result.boards.map(({ source }) => source.id)).size).toBe(5);
  });

  it("requires search preferences and respects the source capacity without network calls", async () => {
    const fetchMock = setup();
    const state = workspace();
    state.preferences.country = "";
    expect(
      (await discoverEmployerBoards(state, { cache: memoryCache() })).errors[0],
    ).toContain("working country");
    state.preferences.country = "Ecuador";
    state.sources = Array.from({ length: 50 }, (_, i) => ({
      id: String(i),
      provider: "ashby",
      label: String(i),
      board: `company-${i}`,
      enabled: false,
    }));
    expect(
      (await discoverEmployerBoards(state, { cache: memoryCache() })).errors[0],
    ).toContain("50 sources");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("observed employer board links", () => {
  it("imports Lever jobs from a public Postings API embed", async () => {
    const fetchMock = setup();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (url.hostname !== "api.lever.co") return original(input, init);
      expect(url.pathname).toBe("/v0/postings/acme");
      expect(url.searchParams.get("mode")).toBe("json");
      expect(url.searchParams.has("resize")).toBe(false);
      return Response.json([{
        id: "role-1",
        text: "Software Engineer",
        categories: { location: "Remote worldwide" },
        descriptionPlain: "Direct employer description. Work remotely worldwide.",
        hostedUrl: "https://jobs.lever.co/acme/role-1",
        workplaceType: "remote",
        salaryRange: { min: 100000, max: 140000, currency: "USD", interval: "per year" },
      }]);
    });
    vi.mocked(safeFetchText).mockImplementation(async (url) => ({
      url,
      text: new URL(url).pathname === "/"
        ? '<a href="/team">View openings</a>'
        : '<iframe src="about:blank" data-src="//api.lever.co/v0/postings/acme?mode=iframe&amp;resize=https://acme.example/resize"></iframe>',
    }));
    const result = await discoverEmployerBoards(workspace(), { cache: memoryCache() });
    expect(result.errors).toEqual([]);
    expect(result.boards).toHaveLength(1);
    expect(result.boards[0]).toMatchObject({
      source: { provider: "lever", board: "acme" },
      opportunities: [{ source: "lever", url: "https://jobs.lever.co/acme/role-1" }],
    });
  });

  it("recognizes a board explicitly named in Ashby embed settings", async () => {
    setup({
      html: '<div id="ashby_embed"></div><script>window.__Ashby = { settings: { ashbyBaseJobBoardUrl: "https://jobs.ashbyhq.com/acme" } };</script>',
    });
    const result = await discoverEmployerBoards(workspace(), { cache: memoryCache() });
    expect(result.errors).toEqual([]);
    expect(result.boards).toHaveLength(1);
    expect(result.boards[0].source).toMatchObject({ provider: "ashby", board: "acme" });
  });

  it.each([
    [
      "https://jobs.ashbyhq.com/kraken.com/job-id",
      { provider: "ashby", board: "kraken.com" },
    ],
    [
      "https://jobs.lever.co/superside",
      { provider: "lever", board: "superside" },
    ],
    [
      "https://api.lever.co/v0/postings/superside?mode=iframe",
      { provider: "lever", board: "superside" },
    ],
    [
      "https://api.ashbyhq.com/posting-api/job-board/kraken.com?includeCompensation=true",
      { provider: "ashby", board: "kraken.com" },
    ],
    [
      "https://job-boards.greenhouse.io/mozilla/jobs/123",
      { provider: "greenhouse", board: "mozilla" },
    ],
    [
      "https://boards.greenhouse.io/embed/job_board/js?for=canonical",
      { provider: "greenhouse", board: "canonical" },
    ],
    [
      "https://boards.greenhouse.io/embed/job_app?for=acme&token=123",
      { provider: "greenhouse", board: "acme" },
    ],
  ])("recognizes %s", (url, expected) => {
    expect(employerBoardFromUrl(url as string)).toEqual(expected);
  });
  it.each([
    "https://www.ashbyhq.com/careers",
    "https://jobs.ashbyhq.com/",
    "https://jobs.ashbyhq.com.evil.example/acme",
    "https://jobs.ashbyhq.com/acme%2Fother",
    "https://jobs.ashbyhq.com:8443/acme",
    "https://api.ashbyhq.com/jobPosting.list?jobBoard=acme",
    "https://api.lever.co/v0/postings/",
    "https://api.lever.co.evil.example/v0/postings/acme",
    "http://jobs.lever.co/acme",
    "https://user:password@jobs.lever.co/acme",
    "https://boards.greenhouse.io/embed/job_board",
    "https://boards.greenhouse.io/embed/tracking?for=acme",
  ])("rejects unrelated or unsafe link %s", (url) => {
    expect(employerBoardFromUrl(url)).toBeNull();
  });
});
