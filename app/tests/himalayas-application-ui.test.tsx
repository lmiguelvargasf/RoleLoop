import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Opportunities } from "../src/ui/App";
import { applicationProgressFor } from "../src/shared/application-board";
import type { Bootstrap, Opportunity } from "../src/shared/types";
import { demoOpportunities, demoWorkspace } from "./fixtures";

const listing = "https://himalayas.app/companies/example/jobs/engineer";
const employer = "https://jobs.example.com/engineer?ref=himalayas";
const job: Opportunity = {
  ...demoOpportunities()[0],
  source: "himalayas",
  sourceKey: `himalayas:${listing}`,
  sourceAttributionUrl: listing,
  url: listing,
};

function render(opportunity: Opportunity, board = false) {
  const data: Bootstrap = {
    ...demoWorkspace(),
    opportunities: [
      {
        ...opportunity,
        application: board
          ? applicationProgressFor(opportunity, "saved")
          : undefined,
      },
    ],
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
  };
  vi.stubGlobal("location", {
    hash: `#${board ? "applications" : "jobs"}?opportunity=${job.id}`,
  });
  return load(
    renderToStaticMarkup(
      <Opportunities
        kind="job"
        board={board}
        data={data}
        busy={false}
        perform={async () => true}
        navigate={() => {}}
      />,
    ),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe.each([false, true])("Himalayas links on the board (%s)", (board) => {
  it("keeps identical source and apply URLs together and explains the tracker update before lookup", () => {
    const $ = render(job, board);
    const links = $(".himalayas-job-links");
    expect(links).toHaveLength(1);
    expect(links.find("a")).toHaveLength(1);
    expect(links.find("a").attr("href")).toBe(listing);
    expect(links.find("button").text()).toBe("Get employer application link");
    expect(links.find("p").attr("id")).toBe(
      links.find("button").attr("aria-describedby"),
    );
    expect(links.find("p").text()).toContain(
      "marks this job as applied in your Himalayas tracker",
    );
  });

  it("uses the unchanged tracked URL for source and apply when only referral tags differ", () => {
    const apply = listing + "?utm_source=api&ref=roleloop";
    const $ = render({ ...job, url: apply }, board);
    expect(
      $(".himalayas-job-links a")
        .map((_, link) => $(link).attr("href"))
        .get(),
    ).toEqual([apply]);
  });

  it.each(["/apply?utm_source=api", "?step=apply&utm_source=api"])(
    "retains a distinct Himalayas application destination %s alongside its original listing",
    (suffix) => {
      const apply = listing + suffix;
      const $ = render({ ...job, url: apply }, board);
      expect(
        $(".himalayas-job-links a")
          .map((_, link) => $(link).attr("href"))
          .get(),
      ).toEqual([apply, listing]);
    },
  );

  it("shows the original external employer destination without requesting another link", () => {
    const $ = render({ ...job, url: employer }, board);
    const links = $(".himalayas-job-links");
    expect(links.find("button")).toHaveLength(0);
    expect(
      links
        .find("a")
        .map((_, link) => [[$(link).text(), $(link).attr("href")]])
        .get(),
    ).toEqual([
      ["Apply directly", employer],
      ["View on Himalayas", listing],
    ]);
  });
});

it("does not offer a new employer lookup for an expired tracked job", () => {
  const $ = render(
    { ...job, sourceExpiresAt: "2000-01-01T00:00:00.000Z" },
    true,
  );
  expect($(".himalayas-job-links button")).toHaveLength(0);
  expect($(".himalayas-job-links a").attr("href")).toBe(listing);
});
