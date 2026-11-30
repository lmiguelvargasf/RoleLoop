import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applicationProgressFor } from "../src/shared/application-board";
import { applicationMatchesQuery } from "../src/shared/opportunity-search";
import { assessOpportunity } from "../src/domain/rules";
import type { Bootstrap, Opportunity, Run } from "../src/shared/types";
import { ActivityPage } from "../src/ui/ActivityPage";
import { Opportunities } from "../src/ui/App";
import { ApplicationsBoard } from "../src/ui/ApplicationsBoard";
import { TodayPage } from "../src/ui/TodayPage";
import { agencyShortlistJobs } from "../src/ui/RecruitingAgencies";
import { demoOpportunities, demoWorkspace } from "./fixtures";

const [original] = demoOpportunities();
const agencyJob: Opportunity = {
  ...original,
  id: "agency-role",
  isDemo: false,
  agency: { id: "agency", name: "Agency One", exclusive: true },
  source: "ashby",
  sourceId: "board",
  url: "https://example.com/posting/42",
  companyUrl: "https://example.com",
};
function data(
  opportunities = [agencyJob],
  patch: Partial<Bootstrap> = {},
): Bootstrap {
  return {
    ...demoWorkspace(),
    sources: [
      {
        id: "paused",
        provider: "ashby",
        board: "paused",
        label: "Paused",
        enabled: false,
      },
    ],
    agencyShortlist: opportunities.map((job) => job.id),
    opportunities,
    drafts: [],
    runs: [],
    events: [],
    status: {
      database: true,
      worker: true,
      testMode: true,
      openaiConfigured: false,
      openaiModel: "",
      studioUrl: "",
      mailpitUrl: "",
    },
    ...patch,
  };
}
function render(hash: string, workspace: Bootstrap) {
  vi.stubGlobal("location", { hash });
  return load(
    renderToStaticMarkup(
      <Opportunities
        kind="job"
        data={workspace}
        perform={async () => true}
        busy={false}
        navigate={() => {}}
      />,
    ),
  );
}
function run(
  discoveryScope: Run["discoveryScope"],
  status: Run["status"],
): Run {
  return {
    id: `${discoveryScope}-run`,
    action: "discover",
    discoveryScope,
    status,
    progress: 31,
    message: `Checking ${discoveryScope} sources`,
    createdAt: "2026-11-29T12:00:00Z",
    updatedAt: "2026-11-29T12:01:00Z",
  };
}
afterEach(() => vi.unstubAllGlobals());

