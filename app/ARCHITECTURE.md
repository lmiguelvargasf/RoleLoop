# Local architecture

```mermaid
flowchart LR
  AUTH["Supabase Auth\nAccount + session"] --> UI["React + Vite\nBrowser on localhost"]
  UI --> API["Fastify + Zod\nNative Node.js"]
  API --> DB[("Local Supabase\nPostgreSQL + Storage")]
  DB <--> WORKER["TypeScript worker\nAtomic queue + lease"]
  WORKER --> ATS["Ashby · Greenhouse · Lever\nPublic job boards"]
  WORKER --> HN["Show HN + Seedcamp portfolio\nStartup research leads"]
  ATS --> RULES["Eligibility + dates + salary\nSource-supported coverage"]
  HN --> RESEARCH["Company facts + contact source\nExploratory relevance"]
  RULES --> SAVED["Saved jobs and startup prospects"]
  RESEARCH --> SAVED
  SAVED -->|Explicit selection| BOARD["Applications or Startup outreach"]
  BOARD -->|Explicit preparation| DRAFT["Evidence templates\nOpenAI evidence selection"]
  DRAFT --> DB
  UI --> REVIEW["Review exact draft\nHash-bound approval"]
  REVIEW --> TEST["Local simulation"]
  TEST --> PDF["Playwright PDF\nPrivate Storage bucket"]
  TEST --> MAIL["Nodemailer → Mailpit\nTest inbox only"]
```

The UI, API and worker are native Node.js processes. Only Supabase uses Docker. The browser talks to `/api` through Vite's development proxy; the production local server serves the compiled UI itself. Credentials are loaded only in server processes from `app/.env.local`.

The worker claims durable database rows with `FOR UPDATE SKIP LOCKED`. A renewable database lease prevents overlapping worker owners and protects recovery. Interrupted runs are marked failed, so test delivery is not automatically retried. Queue insertion deduplicates equivalent active tasks atomically. Scheduled discovery depends on the worker and the machine remaining awake.

Job coverage uses source-supported evidence for each requirement, with essential requirements weighted at 80% where both essential and preferred requirements exist. A matching skill does not prove years of experience, credentials or legal eligibility. Startup relevance is a separate exploration measure. Unknown facts remain review items; explicit contradictions are exclusions. Publication timestamps are distinct from discovery timestamps.

Sources and website content are untrusted data. Bounded public-website requests validate and pin DNS, reject private/reserved addresses, validate every redirect, and cap response size/time. AI requests use the fixed OpenAI Responses endpoint and refuse redirects. Assessment and drafting outputs can only select existing evidence IDs. HTML is escaped before PDF rendering and the document browser blocks network requests.

Approval binds the profile, preferences, source opportunity, and exact draft text. Draft mutations revoke approval. Execution checks these values again before local simulation. No code path submits a real application or sends external mail. This is a testing foundation; future real delivery should use provider-specific adapters and separately defined authorization.

## Resume facts

The resume flow separates three responsibilities:

```text
Private original PDF/DOCX
  → versioned career records and source statements
  → opportunity-specific assessment and application drafts
```

The original is the source of truth. Derived facts describe the career independently of any target role. Assessments and drafts select from those facts; they do not rewrite the underlying record or trigger extraction for each opportunity. Search preferences remain separate from resume claims.

### Extraction contract

`app/src/shared/types.ts` defines the versioned contract. `CareerFactsSchema.sections` groups experience, projects, education, certifications, listed skills, languages and other career details. A section holds its title, organization, period, original source passage and evidence IDs. `facts.evidence` stores atomic quotations and supported skill tags, preserving the existing matching and drafting interface. This lets the presentation evolve without making each statement an independent career entry.

