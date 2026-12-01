import { Suspense } from "react";
import type { AppLocale } from "../../../../i18n/messages";
import { timelineMessages } from "../../../../lib/timeline-messages";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";

import { fetchTimelinePage } from "./actions";
import { Timeline } from "./timeline";
import { loadPlanningTimeline } from "../../../../lib/planning-service";
import { AppShell } from "../../../../components/app-shell";
import { WorkspaceUnavailable } from "../../../../components/workspace-unavailable";
import { getAuth } from "../../../../lib/auth";
import { weddingLocale } from "../../../../lib/wedding-messages";
import { loadWeddingShellForActor } from "../../../../lib/wedding-service";
import { resolveWeddingShellNavigation } from "../../../../lib/workspace-navigation";

export const dynamic = "force-dynamic";

export default async function WeddingTimelinePage({
  params,
  searchParams,
}: {
  readonly params: Promise<{ readonly weddingId: string }>;
  readonly searchParams: Promise<{ readonly locale?: string }>;
}) {
  const weddingId = z.uuidv7().safeParse((await params).weddingId);
  if (!weddingId.success) notFound();
  const locale = weddingLocale((await searchParams).locale);
  const localeQuery = locale === "en" ? "" : `?locale=${locale}`;
  const session = await getAuth().api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session) {
    redirect(
      `/sign-in?next=${encodeURIComponent(`/weddings/${weddingId.data}/timeline${localeQuery}`)}`,
    );
  }
  let navigation;

  try {
    const loaded = await loadWeddingShellForActor({
      actorId: session.user.id,
      weddingId: weddingId.data,
    });
    if (!loaded) throw new Error("unavailable");
    navigation = resolveWeddingShellNavigation({
      actorId: session.user.id,
      weddingId: weddingId.data,
      membership: loaded.current.membership,
      workspaces: loaded.workspaces,
      requestedPath: `/weddings/${weddingId.data}/timeline`,
      locale,
    });
  } catch {
    return <WorkspaceUnavailable kind="wedding" locale={locale} />;
  }
  return (
    <AppShell model={navigation}>
      <Suspense
        fallback={
          <p role="status" lang={locale}>
            {timelineMessages[locale].loading}
          </p>
        }
      >
        <TimelineContent
          actorId={session.user.id}
          weddingId={weddingId.data}
          locale={locale}
        />
      </Suspense>
    </AppShell>
  );
}

async function TimelineContent({
  actorId,
  weddingId,
  locale,
}: {
  actorId: string;
  weddingId: string;
  locale: AppLocale;
}) {
  const timeline = await loadPlanningTimeline({
    actorId,
    weddingId,
    locale,
  }).catch(() => null);
  if (!timeline)
    return (
      <p role="alert" lang={locale}>
        {timelineMessages[locale].loadError}
      </p>
    );
  return (
    <Timeline
      key={weddingId}
      weddingId={weddingId}
      loadPage={fetchTimelinePage.bind(null, weddingId, locale)}
      data={timeline}
      locale={locale}
    />
  );
}
