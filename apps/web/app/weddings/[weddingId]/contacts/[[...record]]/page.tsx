import { createHash } from "node:crypto";
import { Suspense } from "react";
import { z } from "zod";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { contactViewSchema } from "@vowora/contracts";
import { ContactError, readContact } from "@vowora/database";
import {
  evaluateWeddingRecordPermission,
  parseWeddingMembership,
} from "@vowora/domain";
import { AppShell } from "../../../../../components/app-shell";
import { WorkspaceUnavailable } from "../../../../../components/workspace-unavailable";
import { getAuth } from "../../../../../lib/auth";
import { getRuntimeDatabase } from "../../../../../lib/database";
import { contactMessages } from "../../../../../lib/contact-messages";
import { weddingLocale } from "../../../../../lib/wedding-messages";
import { loadWeddingShellForActor } from "../../../../../lib/wedding-service";
import { resolveWeddingShellNavigation } from "../../../../../lib/workspace-navigation";
import type { AppLocale } from "../../../../../i18n/messages";
import { ContactDirectory } from "../directory";
import { ContactDetail, ContactEditor } from "../record";

export const dynamic = "force-dynamic";

export default async function ContactsPage({
  params,
  searchParams,
}: {
  params: Promise<{ weddingId: string; record?: string[] }>;
  searchParams: Promise<{ locale?: string }>;
}) {
  const { weddingId: rawId, record = [] } = await params;
  const wedding = z.uuidv7().toLowerCase().safeParse(rawId);
  if (
    !wedding.success ||
    record.length > 2 ||
    (record.length === 2 && record[1] !== "edit")
  )
    notFound();
  const weddingId = wedding.data;
  const create = record.length === 1 && record[0] === "new";
  const contactId =
    create || !record.length
      ? undefined
      : z.uuidv7().toLowerCase().safeParse(record[0]);
  if (contactId && !contactId.success) notFound();
  const locale = weddingLocale((await searchParams).locale);
  const base = `/weddings/${weddingId}/contacts`;
  const suffix = locale === "en" ? "" : `?locale=${locale}`;
  const path = [base, ...record].join("/") + suffix;
  const session = await getAuth().api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session) redirect(`/sign-in?next=${encodeURIComponent(path)}`);
  const actorId = session.user.id;
  const directoryScope = createHash("sha256")
    .update(JSON.stringify([session.session.id, actorId, weddingId, locale]))
    .digest("base64url");
  const labels = contactMessages[locale];
  let navigation, canCreate, canDefineTypes;
  try {
    const shell = await loadWeddingShellForActor({ actorId, weddingId });
    if (!shell) throw new Error();
    navigation = resolveWeddingShellNavigation({
      actorId,
      weddingId,
      membership: shell.current.membership,
      workspaces: shell.workspaces,
      requestedPath: base,
      locale,
    });
    const membership = parseWeddingMembership(shell.current.membership);
    canDefineTypes = membership.role === "partner";
    canCreate = evaluateWeddingRecordPermission(membership, {
      actorId,
      weddingId,
      area: "contacts",
      relationship: "new_record",
      visibility: "wedding_shared",
      action: "edit",
    }).allowed;
  } catch {
    return <WorkspaceUnavailable kind="wedding" locale={locale} />;
  }
  return (
    <AppShell model={navigation}>
      <section className="contact-screen" lang={locale}>
        <Suspense fallback={<p role="status">{labels.loading}</p>}>
          {create ? (
            canCreate ? (
              <ContactEditor
                weddingId={weddingId}
                locale={locale}
                canDefineTypes={canDefineTypes}
              />
            ) : (
              <p role="alert">{labels.denied}</p>
            )
          ) : contactId?.data ? (
            <ContactContent
              directoryScope={directoryScope}
              weddingId={weddingId}
              actorId={actorId}
              contactId={contactId.data}
              locale={locale}
              canDefineTypes={canDefineTypes}
              editing={record[1] === "edit"}
              path={path}
            />
          ) : (
            <ContactDirectory
              key={directoryScope}
              weddingId={weddingId}
              locale={locale}
              directoryScope={directoryScope}
              canCreate={canCreate}
            />
          )}
        </Suspense>
      </section>
    </AppShell>
  );
}

async function ContactContent({
  directoryScope,
  weddingId,
  actorId,
  contactId,
  locale,
  editing,
  canDefineTypes,
  path,
}: {
  directoryScope: string;
  weddingId: string;
  actorId: string;
  contactId: string;
  locale: AppLocale;
  editing: boolean;
  canDefineTypes: boolean;
  path: string;
}) {
  const labels = contactMessages[locale];
  let contact;
  try {
    contact = contactViewSchema.parse(
      await readContact(
        getRuntimeDatabase().database,
        actorId,
        weddingId,
        contactId,
        editing ? 0 : undefined,
      ),
    );
  } catch (error) {
    return (
      <>
        <h1>{labels.title}</h1>
        {error instanceof ContactError ? (
          <p role="alert">{labels.denied}</p>
        ) : (
          <>
            <p role="alert">{labels.failed}</p>
            <a href={path}>{labels.retry}</a>
          </>
        )}
      </>
    );
  }
  if (editing)
    return contact.editable ? (
      <ContactEditor
        key={contact.id}
        directoryScope={directoryScope}
        canDefineTypes={canDefineTypes}
        weddingId={weddingId}
        contact={contact}
        locale={locale}
      />
    ) : (
      <p role="alert">{labels.denied}</p>
    );
  return (
    <ContactDetail
      directoryScope={directoryScope}
      weddingId={weddingId}
      contact={contact}
      locale={locale}
    />
  );
}