describe("agency shortlist browser", () => {
  it("preserves server order and existing provider records, skipping expired, tracked and archived jobs", () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({
      ...agencyJob,
      id: `job-${i}`,
    }));
    rows[1].application = applicationProgressFor(rows[1], "saved");
    rows[2].stage = "archived";
    rows[3].sourceExpiresAt = "2026-11-28T12:00:00Z";
    rows[4].agency = undefined;
    const ids = [
      "job-5",
      "unknown",
      "job-1",
      "job-2",
      "job-3",
      "job-5",
      "job-4",
      "job-0",
      "job-7",
      "job-8",
      "job-6",
    ];
    expect(
      agencyShortlistJobs(rows, ids, Date.parse("2026-11-29")).map(
        (job) => job.id,
      ),
    ).toEqual(["job-5", "job-4", "job-0", "job-7", "job-8"]);
  });

  it("switches the search action and progress by tab while general sources are paused", () => {
    const workspace = data([agencyJob], { runs: [run("jobs", "running")] });
    const agency = render("#jobs?category=agencies", workspace);
    expect(agency(".page-heading button").text()).toBe("Find agency roles");
    expect(agency(".page-heading button").is(":disabled")).toBe(false);
    expect(agency("progress")).toHaveLength(0);
    expect(
      agency(".recommendation-section h2")
        .map((_, el) => agency(el).text())
        .get(),
    ).toEqual(["Ready to pursue", "Needs verification"]);
    expect(agency(".job-browse-row").text()).toContain(
      "Recruiting agency · Agency One",
    );
    expect(agency(".job-browse-row a")).toHaveLength(0);
    expect(agency(".job-browse-row").text()).not.toContain("Client ·");
    const jobs = render("#jobs", workspace);
    expect(jobs(".page-heading button").text()).toBe("Searching…");
    expect(jobs("progress").attr("aria-label")).toBe("Job search progress");
    expect(jobs(".job-browse-row")).toHaveLength(0);
    workspace.runs = [run("agencies", "queued")];
    const refreshing = render("#jobs?category=agencies", workspace);
    expect(refreshing(".page-heading button").text()).toBe(
      "Finding agency roles…",
    );
    expect(refreshing(".page-heading button").is(":disabled")).toBe(true);
    expect(refreshing(".job-browse-row")).toHaveLength(1);
    expect(refreshing("progress").attr("aria-label")).toBe(
      "Agency search progress",
    );
    expect(render("#jobs", workspace)(".page-heading button").text()).toBe(
      "Resume job search",
    );
  });

  it("opens shortlisted role details in place and offers the existing application action", () => {
    const disclosed = {
      ...agencyJob,
      agency: {
        ...agencyJob.agency!,
        clientName: "Client Co",
        clientCountry: "Canada",
      },
    };
    const $ = render(
      "#jobs?category=agencies&opportunity=agency-role",
      data([disclosed]),
    );
    expect($('a[aria-current="page"]').text()).toBe("Agency roles");
    expect($("dialog h2").text()).toContain(agencyJob.title);
    expect($("dialog .company-name").text()).toBe(
      "Recruiting agency · Agency One",
    );
    expect($(".job-browse-row .job-client-name").text()).toBe(
      "Client · Client Co",
    );
    expect($("dialog").text()).toContain("Add to applications");
    expect($("dialog").text()).toContain("Client Co");
    expect($("dialog").text()).toContain("Canada");
    expect(
      $("dialog a[target=_blank]")
        .map((_, el) => $(el).attr("href"))
        .get(),
    ).toEqual([agencyJob.url]);
  });

  it("keeps agency and client identifiable in tracking, board search and Today", () => {
    const tracked: Opportunity = {
      ...agencyJob,
      company: "Client Co",
      agency: { ...agencyJob.agency!, clientName: "Client Co" },
      application: {
        ...applicationProgressFor(agencyJob, "saved"),
        followUpOn: "2026-11-28",
      },
    };
    const confidential: Opportunity = {
      ...agencyJob,
      id: "closed-client",
      company: "Agency Two",
      agency: { id: "two", name: "Agency Two" },
      application: applicationProgressFor(agencyJob, "applied"),
    };
    const direct = {
      ...original,
      application: applicationProgressFor(original, "applied"),
    };
    const shared = {
      ...agencyJob,
      id: "shared",
      company: "Another Client",
      agency: {
        ...agencyJob.agency!,
        clientName: "Another Client",
        exclusive: false,
      },
    };
    const workspace = data([tracked, confidential, direct, shared]);
    const now = new Date("2026-11-29T15:00:00Z");
    shared.assessment = assessOpportunity(
      shared,
      workspace.profile,
      workspace.preferences,
      now,
    );
    const props = { busy: false, perform: async () => true };
    const board = load(
      renderToStaticMarkup(
        <ApplicationsBoard
          opportunities={workspace.opportunities}
          {...props}
          onSelect={() => {}}
        />,
      ),
    );
    const cards = board(".application-card");
    expect(cards.eq(0).text()).toContain("Recruiting agency · Agency One");
    expect(cards.eq(0).find(".job-client-name").text()).toBe(
      "Client · Client Co",
    );
    expect(
      cards
        .eq(1)
        .text()
        .match(/Agency Two/g),
    ).toHaveLength(1);
    expect(cards.eq(1).find(".job-client-name")).toHaveLength(0);
    expect(cards.eq(2).text()).not.toContain("Recruiting agency");
    expect(applicationMatchesQuery(tracked, " AGENCY ONE ")).toBe(true);
    expect(applicationMatchesQuery(tracked, "Client Co")).toBe(true);
    expect(applicationMatchesQuery(direct, "Agency One")).toBe(false);
    const today = load(
      renderToStaticMarkup(
        <TodayPage
          {...props}
          data={workspace}
          now={now}
          onOpenOpportunity={() => {}}
        />,
      ),
    );
    for (const section of [
      ".today-action-list",
      ".today-application-list",
      ".today-recommended-list",
    ]) {
      expect(today(section).text()).toContain("Recruiting agency · Agency One");
      expect(today(`${section} .job-client-name`).text()).toBe(
        section === ".today-recommended-list"
          ? "Client · Another Client"
          : "Client · Client Co",
      );
    }
  });

  it("covers initial, empty, partial and failed searches and keeps previous roles on failure", () => {
    expect(
      render("#jobs?category=agencies", data([]))(".agency-empty").text(),
    ).toContain("No agency shortlist yet");
    const empty = data([], { runs: [run("agencies", "completed")] });
    expect(
      render("#jobs?category=agencies", empty)(".agency-empty").text(),
    ).toContain("No matching agency roles to review");
    const failed = data([agencyJob], { runs: [run("agencies", "failed")] });
    const $ = render("#jobs?category=agencies", failed);
    expect($(".agency-search-notice").text()).toContain(
      "Showing your previous shortlist",
    );
    expect($(".job-browse-row")).toHaveLength(1);
    const partial = data([agencyJob], {
      runs: [
        {
          ...run("agencies", "completed"),
          outcome: "partial",
          summary: {
            sourcesChecked: 5,
            sourcesFailed: 0,
            newOpportunities: 1,
            existingOpportunities: 0,
            evaluated: 1,
            evaluationFailures: 2,
            draftFailures: 0,
            draftsCreated: 0,
            companiesConnected: 0,
          },
        },
      ],
    });
    const partialText = render(
      "#jobs?category=agencies",
      partial,
    )(".agency-search-notice").text();
    expect(partialText).toContain("CV matching could not finish for 2 roles.");
    expect(partialText).not.toContain("unavailable");
  });

  it.each([
    [
      "Set your target roles and working country in Search preferences, then search agency roles.",
      "#settings",
    ],
    [
      "Upload your CV and wait for its experience to finish processing before searching agency roles.",
      "#profile",
    ],
  ])(
    "links to the missing prerequisite on a failed search",
    (message, href) => {
      const workspace = data([], {
        runs: [{ ...run("agencies", "failed"), message }],
      });
      const $ = render("#jobs?category=agencies", workspace);
      expect($(`.agency-search-notice a[href="${href}"]`)).toHaveLength(1);
      expect($(".agency-search-notice").text()).not.toContain(
        "sources couldn’t be checked",
      );
    },
  );

  it("links activity to the agency tab and attributes agency-only job outcomes", () => {
    const other = {
      ...agencyJob,
      id: "role-two",
      agency: { id: "other", name: "Agency Two", exclusive: true },
    };
    const workspace = data([agencyJob, other], {
      runs: [run("agencies", "completed")],
    });
    const $ = load(renderToStaticMarkup(<ActivityPage data={workspace} />));
    expect($('.activity-action[href="#jobs?category=agencies"]').text()).toBe(
      "View agency roles",
    );
    expect(
      $(".activity-source-table tbody th")
        .map((_, el) => $(el).text())
        .get(),
    ).toEqual(["Agency One", "Agency Two"]);
  });
});
