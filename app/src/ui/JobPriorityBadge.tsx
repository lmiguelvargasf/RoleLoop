import type { JobRecommendation } from "../shared/job-recommendations";
import "./JobPriorityBadge.css";

export function JobPriorityBadge({
  fit,
}: {
  fit?: Pick<JobRecommendation, "priority" | "priorityReason">;
}) {
  if (!fit?.priority) return null;
  const dreamJob = fit.priority === "dream_job";
  return (
    <span
      className={`job-priority-badge${dreamJob ? " dream-job" : ""}`}
      title={fit.priorityReason ?? undefined}
    >
      {dreamJob ? "Dream Job" : "High Priority"}
    </span>
  );
}
