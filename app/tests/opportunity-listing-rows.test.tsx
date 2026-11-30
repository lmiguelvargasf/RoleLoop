import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OpportunityListingRows } from "../src/ui/OpportunityListingRows";
import { recommendationForJob, type JobRecommendation } from "../src/shared/job-recommendations";
import type { Opportunity } from "../src/shared/types";
import { demoOpportunities, demoWorkspace } from "./fixtures";

const [example] = demoOpportunities(new Date("2026-11-29T12:00:00Z"));
const fit = recommendationForJob(example, demoWorkspace().preferences);
const row = (job: Opportunity) => <button key={job.id}>{job.id}</button>;
const jobs = (group: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({ ...example, id: `${group}-${i + 1}` }));

describe("recommended job listing sections", () => {
  it("pages each group separately and retains the ranking within both", () => {
    const ready = jobs("ready", 12);
    const verify = jobs("verify", 7);
    const recommendations = new Map<string, JobRecommendation>();
    for (const job of ready) recommendations.set(job.id, { ...fit, group: "ready" });
    for (const job of verify) recommendations.set(job.id, { ...fit, group: "verify" });
    const $ = load(renderToStaticMarkup(
      <OpportunityListingRows items={[...ready, ...verify]} recommendations={recommendations} grouped>
        {row}
      </OpportunityListingRows>,
    ));
    const sections = $("section");
    expect(sections.find("h2").map((_, el) => $(el).text()).get())
      .toEqual(["Ready to pursue", "Needs verification"]);
    for (const [index, group] of [ready, verify].entries()) {
      const section = sections.eq(index);
      expect(section.find('[role="status"]').text()).toBe(`5 of ${group.length} jobs`);
      const headingButton = section.find("h2 button");
      expect(headingButton.attr("aria-expanded")).toBe("true");
      const list = section.find("div[id]").first();
      expect(list.attr("id")).toBe(headingButton.attr("aria-controls"));
      expect(list.children("button").map((_, el) => $(el).text()).get())
        .toEqual(group.slice(0, 5).map((job) => job.id));
      expect(list.find(".job-list-more button").attr("aria-label")).toBe(
        `Show ${Math.min(5, group.length - 5)} more jobs in ${headingButton.text()}`,
      );
    }
  });

  it("shows the empty ready group alongside an available verification task", () => {
    const verify = jobs("verify", 1);
    const html = renderToStaticMarkup(
      <OpportunityListingRows
        items={verify}
        recommendations={new Map([[verify[0].id, { ...fit, group: "verify" }]])}
        grouped
      >
        {row}
      </OpportunityListingRows>,
    );
    const $ = load(html);
    expect($("section").first().text()).toBe("Ready to pursue0 jobs");
    expect($("section").last().text()).toContain("1 job");
    expect($("section").last().text()).toContain(verify[0].id);
    expect($(".job-list-more")).toHaveLength(0);
  });

  it("shows ordinary views in their original order without recommendation controls", () => {
    const ordinary = jobs("all", 12);
    const $ = load(renderToStaticMarkup(
      <OpportunityListingRows items={ordinary} recommendations={new Map()}>{row}</OpportunityListingRows>,
    ));
    expect($("section")).toHaveLength(0);
    expect($("button").map((_, el) => $(el).text()).get()).toEqual(ordinary.map((job) => job.id));
  });
});
