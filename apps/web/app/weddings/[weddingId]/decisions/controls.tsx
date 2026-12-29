import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  useNavigationPromptOpen,
  useWorkspaceNavigationGuard,
  type GuardSaveResult,
} from "../../../../components/app-shell";
import { weddingMessages } from "../../../../lib/wedding-messages";
import {
  suggestedDecisionCategories,
  decisionSharesResponseSchema,
  decisionResponseSchema,
  decisionCatalogResponseSchema,
  type DecisionCategoryCommand,
  type DecisionDetail,
} from "@vowora/contracts";
import { decisionMessages } from "../../../../lib/decision-messages";
import {
  categoryName,
  writeDecision,
  type Catalog,
  type Scope,
} from "./common";

type Props = {
  scope: Scope;
  deny: () => void;
  reload: (result?: "denied" | "saved") => void;
};
type Command = {
  title: string;
  description: string;
  name?: string;
  path: string;
  body: (name: string) => unknown;
  destructive?: boolean;
};
function useCommand({
  scope,
  reload,
  deny,
  accessChecked,
}: Props & { accessChecked?: () => boolean }) {
  const [command, set] = useState<Command>();
  const [pending, busy] = useState(false);
  const [error, setError] = useState<string>();
  const lock = useRef(false);
  const trigger = useRef<HTMLElement | null>(null);
  const [draftName, setDraftName] = useState("");
  const l = decisionMessages[scope.locale];
  const m = weddingMessages(scope.locale);
  const guard = useWorkspaceNavigationGuard();
  const navigating = useNavigationPromptOpen();
  const [confirmExit, setConfirmExit] = useState(false);
  const stay = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const dirty = command?.name !== undefined && draftName !== command.name;
  const save = useRef<() => Promise<GuardSaveResult>>(async () => false);
  useLayoutEffect(() => {
    save.current = async () => {
      if (!command || !dirty) return false;
      const saved = await run(command, true);
      return saved || { invalidFieldId: "decision-category-name" };
    };
  });
  // Only an edited category name owns a navigation guard. A board can
  // have several other mounted commands, including one per trash button.
  useEffect(() => {
    if (!dirty || !guard) return;
    const unregister = guard.register({
      save: () => save.current(),
      discard: () => set(undefined),
      labels: {
        title: m.unsavedTitle,
        description: l.unsaved,
        save: m.unsavedSave,
        discard: m.unsavedDiscard,
        stay: m.unsavedStay,
        saveFailed: l.saveError,
      },
    });
    guard.setDirty(true);
    return unregister;
  }, [dirty, guard, l, m]);
  useEffect(() => {
    if (confirmExit) stay.current?.focus();
    else if (!pending) input.current?.focus();
  }, [confirmExit, pending]);

  function show(next?: Command) {
    if (lock.current) return;
    if (next) {
      trigger.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setDraftName(next.name ?? "");
    }
    setConfirmExit(false);
    setError(undefined);
    set(next);
  }
  async function run(action: Command, navigatingAway = false) {
    if (lock.current) return;
    setConfirmExit(false);
    const name = draftName.trim();
    const editing = action.name !== undefined;
    if (editing && !name) return setError(l.required);
    if (editing && !accessChecked?.()) return setError(l.checkAccess);
    if (editing && !navigatingAway) guard?.setFormSaving(true);
    lock.current = true;
    busy(true);
    setError(undefined);
    try {
      const update =
        action.path !== "/categories" && !action.path.endsWith("/shares");
      const response = await writeDecision(
        scope,
        action.path,
        action.body(name),
        update ? "PATCH" : "POST",
      );
      if (response.status === 401) return deny();
      if (response.status === 403) {
        // A denied action can have narrower scope than the board or record.
        // Close the stale confirmation and recheck View before any feedback.
        trigger.current = null;
        set(undefined);
        reload("denied");
        return;
      }
      if (response.status === 409 || response.status === 400)
        return setError(l.conflict);
      if (!response.ok) throw new Error();
      const schema = update
        ? decisionResponseSchema
        : action.path === "/categories"
          ? decisionCatalogResponseSchema
          : decisionSharesResponseSchema;
      schema.parse(await response.json());
      trigger.current = null;
      set(undefined);
      if (!navigatingAway) reload("saved");
      return true;
    } catch {
      setError(l.saveError);
    } finally {
      if (editing && !navigatingAway) guard?.setFormSaving(false);
      lock.current = false;
      busy(false);
    }
  }
  const dialog = command && !navigating && (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (open || lock.current) return;
        if (dirty) setConfirmExit(!confirmExit);
        else show();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog__overlay" />
        <Dialog.Content
          className="dialog__content decisions"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (trigger.current?.isConnected) trigger.current.focus();
          }}
          lang={scope.locale}
        >
          <Dialog.Title>
            {confirmExit ? m.unsavedTitle : command.title}
          </Dialog.Title>
          <Dialog.Description>
            {confirmExit ? l.unsaved : command.description}
          </Dialog.Description>
          {confirmExit ? (
            <div className="dialog__actions">
              <button
                type="button"
                ref={stay}
                onClick={() => setConfirmExit(false)}
              >
                {m.unsavedStay}
              </button>
              <button
                type="button"
                onClick={() => {
                  show();
                  if (error === l.conflict) reload();
                }}
              >
                {m.unsavedDiscard}
              </button>
              <button type="button" onClick={() => void run(command)}>
                {m.unsavedSave}
              </button>
            </div>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void run(command);
              }}
            >
              {command.name !== undefined && (
                <label className="field">
                  {l.category}
                  <input
                    id="decision-category-name"
                    ref={input}
                    name="name"
                    disabled={pending}
                    required
                    maxLength={200}
                    value={draftName}
                    onChange={(event) => {
                      setDraftName(event.target.value);
                    }}
                    autoComplete="off"
                  />
                </label>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="button-row">
                <Dialog.Close
                  type="button"
                  className="button button--secondary"
                  disabled={pending}
                >
                  {l.cancel}
                </Dialog.Close>
                {error === l.conflict ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (dirty) return setConfirmExit(true);
                      trigger.current = null;
                      show();
                      reload();
                    }}
                  >
                    {l.review}
                  </button>
                ) : (
                  <button
                    type="submit"
                    className={
                      command.destructive ? "decision-danger" : undefined
                    }
                    disabled={pending}
                  >
                    {pending ? l.saving : command.title}
                  </button>
                )}
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
  return { show, dialog };
}

