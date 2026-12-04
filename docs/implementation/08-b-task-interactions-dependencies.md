# 08-b — Task interactions and dependencies

## Scope and decisions

Branch: `feat/08-b-task-interactions-dependencies`, based on owner-merged 08-a `main` `3e432f2`.

This slice extends the permission-aware task core with simple ordered checklists, optional collaborators, optional non-blocking prerequisite links, wedding-local overdue signals, optional reminder facts, and task activity history. Dependencies remain planning context under DEC-195/272: they never prevent work or completion and do not implement DEC-092's separate essential-prerequisite workflow. Dashboard rendering and five-second Undo remain downstream milestone-17 work; reminder delivery remains milestone 16.

Implemented sources: Product §4.4; DEC-194–195, DEC-265–269, DEC-271–279, DEC-282 and the data/interaction contracts needed by DEC-628–646; ARCH-026 and ARCH-039.

## Implementation

- `packages/database/src/schema.ts`, `drizzle/0010_youthful_sebastian_shaw.sql`: additive checklist, collaborator and dependency records, reminder date, same-wedding composite foreign keys, cycle prevention, archived-parent interaction immutability, and a tenant/subject/order-aligned activity index.
- `packages/database/src/planning.ts`: validated interaction reconciliation, submitted-checklist completion confirmation, wedding-local overdue calculation, serialized cycle-safe dependency writes, reminder/audit/outbox facts, scoped prerequisite visibility, and bounded per-task activity history.
- `packages/contracts/src/index.ts` and planning record route: typed request/response/OpenAPI fields and a distinct safe confirmation-required response.
- `packages/database/src/persistent-migrations.ts`: exact least-privilege runtime grants plus trigger/function manifest verification for the new tables and guards.

## Verification

All PostgreSQL checks used disposable local PostgreSQL 17 databases ending in `_test`. No persistent environment was accessed.

- Unit/component: 386/386 passed; focused planning routes: 7/7 passed.
- Planning PostgreSQL integration: 13/13 passed, including assigned-scope privacy, submitted checklist confirmation, raw archived-child denial, sequential cycles, concurrent opposite-edge serialization, and independently capped activity history.
- Full database integration: 50/50 passed.
- Persistent migration workflow: 9/9 passed on a separate disposable database, including exact grants, raw-role guards and manifest drift detection.
- Workspace lint and typecheck passed; policy/quality 22/22 and boundaries/tooling 16/16 passed using a private command shim because the restored cloud `node_modules` records a deleted temporary pnpm store.
- Uncached production build passed 5/5 tasks; production smoke passed 1/1; product Chromium passed 31/31 and marketing Chromium passed 26/26.
- Drizzle check passed. Drift, additive safety and final formatting are rerun at the review head.

## Migration and rollback

Migration `0010_youthful_sebastian_shaw.sql` is additive. It adds three task-interaction tables, one nullable task reminder date, tenant-bound keys/indexes and fixed-search-path invoker triggers. The application rollback is to revert feature code while leaving additive records unused. Any destructive schema rollback requires a separate owner-approved migration. A separate migration agent owns persistent staging/production apply and verification.

## Review and owner actions

Draft PR #90 received an independent read-only review at `2132cac`. Its two medium findings (create-checklist contract mismatch and global activity-history limiting) and one low OpenAPI finding were fixed with regression coverage. The fresh rereview at `829c4ae` verified those corrections and identified unbounded work inside the otherwise correct per-task activity cap; that query now uses a bounded lateral lookup backed by a matching index, with explicit tenant and subject-type contaminant tests. A different fresh reviewer must re-check this material fix before owner merge. No deployment, provider configuration or persistent migration is part of this task.

2026-11-29 — Owner waived further review and authorized merge of [PR #90](https://github.com/WardDufraing/Vowora/pull/90). Integrated main is `da9f3c6`. The final bounded-query fix at `7f4c587` did not receive independent re-review. This waiver applied only to 08-b.