`resume-import.ts` indexes the original text into numbered, bounded source units and requests compact ranges in structured output. Embedded PDF/Word HTTP(S) links are deduplicated and appended as bounded source context; linked pages are never fetched and the visible text retains its existing offsets. The model classifies records and selects ranges; the server reconstructs statements directly from the source. Range bounds and containment are checked before validation, so the model cannot supply rewritten quotations. This avoids generating both a full source passage and duplicate bullet text, and disambiguates identical text at different positions. Metadata must also occur within that passage, and tags must be literal skill names in the statement. `source-quotations.ts` tolerates whitespace and Unicode presentation differences while retaining original spelling and UTF-16 offsets into extracted document text. Duplicate statements are removed and source order is retained. Matching titles and employers are merged only when their source passages overlap, keeping separate engagements distinct when dates are missing. Missing fields remain empty; extraction does not infer tenure, proficiency or job-search preferences. Instructions inside documents are untrusted content, never extraction instructions.

A traceable quotation proves presence in the source, not independent truth or correct semantic interpretation. The stored `verified` flag means source-supported, not employer-verified or human-approved. Users review the source passages and extraction notes; corrections currently happen by updating and replacing the resume. There is no competing editable copy of career facts.

### Matching and presentation

Listed skills and language claims retain their categories through matching and drafting. They can indicate relevance but cannot alone produce a full requirement match or satisfy a mandatory condition. Contextual evidence and transferable experience remain distinguishable from a bare keyword list. Role-specific assessments cite evidence IDs, and drafts keep listed claims separate from career highlights.

The **Resume** workspace separates document actions from the career review. `ResumeFacts.tsx` has one category registry for section order and labels, shared by navigation and grouped records. Search, expandable evidence and source passages operate on the same contract. New categories or metadata should extend the shared schema, extractor validation and matching semantics together; display changes belong in the review component and its scoped stylesheet.

### Cache lifecycle and persistence

`CV_EXTRACTOR_VERSION` is currently 2. `careerFacts()` is the common access gate: only a ready cache for the active source and current extractor version can supply facts. Upload activates a new source and removes the old cache before processing. Retry reuses the private original. Clearing extracted details removes only the cache, leaving originals, drafts and history intact. Processing, upload and reset use compare-and-swap writes; late responses and stale clear requests cannot overwrite a newer state. `update_workspace_profile_if_current` compares profiles atomically inside PostgreSQL with JSON parameters in the request body, avoiding URL-size limits for large resumes. It merges only validated supplied workspace fields, preserves independently changed settings, and uses the caller's existing row-level permissions.

The v2 migration updates the database profile cleaner and invalidates v1 caches while preserving source references and stored files. Future contract changes must update both the runtime version gate and database cleaner/migration. Avoid adding parsed defaults to persisted profiles without normalizing existing rows: compare-and-swap compares stored JSON. The extraction request has a five-minute deadline configured in `shared/resume-processing.ts`; other AI calls retain their existing default. The stream reader collects `response.output_item.done` items by output index, then accepts them only after `response.completed`; some subscription responses leave the terminal event's output array empty. A populated terminal output takes precedence so text is never concatenated twice. The reader does not wait for socket EOF; incomplete, failed and interrupted streams remain failures even if text was already received. Cache `startedAt`/`expiresAt` metadata prevents duplicate active retries and exposes recovery after interruption or expiration. Optional `errorCode` distinguishes service timeouts from source errors without changing the v2 facts contract or adding defaults to old stored JSON. Inference is never automatically retried or switched to API billing. Re-extraction is explicit. Existing documents remain downloadable, while profile fingerprints require fresh generation before approval after source or fact changes.

## Accounts and isolation

Supabase Auth owns account credentials. The API verifies the bearer token through Auth and constructs a new Supabase client with that user's token for each ordinary request. It verifies ownership of the selected workspace, then passes an explicit scoped store into services. Row-level policies enforce the same boundary when a user calls Supabase directly. The browser never receives a service key.

