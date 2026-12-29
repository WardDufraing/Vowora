"use client";
import type { FocusEvent, ReactNode } from "react";
import { ListChecks, ChevronRight } from "lucide-react";
import {
  decisionAttentionResponseSchema,
  decisionBoardResponseSchema,
  type DecisionFields,
} from "@vowora/contracts";
import { decisionMessages } from "../../../../lib/decision-messages";
import {
  categoryName,
  categoryLabel,
  Due,
  href,
  useDecisions,
  Unavailable,
  type Scope,
} from "./common";
import { DecisionEditor } from "./editor";
import { CategoryManager } from "./controls";

function keepFocusVisible(event: FocusEvent<HTMLElement>) {
  const control = event.target;
  // React also bubbles focus from portaled dialogs. Their own scroll
  // container is independent of the page and the shell navigation.
  if (!event.currentTarget.contains(control)) return;
  const actions = control
    .closest("form")
    ?.querySelector<HTMLElement>(":scope > .button-row");
  const nav = document.querySelector<HTMLElement>(".mobile-bottom-nav");
  const header = document.querySelector<HTMLElement>(".app-shell__header");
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
}

export function DecisionSurface({
  locale,
  children,
}: {
  locale: Scope["locale"];
  children: ReactNode;
}) {
  return (
    <div className="decisions" lang={locale} onFocusCapture={keepFocusVisible}>
      {children}
    </div>
  );
}

function Entry({
  scope,
  item,
  category,
}: {
  scope: Scope;
  item: Pick<DecisionFields, "status" | "dueDate" | "title"> & { id: string };
  category: string | null;
}) {
  const { locale } = scope;
  return (
    <li>
      <a href={href(scope, "/" + item.id)}>
        <span>
          <strong>{item.title}</strong>
          <span className="decision-meta">
            <span className="decision-status">
              {decisionMessages[locale][item.status]}
            </span>
            <Due item={item} locale={locale} />
            {category && <span>{category}</span>}
          </span>
        </span>
        <ChevronRight aria-hidden="true" />
      </a>
    </li>
  );
}

export function DecisionCard({ scope }: { scope: Scope }) {
  const { locale } = scope,
    l = decisionMessages[locale];
  const { data, feedback, state } = useDecisions(
    scope,
    "/attention",
    decisionAttentionResponseSchema,
  );
  if (state === "denied") return null;
  return (
    <section
      className="decisions decision-card"
      onFocusCapture={keepFocusVisible}
      aria-labelledby="attention-heading"
    >
      <h2 id="attention-heading">
        <ListChecks aria-hidden="true" />
        {l.attention}
      </h2>
      {feedback ??
        (data?.length ? (
          <ul className="decision-entries">
            {data.map((item) => (
              <Entry
                key={item.id}
                scope={scope}
                item={item}
                category={
                  item.categoryId &&
                  categoryName(locale, item.categoryId, item.categoryName)
                }
              />
            ))}
          </ul>
        ) : (
          <p>{l.clear}</p>
        ))}
      <a href={href(scope)}>{l.all}</a>
    </section>
  );
}

export function DecisionBoard({
  scope,
  create,
}: {
  scope: Scope;
  create: boolean;
}) {
  const { locale } = scope,
    l = decisionMessages[locale];
  const {
    feedback,
    data,
    state,
    deny,
    reload,
    pagination,
    actionFeedback,
    accessChecked,
  } = useDecisions(scope, "/board", decisionBoardResponseSchema);
  if (create)
    return (
      <>
        {feedback}
        {data && (
          <div hidden={state !== "ready"}>
            {data.creatable ? (
              <DecisionEditor
                accessChecked={accessChecked}
                checking={state !== "ready"}
                reload={reload}
                scope={scope}
                canLink={data.canLinkGuests}
                catalog={data.catalog}
                deny={deny}
              />
            ) : (
              <Unavailable scope={scope} />
            )}
          </div>
        )}
      </>
    );
  return (
    <>
      <header>
        <h1 id="decision-heading" tabIndex={-1}>
          {l.title}
        </h1>
        {state === "ready" && data?.creatable && (
          <a className="button button--primary" href={href(scope, "/new")}>
            {l.new}
          </a>
        )}
      </header>
      {actionFeedback}
      {feedback ??
        (data && (
          <>
            {data.items.length ? (
              <ul className="decision-entries">
                {data.items.map((item) => (
                  <Entry
                    key={item.id}
                    scope={scope}
                    item={item}
                    category={
                      item.categoryId &&
                      categoryLabel(locale, data.catalog, item.categoryId)
                    }
                  />
                ))}
              </ul>
            ) : (
              <p>{l.empty}</p>
            )}
            {pagination(data.nextCursor, l.title)}
          </>
        ))}
      {data?.editable && (
        <CategoryManager
          key={String(data.catalog.canManageSuggested)}
          scope={scope}
          catalog={data.catalog}
          accessChecked={accessChecked}
          checking={state !== "ready"}
          reload={reload}
          deny={deny}
        />
      )}
    </>
  );
}
