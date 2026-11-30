import { useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { Opportunity } from "../shared/types";
import type { JobRecommendation } from "../shared/job-recommendations";

const groups = [
  { id: "ready", title: "Ready to pursue" },
  { id: "verify", title: "Needs verification" },
] as const;
const pageSize = 5;
type RenderRow = (opportunity: Opportunity) => ReactNode;

function RecommendationSection({
  title,
  jobs,
  children,
}: {
  title: string;
  jobs: Opportunity[];
  children: RenderRow;
}) {
  const [limit, setLimit] = useState(pageSize);
  const [expanded, setExpanded] = useState(true);
  const id = useId();
  const shown = Math.min(limit, jobs.length);
  const remaining = jobs.length - shown;
  const count = `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}`;
  return (
    <section className="recommendation-section" aria-labelledby={`${id}-title`}>
      <header>
        <h2 id={`${id}-title`}>
          {jobs.length ? (
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={id}
              onClick={() => setExpanded(!expanded)}
            >
              {title}
              <ChevronDown size={15} aria-hidden="true" />
            </button>
          ) : (
            title
          )}
        </h2>
        <span className="job-list-count" role="status">
          {expanded && remaining > 0 ? `${shown} of ${count}` : count}
        </span>
      </header>
      <div id={id} hidden={!expanded}>
        {jobs.slice(0, limit).map(children)}
        {remaining > 0 && (
          <div className="job-list-more">
            <button
              type="button"
              className="button secondary"
              aria-label={`Show ${Math.min(pageSize, remaining)} more jobs in ${title}`}
              aria-controls={id}
              onClick={() => setLimit((current) => current + pageSize)}
            >
              Show {Math.min(pageSize, remaining)} more
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

export function OpportunityListingRows({
  items,
  recommendations,
  grouped = false,
  children,
}: {
  items: Opportunity[];
  recommendations: ReadonlyMap<string, JobRecommendation>;
  grouped?: boolean;
  children: (opportunity: Opportunity, fit?: JobRecommendation) => ReactNode;
}) {
  const renderRow = (job: Opportunity) => children(job, recommendations.get(job.id));
  if (!grouped || items.length === 0) return items.map(renderRow);
  return groups.map(({ id, title }) => (
    <RecommendationSection
      key={id}
      title={title}
      jobs={items.filter((job) => (recommendations.get(job.id)?.group ?? "verify") === id)}
    >
      {renderRow}
    </RecommendationSection>
  ));
}
