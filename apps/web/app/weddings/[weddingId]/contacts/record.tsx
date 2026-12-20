"use client";
import {
  useState,
  useRef,
  useEffect,
  useCallback,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  contactFieldsSchema,
  updateContactSchema,
  suggestedContactTypes,
  type ContactView,
  type ContactFields,
} from "@vowora/contracts";
import type { core } from "zod";
import { NextIntlClientProvider } from "next-intl";
import {
  ConfirmationDialog,
  FormField,
} from "../../../../components/ui/shared-patterns";
import {
  contactMessages,
  type ContactMessages,
} from "../../../../lib/contact-messages";
import { weddingMessages } from "../../../../lib/wedding-messages";
import type { AppLocale } from "../../../../i18n/messages";
import {
  useWorkspaceNavigationGuard,
  type GuardSaveResult,
} from "../../../../components/app-shell";
import {
  ContactNavigationLink,
  hasContactDirectoryContext,
  ContactResults,
  contactPath,
  typeLabel,
  suggestedTypeForInput,
} from "./directory";

type Props = { weddingId: string; locale: AppLocale; contact: ContactView };

export function ContactDetail({
  weddingId,
  locale,
  contact,
  directoryScope,
}: Props & { directoryScope: string }) {
  const l = contactMessages[locale];
  const keepDirectory = hasContactDirectoryContext(directoryScope, contact.id);
  const [sourceDenied, setSourceDenied] = useState(false);
  const denySource = useCallback(() => {
    setSourceDenied(true);
    // Replace the document as well as the visible view, so its original
    // server-rendered contact payload is no longer present after revocation.
    window.location.reload();
  }, []);
  const [duplicates, showDuplicates] = useState(false);
  if (sourceDenied) return <p role="alert">{l.denied}</p>;
  return (
    <>
      <ContactNavigationLink
        href={contactPath(weddingId, locale)}
        keepDirectory={keepDirectory}
      >
        {l.back}
      </ContactNavigationLink>
      <header>
        <h1>{contact.name}</h1>
        {contact.editable && (
          <ContactNavigationLink
            keepDirectory={keepDirectory}
            className="button"
            href={contactPath(weddingId, locale, contact.id + "/edit")}
          >
            {l.edit}
          </ContactNavigationLink>
        )}
      </header>
      <dl>
        {(["role", "company", "address", "notes"] as const).map(
          (field) =>
            contact[field] && (
              <div key={field}>
                <dt>{l[field]}</dt>
                <dd>{contact[field]}</dd>
              </div>
            ),
        )}
        <div>
          <dt>{l.visibility}</dt>
          <dd>{l[contact.visibility]}</dd>
        </div>
        {contact.types.length > 0 && (
          <div>
            <dt>{l.types}</dt>
            <dd>{contact.types.map((t) => typeLabel(t, l)).join(", ")}</dd>
          </div>
        )}
        {contact.methods.map((method, index) => (
          <div key={index}>
            <dt>
              {method.label} · {l[method.kind]}
              {method.preferred && " · " + l.preferred}
            </dt>
            <dd>
              <a
                href={
                  (method.kind === "phone" ? "tel:" : "mailto:") + method.value
                }
              >
                {method.value}
              </a>
            </dd>
          </div>
        ))}
      </dl>
      {contact.emergencySelected && <p>{l.emergency_contact}</p>}
      <button
        className="button"
        aria-expanded={duplicates}
        onClick={() => showDuplicates(!duplicates)}
      >
        {l.duplicates}
      </button>
      {duplicates && (
        <ContactResults
          weddingId={weddingId}
          locale={locale}
          filters={{ duplicateOf: contact.id }}
          onSourceInvalidated={denySource}
        />
      )}
    </>
  );
}

const otherType = (type: string) =>
  !suggestedContactTypes.some((s) => s === type);
type Method = ContactFields["methods"][number];
type EditorMethod = Method & { key: number };
type FieldIssue = { id: string; label: string; message: string };

function ContactFieldGroup({
  id,
  label,
  error,
  children,
}: {
  id: string;
  label: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <fieldset
      id={id}
      data-validation-group
      tabIndex={-1}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? `${id}-error` : undefined}
    >
      <legend>{label}</legend>
      {error && (
        <p className="field__error" role="alert" id={`${id}-error`}>
          {error}
        </p>
      )}
      {children}
    </fieldset>
  );
}

