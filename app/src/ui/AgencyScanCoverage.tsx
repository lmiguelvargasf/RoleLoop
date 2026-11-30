import { ExternalLink } from "lucide-react";
import { agencyBoards } from "../shared/recruiting-agencies";
import type { Run } from "../shared/types";
import "./AgencyScanCoverage.css";

export function hasAgencyCoverage(
  run: Run,
): run is Run & { summary: NonNullable<Run["summary"]> } {
  return (
    run.action === "discover" &&
    run.discoveryScope === "agencies" &&
    !!run.summary &&
    (run.status === "completed" ||
      (run.status === "failed" &&
        (!!run.summary.agencyScan || run.summary.sourcesChecked > 0)))
  );
}

export function AgencyScanCoverage({
  run,
  latest = false,
}: {
  run: Run;
  latest?: boolean;
}) {
  if (!hasAgencyCoverage(run)) return null;
  const summary = run.summary;
  const scan = summary.agencyScan;
  const reporting = scan?.boards.filter(
    (board) => board.openings !== undefined,
  );
  const checked = scan?.boards.length ?? summary.sourcesChecked;
  const reported =
    reporting?.length ?? Math.max(0, checked - summary.sourcesFailed);
  const openings = reporting?.reduce(
    (total, board) => total + (board.openings ?? 0),
    0,
  );
  const legacySuccess =
    !scan &&
    run.status === "completed" &&
    run.outcome !== "partial" &&
    !summary.sourcesFailed &&
    !summary.evaluationFailures;
  const shortlisted =
    scan?.shortlisted ??
    (legacySuccess
      ? summary.newOpportunities + summary.existingOpportunities
      : undefined);
  const failed = checked - reported;
  const failedFits = summary.evaluationFailures ?? 0;
  const unread =
    scan?.boards.reduce((total, board) => total + (board.unread ?? 0), 0) ?? 0;
  const issues = [
    failed ? `${failed} ${failed === 1 ? "board" : "boards"} unavailable` : "",
    unread ? `${unread} ${unread === 1 ? "posting" : "postings"} unread` : "",
    failedFits
      ? `${failedFits} CV ${failedFits === 1 ? "evaluation" : "evaluations"} failed`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const finished = new Date(run.updatedAt);
  const Title = latest ? "h2" : "h4";
  return (
    <section
      className="agency-scan"
      aria-label={latest ? "Last agency scan" : "Agency scan coverage"}
    >
      <header>
        <Title>{latest ? "Last agency scan" : "Scan coverage"}</Title>
        {latest && Number.isFinite(finished.getTime()) && (
          <time dateTime={run.updatedAt}>
            {finished.toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })}
          </time>
        )}
      </header>
      <dl className="agency-scan-totals">
        <div>
          <dt>Boards reporting</dt>
          <dd>
            {reported} of {checked}
          </dd>
        </div>
        {openings !== undefined && (
          <div>
            <dt>Openings scanned</dt>
            <dd>{openings.toLocaleString()}</dd>
          </div>
        )}
        <div>
          <dt>Roles reviewed</dt>
          <dd>{summary.evaluated.toLocaleString()}</dd>
        </div>
        {shortlisted !== undefined && (
          <div>
            <dt>Shortlisted</dt>
            <dd>{shortlisted.toLocaleString()}</dd>
          </div>
        )}
      </dl>
      {issues && <p className="agency-scan-issues">{issues}</p>}
      {scan ? (
        <details>
          <summary>Openings by agency</summary>
          <p className="agency-scan-breakdown">
            {scan.titleMatches.toLocaleString()} matched your target titles ·{" "}
            {scan.eligible.toLocaleString()} eligible for CV evaluation
          </p>
          {scan.withoutRequirements !== undefined &&
            scan.withoutRequirements > 0 && (
              <p className="agency-scan-breakdown">
                {scan.withoutRequirements.toLocaleString()}{" "}
                {scan.withoutRequirements === 1 ? "role had" : "roles had"} no
                identified required qualifications to score.
              </p>
            )}
          {scan.conflicts &&
            (scan.conflicts.hiringLocation > 0 ||
              scan.conflicts.salary > 0) && (
              <p className="agency-scan-breakdown">
                {scan.conflicts.hiringLocation.toLocaleString()} hiring-location{" "}
                {scan.conflicts.hiringLocation === 1 ? "conflict" : "conflicts"}{" "}
                · {scan.conflicts.salary.toLocaleString()} pay{" "}
                {scan.conflicts.salary === 1 ? "conflict" : "conflicts"}. A role
                can have both.
              </p>
            )}
          <table aria-label="Openings by recruiting agency">
            <thead>
              <tr>
                <th scope="col">Recruiting agency</th>
                <th scope="col">Openings scanned</th>
              </tr>
            </thead>
            <tbody>
              {scan.boards.map((board) => {
                const agency = agencyBoards.find((entry) => entry.id === board.id);
                return (
                  <tr key={board.id}>
                    <th scope="row">
                      {agency ? (
                        <a
                          href={agency.openingsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Browse openings at ${board.name} (opens in a new tab)`}
                        >
                          {board.name}
                          <ExternalLink size={12} aria-hidden="true" />
                        </a>
                      ) : board.name}
                    </th>
                    <td>
                      {board.openings === undefined
                        ? "Unavailable"
                        : board.openings.toLocaleString()}
                      {(board.unread ?? 0) > 0 ? ` · ${board.unread} unread` : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </details>
      ) : (
        <p className="agency-scan-legacy">
          Run a new agency search for opening counts by agency.
        </p>
      )}
    </section>
  );
}