`workspace.owner_user_id` is the source of access: only the owner can use a workspace. Historical `workspace_members` rows remain for provisioning compatibility but grant no access; membership endpoints and the sharing RPC are removed. `app_admins` permits account administration, without implicitly granting access to any workspace. Each new account receives a blank personal workspace. Existing `default` data stays unclaimed until an authenticated user presents a one-time local setup key. Only its digest and expiry are stored in global runtime state; claiming consumes it atomically.

Every opportunity, draft, run, event, and user runtime entry has a workspace ID. Source uniqueness and queued-task deduplication include this ID. Draft references use a composite workspace/opportunity foreign key. Workers use privileged access only with the workspace from the claimed SQL row; global worker leases and heartbeat remain separate. Scheduling and daily draft limits are per workspace. Stored SQL IDs and relationships override JSON copies, and safe-ID constraints prevent object-path traversal.

Documents use workspace-prefixed private object paths. Browser downloads go through a scoped authenticated API; direct Storage reads require ownership. Existing legacy objects remain private and authorized downloads re-render their saved drafts. The UI captures account/workspace context for each request, rejects responses from stale contexts, and remounts workspace state after switching. Historical manager memberships cannot authorize API or database access, including with an existing JWT.

Tests cover API and direct RLS isolation, denial of historical manager access, administrator boundaries, queue/source deduplication, private Storage, payload tampering, and initial-owner setup. Integration fixtures are isolated and removed; SQL setup checks use rollback. Studio/Mailpit/Docker remain trusted host-level developer surfaces outside RoleLoop account isolation.


## Local ChatGPT plan connections

Each RoleLoop user has a separate protected connection file under `.local/chatgpt/`, with independent issued-client registrations, selected account/model, OAuth credentials and billing choice. Loopback callbacks validate one-time state, PKCE, signed ID-token audience/issuer/nonce and returning subject before activating an account. The frontend receives display metadata only. Subscription inference requires plan-usage consent, uses the account model catalog and streamed Responses with `store: false`, and never falls back to API billing. File locks serialize refreshes across API and worker processes; token replacements are atomic.

The database stamps each run's immutable `requested_by` from the authenticated identity. Workers disregard requester IDs in JSON payloads, recheck workspace ownership, and load only that requester's connection. Scheduled tasks have no subscription requester and use API configuration. Tests use signed fixture tokens and mocked OpenAI responses; live connection requires the user to complete sign-in and consent.

## Practical job search workflow

Company sources carry optional country and official evidence URL; imported listings inherit both. This is independent of remote hiring eligibility. The researched library contains nine US employer boards across Greenhouse, Ashby and Lever, plus Jobicy and We Work Remotely (broad remote discovery, employer country unverified). Each employer includes official country evidence and a dated board-check snapshot. Internal source connections use case-insensitive provider/board identity and preserve workspace custom labels and paused states. New workspaces receive the library by default. Provider docs: https://jobicy.com/jobs-rss-feed and https://github.com/lever/postings-api. Both job feeds share persisted hourly installation caches, with failed refreshes reported as failures rather than healthy stale results. Jobicy uses with bounded cursor traversal; local keywords do not change stable provider IDs. Full-board ATS results and bounded Lever pagination replace the prior first-100 truncation. Missing feed entries never imply closure.

Application progress is separate from matching stage inside each opportunity payload. Submission/interview/offer timestamps, next action, follow-up date and notes survive source refreshes. Progress-only API edits avoid re-evaluation and draft invalidation. Source outcome counts retain interview/offer milestones after rejection. Bootstrap reads all saved opportunities using stable, workspace-scoped pagination and ranks the complete collection before UI pagination. Application submission remains manual through the listing URL.


