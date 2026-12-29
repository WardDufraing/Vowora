import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { AppShell } from "../../../../../components/app-shell";
import { WorkspaceUnavailable } from "../../../../../components/workspace-unavailable";
import { getAuth } from "../../../../../lib/auth";
import { weddingLocale } from "../../../../../lib/wedding-messages";
import { weddingSessionTag } from "../../../../../lib/wedding-session-tag";
import { loadWeddingShellForActor } from "../../../../../lib/wedding-service";
import { resolveWeddingShellNavigation } from "../../../../../lib/workspace-navigation";
import { DecisionBoard } from "../board";
import { DecisionRecord } from "../record";

export const dynamic = "force-dynamic";
export default async function DecisionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ weddingId: string; record?: string[] }>;
  searchParams: Promise<{ locale?: string }>;
}) {
  const { weddingId: raw, record = [] } = await params;
  const id = z.uuidv7().toLowerCase();
  const wedding = id.safeParse(raw);
  const create = record.length === 1 && record[0] === "new";
  const target = record.length && !create ? id.safeParse(record[0]) : undefined;
  if (
    !wedding.success ||
    record.length > 2 ||
    (record.length === 2 && record[1] !== "edit") ||
    (target && !target.success)
  )
    notFound();
  const weddingId = wedding.data;
  const locale = weddingLocale((await searchParams).locale);
  const path = "/weddings/" + weddingId + "/decisions";
  const session = await getAuth().api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session)
    redirect(
      "/sign-in?next=" +
        encodeURIComponent(
          [path, ...record].join("/") +
            (locale === "en" ? "" : "?locale=" + locale),
        ),
    );
  const actorId = session.user.id;
  const shell = await loadWeddingShellForActor({ actorId, weddingId }).catch(
    () => undefined,
  );
  if (!shell) return <WorkspaceUnavailable kind="wedding" locale={locale} />;
  let navigation;
  try {
    navigation = resolveWeddingShellNavigation({
      actorId,
      weddingId,
      membership: shell.current.membership,
      workspaces: shell.workspaces,
      requestedPath: path,
      locale,
    });
  } catch {
    return (
      <WorkspaceUnavailable kind="item" weddingId={weddingId} locale={locale} />
    );
  }
  const tag = weddingSessionTag(session.session.id, weddingId);
  const scope = { weddingId, locale, tag };
  return (
    <AppShell model={navigation}>
      <div
        className="decisions"
        lang={locale}
        key={[tag, locale, ...record].join("/")}
      >
        {target ? (
          <DecisionRecord
            scope={scope}
            id={target.data}
            editing={record.length === 2}
          />
        ) : (
          <DecisionBoard scope={scope} create={create} />
        )}
      </div>
    </AppShell>
  );
}
