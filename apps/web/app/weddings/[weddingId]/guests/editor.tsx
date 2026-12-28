"use client";
import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useRef, useState } from "react";
import {
  guestFieldsSchema,
  validDietaryCounts,
  type GuestCatalog,
  type GuestDetails,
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
import { DetailEditor, Summary, detailErrors, labelName } from "./labels";

import { freshCatalog } from "./catalog";
import {
  assignedIds,
  trackDetails,
  trackFields,
  reconcile,
  rebaseDetails,
  type SaveCycle,
} from "./reconcile";

const inputs = ["name", "adults", "children"] as const;
type Field = (typeof inputs)[number];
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

export function GuestEditor({
  catalog: openingCatalog,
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
  const [catalog, setCatalog] = useState(openingCatalog);
  const [review, setReview] = useState<{
    catalog: GuestCatalog;
    details: GuestDetails;
  }>();
  const labels = labelMessages[locale];
  const l = guestMessages[locale],
    m = weddingMessages(locale);
  const guard = useWorkspaceNavigationGuard();
  const [draft, setDraft] = useState(() => draftFor(group));
  const [source, setSource] = useState(group);
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [showErrors, setShowErrors] = useState(false);
  const errors = detailErrors(
    catalog,
    draft.details,
    source?.details,
    count(draft.adults) + count(draft.children),
    raw,
    locale,
  );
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
  const exit = useRef(onClose);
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
        discard: () =>
          exit.current(directoryStale.current ? "refresh" : "cancel"),
        labels: {
          title: m.unsavedTitle,
          description: l.unsaved,
          save: m.unsavedSave,
          discard: m.unsavedDiscard,
          stay: m.unsavedStay,
          saveFailed: l.saveError,
        },
      }),
    [guard, l, m],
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
    if (
      !pending &&
      (failure || discard) &&
      !(failure === "invalid" && !discard)
    )
      notice.current?.focus();
  }, [pending, failure, discard]);
  function change<K extends keyof typeof draft>(
    key: K,
    value: (typeof draft)[K],
  ) {
    if (saveCycle.current) {
      if (key === "details")
        trackDetails(
          saveCycle.current.pending,
          draft.details,
          value as GuestDetails,
        );
      else saveCycle.current.pending.add(key);
    }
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
    if (review || (navigate && failure === "conflict")) {
      notice.current?.focus();
      return feedback;
    }
    if (!navigate) guard?.setFormSaving(true);
    const parsed = guestFieldsSchema.safeParse({
      ...draft,
      adults: count(draft.adults),
      children: count(draft.children),
    });
    function detailsValid(
      value: GuestFields,
      catalog: GuestCatalog | undefined,
      baseline?: GuestGroup,
    ) {
      return (
        !value.details ||
        (!!catalog &&
          assignedIds(value.details).every((id) =>
            catalog.labels.some((l) => l.id === id),
          ) &&
          value.details.dietary.every((d) => {
            const label = catalog.labels.find((v) => v.id === d.id);
            return (
              !label?.hidden ||
              d.count <=
                (baseline?.details?.dietary.find((row) => row.id === d.id)
                  ?.count ?? 0)
            );
          }) &&
          validDietaryCounts(
            value.details,
            value.adults + value.children,
            catalog.labels.filter((v) => v.type === "dietary").map((v) => v.id),
          ))
      );
    }
    const invalidFields = inputs.filter(
      (key) =>
        !parsed.success && parsed.error.issues.some((i) => i.path[0] === key),
    );
    setInvalid(invalidFields);
    setShowErrors(true);
    const firstDetail = Object.keys(errors)[0];
    if (
      !parsed.success ||
      firstDetail ||
      !detailsValid(parsed.data, catalog, source)
    ) {
      if (firstDetail || !invalidFields.length) {
        document.getElementById("guest-details")?.setAttribute("open", "");
        setFailure("invalid");
      }
      const id = invalidFields.length
        ? fieldId(invalidFields[0])
        : (firstDetail ?? feedback.invalidFieldId);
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
    let activeCatalog = catalog;
    let original = source,
      values = parsed.data;
    // Capture the user's changes before the first conflict read can replace
    // the source. A matching intermediate version does not resolve an edit.
    const cycle = (saveCycle.current ??= {
      pending: new Set(),
      submitted: new Set(),
    });
    if (original) trackFields(cycle.pending, original, values);
    let writing = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        writing = true;
        const response = await fetch(path, {
          method: original ? "PATCH" : "POST",
          headers,
          body: JSON.stringify({
            ...values,
            ...(values.details
              ? { catalogVersion: activeCatalog?.version }
              : {}),
            ...(original
              ? { expectedVersion: original.version }
              : { requestId }),
          }),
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
          let current: GuestGroup | undefined,
            latestCatalog = activeCatalog;
          let merged = values,
            conflict = false,
            detailConflict = false;
          if (original) {
            const latest = await fetch(path, { headers, cache: "no-store" });
            if (latest.status === 401 || latest.status === 403) return deny();
            if (!latest.ok) throw new Error();
            const { catalog: fresh, ...record } =
              guestGroupResponseSchema.parse(await latest.json()).data;
            if (activeCatalog) {
              if (!fresh) throw new Error();
              latestCatalog = { ...activeCatalog, ...fresh };
            }
            current = record;
            ({ merged, conflict, detailConflict } = reconcile(
              original,
              current,
              values,
              cycle,
            ));
          } else {
            const problem = await response.json().catch(() => null);
            if (problem?.code !== "GUEST_LABELS_CHANGED") {
              setFailure("duplicate");
              return feedback;
            }
            const fresh = await freshCatalog(api, tag);
            if (!fresh) return deny();
            latestCatalog = fresh;
          }
          if (
            latestCatalog &&
            activeCatalog &&
            values.details &&
            merged.details
          ) {
            const rebased = rebaseDetails(
              activeCatalog,
              latestCatalog,
              values.details,
              merged.details,
              current?.details,
              original?.details,
            );
            if (detailConflict || rebased.review) {
              setReview({ catalog: activeCatalog, details: values.details });
              conflict = true;
            }
            merged = { ...merged, details: rebased.details };
          }
          cycle.submitted.clear();
          activeCatalog = latestCatalog;
          setCatalog(latestCatalog);
          setSource(current);
          setDraft(draftFor(merged));
          if (
            conflict ||
            attempt > 0 ||
            !detailsValid(merged, latestCatalog, current)
          ) {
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
        trackFields(cycle.submitted, original, values);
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
    exit.current = onClose;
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
          className="dialog__content guest-editor guest-panel"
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
                raw={raw}
                setRaw={setRaw}
                errors={showErrors ? errors : {}}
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
                {!discard &&
                  failure === "invalid" &&
                  Object.keys(errors).length > 1 &&
                  Object.entries(errors).map(([id, error]) => {
                    const label = catalog?.labels.find(
                      (v) => "dietary-" + v.id === id,
                    );
                    return (
                      <button
                        type="button"
                        key={id}
                        onClick={() => document.getElementById(id)?.focus()}
                      >
                        {label ? labelName(label, locale) : labels.personName} ·{" "}
                        {error}
                      </button>
                    );
                  })}
                {!discard && review && catalog && (
                  <>
                    <p>{labels.review}</p>
                    <strong>{labels.before}</strong>
                    {!review.details.people.length &&
                      !assignedIds(review.details).length &&
                      labels.empty}
                    <Summary
                      details={review.details}
                      locale={locale}
                      catalog={review.catalog}
                    />
                    <strong>{labels.proposed}</strong>
                    {draft.details &&
                      !draft.details.people.length &&
                      !assignedIds(draft.details).length &&
                      labels.empty}
                    <Summary
                      details={draft.details}
                      locale={locale}
                      catalog={catalog}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setReview(undefined);
                        setFailure(null);
                      }}
                    >
                      {labels.accept}
                    </button>
                  </>
                )}
                {!discard && failure === "conflict" && source && (
                  <>
                    <p>
                      <strong>{labels.current}</strong> · {source.name} ·{" "}
                      {l.adults} {source.adults} · {l.children}{" "}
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
                        setReview(undefined);
                        saveCycle.current = null;
                        setRaw({});
                        setShowErrors(false);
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
              <button type="submit" disabled={pending || !!review}>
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