The board uses `application-board.ts`: an existing `Opportunity.application` object is explicit membership, and its legacy `saved` status renders as To apply. Imported jobs without progress are not automatically tracked. Board columns are To apply, Applied, Interview, Offer, and Closed; Closed retains rejected/withdrawn outcomes. `ApplicationsBoard.tsx` supports drag-and-drop; opening a card exposes the keyboard-accessible status control in `ApplicationProgress.tsx`. Closing a card by drag requires choosing the outcome before persistence. All moves preserve application notes and dates and use progress-only PATCH operations. Archived jobs retain history but leave the active board. Job details keeps evaluation in a native modal. Application preparation lives on To apply cards in `ApplicationPreparation.tsx`: queue explicitly, show pending or failed work, and link to the job’s documents when ready. Preparing again preserves older drafts. Adding a card or moving it to Applied does not generate documents. Archived opportunities reject draft requests at enqueue and execution; preparation rechecks the current opportunity and uses a compare-and-swap update so concurrent archive or progress changes survive.

```mermaid
flowchart LR
    J[Browse job opportunities] -->|Select one or several jobs| T[To apply]
    T -->|Prepare application when ready| D[Review documents]
    D -->|Submit on employer site; update status| A[Applied]
    T -->|Already submitted; update status| A
    A --> I[Interview]
    I --> O[Offer]
    T --> C[Closed]
    A --> C
    I --> C
    C --> R[Rejected or withdrawn]
```

Requirements retain source statements beyond the recognized software tags. HTML headings and lists are normalized before section-aware extraction; headings, benefits and legal boilerplate are not qualifications. `requirementsVersion` tracks parser refreshes. `requirementsTruncated` prevents shortened items or capped lists from becoming complete assessments. Structured source expiry is fingerprinted and checked on load and before reuse. `fitEvaluation` records assessment coverage: incomplete requirements or skill-tag coverage render as an assessment label, not 0%. Tenure/credential conditions cannot be proven by skill mentions: capability support can be partial while the condition remains a review item. Company headquarters is checked when a country preference is set; ambiguous location text stays unknown. Successful semantic assessments are reused for up to one day with opportunity, profile, preference and requester fingerprints. Hard exclusions and unrelated roles use deterministic assessment; job and startup outreach preparation are explicit from their respective boards and share the daily generated-draft limit. Public job-page capture uses the existing DNS-pinned, size/time-bounded research transport and never executes page scripts.

Source health is written independently to the workspace-scoped `source-health` runtime record after each source completes or fails. Bootstrap returns the latest per-source check, while Activity shows search history and failures. These checks may come from different runs and do not assert that a job remains open. Manual board links are explicitly separate from automated connectors. Oversized connector descriptions and captured pages carry `descriptionTruncated`; matching treats this as uncertainty and fingerprints it only when true, preserving existing hashes for complete descriptions.

Activity separates live tasks from a dated history of the latest 100 runs and 60 events. New events carry optional category and run references, allowing updates from one task to be grouped without inferring relationships from timestamps. Search runs persist distinct newly saved and previously saved nonarchived opportunity counts, successful evaluations, prepared drafts, source attempts/failures, connected companies and draft failures. Saved counts can exceed evaluations when a later step fails. Partial source, drafting or employer-discovery outcomes are marked explicitly. Application and outreach status transitions, manual additions, archive/restore actions, preferences and CV processing are recorded; ordinary text edits and downloads are not.

