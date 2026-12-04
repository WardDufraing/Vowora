import { and, sql, type SQL } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { WeddingDatabase } from "./weddings.js";
import {
  starterCatalog,
  suggestedPhases,
  starterLabel,
  type PlanningLocale,
} from "./planning-templates.js";

export interface TimelineFilters {
  kind?: "task" | "milestone";
  status?: string;
  owner?: string;
  from?: string;
  to?: string;
  search?: string;
  taskPhases?: string[];
  milestonePhases?: string[];
  recordId?: string;
  linkedTo?: string;
  section?: "items" | "phases" | "trash" | "owners" | "task_phases";
}
export interface TimelinePosition {
  bucket: number;
  day: string;
  rank: number;
  stamp: string;
  id: string;
}
const pageSize = 25;

export async function timelinePage<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  input: {
    actorId: string;
    weddingId: string;
    workspace: boolean;
    canEdit: boolean;
    today: string;
    locale: PlanningLocale;
    filters: TimelineFilters;
    after?: TimelinePosition;
  },
) {
  const { weddingId, filters: f, workspace, actorId, locale } = input;
  const section = f.section ?? "items";
  const terms: SQL[] = [];
  if (f.kind) terms.push(sql`kind=${f.kind}`);
  if (f.status) terms.push(sql`status=${f.status}`);
  if (f.owner)
    terms.push(
      sql`kind='task' AND ${f.owner === "none" ? sql`owner IS NULL` : sql`owner=${f.owner}::uuid`}`,
    );
  if (f.from) terms.push(sql`i.day>=${f.from}::date`);
  if (f.to) terms.push(sql`i.day<=${f.to}::date`);
  if (f.recordId) terms.push(sql`i.id=${f.recordId}::uuid`);
  if (f.linkedTo)
    terms.push(
      sql`kind='task' AND EXISTS (SELECT 1 FROM milestone_task_links l WHERE l.wedding_id=${weddingId} AND l.milestone_id=${f.linkedTo}::uuid AND l.task_id=i.id AND ${workspace})`,
    );
  if (f.taskPhases?.length || f.milestonePhases?.length) {
    const choices = (kind: string, phases: string[] | undefined) =>
      phases?.length
        ? sql`(kind=${kind} AND coalesce(phase::text,'none') IN (${sql.join(
            phases.map((id) => sql`${id}`),
            sql`,`,
          )}))`
        : sql`false`;
    terms.push(
      sql`(${choices("task", f.taskPhases)} OR ${choices("milestone", f.milestonePhases)})`,
    );
  }
  if (f.search) {
    const localized = starterCatalog.map(
      (e) =>
        sql`WHEN receipt.entry_key=${e.key} AND i.title=${e.title} THEN ${starterLabel(e.title, e.key, locale)}`,
    );
    if (section === "phases") {
      for (const name of suggestedPhases)
        localized.push(
          sql`WHEN receipt.entry_key=${"topic:" + name} AND i.title=${name} AND i.kind='suggested_phase' THEN ${starterLabel(name, "topic:" + name, locale)}`,
        );
    }
    terms.push(
      sql`strpos(lower(CASE ${sql.join(localized, sql` `)} ELSE i.title END),lower(${f.search}))>0`,
    );
  }
  const taskScope = workspace
    ? sql`true`
    : sql`EXISTS (SELECT 1 FROM wedding_memberships wm WHERE wm.wedding_id=t.wedding_id AND wm.id=t.owner_membership_id AND wm.actor_id=${actorId})`;
  const source =
    section === "items"
      ? sql`
    SELECT t.id,'task'::text kind,t.title,t.status,t.phase_id phase,t.owner_membership_id owner,t.due_date AS day,t.created_at FROM planning_tasks t WHERE t.wedding_id=${weddingId} AND t.lifecycle='active' AND ${taskScope}
    UNION ALL SELECT id,'milestone',title,status,phase_id,NULL,planned_date,created_at FROM planning_milestones WHERE wedding_id=${weddingId} AND lifecycle='active' AND ${workspace}`
      : section === "owners"
        ? sql`
        SELECT m.id,'owner'::text kind,u.name title,NULL::text status,NULL::uuid phase,NULL::uuid owner,NULL::date AS day,m.created_at
        FROM wedding_memberships m JOIN auth_user u ON u.id=m.actor_id
        WHERE m.wedding_id=${weddingId} AND EXISTS (SELECT 1 FROM planning_tasks t WHERE t.wedding_id=m.wedding_id AND t.owner_membership_id=m.id AND t.lifecycle='active' AND ${taskScope})`
        : section === "task_phases"
          ? sql`
        SELECT p.id,'task_phase'::text kind,p.name title,NULL::text status,NULL::uuid phase,NULL::uuid owner,NULL::date AS day,p.created_at
        FROM task_phases p WHERE p.wedding_id=${weddingId} AND EXISTS (SELECT 1 FROM planning_tasks t WHERE t.wedding_id=p.wedding_id AND t.phase_id=p.id AND t.lifecycle='active' AND ${taskScope})`
          : section === "phases"
            ? sql`
    SELECT id,CASE WHEN kind='suggested' THEN 'suggested_phase' ELSE 'phase' END kind,name title,status,NULL::uuid phase,NULL::uuid owner,NULL::date AS day,created_at FROM milestone_phases WHERE wedding_id=${weddingId} AND status<>'trashed' AND ${workspace}`
            : sql`
    SELECT id,'milestone'::text kind,title,status,NULL::uuid phase,NULL::uuid owner,NULL::date AS day,trashed_at created_at FROM planning_milestones WHERE wedding_id=${weddingId} AND lifecycle='trashed' AND ${input.canEdit}
    UNION ALL SELECT id,'phase',name,status,NULL,NULL,NULL,trashed_at FROM milestone_phases WHERE wedding_id=${weddingId} AND status='trashed' AND ${input.canEdit}`;
  const a = input.after;
  const result = await db.execute(sql`
    WITH items AS (${source}), ranked AS (
      SELECT i.id,kind,i.title,
        CASE WHEN kind='task' AND status='complete' THEN 3 WHEN i.day IS NULL THEN 2 WHEN i.day<${input.today}::date THEN 1 ELSE 0 END bucket,
        coalesce(i.day::text,'') AS day,coalesce(array_position(o.record_ids,i.id),2147483647) rank,
        to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') stamp
      FROM items i LEFT JOIN timeline_day_orders o ON o.wedding_id=${weddingId} AND o.day=i.day
      ${f.search ? sql`LEFT JOIN planning_starter_entries receipt ON receipt.wedding_id=${weddingId} AND receipt.record_id=i.id` : sql``}
      WHERE ${and(...terms) ?? sql`true`}
    ), neighbors AS (
      SELECT ranked.*,
        lag(id) OVER date_order AS previous,lead(id) OVER date_order AS following
      FROM ranked WINDOW date_order AS (PARTITION BY bucket,day ORDER BY rank,stamp,id)
    ) SELECT * FROM neighbors ${a ? sql`WHERE (bucket,day,rank,stamp,id)>(${a.bucket},${a.day},${a.rank},${a.stamp},${a.id}::uuid)` : sql``}
    ORDER BY bucket,day,rank,stamp,id LIMIT ${pageSize + 1}`);
  const rows = (
    result as unknown as {
      rows: Array<
        TimelinePosition & {
          kind: string;
          title: string;
          previous: string | null;
          following: string | null;
        }
      >;
    }
  ).rows;
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  return {
    ids: page.map((row) => row.id),
    neighbors: new Map(
      page.map((row) => [
        row.id,
        { previous: row.previous, following: row.following },
      ]),
    ),
    options:
      section === "owners" || section === "task_phases"
        ? page.map(({ id, title }) => ({ id, name: title }))
        : [],

    next:
      rows.length > pageSize && last
        ? {
            bucket: last.bucket,
            day: last.day,
            rank: last.rank,
            stamp: last.stamp,
            id: last.id,
          }
        : null,
  };
}
