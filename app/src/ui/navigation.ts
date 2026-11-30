export function routePage(hash: string) {
  return hash.replace(/^#/, "").split("?")[0];
}

export function routeOpportunity(hash: string) {
  return new URLSearchParams(hash.split("?")[1] || "").get("opportunity");
}

export function isRecruitingAgenciesRoute(hash: string) {
  const params = new URLSearchParams(hash.split("?")[1]);
  return (
    routePage(hash) === "jobs" &&
    params.get("category") === "agencies" &&
    !params.has("opportunity")
  );
}
