"use client";

import { registerShellHistoryGuard } from "../lib/workspace-history";
import * as Dialog from "@radix-ui/react-dialog";
import {
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleUserRound,
  ClipboardList,
  ContactRound,
  FileText,
  Gauge,
  HeartHandshake,
  Heart,
  Lightbulb,
  MoreHorizontal,
  PiggyBank,
  Settings,
  UsersRound,
  X,
  type LucideIcon,
} from "lucide-react";
import { useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  WeddingNavigationDestination,
  WeddingNavigationDestinationId,
  WeddingNavigationGroup,
  WeddingShellNavigation,
} from "../lib/workspace-navigation";
import { selectMobilePrimaryDestinations } from "../lib/workspace-navigation";
import { ThemePreferenceControl } from "./theme-preference";

const icons: Readonly<Record<WeddingNavigationDestinationId, LucideIcon>> = {
  dashboard: Gauge,
  timeline: ClipboardList,
  decisions: HeartHandshake,
  vendors: ContactRound,
  budget: PiggyBank,
  guests: UsersRound,
  schedule: CalendarDays,
  contacts: ContactRound,
  "documents-notes": FileText,
  inspiration: Lightbulb,
  reports: FileText,
  settings: Settings,
};

interface NavigationGuardLabels {
  readonly title: string;
  readonly description: string;
  readonly save: string | null;
  readonly discard: string;
  readonly stay: string;
  readonly saveFailed: string;
}

export type GuardSaveResult = boolean | { invalidFieldId: string };

interface GuardedForm {
  readonly save: () => Promise<GuardSaveResult>;
  readonly discard?: () => void;
  readonly labels: NavigationGuardLabels;
}

interface WorkspaceNavigationGuard {
  readonly register: (input: GuardedForm) => () => void;
  readonly setDirty: (dirty: boolean) => void;
  readonly setFormSaving: (
    saving: boolean,
    invalidField?: HTMLElement | null,
  ) => void;
  readonly replaceAfterSave: (href: string, navigation?: "client") => void;
}

const NavigationGuardContext = createContext<WorkspaceNavigationGuard | null>(
  null,
);
const NavigationPromptContext = createContext(false);
export function useNavigationPromptOpen() {
  return useContext(NavigationPromptContext);
}
const defaultNavigationGuardLabels: NavigationGuardLabels = {
  title: "Unsaved changes",
  description: "Save your changes before leaving this wedding workspace?",
  save: "Save",
  discard: "Discard",
  stay: "Stay",
  saveFailed: "Your changes could not be saved. Try again before leaving.",
};

export function useWorkspaceNavigationGuard() {
  return useContext(NavigationGuardContext);
}

function NavigationLink({
  destination,
  active,
  compact = false,
  onNavigate,
}: {
  readonly destination: WeddingNavigationDestination;
  readonly active: boolean;
  readonly compact?: boolean;
  readonly onNavigate?: () => void;
}) {
  const Icon = icons[destination.id];
  return (
    <a
      aria-current={active ? "page" : undefined}
      className="shell-nav-link"
      data-compact={compact || undefined}
      href={destination.href}
      onClick={onNavigate}
      title={compact ? destination.label : undefined}
    >
      <Icon aria-hidden="true" size={20} strokeWidth={1.8} />
      <span>{destination.label}</span>
    </a>
  );
}

