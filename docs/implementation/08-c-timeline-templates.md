# 08-c — Timeline views and reusable templates

Branch `feat/08-c-timeline-templates` starts at integrated main `da9f3c6`. The owner waived the final independent re-review for 08-b PR #90 and authorized its merge. Its last bounded-query change was not independently re-reviewed. The waiver is specific to #90.

## Scope

The authenticated Timeline destination combines milestone and task dates in wedding-local time. The chronological view supports title search, date/owner/status/type filters, separate multi-select task and milestone phases, a contextual calendar date selector, undated items, collapsed Past and Completed sections, and shared same-day ordering with keyboard and drag controls. Milestone details display accessible linked tasks and timeline editors can manage links. Labels and confirmation flows cover EN/NL/FR/DE.

The planning database adapter checks membership and record permissions and reads a consistent snapshot. Scoped members receive their assigned tasks only. Existing CSRF-protected REST/OpenAPI mutation contracts handle same-day ordering, milestone links, applying the starter plan, reviewing suggested dates and requesting permanent deletion. Phase trash checks the previewed count against the actual assignment changes inside its transaction. Early deletion of a trashed milestone or custom phase requires explicit confirmation, current record version and an unexpired thirty-day trash window. A unique receipt, audit fact and outbox request commit together. Lifecycle task 20-a must revalidate tenant, target, version and trash generation before executing a request. The UI reports a requested deletion.

Wedding creation initializes the seven approved milestone topics and the six approved starter suggestions. Versioned template receipts prevent duplicates, resurrection and rewriting customized records. Tasks can be undated. Milestones are drafted until a wedding date exists. Changing a wedding date preserves existing record dates and offers explicit per-record date previews and resets. The implementation supports repeat application in an authorized workspace. Organization authoring and publishing belong to 18-c, dashboard cards to 17-a, and final deletion to 20-a.

## Approved starter catalog

On 2026-11-30 the owner approved these six version-one entries and their calendar-day offsets. The three milestones use Venue, Guest List and Final Preparations respectively. The tasks start unassigned and have no milestone-topic assignment. Shared editable records store the approved English titles. The timeline displays untouched suggestions and suggested phase labels in the viewer’s language (EN/NL/FR/DE), while preserving custom record titles and phase names. An existing workspace with no starter receipts can apply the plan explicitly; editing settings alone does not initialize it.

| Kind | Suggested title | Offset |
| --- | --- | ---: |
| Task | Shortlist venues | −365 |
| Task | Draft the guest list | −180 |
| Task | Prepare invitations | −90 |
| Milestone | Venue confirmed | −270 |
| Milestone | Guest list confirmed | −120 |
| Milestone | Final arrangements reviewed | −14 |

## Traceability

Product §4.4, DEC-193, DEC-270, DEC-282 (dashboard projection only), DEC-548–565, DEC-569–571, DEC-584–585, DEC-593–607, DEC-614–626, ONB-003. DEC-628–646 dashboard presentation remains with 17-a. ARCH-026 covers version-bound edits. ARCH-039 covers the atomic outbox. UI-029/030 govern adaptive chronological lists and contextual calendar selection.

## Migration and rollback

The additive 0011 migration introduces wedding-scoped day order, immutable deletion-request receipts, starter provenance, and milestone/task links with composite same-wedding keys. Runtime grants are recorded in the migration manifest. A separate migration agent owns all persistent applies and verification. Roll back application code while retaining the additive tables. Destructive database rollback requires owner approval. No deployment or provider configuration is included.

## Verification

All database executions target locally created disposable PostgreSQL 17 databases. Implementation and review credit attribution are unavailable. Exact final checks and independent review are tracked in the PR and brief.

- Workspace `vitest run`: 391/391 unit/component tests. The timeline includes Dutch calendar entry and explicit deletion/phase-count confirmation coverage.
- `vitest run --config vitest.integration.config.ts` in database: 53/53, including two-connection starter application, custom date preservation, same-wedding links, scope-filtered reads, stale day ordering, exact phase counts and idempotent lifecycle handoff. In web: 2 passed, 2 Redis-dependent cases skipped without the optional Redis test URL.
- `vitest run --config vitest.persistent.config.ts`: 9/9 using another disposable local PostgreSQL database. Drizzle check, schema drift, migration safety (12 files), and the exact grants manifest passed.
- `turbo run lint --force`: 6/6. `turbo run typecheck --force`: 8/8. `tsc -p tsconfig.test.json --noEmit` passed. `turbo run build --force`: 5/5. Policy/tooling/workspace tests: 38/38. Production HTTP smoke: 1/1.
- Production-build Chromium suite: product 33/33 (including a Dutch keyboard and axe test at 360 and 1280 pixels); marketing 26/26. Local automation used the existing workspace pnpm command shim and system Chromium.