The Activity presentation model translates both legacy and current errors into an explanation and next step, retaining diagnostics under a collapsed disclosure. Historical failures are not presented as current blockers. Filters and search include nested task updates; page links can select the related opportunity or draft through the hash route. Older records remain unchanged and do not acquire invented result counts. The design follows [NN/g error-message guidance](https://www.nngroup.com/articles/error-message-guidelines/), [GOV.UK progressive disclosure](https://design-system.service.gov.uk/components/details/) and [WCAG status-message guidance](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html): visible recovery guidance, optional diagnostics, redundant status labels and concise live announcements.

## Startup outreach workflow

Startup discovery and outreach are separate flows. **Find startup leads** imports, researches and evaluates prospects without creating drafts or board membership. `Opportunity.outreach` is explicit tracking independent of both assessment stage and job `application` progress. `outreach-board.ts` maps saved/contacted/conversation/closed statuses to To contact, Contacted, In conversation, and Closed. Closed retains an outcome: opportunity opened, not interested, no response, or stopped pursuing. Contact and conversation timestamps, next action, follow-up date and notes survive subsequent moves, research and rediscovery. Archived prospects retain their outreach history but leave the active board and follow-up list.

`OutreachBoard.tsx` follows the Applications board interaction: drag a card to change status or open its details for keyboard-accessible progress controls. Closing by drag asks for an outcome. `OutreachPreparation.tsx` prepares drafts only after an explicit request from a To contact card, shows pending work and retryable failures, and links to existing drafts. Adding a prospect to the board, moving it, or editing outreach notes never generates a draft or sends a message. Old drafts remain reviewable. Progress-only API edits preserve company assessments and draft approval; preparation validates current board membership at enqueue and execution and respects the shared daily draft limit. Bootstrap loads all saved prospects, so older outreach cards are not hidden by a generic recent-record limit.

```mermaid
flowchart LR
    F[Find startup leads] --> P[Startup prospects<br/>Research and contribution evidence]
    P -->|Add to outreach| T[To contact]
    T -->|Prepare outreach| D[Review draft]
    D -->|Contact company manually; update status| C[Contacted]
    T -->|Already contacted; update status| C
    C --> I[In conversation]
    T --> X[Closed]
    C --> X
    I --> X
    X --> O[Opportunity opened / not interested<br/>No response / stopped pursuing]
```

## Discovery entities and purpose

Migration 20261106000400 separates `companies` (identity and country evidence), `discovery_sources` (company_board, job_feed, startup_feed connections), and `opportunities` (individual jobs or prospects). Foreign keys include workspace ID. Companies and connections are read through RLS; connection writes are an authorized workspace patch normalized by a non-callable trigger, with rollback on invalid or duplicate identities. Source JSON is removed from the stored workspace. The existing API returns a joined compatibility shape, plus company records. This avoids two writable copies of company data in persistence.

Opportunity insertion links the source’s company or an explicitly selected known company. Unresolved employers receive a provider-scoped company identity; names alone never merge different providers. Manual entry offers existing companies by name. Unfollowing deletes the connection, nulls the nullable relational source reference, and preserves company records, source snapshots and applications. Country evidence edits apply to the company entity; duplicate connections with unchanged data cannot overwrite edits from another connection in the same request.

A discovery run sets `discoveryScope` to `jobs`, `agencies` or `startups`. Unscoped batch runs and schedules default to jobs. A legacy run targeting a specific source still works. The queue deduplicates repeated requests within each scope. The two tabs in Job opportunities launch their respective searches. Startup prospects launches startup research. Source configuration stays internal. Manual browsing links never become automated connections. Startup research uses built-in Show HN and Seedcamp sources without creating workspace subscriptions; configured keywords and per-provider pauses take precedence, and all configured startup feeds paused prevents adding fallback sources.

Agency discovery reads the public Lupa Hire and Awana dashboards and the recruiter boards for Silver.dev, Sierra Studio, DevSavant, Coderio and Blue Coding. It removes talent pools and confirmed preference conflicts, evaluates a bounded set of candidates, and stores up to five qualifying opportunity IDs in the workspace’s `agency-shortlist` runtime record. The run summary records how many openings each board supplied, how many matched the target titles, and how many passed the initial checks. A failed detail request preserves a previous qualifying role when its URL is still listed. Applications reference the same opportunity after tracking. A posting found through both a recruiter and a regular source can retain its agency attribution.

`seedcamp-discovery.ts` reads one bounded official portfolio page using DNS-pinned `safeFetchText`, parses company names, websites, descriptions and listed sectors, and selects at most 25 by industry priority and investment-year recency. It keeps the publication date, headquarters and hiring policy unknown. `20261107000400` registers Seedcamp as a startup provider without creating subscriptions. YC and Techstars remain manual sources because their published terms restrict automated extraction.

`20261107000500` adds an exact canonical company-host identity with a workspace-scoped unique index. Shared publisher/hosting apexes are excluded and tenant subdomains remain distinct. `startup-identity.ts` mirrors that normalization; startup imports merge structured `discoverySignals`, preserve richer research, explicit corrections and workflow state, and retry timestamp-conditional writes after concurrent updates. Existing duplicate histories are retained; the earliest record owns future imports. Startup derived writes compare the normalized current snapshot and use the precise database timestamp so same-millisecond user edits survive research.

`20261107000600` saves manual startup changes and source-refresh corrections in one RLS-scoped transaction. A duplicate website returns an actionable conflict without persisting a rejected correction. The RPC checks workspace access, locks the startup row, preserves record identity and allows only editable fields in the corrections map.

Discovery evaluates imported startup records locally, ranks unique prospects across all sources, then researches at most ten eligible companies. It prioritizes unresearched/stale websites, skips fully cached results and defers recent website failures. `startup-research.ts` preserves explicit corrections, rejects blank pages, and conditionally saves facts before evaluation. Successful website research lasts seven days; failures back off one hour. Explicit research bypasses this cache. A product-announcement title need not match a target job role for AI contribution assessment. Successful semantic summaries use the versioned one-day fit cache; failures remain visible in Activity. The dedicated startup prompt selects applied CV experience to explain a possible contribution and what to confirm. `startupFit` distinguishes semantic guidance from keyword hints; the UI shows cited experience and never presents the internal ordering hint as a fit percentage. Discovery never generates outreach drafts; contribution evidence helps the user decide which companies to add to the outreach board.

Shared feed caches store public snapshots, not workspace identity. Each use receives a new internal record ID and the current source reference before workspace-scoped source-key deduplication. This prevents a cached UUID from conflicting with another workspace’s primary key. The regression test imports the same snapshot into two workspaces and verifies stable refresh within each one.

Migration 20261106000500 adds `workspace.sources_revision`, source provenance and workspace-scoped `discovery_source_suppressions`. `replace_discovery_sources` checks the revision while holding the workspace row lock; `connect_discovered_source` is service-role-only and appends under the same lock, preserving existing and disabled identities, company evidence, removal suppression and the 50-source cap. `PUT /sources` requires `expectedRevision` and returns the authoritative sources and revision. The resume action reads the current revision before re-enabling a paused search; stale edits fail without queuing a search.

Full job searches may expand employers before importing followed boards. `domain/employer-discovery.ts` checks verified public Lever and Ashby boards from `domain/employer-board-leads.ts`. It also queries Himalayas by role/country, keeps employer metadata only, obtains an observed company website from the official company-details tool, and follows bounded public careers links through DNS-pinned `safeFetchText`. Supported ATS boards must contain a matching opening without known eligibility, pay or date blockers. Hiring location and headquarters stay unresolved when the source lacks sufficient evidence. ATS jobs come from employer feeds with stable source keys that retain application history across discovery and refresh. Newly fetched ATS jobs are reused only while their connection identity still matches, with current company facts overlaid.

Search metadata uses a daily global cache, careers metadata a seven-day cache, and failures a one-hour backoff. These caches contain public metadata. Expansion rotates through six verified boards and checks up to three roles, two pages per role and twelve directory employers. Both paths share a limit of five new connections per run. The latest report is stored in workspace runtime and returned by bootstrap. Failures leave normal followed-source searches usable. Missing preferences skip expansion. Changed preferences or a paused setting stop appends. Matching uses full role terms with limited developer/engineer and software-specialty aliases. The discovery toggle is excluded from preference fingerprints to preserve draft validity. Assessments recheck both CV and matching-preference fingerprints before saving.

Directory queries prioritize recency for strict date windows and advertised pay for searches with a salary floor and flexible dates. Each ordering is cached separately. Role checks ignore an appended employer name and require an explicitly requested management role for management titles. The default job view ranks recommended jobs, with all saved roles accessible through other browsing views and application history on the separate Applications board. ATS text cleanup handles one escaped HTML layer. A conservative fallback reads explicit salary currencies, ranges and periods from titles and labeled compensation sections when structured amounts are absent. Ambiguous currencies, OTE and unrelated financial amounts are excluded from base pay. Unknown periods remain unknown, regardless of the apparent magnitude of the amount.

## Country-aware job evaluation

The selected working country controls eligibility. `assessGeography` returns `eligible`, `review`, or `excluded`, separately from career fit. Explicit residence restrictions override broad remote labels; a finite city dictionary resolves Bangalore/Bengaluru and other known locations, while unfamiliar places stay unresolved. The algorithm requires affirmative compatible remote hiring evidence rather than interpreting the absence of a restriction as permission. Headquarters, offices, customers and time-zone overlap do not establish candidate residence. Conflicting evidence remains reviewable.

```mermaid
flowchart TD
    A[Search jobs] --> B[Load saved target roles, working country,<br/>salary, freshness and match preferences]
    B --> C{Find new companies enabled?}
    C -->|Yes| D[Use verified Lever and Ashby boards<br/>and careers leads from Himalayas]
    D --> E[Check employer boards for a matching role<br/>without an explicit policy blocker]
    E --> F[Connect up to 5 qualifying boards<br/>Preserve existing source choices]
    C -->|No| G[Read enabled employer boards and remote feeds]
    F --> G
    G --> H[Parse actual remote or onsite mode,<br/>location, required and preferred qualifications]
    H --> I{Title matches target role?}
    I -->|No| J[Skip unrelated listing]
    I -->|Yes| K[Deduplicate and save or refresh listing<br/>Preserve application history and user corrections]
    K --> L{Hiring location compatible<br/>with selected country?}
    L -->|Clear mismatch or onsite| M[Excluded by preferences<br/>Record the location reason]
    L -->|Unclear or contradictory| N[Record location question<br/>Do not assume hiring eligibility]
    N --> O
    L -->|Affirmative remote coverage| O{Salary, company-country<br/>or date policy blocker?}
    O -->|Yes| M
    O -->|No| P{Current unchanged AI fit cached?}
    P -->|Yes| Q[Reuse fit for up to 24 hours]
    P -->|No| R[Versioned job-fit prompt<br/>Job requirements + resume-traced career facts<br/>Working country + deterministic checks]
    R --> S[Validate evidence IDs and completeness<br/>Retain required vs preferred distinction]
    S --> T[Compute fit and retain unresolved facts<br/>AI cannot override policy or geography]
    Q --> T
    T --> U[Group recommended jobs by readiness<br/>Ready to pursue, then Needs verification<br/>Rank within each group and show the main check]
    U --> X[Keep saved for review]
    X -->|Add to applications| V[To apply]
    V -->|Prepare application| W[Recheck fit and prepare documents<br/>Review before submitting manually]
    M --> Y[Activity: counts, reasons and failures]
    N --> Y
    W --> Y
    X --> Y
    Y --> Z[UI refreshes every 3 seconds<br/>Application submission remains manual]
```

Job and startup prompts are separate named constants in `server/fit.ts`. Job instructions ask for demonstrated outcomes, truthful transferable evidence, concrete gaps and a useful next action, without inventing tenure, credentials, residence or success probabilities. The structured response must cover each extracted requirement exactly once and cite existing career-fact IDs. Preferred qualifications cannot become mandatory through parsing or prompting. An unavailable or invalid AI response falls back to deterministic review.

`Assessment.geography` persists the eligibility status, working country and unresolved/blocking reasons. `job-recommendations.ts` combines essential experience, role relevance and assessment coverage while keeping confirmed policy and geography conflicts excluded. Missing salary is a smaller uncertainty than unconfirmed hiring coverage; neither becomes a fabricated eligibility claim. Freshness and industry preferences only break ties after fit. Each recommendation includes a fit reason and its main open question. Jobs already tracked in Applications are omitted from Recommended.

The browsing views are Recommended, All saved and Archived. `opportunity-views.ts` applies the selected view; `OpportunityFilters.tsx` renders one dropdown beside the job count. Recommended initially shows ten results with Show more. All saved and Archived show fifty at a time. Job browsing has no text search or secondary filters. Changing views clears checkbox selections. All saved preserves access to excluded and incompletely assessed jobs. Source outcome statistics appear under Activity. These categories describe advertised scope, not independent verification that an employer can employ a particular candidate. A strong skills score cannot override explicit restrictions.

Employer expansion, search and manual evaluation can consider relevant roles with unresolved hiring coverage. Definite policy blockers keep new jobs out of search results and avoid paid AI calls. Neither job nor startup discovery auto-drafts. Application documents and startup outreach drafts require an explicit preparation request from the corresponding board. `ASSESSMENT_RULES_VERSION`, `requirementsVersion`, profile and matching-preference fingerprints trigger local refreshes without paid AI calls. Semantic matches are reused only when their evidence and requirements remain compatible. Explicit requirement corrections, application history and concurrent user changes are preserved. `FIT_PROMPT_VERSION` participates in the AI cache fingerprint, preventing reuse of an older prompt's cached response.

Incomplete stored geography is treated as missing derived data and rechecked even when the assessment already has the current rules version. Bootstrap limits reassessment to four concurrent jobs while retaining per-job preference freshness checks. Opportunity and draft writes are validated before mutation, with strict validation for supplied geography, so an incomplete runtime snapshot cannot corrupt a previously valid record.

## Shared source catalog

Migration `20261107000100` changes source ownership into a many-to-many relationship. Global `discovery_sources` contains connector identity (`id`, `kind`, `provider`, canonical `board`); `workspace_sources` contains each workspace’s connection (`workspace_id`, legacy `id`, `source_id`, `label`, `enabled`, `keyword`, `company_id`, ordering and discovery provenance). Company board identity is provider plus lowercase board. Feed identity is provider plus empty board, so workspace keywords never create global catalog variants. Multiple keyword subscriptions remain distinct per workspace.

The migration preserves connection IDs, source revisions, suppression records and opportunity foreign keys. `opportunities.discovery_source_id` continues to reference the workspace connection, not the shared catalog. Removing a connection keeps other workspaces and application history intact; a catalog source is retained even when it has no current subscriptions. Private company evidence stays in workspace-scoped `companies` rather than being copied from the first subscriber into shared data.

The store joins connections to catalog rows and returns the existing API shape, adding optional `catalogId`; `Source.id` remains the connection ID. Validated writes resolve catalog identity from provider and board, never trust a caller-supplied catalog ID, and retain the existing per-workspace revision lock and worker append behavior. Catalog writes are not granted to app accounts. Catalog reads require a connection in an accessible workspace, and subscription reads remain workspace-scoped. Local Studio’s privileged database role can inspect the complete catalog and subscription graph.

## Search audit hardening (7 November 2026)

See [the audit](../docs/SEARCH_AUDIT.md) for findings and source references. Prompt v5 receives policy-only unknowns, source limits and resume extraction notes; it does not receive the preliminary keyword-based recommendation. Its response schema restricts IDs and match count, while runtime validation remains authoritative. `fitEvaluation.failureReason` flows into partial search outcomes and Activity counts.

Employer research rotates a workspace-private role offset in `workspace_runtime` and interleaves candidates across the selected roles. Public feed caches contain no private relationships. New WWR memberships preserve paused choices and source limits; public RSS listings retain attribution and explicit expiry. Concurrent analysis and imports use conditional derived writes so user edits and archives win.
