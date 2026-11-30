export type RecruitingAgency = {
  id: string;
  name: string;
  description: string;
  hiringModel: string;
  candidateUrl: string;
  candidateAction: string;
  jobsUrl?: string;
  jobsAction?: string;
};

export const recruitingAgencies: readonly RecruitingAgency[] = [
  {
    id: "lupa-hire",
    name: "Lupa Hire",
    description:
      "Recruits software, data, and AI engineers across Latin America for U.S. and Canadian companies.",
    hiringModel: "Direct placement and agency staffing, depending on the role.",
    candidateUrl:
      "https://roles.lupahire.com/positions/a4a3ceae-0bdb-4fc1-8b28-9890749a9c76",
    candidateAction: "Join talent network",
    jobsUrl: "https://roles.lupahire.com/",
    jobsAction: "Browse jobs",
  },
  {
    id: "silver-dev",
    name: "Silver.dev",
    description:
      "Engineer-led recruiting across Latin America for venture-backed startups and scaleups. Eligible countries vary by role.",
    hiringModel: "Direct placement and agency staffing, depending on the role.",
    candidateUrl: "https://silver.dev/jobs",
    candidateAction: "Browse jobs",
  },
  {
    id: "awana",
    name: "Awana",
    description:
      "Places senior and founding engineers from Latin America at U.S. startups.",
    hiringModel: "Most placements are contractor agreements with the client.",
    candidateUrl: "https://www.awana.io/job-openings",
    candidateAction: "Browse jobs",
  },
  {
    id: "hire-with-near",
    name: "Hire With Near",
    description:
      "Recruits engineers across Latin America for U.S. companies across industries.",
    hiringModel: "Direct placement and agency staffing, depending on the role.",
    candidateUrl: "https://jobs.hirewithnear.com/",
    candidateAction: "Browse jobs",
  },
  {
    id: "arc",
    name: "Arc",
    description:
      "Global talent marketplace connecting developers with startups and established tech companies.",
    hiringModel: "Full-time employment and freelance contracts.",
    candidateUrl: "https://arc.dev/talent",
    candidateAction: "Join Arc",
    jobsUrl: "https://arc.dev/remote-jobs",
    jobsAction: "Browse jobs",
  },
  {
    id: "sierra-studio",
    name: "Sierra Studio",
    description:
      "Recruiting and product studio for AI, full-stack, and engineering leadership roles. Many remote roles are Brazil-based.",
    hiringModel: "Direct client hiring on select roles and roles with Sierra itself.",
    candidateUrl:
      "https://jobs.ashbyhq.com/sierra-studio/b4b28be7-4d4b-40c3-bf7d-08809ef6826a",
    candidateAction: "Join talent network",
    jobsUrl: "https://jobs.ashbyhq.com/sierra-studio",
    jobsAction: "Browse all jobs",
  },
  {
    id: "andela",
    name: "Andela",
    description:
      "Global engineering network for enterprise, scaleup, and startup projects. Location requirements vary by engagement.",
    hiringModel: "Independent contractor agreements with Andela.",
    candidateUrl:
      "https://help.andela.com/hc/en-us/articles/26424660453395-How-can-I-join-the-Andela-Talent-Cloud",
    candidateAction: "See how to apply",
  },
  {
    id: "revelo",
    name: "Revelo",
    description:
      "Matches software engineers across Latin America with remote roles at U.S. companies.",
    hiringModel: "Independent contractor agreements with Revelo.",
    candidateUrl: "https://app.careers.revelo.com/",
    candidateAction: "Apply",
  },
];
