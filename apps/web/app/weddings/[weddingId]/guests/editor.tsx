"use client";
import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useRef, useState } from "react";
import {
  guestFieldsSchema,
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

const inputs = ["name", "adults", "children"] as const;
type Field = (typeof inputs)[number];
const fieldId = (field: Field) => "guest-" + field;
function draftFor(group?: GuestFields) {
  return {
    name: group?.name ?? "",
    adults: group ? String(group.adults) : "",
    children: group ? String(group.children) : "",
    confirmed: group?.confirmed ?? false,
  };
}
const count = (value: string) => (/^\d+$/.test(value) ? Number(value) : NaN);

// Carry forward concurrent changes to untouched fields. Overlapping changes
// stay in the form for an explicit comparison with the newly loaded values.
function reconcile(
  original: GuestGroup,
  current: GuestGroup,
  draft: GuestFields,
  retryEdits: ReadonlySet<keyof GuestFields> | null,
) {
  let conflict = false;
  const merged = { ...draft };
  function reconcileField<K extends keyof GuestFields>(field: K) {
    if (draft[field] === original[field] && !retryEdits?.has(field))
      merged[field] = current[field];
    else if (
      current[field] !== original[field] &&
      current[field] !== draft[field]
    )
      conflict = true;
  }
  for (const key of [...inputs, "confirmed"] as const) reconcileField(key);
  return { conflict, merged };
}

export function GuestEditor({
  api,
  tag,
  group,
  locale,
  onClose,
  restoreFocus,
}: {
  api: string;
  tag: string;
  group: GuestGroup | undefined;
  locale: AppLocale;
  onClose: (outcome: "cancel" | "saved" | "refresh" | "denied") => void;
  restoreFocus: () => void;
}) {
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
    "saveError" | "offline" | "conflict" | "duplicate" | null
  >(null);
  const lock = useRef(false);
  // A PATCH may have committed even if the response was lost. Remember
  // subsequent edits, including deliberate reversals to the original values.
  const retryEdits = useRef<Set<keyof GuestFields> | null>(null);
  const directoryStale = useRef(false);
  const saveRef = useRef<(navigate: boolean) => Promise<GuardSaveResult>>(
    async () => false,
  );
  const notice = useRef<HTMLDivElement>(null);
  useEffect(
    () =>
      guard?.register({
        save: () => saveRef.current(true),
        // Back can stay on this page. Refresh a known stale directory, but
        // keep an ordinary offline discard free of network requests.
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
    retryEdits.current?.add(key);
    setDraft({ ...draft, [key]: value });
    setDirty(true);
    guard?.setDirty(true);
    setDiscard(false);
    // An edit to a pending offline draft must not cancel the promised retry.
    if (failure === "saveError") setFailure(null);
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
    const fields = guestFieldsSchema.safeParse({
      ...draft,
      adults: count(draft.adults),
      children: count(draft.children),
    });
    if (!fields.success) {
      const errors = inputs.filter((key) =>
        fields.error.issues.some((issue) => issue.path[0] === key),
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
    try {
      let original = source,
        values = fields.data;
      for (let attempt = 0; attempt < 2; attempt++) {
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
        if (response.status === 409) {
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
            retryEdits.current,
          );
          setSource(current);
          setDraft(draftFor(merged));
          if (conflict || attempt > 0) {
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
      if (source) retryEdits.current ??= new Set();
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
            {(failure || discard) && (
              <div
                id="guest-save-feedback"
                ref={notice}
                tabIndex={-1}
                role="alert"
              >
                {discard ? <p>{l.unsaved}</p> : failure && <p>{l[failure]}</p>}
                {!discard && failure === "conflict" && source && (
                  <>
                    <p>
                      {source.name} · {l.adults} {source.adults} · {l.children}{" "}
                      {source.children} ·{" "}
                      {source.confirmed ? l.confirmed : l.unconfirmed}
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        retryEdits.current = null;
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