- Approved-catalog verification on 2026-11-30: full disposable PostgreSQL integration suite 56/56. The new cases create dated and undated weddings through the bootstrap command, cover the first date update, validate all six fixed offsets and three milestone topics, exercise repeat application and all supported locales, and preserve same-name custom records.

## Independent review and corrections

The fresh read-only reviewer `/root/implement_08_c/review_08_c` examined 1071d86 and reported six findings before its session ended. It reproduced missing starter creation facts, a same-day reentry ordering error, a multi-megabyte payload for 500 long descriptions, a phase trash/assignment race on separate connections, and a spurious link event for a no-op. It also identified the language mismatch on the portaled dialog. The findings were recorded on [PR #91](https://github.com/WardDufraing/Vowora/pull/91).

The corrected implementation emits the ordinary per-record audit/outbox facts in the materialization transaction, locks eligible phases while assigning them, preserves version and history for redundant link requests, appends items reentering a date, and declares the dialog language on the portal. The timeline now fetches 25 rows at a time, filters in SQL under the member's current scope, and signs the continuation position against the actor, wedding, locale, filter set, permission version and wedding-local date. It pages trash/phase management, offers task search for linking, and limits each initial linked-task preview to eight while providing the full count and a paged list. Day reordering accepts a relative move between authorized same-day items. New tests exercise both transaction orderings, replay-safe creation facts, no-op mutations, bounded pages, filtered continuation, date reentry, and the localized portal. The corrected implementation was pushed as 3e2254b.


On 2026-12-04 the independent reviewer `review_corrected_08c` requested three corrections on 3e2254b. It reproduced missing choices beyond the first page, unavailable move controls between items 25 and 26, and PostgreSQL deadlock 40P01 when editing a milestone during phase trash. The reviewer ran 22 planning integration tests and 7 timeline component and cursor tests on that commit.

Filter choices now have independent, permission-scoped search and pagination. The timeline retains selected owners and phases across record pages and management views. PostgreSQL derives same-day neighbors over the full authorized, filtered record set before limiting the page. Keyboard moves use those IDs and the existing day-version guard. Milestone updates acquire their phase lock before the milestone row lock, matching the phase trash trigger. Regression tests exercise both transaction orderings, helpers’ limited visibility, remote filter selections, and moves in both directions across a 25-row boundary.

The hosted marketing job's production audit on 3e2254b reported two high/critical advisories against transitive cross-spawn 7.0.6. The lockfile resolves the existing ESLint range to 7.1.0, which fixes both advisories. The frozen lockfile passes pnpm supply-chain verification.

Local verification after these corrections passed 396 unit/component tests, 62 disposable PostgreSQL integration tests, the test TypeScript build, repository ESLint, Prettier, and the high-severity production audit. The audit still reports three moderate advisories. The PR records the independent verdict and hosted checks for its final head.

On 2026-12-08 the fresh read-only reviewer `final_review_08c` independently confirmed the nine corrections on 750e68f and passed the review with one low-severity finding. Its 25 planning integration tests and 10 component/cursor tests passed. It verified all seven hosted checks on that head and relied on hosted CI for browser and accessibility coverage.

The reviewer reproduced a milestone displaying the English suggested phase name when 50 custom phases placed it outside the initial selection list. Milestone rows now use their joined phase kind, scoped starter provenance and the viewer's locale, independently of the phase picker. A regression in the real-bootstrap integration test first reproduced the incorrect Dutch label, then checks the off-page assignment in Dutch, French and German. The existing English and custom-title assertions remain in that test. The final review confirmation, hosted checks and owner gate are recorded on [PR #91](https://github.com/WardDufraing/Vowora/pull/91).

The independent reviewer verified the localization regression on 64bf080 using disposable PostgreSQL 17 and returned a passing verdict with zero outstanding findings. The hosted marketing workflow passed the full test suite on that commit, then reported a new high-severity cross-spawn advisory, GHSA-w3gc-668g-rf8f, in its final audit. The follow-up lockfile change selects the compatible 7.1.1 patch within ESLint’s existing range. The package dependency ranges and Node engine requirement are unchanged.