function WorkspaceContext({
  model,
}: {
  readonly model: WeddingShellNavigation;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const compactContext = (
    <span
      aria-hidden="true"
      className="workspace-context__compact"
      title={`Current workspace: ${model.weddingName}`}
    >
      <Heart aria-hidden="true" size={20} strokeWidth={1.8} />
    </span>
  );
  if (model.workspaceOptions.length === 1) {
    return (
      <div
        className="workspace-context"
        aria-label={model.labels.currentWorkspace}
      >
        {compactContext}
        <strong>{model.weddingName}</strong>
        <span>
          {model.weddingDateLabel} · {model.roleLabel}
        </span>
      </div>
    );
  }
  const visibleWorkspaces = model.workspaceOptions.filter(({ name }) =>
    name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  return (
    <details className="workspace-switcher" ref={detailsRef}>
      <summary ref={summaryRef}>
        {compactContext}
        <span className="screen-reader-only">{model.labels.switchCurrent}</span>
        <span>
          <strong>{model.weddingName}</strong>
          <small>
            {model.weddingDateLabel} · {model.roleLabel}
          </small>
        </span>
      </summary>
      <div className="workspace-switcher__panel">
        <label>
          <span>{model.labels.searchWeddings}</span>
          <input
            onChange={(event) => setQuery(event.currentTarget.value)}
            ref={searchRef}
            type="search"
            value={query}
          />
        </label>
        {visibleWorkspaces.length === 0 ? (
          <div className="workspace-switcher__empty" role="status">
            <p>{model.labels.noWeddings}</p>
            <button
              className="button button--ghost"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              {model.labels.clearSearch}
            </button>
          </div>
        ) : (
          <nav aria-label="Wedding workspaces">
            {visibleWorkspaces.map((workspace) => {
              const content = (
                <>
                  <span>
                    <strong>{workspace.name}</strong>
                    <small>
                      {workspace.dateLabel} · {workspace.roleLabel}
                    </small>
                  </span>
                  {workspace.current ? (
                    <Check aria-hidden="true" size={18} />
                  ) : null}
                </>
              );
              return workspace.current ? (
                <button
                  aria-current="page"
                  key={workspace.weddingId}
                  onClick={() => {
                    detailsRef.current?.removeAttribute("open");
                    summaryRef.current?.focus();
                  }}
                  type="button"
                >
                  {content}
                </button>
              ) : (
                <a href={workspace.href} key={workspace.weddingId}>
                  {content}
                </a>
              );
            })}
          </nav>
        )}
      </div>
    </details>
  );
}

function MoreNavigation({ model }: { readonly model: WeddingShellNavigation }) {
  const [open, setOpen] = useState(false);
  const remaining = model.destinations.filter(
    ({ mobile }) => mobile === "more",
  );
  const groups: readonly { id: WeddingNavigationGroup; label: string }[] = [
    { id: "planning", label: model.labels.planning },
    { id: "people", label: model.labels.people },
    { id: "reports", label: model.labels.reports },
  ];
  const settings = remaining.find(({ id }) => id === "settings");
  const activeInMore = remaining.some(
    ({ id }) => id === model.activeDestination,
  );
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button
          aria-current={activeInMore ? "page" : undefined}
          className="mobile-more-trigger"
          type="button"
        >
          <MoreHorizontal aria-hidden="true" size={22} />
          <span>{model.labels.more}</span>
          {activeInMore ? (
            <span className="mobile-current-label">{model.labels.current}</span>
          ) : null}
          <span className="screen-reader-only">workspace navigation</span>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog__overlay" />
        <Dialog.Content className="mobile-more-sheet">
          <div className="mobile-more-sheet__header">
            <div>
              <Dialog.Title>{model.labels.more}</Dialog.Title>
              <Dialog.Description>
                {model.labels.additionalDestinations} {model.weddingName}
              </Dialog.Description>
            </div>
            <Dialog.Close
              aria-label={model.labels.closeMore}
              className="icon-button"
            >
              <X aria-hidden="true" size={22} />
            </Dialog.Close>
          </div>
          <nav aria-label="More wedding workspace navigation">
            {groups.map((group) => {
              const destinations = remaining.filter(
                ({ mobileGroup }) => mobileGroup === group.id,
              );
              if (destinations.length === 0) return null;
              return (
                <section aria-labelledby={`more-${group.id}`} key={group.id}>
                  <h2 id={`more-${group.id}`}>{group.label}</h2>
                  {destinations.map((destination) => (
                    <NavigationLink
                      active={model.activeDestination === destination.id}
                      destination={destination}
                      key={destination.id}
                      onNavigate={() => setOpen(false)}
                    />
                  ))}
                </section>
              );
            })}
            {settings ? (
              <div className="mobile-more-sheet__settings">
                <NavigationLink
                  active={model.activeDestination === settings.id}
                  destination={settings}
                  onNavigate={() => setOpen(false)}
                />
              </div>
            ) : null}
            {remaining.length === 0 ? (
              <p className="mobile-more-sheet__empty">
                {model.labels.noAdditionalAreas}
              </p>
            ) : null}
          </nav>
          <section aria-labelledby="more-appearance">
            <h2 id="more-appearance">{model.labels.appearance}</h2>
            <ThemePreferenceControl id="app-theme-mobile" />
          </section>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function AppShell({
  model,
  children,
}: {
  readonly model: WeddingShellNavigation;
  readonly children: React.ReactNode;
}) {
  const { push, replace } = useRouter();
  const [collapsed, setCollapsed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<
    | { readonly kind: "link"; readonly href: string }
    | { readonly kind: "back" }
    | null
  >(null);
  const [savingNavigation, setSavingNavigation] = useState(false);
  const [navigationSaveFailed, setNavigationSaveFailed] = useState(false);
  const [guardLabels, setGuardLabels] = useState(defaultNavigationGuardLabels);
  const formRef = useRef<GuardedForm | null>(null);
  const formSaving = useRef(false);
  const historyGuardRef = useRef<string | null>(null);
  const bypassHistoryRef = useRef(false);
  const guardedUrl = useRef("");
  useEffect(
    () =>
      registerShellHistoryGuard(
        () =>
          guardedUrl.current === window.location.href &&
          (historyGuardRef.current !== null || bypassHistoryRef.current),
      ),
    [],
  );

  const invalidFieldRef = useRef<string | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const register = useCallback<WorkspaceNavigationGuard["register"]>(
    (input) => {
      formRef.current = input;
      setGuardLabels(input.labels);
      return () => {
        formRef.current = null;
        formSaving.current = false;
        // A retry can finish or access can be revoked while the prompt is
        // open. Never leave a Save action attached to an unmounted form.
        setPendingNavigation(null);
        setDirty(false);
      };
    },
    [],
  );
  const afterGuardEntry = useCallback((navigate: () => void) => {
    setDirty(false);
    if (!historyGuardRef.current) {
      window.setTimeout(navigate, 0);
      return;
    }
    // Remove the guard's synthetic history entry before fetching the updated record.
    historyGuardRef.current = null;
    bypassHistoryRef.current = true;
    window.addEventListener("popstate", navigate, { once: true });
    window.history.back();
  }, []);
  const replaceAfterSave = useCallback<
    WorkspaceNavigationGuard["replaceAfterSave"]
  >(
    (href, navigation) =>
      afterGuardEntry(() => {
        if (navigation === "client") replace(href);
        else window.location.replace(href);
      }),
    [afterGuardEntry, replace],
  );
  // Direct submits and reconnect retries can begin outside the prompt.
  // Never offer to discard a write that may already have committed.
  const setFormSaving = useCallback<WorkspaceNavigationGuard["setFormSaving"]>(
    (saving, invalidField) => {
      formSaving.current = saving;
      if (saving) setPendingNavigation(null);
      // Reconnect validation can finish while the closing prompt still traps focus.
      if (invalidField) returnFocusRef.current = invalidField;
    },
    [],
  );
  const guard = useMemo(
    () => ({ register, setDirty, replaceAfterSave, setFormSaving }),
    [register, replaceAfterSave, setFormSaving],
  );

  useEffect(() => {
    if (dirty && !historyGuardRef.current) {
      guardedUrl.current = window.location.href;
      // An accepted hard reload can leave a previous form's guard in
      // history. Only this entry can complete the current return traversal.
      const marker = crypto.randomUUID();
      window.history.pushState(
        { ...window.history.state, voworaUnsavedGuard: marker },
        "",
        window.location.href,
      );
      historyGuardRef.current = marker;
    } else if (!dirty && historyGuardRef.current && !pendingNavigation) {
      bypassHistoryRef.current = true;
      window.history.back();
      historyGuardRef.current = null;
    }
  }, [dirty, pendingNavigation]);

  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const captureLink = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      const anchor =
        target instanceof Element
          ? target.closest<HTMLAnchorElement>("a[href]")
          : null;
      if (!anchor || anchor.target || anchor.hasAttribute("download")) return;
      const url = new URL(anchor.href, window.location.href);
      if (
        url.origin !== window.location.origin ||
        url.href === window.location.href
      )
        return;
      event.preventDefault();
      if (formSaving.current) return;
      returnFocusRef.current = anchor;
      setNavigationSaveFailed(false);
      setPendingNavigation({
        kind: "link",
        href: `${url.pathname}${url.search}${url.hash}`,
      });
    };
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", captureLink, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", captureLink, true);
    };
  }, [dirty]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      if (bypassHistoryRef.current) {
        bypassHistoryRef.current = false;
        return;
      }
      if (!dirty || !historyGuardRef.current) return;
      if (event.state?.voworaUnsavedGuard !== historyGuardRef.current) {
        if (!formSaving.current && !pendingNavigation) {
          returnFocusRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
        }
        // forward() is asynchronous. Save and Discard navigate relative to
        // the guard, so wait for its popstate before offering a decision.
        window.history.forward();
        return;
      }
      if (formSaving.current || pendingNavigation) return;
      setNavigationSaveFailed(false);
      setPendingNavigation({ kind: "back" });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [dirty, pendingNavigation]);

  const proceed = useCallback(
    (pending: NonNullable<typeof pendingNavigation>) => {
      setDirty(false);
      setPendingNavigation(null);
      if (pending.kind === "back") {
        bypassHistoryRef.current = true;
        historyGuardRef.current = null;
        // A tab opened directly on this page has only the page and its
        // synthetic guard entry. Going back two entries would do nothing.
        window.history.go(window.history.length === 2 ? -1 : -2);
      } else {
        afterGuardEntry(() => push(pending.href));
      }
    },
    [afterGuardEntry, push],
  );
  const saveAndProceed = useCallback(async () => {
    if (!pendingNavigation || !formRef.current) return;
    setSavingNavigation(true);
    setNavigationSaveFailed(false);
    const saved = await formRef.current.save();
    setSavingNavigation(false);
    if (typeof saved === "object") {
      // The form's identified field becomes reachable after the modal closes.
      invalidFieldRef.current = saved.invalidFieldId;
      setPendingNavigation(null);
    } else if (saved) proceed(pendingNavigation);
    else setNavigationSaveFailed(true);
  }, [pendingNavigation, proceed]);
  const primaryMobile = selectMobilePrimaryDestinations(model.destinations);
  const settings = model.destinations.find(({ id }) => id === "settings");
  return (
    <NavigationGuardContext.Provider value={guard}>
      <div
        className="app-shell"
        data-sidebar-collapsed={collapsed || undefined}
      >
        <aside
          className="app-shell__sidebar"
          aria-label="Wedding workspace sidebar"
        >
          <WorkspaceContext model={model} />
          <nav aria-label="Wedding workspace">
            {model.destinations
              .filter(({ id }) => id !== "settings")
              .map((destination) => (
                <NavigationLink
                  active={model.activeDestination === destination.id}
                  compact={collapsed}
                  destination={destination}
                  key={destination.id}
                />
              ))}
          </nav>
          <div className="app-shell__sidebar-footer">
            {settings ? (
              <NavigationLink
                active={model.activeDestination === settings.id}
                compact={collapsed}
                destination={settings}
              />
            ) : null}
            <button
              aria-expanded={!collapsed}
              className="sidebar-collapse"
              onClick={() => setCollapsed((value) => !value)}
              type="button"
            >
              {collapsed ? (
                <ChevronRight aria-hidden="true" />
              ) : (
                <ChevronLeft aria-hidden="true" />
              )}
              <span>{collapsed ? "Expand sidebar" : "Collapse sidebar"}</span>
            </button>
          </div>
        </aside>

        <header className="app-shell__header">
          <div className="app-shell__mobile-context">
            <WorkspaceContext model={model} />
          </div>
          <nav className="breadcrumbs" aria-label="Breadcrumb">
            <span>{model.weddingName}</span>
            <span aria-hidden="true">/</span>
            <strong>
              {
                model.destinations.find(
                  ({ id }) => id === model.activeDestination,
                )?.label
              }
            </strong>
          </nav>
          <a className="account-link" href="/account">
            <CircleUserRound aria-hidden="true" size={20} />
            <span>{model.labels.account}</span>
          </a>
        </header>

        <main className="app-shell__main" id="main-content" tabIndex={-1}>
          <NavigationPromptContext.Provider value={pendingNavigation !== null}>
            {children}
          </NavigationPromptContext.Provider>
        </main>

        <nav
          className="mobile-bottom-nav"
          aria-label="Primary wedding navigation"
        >
          {primaryMobile.map((destination) => (
            <NavigationLink
              active={model.activeDestination === destination.id}
              destination={destination}
              key={destination.id}
            />
          ))}
          <MoreNavigation model={model} />
        </nav>
      </div>
      <Dialog.Root
        open={pendingNavigation !== null}
        onOpenChange={(open) => {
          if (!open && !savingNavigation) setPendingNavigation(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog__overlay" />
          <Dialog.Content
            className="dialog__content"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const invalidField =
                invalidFieldRef.current &&
                document.getElementById(invalidFieldRef.current);
              invalidFieldRef.current = null;
              (invalidField || returnFocusRef.current)?.focus();
            }}
          >
            <Dialog.Title>{guardLabels.title}</Dialog.Title>
            <Dialog.Description>{guardLabels.description}</Dialog.Description>
            {navigationSaveFailed ? (
              <p className="field__error" role="alert">
                {guardLabels.saveFailed}
              </p>
            ) : null}
            <div className="dialog__actions">
              <button
                className="button button--primary"
                disabled={savingNavigation}
                onClick={() =>
                  guardLabels.save === null
                    ? setPendingNavigation(null)
                    : void saveAndProceed()
                }
                type="button"
              >
                {guardLabels.save ?? guardLabels.stay}
              </button>
              <button
                className="button button--secondary"
                disabled={savingNavigation}
                onClick={() => {
                  if (!pendingNavigation) return;
                  formRef.current?.discard?.();
                  proceed(pendingNavigation);
                }}
                type="button"
              >
                {guardLabels.discard}
              </button>
              {guardLabels.save !== null && (
                <Dialog.Close asChild>
                  <button
                    className="button button--ghost"
                    disabled={savingNavigation}
                    type="button"
                  >
                    {guardLabels.stay}
                  </button>
                </Dialog.Close>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </NavigationGuardContext.Provider>
  );
}
