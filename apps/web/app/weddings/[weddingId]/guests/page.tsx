import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { AppShell } from "../../../../components/app-shell";
import { WorkspaceUnavailable } from "../../../../components/workspace-unavailable";
import { getAuth } from "../../../../lib/auth";
import { guestSessionTag } from "../../../../lib/guest-service";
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
  searchParams: Promise<{ locale?: string }>;
}) {
  const parsed = z
    .uuidv7()
    .toLowerCase()
    .safeParse((await params).weddingId);
  if (!parsed.success) notFound();
  const weddingId = parsed.data;
  const locale = weddingLocale((await searchParams).locale);
  const requestedPath = `/weddings/${weddingId}/guests`;
  const session = await getAuth().api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session)
    redirect(
      "/sign-in?next=" +
        encodeURIComponent(
          requestedPath + (locale === "en" ? "" : "?locale=" + locale),
        ),
    );
  const actorId = session.user.id;
  let navigation;
  try {
    const shell = await loadWeddingShellForActor({ actorId, weddingId });
    if (!shell) throw new Error();
    navigation = resolveWeddingShellNavigation({
      actorId,
      weddingId,
      membership: shell.current.membership,
      workspaces: shell.workspaces,
      requestedPath,
      locale,
    });
  } catch {
    return <WorkspaceUnavailable kind="wedding" locale={locale} />;
  }
  const tag = guestSessionTag(session.session.id, weddingId);
  return (
    <AppShell model={navigation}>
      <Guests key={tag} tag={tag} weddingId={weddingId} locale={locale} />
    </AppShell>
  );
}