function identifyFieldIssue(
  issue: core.$ZodIssue,
  methods: EditorMethod[],
  labels: ContactMessages,
): FieldIssue {
  const [field, index, part] = issue.path;
  const lengthMessage =
    issue.code === "too_big"
      ? labels.textLimit.replace("{max}", String(issue.maximum))
      : undefined;
  if (field === "methods") {
    const method = typeof index === "number" ? methods[index] : undefined;
    if (method && (part === "label" || part === "value")) {
      const fieldLabel = part === "label" ? labels.label : labels[method.kind];
      return {
        id: `contact-method-${method.key}-${part}`,
        label: `${labels.method} ${Number(index) + 1} · ${fieldLabel}`,
        message:
          lengthMessage ??
          (part === "label"
            ? labels.methodLabelRequired
            : method.kind === "phone"
              ? labels.invalidPhone
              : labels.invalidEmail),
      };
    }
    return {
      id: "contact-methods",
      label: labels.methods,
      message: labels.methodLimit,
    };
  }
  if (field === "types")
    return {
      id: "contact-types",
      label: labels.types,
      message:
        issue.code === "custom" ? labels.duplicateType : labels.typeLimit,
    };
  // These are the remaining editable properties accepted by contactFieldsSchema.
  const key = field as
    "name" | "role" | "company" | "address" | "notes" | "visibility";
  return {
    id: `contact-${key}`,
    label: labels[key],
    message: lengthMessage ?? labels.nameRequired,
  };
}

