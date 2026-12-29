import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  decisionFieldsSchema,
  decisionCreatedResponseSchema,
  decisionResponseSchema,
  guestCollectionResponseSchema,
  type DecisionDetail,
  type DecisionFields,
} from "@vowora/contracts";
import {
  useWorkspaceNavigationGuard,
  type GuardSaveResult,
} from "../../../../components/app-shell";
import { FormField } from "../../../../components/ui/shared-patterns";
import { decisionMessages } from "../../../../lib/decision-messages";
import { weddingMessages } from "../../../../lib/wedding-messages";
import {
  categoryName,
  href,
  writeDecision,
  type Catalog,
  type Scope,
} from "./common";

type Props = {
  scope: Scope;
  canLink: boolean;
  checking: boolean;
  accessChecked: () => boolean;
  reload: () => void;
  catalog: Catalog;
  detail?: DecisionDetail;
  deny: () => void;
};
type Group = DecisionDetail["linkedGroups"][number];
function GroupPicker({
  scope,
  deny,
  guestDenied,
  group,
  change,
}: {
  scope: Scope;
  deny: () => void;
  guestDenied: () => void;
  group: Group | undefined;
  change: (value: Group | undefined) => void;
}) {
  const l = decisionMessages[scope.locale];
  const [open, setOpen] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const [data, setData] = useState<{
    items: Group[];
    nextCursor: string | null;
  }>();
  const [failed, fail] = useState(false);
  const { weddingId, tag } = scope;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const cursor = pages.at(-1);
      const response = await fetch(
        "/api/v1/weddings/" +
          weddingId +
          "/guests" +
          (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
        {
          signal,
          cache: "no-store",
          headers: { "x-vowora-guest-session": tag },
        },
      );
      if (signal.aborted) return;
      if (response.status === 401) return deny();
      if (response.status === 403) return guestDenied();
      if (!response.ok) throw new Error();
      const { data: result } = guestCollectionResponseSchema.parse(
        await response.json(),
      );
      if (!signal.aborted)
        setData({
          items: result.items.map(({ id, name }) => ({ id, name })),
          nextCursor: result.nextCursor,
        });
    }
    void load().catch(() => {
      if (!signal.aborted) fail(true);
    });
    return () => controller.abort();
  }, [open, pages, tag, weddingId, deny, guestDenied]);
  function page(value: string[]) {
    fail(false);
    setData(undefined);
    setPages(value);
  }
  return (
    <fieldset>
      <legend>{l.links}</legend>
      <p>{group?.name ?? l.noLink}</p>
      <button
        type="button"
        className="button button--secondary"
        aria-expanded={open}
        onClick={() => {
          page([]);
          setOpen(!open);
        }}
      >
        {l.link}
      </button>
      {open && (
        <>
          {failed ? (
            <button type="button" onClick={() => page([])}>
              {l.retry}
            </button>
          ) : !data ? (
            <p role="status">{l.loading}</p>
          ) : (
            <>
              <label className="field">
                {l.links}
                <select
                  value={group?.id ?? ""}
                  onChange={(event) => {
                    change(data.items.find((g) => g.id === event.target.value));
                    setOpen(false);
                  }}
                >
                  <option value="">{l.noLink}</option>
                  {group && !data.items.some((g) => g.id === group.id) && (
                    <option value={group.id}>{group.name}</option>
                  )}
                  {data.items.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>
              {pages.length > 0 && (
                <button type="button" onClick={() => page(pages.slice(0, -1))}>
                  {l.before}
                </button>
              )}
              {data.nextCursor && (
                <button
                  type="button"
                  onClick={() => page([...pages, data.nextCursor!])}
                >
                  {l.next}
                </button>
              )}
            </>
          )}
        </>
      )}
    </fieldset>
  );
}