type ShareMember = NonNullable<DecisionDetail["shares"]>["members"][number];

function sharingRecipients(members: ShareMember[]) {
  // Match names as rendered, including whitespace collapsed by the browser.
  const key = (name: string) =>
    name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  const groups = new Map<string, string[]>();
  for (const { name, actorId } of members) {
    const group = groups.get(key(name));
    if (group) group.push(actorId);
    else groups.set(key(name), [actorId]);
  }
  return members.map((member) => {
    const { name, actorId } = member;
    const group = groups.get(key(name))!;
    if (group.length === 1) return { member, label: name };
    // Extend the suffix when the last eight characters are not unique.
    let width = 8;
    while (
      group.some((id) => id !== actorId && id.endsWith(actorId.slice(-width)))
    )
      width += 4;
    return { member, label: name + " · #" + actorId.slice(-width) };
  });
}

export function RecordControls(props: Props & { detail: DecisionDetail }) {
  const {
    scope,
    detail: { item, editable, shares },
  } = props;
  const { show, dialog } = useCommand(props);
  const l = decisionMessages[scope.locale];
  const path = "/" + item.id;
  const reopen = item.status === "decided";
  const access = (level: "edit" | "view" | "none") =>
    level === "edit" ? l.accessEdit : l[level];
  return (
    <>
      {editable && item.status !== "cancelled" && (
        <button
          className="button button--secondary"
          onClick={() =>
            show({
              path,
              title: reopen ? l.reopen : l.cancelDecision,
              description: item.title + (reopen ? "" : " · " + l.cancelInfo),
              destructive: !reopen,
              body: () => ({
                expectedVersion: item.version,
                status: reopen ? "open" : "cancelled",
              }),
            })
          }
        >
          {reopen ? l.reopen : l.cancelDecision}
        </button>
      )}
      {!!shares?.members.length && (
        <section>
          <h2>{l.shareTitle}</h2>
          <p>{l.shareInfo}</p>
          <ul>
            {sharingRecipients(shares.members).map(({ member, label }) => (
              <li className="decision-control" key={member.actorId}>
                <span>
                  <strong>{label}</strong> · {access(member.access)}
                  {member.shared && " · " + l.shared}
                </span>
                {(member.shared || member.sharedAccess !== "none") && (
                  <button
                    className="button button--secondary"
                    onClick={() =>
                      show({
                        path: path + "/shares",
                        title: member.shared ? l.unshare : l.share,
                        description: [
                          label,
                          item.title,
                          access(member.access) +
                            " → " +
                            access(
                              member.shared ? "none" : member.sharedAccess,
                            ),
                          l.shareInfo,
                        ].join(" · "),
                        destructive: member.shared,
                        body: () => ({
                          actorId: member.actorId,
                          expectedVersion: member.version,
                          expectedAccess: member.access,
                          expectedResult: member.shared
                            ? "none"
                            : member.sharedAccess,
                          shared: !member.shared,
                        }),
                      })
                    }
                  >
                    {member.shared ? l.unshare : l.share} · {label}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {dialog}
    </>
  );
}

type Suggested = (typeof suggestedDecisionCategories)[number];
const suggested = (id: string): id is Suggested =>
  suggestedDecisionCategories.some((value) => value === id);
type CategoryProps = Props & {
  catalog: Catalog;
  checking: boolean;
  accessChecked: () => boolean;
};

function useCategoryCommand(props: CategoryProps) {
  const { show, dialog } = useCommand(props);
  function manage(
    title: string,
    description: string,
    action: (name: string) => DecisionCategoryCommand["change"],
    name?: string,
    destructive = false,
  ) {
    show({
      path: "/categories",
      title,
      description,
      destructive,
      ...(name !== undefined ? { name } : {}),
      body: (value) => ({
        expectedVersion: props.catalog.version,
        change: action(value),
      }),
    });
  }
  return { manage, dialog: !props.checking && dialog };
}

// Keep the confirmation separate from draft state. Revoking a share can
// change the visible assignment count without changing the catalog version.
function TrashCategory(
  props: CategoryProps & {
    id: string;
    label: string;
    assigned: number;
  },
) {
  const {
    scope: { locale },
    id,
    label,
    assigned,
  } = props;
  const l = decisionMessages[locale];
  const { manage, dialog } = useCategoryCommand(props);
  return (
    <>
      <button
        onClick={() =>
          manage(
            l.trash,
            label +
              " · " +
              l.trashInfo +
              " · " +
              new Intl.NumberFormat(locale).format(assigned),
            () => ({
              action: "trash",
              id,
              confirmName: label,
              confirmCount: assigned,
            }),
            undefined,
            true,
          )
        }
      >
        {l.trash}
      </button>
      {dialog}
    </>
  );
}

export function CategoryManager(props: CategoryProps) {
  const {
    scope: { locale },
    catalog,
  } = props;
  const l = decisionMessages[locale];
  const { manage, dialog } = useCategoryCommand(props);
  const ids = catalog.items.map((item) => item.id).filter(suggested);
  return (
    <details hidden={props.checking} className="decision-categories">
      <summary>{l.categories}</summary>
      <button
        onClick={() =>
          manage(
            l.newCategory,
            l.categories,
            (name) => ({ action: "create", name }),
            "",
          )
        }
      >
        {l.newCategory}
      </button>
      <ul>
        {catalog.items.map((item) => {
          const { id, hidden, expiresAt, assigned } = item;
          const label = categoryName(locale, id, item.name);
          if (suggested(id) && !catalog.canManageSuggested) return null;
          const index = suggested(id) ? ids.indexOf(id) : -1;
          function move(shift: number) {
            const order = [...ids];
            order.splice(index + shift, 0, ...order.splice(index, 1));
            manage(shift < 0 ? l.up : l.down, label, () => ({
              action: "order",
              ids: order,
            }));
          }
          return (
            <li key={id} className="decision-control">
              <strong>
                {label}
                {hidden && " · " + l.hidden}
                {expiresAt &&
                  " · " +
                    l.expires +
                    " " +
                    new Intl.DateTimeFormat(locale, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    }).format(new Date(expiresAt))}
              </strong>
              <div role="group" aria-label={label} className="button-row">
                {expiresAt ? (
                  <>
                    <button
                      onClick={() =>
                        manage(l.restore, label, () => ({
                          action: "restore",
                          id,
                        }))
                      }
                    >
                      {l.restore}
                    </button>
                    <button
                      onClick={() =>
                        manage(
                          l.delete,
                          label + " · " + l.deleteInfo,
                          () => ({ action: "delete", id, confirmName: label }),
                          undefined,
                          true,
                        )
                      }
                    >
                      {l.delete}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      onClick={() =>
                        manage(
                          l.rename,
                          label,
                          (name) => ({ action: "rename", name, id }),
                          label,
                        )
                      }
                    >
                      {l.rename}
                    </button>
                    {suggested(id) ? (
                      <>
                        <button disabled={index === 0} onClick={() => move(-1)}>
                          {l.up}
                        </button>
                        <button
                          disabled={index === ids.length - 1}
                          onClick={() => move(1)}
                        >
                          {l.down}
                        </button>
                        <button
                          onClick={() =>
                            manage(hidden ? l.restore : l.hide, label, () => ({
                              action: "hide",
                              id,
                              hidden: !hidden,
                            }))
                          }
                        >
                          {hidden ? l.restore : l.hide}
                        </button>
                      </>
                    ) : (
                      <TrashCategory
                        key={JSON.stringify([
                          catalog.version,
                          id,
                          label,
                          assigned,
                        ])}
                        {...props}
                        id={id}
                        label={label}
                        assigned={assigned}
                      />
                    )}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {dialog}
    </details>
  );
}
