"use client";
import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useRef, useState } from "react";
import {
  guestFieldsSchema,
  validDietaryCounts,
  type GuestCatalog,
  guestGroupResponseSchema,
  type GuestGroup,
  type GuestFields,
} from "@vowora/contracts";
import {
  useWorkspaceNavigationGuard,
  type GuardSaveResult,
} from "../../../../components/app-shell";
import { FormField } from "../../../../components/ui/shared-patterns";
import type { AppLocale } from "../../../../i18n/messages";
import { guestMessages } from "../../../../lib/guest-messages";
import { weddingMessages } from "../../../../lib/wedding-messages";

import { labelMessages } from "../../../../lib/guest-label-messages";
import { DetailEditor, Summary } from "./labels";

// Both values cross the same strict schema before conflict comparison.
function equal(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const inputs = ["name", "adults", "children"] as const;
const fields = [...inputs, "confirmed", "details"] as const;
type Field = (typeof inputs)[number];
type SaveCycle = {
  // Only these fields could have changed in a lost PATCH at this version.
  submitted: Set<keyof GuestFields>;
  // Preserve all pending edits, even if an intermediate read matches them.
  pending: Set<keyof GuestFields>;
};
const fieldId = (field: Field) => "guest-" + field;
function draftFor(group?: GuestFields) {
  return {
    name: group?.name ?? "",
    adults: group ? String(group.adults) : "",
    children: group ? String(group.children) : "",
    confirmed: group?.confirmed ?? false,
    details: group?.details,
  };
}
const count = (value: string) => (/^\d+$/.test(value) ? Number(value) : NaN);

// Carry forward concurrent changes to untouched fields. Overlapping changes
// stay in the form for an explicit comparison with the newly loaded values.
function reconcile(
  original: GuestGroup,
  current: GuestGroup,
  draft: GuestFields,
  cycle: SaveCycle,
) {
  let conflict = false;
  const merged = { ...draft };
  function reconcileField<K extends keyof GuestFields>(field: K) {
    if (!cycle.pending.has(field)) {
      merged[field] = current[field];
      return;
    }
    if (equal(current[field], draft[field])) return;
    // Two writes can hide a reversal. Our PATCH may have committed and
    // another member may have restored the field to its opening value.
    const possibleReversal =
      current.version > original.version + 1 && cycle.submitted.has(field);
    if (!equal(current[field], original[field]) || possibleReversal)
      conflict = true;
  }
  for (const key of fields) reconcileField(key);
  return { conflict, merged };
}

export function GuestEditor({
  catalog,
  api,
  tag,
  group,
  locale,
  onClose,
  restoreFocus,
}: {
  catalog?: GuestCatalog;
  api: string;
  tag: string;
  group: GuestGroup | undefined;
  locale: AppLocale;
  onClose: (outcome: "cancel" | "saved" | "refresh" | "denied") => void;
  restoreFocus: () => void;
}) {
  const labels = labelMessages[locale];
  const l = guestMessages[locale],
    m = weddingMessages(locale);
  const guard = useWorkspaceNavigationGuard();
  const [draft, setDraft] = useState(() => draftFor(group));
  const [source, setSource] = useState(group);
  const [requestId] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [invalid, setInvalid] = useState<Field[]>([]);
  const [failure, setFailure] = useState<
    | "saveError"
    | "offline"
    | "conflict"
    | "duplicate"
    | "invalid"
    | "changed"
    | null
  >(null);
  const lock = useRef(false);
  const saveCycle = useRef<SaveCycle | null>(null);
  const directoryStale = useRef(false);
  const saveRef = useRef<(navigate: boolean) => Promise<GuardSaveResult>>(
    async () => false,
  );
  const notice = useRef<HTMLDivElement>(null);
  useEffect(
    () =>
      guard?.register({
        save: () => saveRef.current(true),
        // Back can stay on this page. A conflict or a lost response means
        // the displayed totals may be stale even when the draft is discarded.
        discard: () => onClose(directoryStale.current ? "refresh" : "cancel"),
        labels: {
          title: m.unsavedTitle,
          description: l.unsaved,
          save: m.unsavedSave,
          discard: m.unsavedDiscard,
          stay: m.unsavedStay,
          saveFailed: l.saveError,
        },
      }),
    [guard, l, m, onClose],
  );
  useEffect(() => {
    if (failure !== "offline") return;
    const retry = () => {
      // Consume this retry before validation. Invalid input now awaits a
      // deliberate Save, even if another connection change follows.
      setFailure(null);
      void saveRef.current(false);
    };
    window.addEventListener("online", retry, { once: true });
    return () => window.removeEventListener("online", retry);
  }, [failure]);
  useEffect(() => {
    if (!pending && (failure || discard)) notice.current?.focus();
  }, [pending, failure, discard]);
  function change<K extends keyof typeof draft>(
    key: K,
    value: (typeof draft)[K],
  ) {
    saveCycle.current?.pending.add(key);
    setDraft({ ...draft, [key]: value });
    setDirty(true);
    guard?.setDirty(true);
    setDiscard(false);
    // An edit to a pending offline draft must not cancel the promised retry.
    if (failure === "saveError" || failure === "invalid") setFailure(null);
    setInvalid(invalid.filter((field) => field !== key));
  }
  function close() {
    if (lock.current) return;
    if (dirty) {
      setDiscard(true);
      return;
    }
    onClose("cancel");
  }
  async function save(navigate: boolean): Promise<GuardSaveResult> {
    // A second Save in the navigation prompt must never accept a newer
    // version while the comparison is obscured. Require an editor decision.
    const feedback = { invalidFieldId: "guest-save-feedback" };
    if (lock.current) return { invalidFieldId: "guest-form" };
    setDiscard(false);
    if (navigate && failure === "conflict") return feedback;
    if (!navigate) guard?.setFormSaving(true);
    const parsed = guestFieldsSchema.safeParse({
      ...draft,
      adults: count(draft.adults),
      children: count(draft.children),
    });
    function detailsValid(value: GuestFields) {
      return (
        !value.details ||
        !catalog ||
        validDietaryCounts(
          value.details,
          value.adults + value.children,
          catalog.labels.filter((v) => v.type === "dietary").map((v) => v.id),
        )
      );
    }
    if (
      (!parsed.success &&
        parsed.error.issues.every((i) => i.path[0] === "details")) ||
      (parsed.success && !detailsValid(parsed.data))
    ) {
      document.getElementById("guest-details")?.setAttribute("open", "");
      setFailure("invalid");
      if (!navigate) guard?.setFormSaving(false);
      return feedback;
    }
    if (!parsed.success) {
      const errors = inputs.filter((key) =>
        parsed.error.issues.some((issue) => issue.path[0] === key),
      );
      setInvalid(errors);
      const id = fieldId(errors[0]);
      const field = document.getElementById(id);
      if (!navigate) guard?.setFormSaving(false, field);
      field?.focus();
      return { invalidFieldId: id };
    }
    lock.current = true;
    setPending(true);
    setFailure(null);
    const path = api + (source ? "/" + source.id : "");
    const headers = {
      "content-type": "application/json",
      "x-vowora-guest-session": tag,
    };
    const deny = () => {
      onClose("denied");
      return { invalidFieldId: "guest-denied" };
    };
    let original = source,
      values = parsed.data;
    // Capture the user's changes before the first conflict read can replace
    // the source. A matching intermediate version does not resolve an edit.
    const cycle = (saveCycle.current ??= {
      pending: new Set(),
      submitted: new Set(),
    });
    if (original) {
      for (const key of fields)
        if (!equal(values[key], original[key])) cycle.pending.add(key);
    }
    let writing = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        writing = true;
        const response = await fetch(path, {
          method: original ? "PATCH" : "POST",
          headers,
          body: JSON.stringify(
            original
              ? { ...values, expectedVersion: original.version }
              : { ...values, requestId },
          ),
        });
        if (response.status === 401 || response.status === 403) return deny();
        if (response.status === 400) {
          directoryStale.current = true;
          setFailure("changed");
          return feedback;
        }
        if (response.status === 409) {
          writing = false;
          directoryStale.current = true;
          if (!original) {
            setFailure("duplicate");
            return feedback;
          }
          const latest = await fetch(path, { headers, cache: "no-store" });
          if (latest.status === 401 || latest.status === 403) return deny();
          if (!latest.ok) throw new Error();
          const current = guestGroupResponseSchema.parse(
            await latest.json(),
          ).data;
          const { merged, conflict } = reconcile(
            original,
            current,
            values,
            cycle,
          );
          // Any next PATCH targets the newly loaded version.
          cycle.submitted.clear();
          setSource(current);
          setDraft(draftFor(merged));
          if (conflict || attempt > 0 || !detailsValid(merged)) {
            setFailure("conflict");
            return feedback;
          }
          original = current;
          values = merged;
          continue;
        }
        if (!response.ok) throw new Error();
        guestGroupResponseSchema.parse(await response.json());
        onClose("saved");
        return true;
      }
      return false;
    } catch {
      directoryStale.current = true;
      if (original && writing) {
        for (const key of fields)
          if (!equal(values[key], original[key])) cycle.submitted.add(key);
      }
      setFailure(navigator.onLine ? "saveError" : "offline");
      return feedback;
    } finally {
      if (!navigate) guard?.setFormSaving(false);
      lock.current = false;
      setPending(false);
    }
  }
  useEffect(() => {
    saveRef.current = save;
  });
  const message = (field: Field) =>
    field === "name" ? l.invalidName : l.invalidCount;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog__overlay" />
        <Dialog.Content
          className="dialog__content guest-editor"
          lang={locale}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreFocus();
          }}
        >
          <Dialog.Title>{group ? l.edit : l.add}</Dialog.Title>
          <Dialog.Description>{l.hint}</Dialog.Description>
          <form
            id="guest-form"
            tabIndex={-1}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void save(false);
            }}
          >
            {invalid.length > 1 && (
              <div className="error-summary" role="alert">
                <h3>{m.errorTitle}</h3>
                {invalid.map((key) => (
                  <button
                    type="button"
                    className="button button--ghost"
                    key={key}
                    onClick={() =>
                      document.getElementById(fieldId(key))?.focus()
                    }
                  >
                    {l[key]} · {message(key)}
                  </button>
                ))}
              </div>
            )}
            {inputs.map((key) => (
              <FormField
                key={key}
                required
                label={l[key]}
                id={fieldId(key)}
                error={invalid.includes(key) ? message(key) : undefined}
              >
                <input
                  autoComplete="off"
                  disabled={pending}
                  inputMode={key === "name" ? "text" : "numeric"}
                  value={draft[key]}
                  onChange={(event) => change(key, event.target.value)}
                />
              </FormField>
            ))}
            <label className="guest-confirm">
              <input
                type="checkbox"
                disabled={pending}
                checked={draft.confirmed}
                onChange={(event) => change("confirmed", event.target.checked)}
              />
              {l.confirm}
            </label>
            {catalog && (
              <DetailEditor
                catalog={catalog}
                details={draft.details}
                before={source?.details}
                locale={locale}
                pending={pending}
                change={(d) => change("details", d)}
              />
            )}
            {(failure || discard) && (
              <div
                id="guest-save-feedback"
                ref={notice}
                tabIndex={-1}
                role="alert"
              >
                {discard ? (
                  <p>{l.unsaved}</p>
                ) : (
                  failure && (
                    <p>
                      {failure === "invalid" || failure === "changed"
                        ? labels[failure]
                        : l[failure]}
                    </p>
                  )
                )}
                {!discard && failure === "conflict" && source && (
                  <>
                    <p>
                      {source.name} · {l.adults} {source.adults} · {l.children}{" "}
                      {source.children} ·{" "}
                      {source.confirmed ? l.confirmed : l.unconfirmed}
                    </p>
                    {catalog && (
                      <Summary
                        details={source.details}
                        locale={locale}
                        catalog={catalog}
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        saveCycle.current = null;
                        setDraft(draftFor(source));
                        setInvalid([]);
                        setFailure(null);
                      }}
                    >
                      {l.useCurrent}
                    </button>
                  </>
                )}
              </div>
            )}
            <div className="button-row">
              <button type="submit" disabled={pending}>
                {pending ? l.saving : l.save}
              </button>
              {discard ? (
                <>
                  <button
                    type="button"
                    className="button button--secondary"
                    onClick={() => setDiscard(false)}
                  >
                    {m.unsavedStay}
                  </button>
                  <button
                    type="button"
                    className="button button--secondary"
                    onClick={() => onClose("refresh")}
                  >
                    {m.unsavedDiscard}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={close}
                  disabled={pending}
                >
                  {l.cancel}
                </button>
              )}
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
