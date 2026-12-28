"use client";
import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  guestLabelColors,
  guestLabelTypes,
  guestLabelCommandSchema,
  removeGuestLabelAssignments,
  guestLabelResponseSchema,
  type GuestCatalog,
  type GuestLabel,
  type GuestLabelCommand,
  type GuestLabelResult,
} from "@vowora/contracts";
import {
  useNavigationPromptOpen,
  useWorkspaceNavigationGuard,
  type GuardSaveResult,
} from "../../../../components/app-shell";
import type { AppLocale } from "../../../../i18n/messages";
import { labelMessages } from "../../../../lib/guest-label-messages";
import { guestMessages } from "../../../../lib/guest-messages";
import { weddingMessages } from "../../../../lib/wedding-messages";
import { freshCatalog, postLabelChange, type ReorderUndo } from "./catalog";
import { FormField } from "../../../../components/ui/shared-patterns";
import { Badge, Choices, Summary, labelName } from "./labels";

type Change = GuestLabelCommand["change"];
type Draft = Extract<Change, { action: "create" | "rename" | "color" }>;
type Removal = {
  label: GuestLabel;
  data: NonNullable<GuestLabelResult["removal"]>;
  parts: string[];
};
type Outcome = "cancel" | "saved" | "refresh" | "denied";
export function Manager({
  api,
  tag,
  locale,
  catalog: openingCatalog,
  close,
  restoreFocus,
}: {
  api: string;
  tag: string;
  locale: AppLocale;
  catalog: GuestCatalog;
  close: (outcome: Outcome, undo?: ReorderUndo) => void;
  restoreFocus: () => void;
}) {
  const l = labelMessages[locale],
    g = guestMessages[locale],
    m = weddingMessages(locale);
  const guard = useWorkspaceNavigationGuard();
  const navigating = useNavigationPromptOpen();
  const [catalog, setCatalog] = useState(openingCatalog);
  const [review, setReview] = useState<GuestLabel | "deleted">();
  const [invalidName, setInvalidName] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [edited, setEdited] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [permission, setPermission] = useState<boolean>();
  const [removal, setRemoval] = useState<Removal>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [offline, setOffline] = useState<Change>();
  const dirty = edited || (!!offline && offline.action !== "preview");
  const editing = !!draft;
  const lock = useRef(false);
  const stale = useRef(false);
  const notice = useRef<HTMLParagraphElement>(null);
  const drag = useRef<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const { labels, version, canManageParts } = catalog;
  const parts = labels.filter((v) => v.type === "attendance");
  const save = useRef<
    (change?: Change, navigate?: boolean) => Promise<GuardSaveResult>
  >(async () => false);
  const exit = useRef(close);
  useEffect(
    () =>
      guard?.register({
        save: () => save.current(undefined, true),
        discard: () => exit.current(stale.current ? "refresh" : "cancel"),
        labels: {
          title: m.unsavedTitle,
          description: editing ? l.unsaved : l.discardRetry,
          // Only a label draft can be submitted from the navigation prompt.
          save: editing ? m.unsavedSave : null,
          discard: m.unsavedDiscard,
          stay: m.unsavedStay,
          saveFailed: l.failed,
        },
      }),
    [guard, l, m, editing],
  );
  useEffect(() => {
    guard?.setDirty(dirty);
  }, [guard, dirty]);
  // Suspend retries during either discard decision, including Back. Stay
  // must also resume a retry if the online event arrived during the prompt.
  useLayoutEffect(() => {
    if (!offline || pending || discard || navigating) return;
    function retry() {
      void save.current(offline);
    }
    if (navigator.onLine) return retry();
    window.addEventListener("online", retry, { once: true });
    return () => window.removeEventListener("online", retry);
  }, [offline, pending, discard, navigating]);
  useEffect(() => {
    if (error || discard) notice.current?.focus();
    else if (document.activeElement?.id !== "guest-label-name")
      title.current?.focus();
  }, [error, discard, draft?.action, removal?.label.id, permission]);
  function cancel() {
    if (lock.current) return;
    if (dirty) {
      setDiscard(true);
      return;
    }
    close(stale.current ? "refresh" : "cancel");
  }
  function edit(value: Draft) {
    setEdited(true);
    setDraft(value);
    setInvalidName(false);
    setDiscard(false);
  }
  async function submit(
    change: Change | undefined = draft,
    navigate = false,
  ): Promise<GuardSaveResult> {
    const feedback = { invalidFieldId: "label-feedback" };
    if (lock.current || !change) return false;
    setDiscard(false);
    if (review) return feedback;
    const parsed = guestLabelCommandSchema.safeParse({
      expectedVersion: version,
      change,
    });
    if (!parsed.success) {
      if (parsed.error.issues.some((i) => i.path[1] === "name")) {
        setError(undefined);
        setInvalidName(true);
        document.getElementById("guest-label-name")?.focus();
        return { invalidFieldId: "guest-label-name" };
      }
      setError(l.failed);
      return feedback;
    }
    lock.current = true;
    if (!navigate) guard?.setFormSaving(true);
    setPending(true);
    setError(undefined);
    let refreshing = false;
    let retryLater = false;
    try {
      const response = await postLabelChange(api, tag, parsed.data);
      if (response.status === 401 || response.status === 403) {
        close("denied");
        return { invalidFieldId: "guest-denied" };
      }
      if (response.status === 409) {
        stale.current = true;
        // Both reviews are bound to the displayed catalog version.
        setPermission(undefined);
        setRemoval(undefined);
        refreshing = true;
        const problem = await response.json();
        const latest = await freshCatalog(api, tag);
        if (!latest) {
          close("denied");
          return { invalidFieldId: "guest-denied" };
        }
        setCatalog(latest);
        if (change.action === "rename" || change.action === "color") {
          const previous = labels.find((v) => v.id === change.id)!;
          const current = latest.labels.find((v) => v.id === change.id);
          if (!current) setReview("deleted");
          else if (
            previous.name !== current.name ||
            previous.color !== current.color ||
            previous.hidden !== current.hidden
          )
            setReview(current);
        } else if (change.action === "create") {
          // A lost response can be a successful create. Make a potential
          // duplicate visible before the user chooses to create another.
          const match = latest.labels.find(
            (v) =>
              v.type === change.type &&
              v.name === change.name.trim() &&
              !labels.some((old) => old.id === v.id),
          );
          if (match) setReview(match);
        }
        setError(
          problem.code === "GUEST_PART_ASSIGNED" ? l.assigned : l.changed,
        );
        return feedback;
      }
      if (!response.ok) throw new Error();
      const { data } = guestLabelResponseSchema.parse(await response.json());
      if (change.action === "preview") {
        if (!data.removal) throw new Error();
        setRemoval({
          data: data.removal,
          label: labels.find((v) => v.id === change.id)!,
          parts: [],
        });
        return true;
      }
      close(
        "saved",
        change.action === "order"
          ? { parts: parts.map((p) => p.id), expectedVersion: data.version }
          : undefined,
      );
      return true;
    } catch {
      stale.current = true;
      if (!refreshing && !navigator.onLine) {
        setError(g.offline);
        retryLater = true;
        setOffline(change);
      } else setError(l.failed);
      return feedback;
    } finally {
      if (!retryLater) setOffline(undefined);
      lock.current = false;
      if (!navigate) guard?.setFormSaving(false);
      setPending(false);
    }
  }
  useEffect(() => {
    exit.current = close;
    save.current = submit;
  });
  function move(id: string, position: number) {
    const order = parts.filter((p) => p.id !== id).map((p) => p.id);
    order.splice(position, 0, id);
    void submit({ action: "order", parts: order });
  }
  function row(label: GuestLabel) {
    const { id, type, name, hidden, color } = label;
    const part = type === "attendance",
      index = parts.indexOf(label);
    const manage = !part || canManageParts;
    const title = labelName(label, locale);
    return (
      <li
        key={id}
        draggable={part && manage && !pending && !offline}
        onDragStart={() => {
          drag.current = id;
        }}
        onDragEnd={() => {
          drag.current = null;
        }}
        onDragOver={(e) => {
          if (part && drag.current) e.preventDefault();
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (part && drag.current && drag.current !== id)
            move(drag.current, index);
          drag.current = null;
        }}
      >
        <Badge label={label} locale={locale} />
        <div className="button-row">
          <button
            aria-label={l.color + " · " + title}
            onClick={() => setDraft({ action: "color", id, color })}
          >
            {l.color}
          </button>
          {manage && name && (
            <button
              aria-label={l.rename + " · " + title}
              onClick={() => setDraft({ action: "rename", id, name })}
            >
              {l.rename}
            </button>
          )}
          {manage && (!name || part) && (
            <button
              aria-label={(hidden ? l.restore : l.hide) + " · " + title}
              onClick={() =>
                void submit({ action: "hide", id, hidden: !hidden })
              }
            >
              {hidden ? l.restore : l.hide}
            </button>
          )}
          {part && manage && (
            <>
              <button
                aria-label={l.earlier + " · " + title}
                disabled={index === 0}
                onClick={() => move(id, index - 1)}
              >
                {l.earlier}
              </button>
              <button
                aria-label={l.later + " · " + title}
                disabled={index === parts.length - 1}
                onClick={() => move(id, index + 1)}
              >
                {l.later}
              </button>
            </>
          )}
          {manage && name && (
            <button
              aria-label={l.delete + " · " + title}
              onClick={() => void submit({ action: "preview", id })}
            >
              {l.delete}
            </button>
          )}
        </div>
      </li>
    );
  }
  const target =
    draft && draft.action !== "create"
      ? labels.find((v) => v.id === draft.id)
      : undefined;
  const needsParts =
    removal?.label.type === "attendance" && removal.data.groups.length > 0;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog__overlay" />
        <Dialog.Content
          className="dialog__content guest-editor guest-manager"
          lang={locale}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            restoreFocus();
          }}
        >
          <Dialog.Title ref={title} tabIndex={-1}>
            {permission !== undefined
              ? permission
                ? l.enable
                : l.disable
              : removal
                ? l.delete
                : draft
                  ? draft.action === "create"
                    ? l.add
                    : l[draft.action]
                  : l.manage}
          </Dialog.Title>
          <Dialog.Description>
            {permission !== undefined
              ? permission
                ? l.enableInfo
                : l.disableInfo
              : removal
                ? l.warning
                : draft
                  ? draft.action === "create"
                    ? l[draft.type]
                    : target
                      ? labelName(target, locale)
                      : l.removed
                  : canManageParts
                    ? l.order
                    : l.details}
          </Dialog.Description>
          <fieldset disabled={pending || !!offline} className="guest-controls">
            {permission !== undefined ? (
              <div>
                <p>{l.unaffected}</p>
                <h3>{l.affected}</h3>
                <ul>
                  {parts.map((part) => (
                    <li key={part.id}>
                      <Badge label={part} locale={locale} />
                    </li>
                  ))}
                </ul>
                <div className="button-row">
                  <button
                    type="button"
                    className="button button--secondary"
                    onClick={() => {
                      setPermission(undefined);
                      setError(undefined);
                    }}
                  >
                    {g.cancel}
                  </button>
                  <button
                    type="button"
                    className={
                      permission
                        ? "button button--primary"
                        : "button button--destructive"
                    }
                    onClick={() =>
                      void submit({
                        action: "grant",
                        enabled: permission,
                        confirmed: true,
                      })
                    }
                  >
                    {permission ? l.enable : l.disable}
                  </button>
                </div>
              </div>
            ) : draft ? (
              <form
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                {"name" in draft && (
                  <FormField
                    id="guest-label-name"
                    label={l.label}
                    required
                    error={invalidName ? l.invalidName : undefined}
                  >
                    <input
                      maxLength={200}
                      autoComplete="off"
                      value={draft.name}
                      onChange={(e) => edit({ ...draft, name: e.target.value })}
                    />
                  </FormField>
                )}
                {draft.action !== "rename" && (
                  <label>
                    {l.color}
                    <input
                      type="color"
                      value={draft.color}
                      onChange={(e) =>
                        edit({ ...draft, color: e.target.value })
                      }
                    />
                  </label>
                )}
                {review && review !== "deleted" && (
                  <div>
                    <p>
                      {l.current} · <Badge label={review} locale={locale} />{" "}
                      {review.color}
                    </p>
                    <p>
                      {l.proposed} · {"name" in draft && draft.name}{" "}
                      {"color" in draft && draft.color}
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setReview(undefined);
                        setError(undefined);
                      }}
                    >
                      {l.accept}
                    </button>
                  </div>
                )}
                <button type="submit" disabled={!!review}>
                  {l.save}
                </button>
              </form>
            ) : removal ? (
              <div>
                <h3>{removal.label.name}</h3>
                {needsParts && (
                  <fieldset>
                    <legend>{l.replace}</legend>
                    <Choices
                      locale={locale}
                      labels={parts.filter(
                        (v) => v.id !== removal.label.id && !v.hidden,
                      )}
                      selected={removal.parts}
                      set={(ids) => setRemoval({ ...removal, parts: ids })}
                    />
                  </fieldset>
                )}
                {removal.data.groups.length > 0 && (
                  <>
                    <h3>{l.preview}</h3>
                    <ul>
                      {removal.data.groups.map(
                        ({ name, adults, children, details }, i) => (
                          <li key={i}>
                            <strong>{name}</strong> · {g.adults} {adults} ·{" "}
                            {g.children} {children}
                            <Summary
                              catalog={{
                                ...catalog,
                                labels: labels.filter(
                                  (v) => v.id !== removal.label.id,
                                ),
                              }}
                              locale={locale}
                              details={removeGuestLabelAssignments(
                                details,
                                removal.label.id,
                                removal.parts,
                              )}
                            />
                          </li>
                        ),
                      )}
                    </ul>
                  </>
                )}
                <div className="button-row">
                  <button onClick={() => setRemoval(undefined)}>
                    {l.keep}
                  </button>
                  <button
                    className="button button--destructive"
                    disabled={needsParts && !removal.parts.length}
                    onClick={() =>
                      void submit({
                        action: "delete",
                        id: removal.label.id,
                        replacements: removal.parts,
                        preview: removal.data.preview,
                        confirmed: true,
                      })
                    }
                  >
                    {l.confirm}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {catalog.canGrant && (
                  <label className="guest-confirm">
                    <input
                      type="checkbox"
                      checked={catalog.plannerManagement}
                      onChange={() => {
                        setError(undefined);
                        setPermission(!catalog.plannerManagement);
                      }}
                    />
                    {l.grant}
                  </label>
                )}
                {guestLabelTypes.map((type) => (
                  <section key={type}>
                    <h3>{l[type]}</h3>
                    {(type !== "attendance" || canManageParts) && (
                      <button
                        aria-label={l.add + " · " + l[type]}
                        onClick={() =>
                          setDraft({
                            action: "create",
                            type,
                            color: guestLabelColors[type],
                            name: "",
                          })
                        }
                      >
                        {l.add}
                      </button>
                    )}
                    <ul>
                      {labels
                        .filter((v) => v.type === type && !v.hidden)
                        .map(row)}
                    </ul>
                  </section>
                ))}
                {labels.some((v) => v.hidden) && (
                  <section>
                    <h3>{l.hidden}</h3>
                    <ul>{labels.filter((v) => v.hidden).map(row)}</ul>
                  </section>
                )}
              </>
            )}
          </fieldset>
          {pending && <p role="status">{g.saving}</p>}
          {(error || discard) && (
            <p role="alert" ref={notice} tabIndex={-1} id="label-feedback">
              {discard ? (offline ? l.discardRetry : l.unsaved) : error}
            </p>
          )}
          <div className="button-row">
            {discard ? (
              <>
                <button onClick={() => setDiscard(false)}>
                  {m.unsavedStay}
                </button>
                <button
                  onClick={() => close(stale.current ? "refresh" : "cancel")}
                >
                  {m.unsavedDiscard}
                </button>
              </>
            ) : (
              <button disabled={pending} onClick={cancel}>
                {l.close}
              </button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