// Server-rendered form values must stay read-only until React has hydrated
// them. Hydration can otherwise reset the current text selection mid-edit.
const subscribeToHydration = () => () => {};
export function ContactEditor({
  weddingId,
  locale,
  contact,
  directoryScope,
  canDefineTypes,
}: Omit<Props, "contact"> & {
  contact?: ContactView;
  directoryScope?: string;
  canDefineTypes: boolean;
}) {
  const l = contactMessages[locale];
  const hydrated = useSyncExternalStore(
    subscribeToHydration,
    () => true,
    () => false,
  );
  const keepDirectory = hasContactDirectoryContext(directoryScope, contact?.id);
  const form = useRef<HTMLFormElement>(null);
  const guard = useWorkspaceNavigationGuard();
  const back = contactPath(weddingId, locale, contact?.id);
  const endpoint = `/api/v1/weddings/${weddingId}/contacts${contact ? "/" + contact.id : ""}`;
  const [visibility, setVisibility] = useState(contact?.visibility ?? "shared");
  const [appointments, setAppointments] = useState(
    contact?.appointedMembershipIds ?? [],
  );
  const [methods, setMethods] = useState(
    () =>
      contact?.methods.map((method, index) => ({ ...method, key: index })) ??
      [],
  );
  const nextMethod = useRef(methods.length);
  const [choices, setChoices] = useState(contact?.appointmentOptions ?? []);
  const [offset, setOffset] = useState(contact?.nextAppointmentOffset);
  const [custom, setCustom] = useState(
    () => contact?.types.filter(otherType) ?? [],
  );
  const [suggestedTypes, setSuggestedTypes] = useState(() =>
    suggestedContactTypes.filter((type) => contact?.types.includes(type)),
  );
  function selectSuggestedType(
    type: (typeof suggestedContactTypes)[number],
    selected: boolean,
  ) {
    setSuggestedTypes((current) =>
      suggestedContactTypes.filter((option) =>
        option === type ? selected : current.includes(option),
      ),
    );
  }
  const [newType, setNewType] = useState("");
  const [error, setError] = useState<
    "conflict" | "invalid" | "saveError" | "peopleLoadFailed" | null
  >(null);
  const [pending, setPending] = useState<
    "saving" | "archiving" | "checkingType" | "loadingPeople" | null
  >(null);
  const busy = pending !== null;
  const [fieldIssues, setFieldIssues] = useState<FieldIssue[]>([]);
  const pendingFocus = useRef<string | null>(null);
  useEffect(() => {
    if (busy || !pendingFocus.current) return;
    document.getElementById(pendingFocus.current)?.focus();
    pendingFocus.current = null;
  }, [fieldIssues, busy]);
  const messageFor = (id: string) =>
    fieldIssues.find((issue) => issue.id === id)?.message;
  function showFieldIssues(issues: FieldIssue[]) {
    const unique = [
      ...new Map(issues.map((issue) => [issue.id, issue])).values(),
    ];
    pendingFocus.current = unique[0]?.id ?? null;
    setError(null);
    setFieldIssues(unique);
    return { invalidFieldId: issues[0].id };
  }
  function clearFieldIssues(...ids: string[]) {
    setFieldIssues((current) =>
      current.some((issue) => ids.includes(issue.id))
        ? current.filter((issue) => !ids.includes(issue.id))
        : current,
    );
  }
  const [denied, setDenied] = useState(false);
  const lock = useRef(false);
  const retry = useRef<{ fingerprint: string; requestId: string } | null>(null);
  const saveRef = useRef<() => Promise<GuardSaveResult>>(async () => false);
  useEffect(() => {
    if (!guard) return;
    const m = weddingMessages(locale);
    return guard.register({
      save: () => saveRef.current(),
      labels: {
        title: m.unsavedTitle,
        description: m.unsavedDescription,
        save: m.unsavedSave,
        discard: m.unsavedDiscard,
        stay: m.unsavedStay,
        saveFailed: m.requestError,
      },
    });
  }, [guard, locale]);
  const dirty = () => guard?.setDirty(true);
  function updateMethod(index: number, patch: Partial<Method>) {
    if (patch.kind)
      clearFieldIssues(`contact-method-${methods[index].key}-value`);
    setMethods((items) =>
      items.map((item, i) =>
        i === index
          ? { ...item, ...patch }
          : patch.preferred
            ? { ...item, preferred: false }
            : item,
      ),
    );
    dirty();
  }
  function recheckEditorAccess() {
    setDenied(true);
    const target = contactPath(
      weddingId,
      locale,
      contact ? contact.id + "/edit" : "new",
    );
    if (guard) guard.replaceAfterSave(target);
    else window.location.replace(target);
  }

  async function submit(archive: boolean, navigate: boolean) {
    if (lock.current || !form.current) return false;
    const data = new FormData(form.current);
    const optional = (key: string) =>
      String(data.get(key) ?? "").trim() || null;
    const pendingType =
      suggestedTypeForInput(newType, locale) ??
      (canDefineTypes ? newType.trim() : "");
    const appointmentField =
      visibility === "private"
        ? { id: "contact-appointments", label: l.appointments }
        : { id: "contact-visibility", label: l.visibility };
    const fields = contactFieldsSchema.safeParse({
      name: optional("name"),
      role: optional("role"),
      company: optional("company"),
      address: optional("address"),
      notes: optional("notes"),
      methods: methods.map(({ kind, label, value, preferred }) => ({
        kind,
        label,
        value,
        preferred,
      })),
      types: [
        ...data.getAll("types"),
        ...custom,
        ...(pendingType ? [pendingType] : []),
      ],
      visibility,
    });
    if (!archive) {
      const issues = fields.success
        ? []
        : fields.error.issues.map((issue) =>
            identifyFieldIssue(issue, methods, l),
          );
      if (
        contact?.isOwner &&
        !updateContactSchema.shape.appointedMembershipIds.safeParse(
          appointments,
        ).success
      ) {
        issues.push({
          ...appointmentField,
          message: l.appointmentLimit,
        });
      }
      if (issues.length) return showFieldIssues(issues);
    }
    setFieldIssues([]);
    const write = fields.success
      ? {
          ...fields.data,
          emergencySelected: data.has("emergencySelected"),
          ...(contact?.isOwner &&
          JSON.stringify(appointments) !==
            JSON.stringify(contact.appointedMembershipIds)
            ? { appointedMembershipIds: appointments }
            : {}),
        }
      : undefined;
    const fingerprint = JSON.stringify(write);
    if (!contact && retry.current?.fingerprint !== fingerprint)
      retry.current = { fingerprint, requestId: crypto.randomUUID() };
    const body = archive
      ? { expectedVersion: contact!.version }
      : contact
        ? { ...write, expectedVersion: contact.version }
        : { ...write, requestId: retry.current!.requestId };
    lock.current = true;
    setPending(archive ? "archiving" : "saving");
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: archive ? "DELETE" : contact ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status === 401 || response.status === 403) {
        recheckEditorAccess();
        return false;
      }
      if (!response.ok) {
        if (response.status === 400) {
          const problem = await response.json().catch(() => null);
          if (problem?.code === "CONTACT_APPOINTMENT_INVALID") {
            return showFieldIssues([
              {
                ...appointmentField,
                message: l.invalidAppointment,
              },
            ]);
          }
          if (problem?.code === "CONTACT_TYPE_INVALID") {
            return showFieldIssues([
              { id: "contact-types", label: l.types, message: l.invalidType },
            ]);
          }
          setError("invalid");
        } else setError(response.status === 409 ? "conflict" : "saveError");
        return false;
      }
      const { data: record } = (await response.json()) as { data: ContactView };
      if (navigate) {
        const target = contactPath(
          weddingId,
          locale,
          archive ? undefined : record.id,
        );
        if (guard && keepDirectory) guard.replaceAfterSave(target, "client");
        else if (guard) guard.replaceAfterSave(target);
        else window.location.replace(target);
      }
      return true;
    } catch {
      setError("saveError");
      return false;
    } finally {
      lock.current = false;
      setPending(null);
    }
  }
  useEffect(() => {
    saveRef.current = () => submit(false, false);
  });
  if (denied)
    return (
      <>
        <p role="alert">{l.denied}</p>
        <a href={contactPath(weddingId, locale)}>{l.back}</a>
      </>
    );
  function showTypeLookupIssue(message: string) {
    const issue = { id: "contact-custom-type", label: l.existingType, message };
    pendingFocus.current = issue.id;
    setFieldIssues((current) => [
      ...current.filter((other) => other.id !== issue.id),
      issue,
    ]);
  }
  async function addType() {
    const term = newType.trim();
    if (!term || lock.current) return;
    const suggested = suggestedTypeForInput(term, locale);
    let label = term;
    if (!suggested && !canDefineTypes) {
      lock.current = true;
      setPending("checkingType");
      clearFieldIssues("contact-custom-type");
      try {
        const response = await fetch(
          `/api/v1/weddings/${weddingId}/contacts/search`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ type: term, limit: 1 }),
            cache: "no-store",
          },
        );
        if (response.status === 401 || response.status === 403) {
          recheckEditorAccess();
          return;
        }
        if (!response.ok) throw new Error();
        const { data } = (await response.json()) as {
          data: { items: ContactView[] };
        };
        const match = data.items[0]?.types.find(
          (t) => t.toLowerCase() === term.toLowerCase(),
        );
        if (!match) {
          showTypeLookupIssue(l.noSuchType);
          return;
        }
        label = match;
      } catch {
        showTypeLookupIssue(l.typeLookupFailed);
        return;
      } finally {
        lock.current = false;
        setPending(null);
      }
    }
    if (suggested) {
      selectSuggestedType(suggested, true);
      document.getElementById(`contact-type-${suggested}`)?.focus();
    } else if (
      !custom.some((t) => t.toLowerCase() === label.toLowerCase()) &&
      otherType(label)
    )
      setCustom([...custom, label]);
    setNewType("");
    clearFieldIssues("contact-types");
    dirty();
  }
  async function loadChoices() {
    if (offset == null || lock.current) return;
    lock.current = true;
    setPending("loadingPeople");
    setError(null);
    try {
      const response = await fetch(
        endpoint + "?editing=true&offset=" + offset,
        { cache: "no-store" },
      );
      if (response.status === 401 || response.status === 403) {
        recheckEditorAccess();
        return;
      }
      if (!response.ok) throw new Error();
      const { data } = (await response.json()) as { data: ContactView };
      if (!data.isOwner || !data.editable) {
        recheckEditorAccess();
        return;
      }
      if (data.version !== contact?.version) {
        setError("conflict");
        return;
      }
      setChoices((old) => [
        ...old,
        ...(data.appointmentOptions ?? []).filter(
          (option) => !old.some((o) => o.id === option.id),
        ),
      ]);
      setOffset(data.nextAppointmentOffset);
    } catch {
      setError("peopleLoadFailed");
    } finally {
      lock.current = false;
      setPending(null);
    }
  }
  return (
    <>
      <header>
        <h1>{contact ? l.edit : l.new}</h1>
      </header>
      <form
        aria-busy={!hydrated || busy}
        className="contact-editor"
        ref={form}
        noValidate
        onChange={(event) => {
          dirty();
          const control = event.target as HTMLElement;
          clearFieldIssues(
            control.id,
            control.closest<HTMLElement>("[data-validation-group]")?.id ?? "",
          );
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void submit(false, true);
        }}
      >
        <fieldset disabled={!hydrated || busy}>
          <legend className="screen-reader-only">
            {contact ? l.edit : l.new}
          </legend>
          {fieldIssues.length > 1 && (
            <div className="error-summary" role="alert">
              <strong>{l.invalid}</strong>
              <ul>
                {fieldIssues.map((issue) => (
                  <li key={issue.id}>
                    <button
                      className="button"
                      type="button"
                      onClick={() => document.getElementById(issue.id)?.focus()}
                    >
                      {issue.label} — {issue.message}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(["name", "role", "company", "address", "notes"] as const).map(
            (key) => (
              <FormField
                key={key}
                id={`contact-${key}`}
                label={l[key]}
                required={key === "name"}
                error={messageFor(`contact-${key}`)}
              >
                {key === "notes" || key === "address" ? (
                  <textarea
                    name={key}
                    maxLength={key === "notes" ? 4000 : 1000}
                    defaultValue={contact?.[key] ?? ""}
                  />
                ) : (
                  <input
                    name={key}
                    maxLength={200}
                    required={key === "name"}
                    defaultValue={contact?.[key] ?? ""}
                  />
                )}
              </FormField>
            ),
          )}
          <ContactFieldGroup
            id="contact-methods"
            label={l.methods}
            error={messageFor("contact-methods")}
          >
            {methods.map((method, i) => (
              <fieldset key={method.key}>
                <legend>
                  {l.method} {i + 1}
                </legend>
                <label>
                  {l.method}
                  <select
                    value={method.kind}
                    onChange={(e) =>
                      updateMethod(i, {
                        kind: e.target.value as Method["kind"],
                      })
                    }
                  >
                    <option value="phone">{l.phone}</option>
                    <option value="email">{l.email}</option>
                  </select>
                </label>
                <FormField
                  id={`contact-method-${method.key}-label`}
                  label={l.label}
                  required
                  error={messageFor(`contact-method-${method.key}-label`)}
                >
                  <input
                    maxLength={64}
                    value={method.label}
                    onChange={(e) => updateMethod(i, { label: e.target.value })}
                  />
                </FormField>
                <FormField
                  id={`contact-method-${method.key}-value`}
                  label={l[method.kind]}
                  required
                  error={messageFor(`contact-method-${method.key}-value`)}
                >
                  <input
                    type={method.kind === "email" ? "email" : "tel"}
                    maxLength={method.kind === "email" ? 254 : 64}
                    value={method.value}
                    onChange={(e) => updateMethod(i, { value: e.target.value })}
                  />
                </FormField>
                <label>
                  <input
                    type="checkbox"
                    checked={method.preferred}
                    onChange={(e) =>
                      updateMethod(i, { preferred: e.target.checked })
                    }
                  />
                  {l.preferred}
                </label>
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    clearFieldIssues(
                      `contact-method-${method.key}-label`,
                      `contact-method-${method.key}-value`,
                      "contact-methods",
                    );
                    setMethods((items) =>
                      items.filter((item) => item.key !== method.key),
                    );
                    dirty();
                  }}
                >
                  {l.remove}
                </button>
              </fieldset>
            ))}
            {methods.length < 40 && (
              <button
                type="button"
                className="button"
                onClick={() => {
                  setMethods([
                    ...methods,
                    {
                      key: nextMethod.current++,
                      kind: "phone",
                      label: "",
                      value: "",
                      preferred: false,
                    },
                  ]);
                  dirty();
                }}
              >
                {l.addMethod}
              </button>
            )}
          </ContactFieldGroup>
          <ContactFieldGroup
            id="contact-types"
            label={l.types}
            error={messageFor("contact-types")}
          >
            {suggestedContactTypes.map((type) => (
              <label key={type}>
                <input
                  type="checkbox"
                  name="types"
                  id={`contact-type-${type}`}
                  value={type}
                  checked={suggestedTypes.includes(type)}
                  onChange={(event) =>
                    selectSuggestedType(type, event.target.checked)
                  }
                />
                {l[type]}
              </label>
            ))}
            {custom.map((type) => (
              <label key={type}>
                <input
                  type="checkbox"
                  checked
                  onChange={() =>
                    setCustom((values) => values.filter((v) => v !== type))
                  }
                />
                {type}
              </label>
            ))}
            <FormField
              id="contact-custom-type"
              label={canDefineTypes ? l.custom : l.existingType}
              error={messageFor("contact-custom-type")}
            >
              <input
                value={newType}
                maxLength={64}
                onChange={(e) => setNewType(e.target.value)}
              />
            </FormField>
            <button
              type="button"
              className="button"
              disabled={!newType.trim()}
              onClick={() => void addType()}
            >
              {pending === "checkingType"
                ? l.checkingType
                : canDefineTypes
                  ? l.addType
                  : l.useType}
            </button>
          </ContactFieldGroup>
          {(!contact || contact.isOwner) && (
            <FormField
              id="contact-visibility"
              label={l.visibility}
              error={messageFor("contact-visibility")}
            >
              <select
                value={visibility}
                onChange={(e) =>
                  setVisibility(e.target.value as ContactView["visibility"])
                }
              >
                <option value="shared">{l.shared}</option>
                <option value="private">{l.private}</option>
              </select>
            </FormField>
          )}
          {visibility === "private" &&
            (!contact ? (
              <p>{l.appointLater}</p>
            ) : (
              contact.isOwner && (
                <ContactFieldGroup
                  id="contact-appointments"
                  label={l.appointments}
                  error={messageFor("contact-appointments")}
                >
                  {choices.map((c) => (
                    <label key={c.id}>
                      <input
                        type="checkbox"
                        checked={appointments.includes(c.id)}
                        onChange={(e) =>
                          setAppointments((ids) =>
                            e.target.checked
                              ? [...ids, c.id]
                              : ids.filter((id) => id !== c.id),
                          )
                        }
                      />
                      <span className="contact-appointee">
                        {c.name}
                        <small>
                          {l.memberReference} {c.id}
                        </small>
                      </span>
                    </label>
                  ))}
                  {appointments.some(
                    (id) => !choices.some((option) => option.id === id),
                  ) && (
                    <button
                      className="button"
                      type="button"
                      onClick={() => {
                        clearFieldIssues("contact-appointments");
                        setAppointments((ids) =>
                          ids.filter((id) =>
                            choices.some((option) => option.id === id),
                          ),
                        );
                        dirty();
                      }}
                    >
                      {l.removeUnavailable}
                    </button>
                  )}
                  {offset != null && (
                    <button
                      className="button"
                      type="button"
                      onClick={() => void loadChoices()}
                    >
                      {pending === "loadingPeople"
                        ? l.loadingPeople
                        : l.morePeople}
                    </button>
                  )}
                </ContactFieldGroup>
              )
            ))}
          <label>
            <input
              name="emergencySelected"
              type="checkbox"
              defaultChecked={contact?.emergencySelected}
            />
            {l.emergency}
          </label>
          {error && (
            <p role="alert">
              {l[error]}{" "}
              {error === "conflict" && (
                <a
                  href={contactPath(
                    weddingId,
                    locale,
                    contact ? contact.id + "/edit" : "new",
                  )}
                >
                  {l.reload}
                </a>
              )}
            </p>
          )}
          <button className="button button--primary" type="submit">
            {pending === "saving" ? l.saving : l.save}
          </button>{" "}
          <ContactNavigationLink href={back} keepDirectory={keepDirectory}>
            {l.cancel}
          </ContactNavigationLink>
          {contact && (
            <NextIntlClientProvider locale={locale} messages={{}}>
              <ConfirmationDialog
                title={l.archive}
                description={l.archiveHint}
                triggerLabel={pending === "archiving" ? l.archiving : l.archive}
                cancelLabel={l.cancel}
                confirmLabel={l.confirm}
                risk="destructive"
                disabled={busy}
                onConfirm={() => void submit(true, true)}
              />
            </NextIntlClientProvider>
          )}
        </fieldset>
      </form>
    </>
  );
}
