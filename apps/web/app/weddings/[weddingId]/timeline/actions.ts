"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { getAuth } from "../../../../lib/auth";
import { loadPlanningTimeline } from "../../../../lib/planning-service";
import {
  timelineFiltersSchema,
  type TimelineQuery,
} from "../../../../lib/timeline-query";
import { appLocales, type AppLocale } from "../../../../i18n/messages";

export async function fetchTimelinePage(
  weddingId: string,
  locale: AppLocale,
  filters: TimelineQuery,
  cursor?: string,
) {
  const id = z.uuidv7().parse(weddingId);
  const session = await getAuth().api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session) throw new Error("Timeline unavailable");
  return loadPlanningTimeline({
    actorId: session.user.id,
    weddingId: id,
    locale: z.enum(appLocales).parse(locale),
    filters: timelineFiltersSchema.parse(filters),
    cursor,
  });
}
