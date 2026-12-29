import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { AppShell } from "../../../../components/app-shell";
import { WorkspaceUnavailable } from "../../../../components/workspace-unavailable";
import { getAuth } from "../../../../lib/auth";
import { weddingSessionTag } from "../../../../lib/wedding-session-tag";
import { weddingLocale } from "../../../../lib/wedding-messages";
import { loadWeddingShellForActor } from "../../../../lib/wedding-service";
import { resolveWeddingShellNavigation } from "../../../../lib/workspace-navigation";
import { Guests } from "./guests";

export const dynamic = "force-dynamic";
export default async function GuestsPage({
  params,
  searchParams,
}: {
  params: Promise<{ weddingId: string }>;
  searchParams: Promise<{ locale?: string; group?: string }>;
}) {
  const parsed = z
    .uuidv7()
    .toLowerCase()
    .safeParse((await params).weddingId);
  if (!parsed.success) notFound();
  const weddingId = parsed.data;
  const locale = weddingLocale((await searchParams).locale);
  const rawGroup = (await searchParams).group;
  const group = z.uuidv7().toLowerCase().safeParse(rawGroup).data;
  const requestedPath = `/weddings/${weddingId}/guests`;
  const session = await getAuth().api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session) {
    const query = new URLSearchParams();
    if (group) query.set("group", group);
    if (locale !== "en") query.set("locale", locale);
    redirect(
      "/sign-in?next=" +
        encodeURIComponent(requestedPath + (query.size ? "?" + query : "")),
    );
  }
  const actorId = session.user.id;
  const shell = await loadWeddingShellForActor({ actorId, weddingId }).catch(
    () => undefined,
  );
  if (!shell) return <WorkspaceUnavailable kind="wedding" locale={locale} />;
  if (rawGroup !== undefined && !group)
    return (
      <WorkspaceUnavailable kind="item" weddingId={weddingId} locale={locale} />
    );
  let navigation;
  try {
    navigation = resolveWeddingShellNavigation({
      actorId,
      weddingId,
      membership: shell.current.membership,
      workspaces: shell.workspaces,
      requestedPath,
      locale,
    });
  } catch {
    return (
      <WorkspaceUnavailable
        kind={group ? "item" : "wedding"}
        weddingId={weddingId}
        locale={locale}
      />
    );
  }
  const tag = weddingSessionTag(session.session.id, weddingId);
  return (
    <AppShell model={navigation}>
      <Guests
        key={tag + (group ?? "")}
        initialGroup={group}
        tag={tag}
        weddingId={weddingId}
        locale={locale}
      />
    </AppShell>
  );
}