export function DecisionEditor({
  scope,
  canLink,
  checking,
  accessChecked,
  reload,
  catalog,
  detail,
  deny,
}: Props) {
  const { locale } = scope,
    l = decisionMessages[locale],
    m = weddingMessages(locale);
  const guard = useWorkspaceNavigationGuard();
  const [item] = useState(
    () => detail && { ...detail.item, guestGroupId: undefined },
  );
  const [requestId] = useState(() => crypto.randomUUID());
  const [title, setTitle] = useState(item?.title ?? "");
  const [status, setStatus] = useState<DecisionFields["status"]>(
    item?.status ?? "open",
  );
  const [date, setDate] = useState(item?.dueDate ?? "");
  const [reminder, setReminder] = useState(item?.reminderDate ?? "");
  const [category, setCategory] = useState(item?.categoryId ?? "");
  // Undefined means untouched. A permission refresh can reveal or redact the
  // saved link without changing the decision version. Never clear that link
  // on an unrelated edit or restore an old selection after access is lost.
  const [link, setLink] = useState<Group | null | "discarded">();
  const reviewLink = link === "discarded";
  if (!canLink && link !== undefined && !reviewLink) setLink("discarded");
  const group =
    link === undefined
      ? detail?.linkedGroups.find((g) => g.id === detail.item.guestGroupId)
      : reviewLink
        ? undefined
        : (link ?? undefined);
  const [options, setOptions] = useState(item?.options.join("\n") ?? "");
  const [choice, setChoice] = useState(
    item?.outcome?.kind === "option" ? item.outcome.value : "",
  );
  const [custom, setCustom] = useState(
    item?.outcome?.kind === "custom" ? item.outcome.value : "",
  );
  const [rationale, setRationale] = useState(item?.outcome?.rationale ?? "");
  const [invalid, setInvalid] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  // A Guests denial does not establish whether the decision is editable.
  // Drop the link draft and recheck the record (or creation permissions)
  // before showing the remaining edits. Never retry a write automatically.
  const guestDenied = useCallback(() => {
    setLink((current) => (current === undefined ? undefined : "discarded"));
    setError(l.guestUnavailable);
    reload();
  }, [l, reload]);
  const [pending, busy] = useState(false);
  const [receipt, saved] = useState(false);
  const lock = useRef(false);
  const live = useRef(true);
  const saveRef = useRef<(navigate: boolean) => Promise<GuardSaveResult>>(
    async () => false,
  );
  const target = href(scope, item ? "/" + item.id : "");
  const resolved = status === "decided" || status === "cancelled";
  const choices =
    options === item?.options.join("\n")
      ? item.options
      : options
          .split("\n")
          .map((v) => v.trim())
          .filter(Boolean);
  const selected = choices.includes(choice) ? choice : "";
  const changed = item?.version !== detail?.item.version;
  const categoryGone =
    !!category &&
    !catalog.items.some(
      (c) =>
        c.id === category &&
        !c.expiresAt &&
        (!c.hidden || category === item?.categoryId),
    );
  useEffect(() => {
    live.current = true;
    const unregister = guard?.register({
      save: () => saveRef.current(true),
      labels: {
        title: m.unsavedTitle,
        description: l.unsaved,
        save: m.unsavedSave,
        discard: m.unsavedDiscard,
        stay: m.unsavedStay,
        saveFailed: l.saveError,
      },
    });
    return () => {
      live.current = false;
      unregister?.();
    };
  }, [guard, l, m]);
  function dirty() {
    guard?.setDirty(true);
    setError(undefined);
    setInvalid([]);
  }
  async function save(navigate: boolean): Promise<GuardSaveResult> {
    if (lock.current || !live.current) return false;
    function failure(message: string, id = "decision-error") {
      setError(message);
      requestAnimationFrame(() => document.getElementById(id)?.focus());
      return { invalidFieldId: id };
    }
    if (checking || !accessChecked()) return failure(l.checkAccess);
    if (link === "discarded") return { invalidFieldId: "decision-review-link" };
    if (changed || categoryGone) return failure(l.conflict);
    const invalidDates = ["dueDate", "reminderDate"].filter((key) => {
      const input = document.getElementById("decision-" + key);
      return input instanceof HTMLInputElement && input.validity.badInput;
    });
    if (invalidDates.length) {
      setInvalid(invalidDates);
      return failure(l.invalid, "decision-" + invalidDates[0]);
    }
    const fields = decisionFieldsSchema.safeParse({
      title,
      status,
      dueDate: date || null,
      reminderDate: resolved ? null : reminder || null,
      categoryId: category || null,
      options: choices,
      ...(canLink && link !== undefined
        ? { guestGroupId: link?.id ?? null }
        : {}),
      outcome:
        status === "decided"
          ? {
              kind: selected ? "option" : "custom",
              value: selected || custom,
              rationale: rationale.trim() || null,
            }
          : null,
    });
    if (!fields.success) {
      const keys = fields.error.issues.map((i) => String(i.path[0]));
      setInvalid(keys);
      return failure(l.invalid, "decision-" + keys[0]);
    }
    busy(true);
    lock.current = true;
    if (!navigate) guard?.setFormSaving(true);
    try {
      const response = item
        ? await writeDecision(
            scope,
            "/" + item.id,
            { ...fields.data, expectedVersion: item.version },
            "PATCH",
          )
        : await writeDecision(scope, "", { ...fields.data, requestId });
      if (!live.current) return false;
      if (response.status === 401 || response.status === 403) {
        if (response.status === 403 && fields.data.guestGroupId !== undefined) {
          guestDenied();
          return { invalidFieldId: "decision-review-link" };
        }
        deny();
        return false;
      }
      if (response.status === 409 || response.status === 400)
        return failure(l.conflict);
      if (!response.ok) throw new Error();
      const { data } = (
        item ? decisionResponseSchema : decisionCreatedResponseSchema
      ).parse(await response.json());
      if (!live.current) return false;
      guard?.setDirty(false);
      if (!navigate) {
        if ("version" in data)
          guard?.replaceAfterSave(href(scope, "/" + data.id));
        else saved(true);
      }
      return true;
    } catch {
      return live.current && failure(l.saveError);
    } finally {
      lock.current = false;
      if (live.current) {
        busy(false);
        if (!navigate) guard?.setFormSaving(false);
      }
    }
  }
  useLayoutEffect(() => {
    saveRef.current = save;
  });
  if (receipt)
    return (
      <>
        <p role="status">{l.saved}</p>
        <a href={href(scope)}>{l.all}</a>
      </>
    );
  const issue = (field: string, message: string) =>
    invalid.includes(field) ? { error: message } : {};
  return (
    <>
      <h1 id="decision-heading" tabIndex={-1}>
        {item ? l.edit : l.new}
      </h1>
      <form
        autoComplete="off"
        onFocusCapture={(event) => {
          const control = event.target;
          const actions = event.currentTarget.querySelector<HTMLElement>(
            ":scope > .button-row",
          );
          const nav = document.querySelector<HTMLElement>(".mobile-bottom-nav");
          const header =
            document.querySelector<HTMLElement>(".app-shell__header");
          const top = header?.getBoundingClientRect().bottom ?? 0;
          let bottom = nav?.offsetHeight
            ? nav.getBoundingClientRect().top
            : window.innerHeight;
          if (
            actions &&
            !actions.contains(control) &&
            getComputedStyle(actions).position === "sticky"
          ) {
            bottom = Math.min(bottom, actions.getBoundingClientRect().top);
          }
          // Native Tab scrolling ignores fixed navigation and wrapped actions.
          const rect = control.getBoundingClientRect();
          if (rect.height && (rect.top < top + 4 || rect.bottom > bottom - 4)) {
            window.scrollBy({
              top: (rect.top + rect.bottom - top - bottom) / 2,
              behavior: "instant",
            });
          }
        }}
        noValidate
        onChange={dirty}
        onSubmit={(event) => {
          event.preventDefault();
          void save(false);
        }}
      >
        <fieldset disabled={pending}>
          <FormField
            id="decision-title"
            label={l.name}
            required
            {...issue("title", l.required)}
          >
            <input
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </FormField>
          {item?.status === "decided" || item?.status === "cancelled" ? (
            <p>
              {l.status} · {l[status]}
            </p>
          ) : (
            <FormField id="decision-status" label={l.status} required>
              <select
                value={status}
                onChange={(e) => {
                  const next = e.target.value as DecisionFields["status"];
                  if (next === "deferred") {
                    setDate("");
                    setReminder("");
                  }
                  setStatus(next);
                }}
              >
                {(["open", "deferred", "decided"] as const).map((s) => (
                  <option key={s} value={s}>
                    {l[s]}
                  </option>
                ))}
              </select>
            </FormField>
          )}
          <FormField
            id="decision-category"
            label={l.category}
            optionalLabel={m.optional}
          >
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              <option value="">{l.none}</option>
              {categoryGone && (
                <option disabled value={category}>
                  {l.retired}
                </option>
              )}
              {catalog.items
                .filter(
                  (c) =>
                    !c.expiresAt && (!c.hidden || c.id === item?.categoryId),
                )
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {categoryName(locale, c.id, c.name)}
                  </option>
                ))}
            </select>
          </FormField>
          <div className="decision-dates">
            <FormField
              id="decision-dueDate"
              label={status === "deferred" ? l.follow : l.dueDate}
              optionalLabel={m.optional}
              {...issue("dueDate", m.invalidDate)}
            >
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </FormField>
            {!resolved && (
              <FormField
                id="decision-reminderDate"
                label={l.reminderDate}
                optionalLabel={m.optional}
                {...issue("reminderDate", m.invalidDate)}
              >
                <input
                  type="date"
                  value={reminder}
                  onChange={(e) => setReminder(e.target.value)}
                />
              </FormField>
            )}
          </div>
          <FormField
            id="decision-options"
            label={l.options}
            optionalLabel={m.optional}
            description={l.lines}
            {...issue("options", l.badOptions)}
          >
            <textarea
              rows={3}
              value={options}
              onChange={(e) => setOptions(e.target.value)}
            />
          </FormField>
          {status === "decided" && (
            <>
              <FormField id="decision-choice" label={l.outcome}>
                <select
                  value={selected}
                  onChange={(e) => setChoice(e.target.value)}
                >
                  <option value="">{l.custom}</option>
                  {[...new Set(choices)].map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </FormField>
              {!selected && (
                <FormField
                  id="decision-outcome"
                  label={l.custom}
                  required
                  {...issue("outcome", l.required)}
                >
                  <input
                    maxLength={200}
                    value={custom}
                    onChange={(e) => setCustom(e.target.value)}
                  />
                </FormField>
              )}
              <FormField
                id="decision-rationale"
                label={l.rationale}
                optionalLabel={m.optional}
              >
                <textarea
                  maxLength={4000}
                  value={rationale}
                  onChange={(e) => setRationale(e.target.value)}
                />
              </FormField>
            </>
          )}
          {canLink && !checking && !reviewLink && (
            <GroupPicker
              scope={scope}
              deny={deny}
              guestDenied={guestDenied}
              group={group}
              change={(value) => setLink(value ?? null)}
            />
          )}
        </fieldset>
        {reviewLink && (
          <div>
            <p role="alert" id="decision-link-warning">
              {l.linkDiscarded}
            </p>
            <button
              type="button"
              id="decision-review-link"
              aria-describedby="decision-link-warning"
              onClick={() => {
                setLink(undefined);
                setError(undefined);
              }}
            >
              {l.keepOtherEdits}
            </button>
          </div>
        )}
        {!reviewLink && (error || changed || categoryGone) && (
          <div tabIndex={-1} role="alert" id="decision-error">
            {error ?? l.conflict}
            {detail && changed && (
              <p>
                {l.current} · {detail.item.title} · {l[detail.item.status]}
              </p>
            )}
          </div>
        )}
        <div className="button-row">
          <button
            type="submit"
            disabled={
              pending || checking || reviewLink || changed || categoryGone
            }
          >
            {pending ? l.saving : l.save}
          </button>
          <a className="button button--secondary" href={target}>
            {l.cancel}
          </a>
        </div>
      </form>
    </>
  );
}
