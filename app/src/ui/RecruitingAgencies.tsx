import { LoaderCircle } from "lucide-react";
import type { Opportunity, Run } from "../shared/types";
import { isTrackedApplication } from "../shared/application-board";
import { explainFailure } from "./activity-model";
import "./RecruitingAgencies.css";

/** Preserve the worker's ranking within the displayed readiness groups. */
export function agencyShortlistJobs(
  opportunities: Opportunity[],
  ids: string[] = [],
  now = Date.now(),
): Opportunity[] {
  const byId = new Map(opportunities.map((job) => [job.id, job]));
  const jobs: Opportunity[] = [];
  for (const id of new Set(ids)) {
    const job = byId.get(id);
    if (
      !job ||
      job.kind !== "job" ||
      job.stage === "archived" ||
      isTrackedApplication(job) ||
      (job.sourceExpiresAt && Date.parse(job.sourceExpiresAt) <= now)
    )
      continue;
    jobs.push(job);
    if (jobs.length === 5) break;
  }
  return jobs;
}

export function JobSearchProgress({ run }: { run: Run }) {
  const name =
    run.discoveryScope === "agencies" ? "Agency search" : "Job search";
  return (
    <div className="listing-search-progress" role="status">
      <LoaderCircle size={16} className="spin" aria-hidden="true" />
      <span>
        {run.status === "queued"
          ? `${name} queued`
          : run.message || `${name} in progress`}
      </span>
      <progress
        aria-label={`${name} progress`}
        max={100}
        value={run.progress}
      />
      <span>{run.progress}%</span>
    </div>
  );
}

export function AgencySearchSummary({
  run,
  count,
  hasShortlist,
}: {
  run?: Run;
  count: number;
  hasShortlist: boolean;
}) {
  const searching = run?.status === "running" || run?.status === "queued";
  const failed = run?.status === "failed";
  const partial = run?.status === "completed" && run.outcome === "partial";
  const failure = failed ? explainFailure(run.message, "search") : undefined;
  const repair = failure?.action;
  const sourcesFailed = run?.summary?.sourcesFailed ?? 0;
  const fitsFailed = run?.summary?.evaluationFailures ?? 0;
  const incomplete = [
    sourcesFailed
      ? `${sourcesFailed} agency ${sourcesFailed === 1 ? "board was" : "boards were"} unavailable.`
      : "",
    fitsFailed
      ? `CV matching could not finish for ${fitsFailed} ${fitsFailed === 1 ? "role" : "roles"}.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <>
      {(failed || partial) && (
        <p className="agency-search-notice" role="status">
          {failure
            ? failure.description
            : incomplete || "The search returned partial results."}
          {failed &&
          count > 0 &&
          !/previous shortlist/i.test(failure?.description ?? "")
            ? " Showing your previous shortlist."
            : ""}
          {partial ? " Search again to retry." : ""}{" "}
          {repair &&
            ["account", "settings", "profile"].includes(repair.page) && (
              <>
                <a href={`#${repair.page}`}>{repair.label}</a>
                {" · "}
              </>
            )}
          <a href="#activity?filter=searches">View search activity</a>
        </p>
      )}
      {count > 0 ? (
        <div className="agency-shortlist-heading">
          <h2>Shortlist</h2>
          <span className="job-list-count" role="status">
            {count} {count === 1 ? "role" : "roles"}
          </span>
        </div>
      ) : searching ? null : (
        <div className="empty-state agency-empty">
          <h3>
            {hasShortlist
              ? "No roles left on this shortlist"
              : run?.status === "completed"
                ? "No matching agency roles to review"
                : "No agency shortlist yet"}
          </h3>
          <p>
            {hasShortlist
              ? "Tracked roles stay in Applications. Search again to check for other openings."
              : run?.status === "completed"
                ? "Check your search preferences or search again when more openings are available."
                : "Choose Find agency roles to check current openings against your resume and search preferences."}
          </p>
        </div>
      )}
    </>
  );
}
