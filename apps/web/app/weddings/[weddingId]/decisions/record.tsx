"use client";
import {
  decisionDetailResponseSchema,
  type DecisionDetail,
  type DecisionFields,
} from "@vowora/contracts";
import { decisionMessages } from "../../../../lib/decision-messages";
import {
  CalendarDate,
  categoryLabel,
  Due,
  href,
  Unavailable,
  useDecisions,
  type Scope,
} from "./common";
import { DecisionEditor } from "./editor";
import { RecordControls } from "./controls";

function Values({
  scope,
  detail,
  fields,
}: {
  scope: Scope;
  detail: DecisionDetail;
  fields: DecisionFields;
}) {
  const { locale, weddingId } = scope;
  const l = decisionMessages[locale];
  const group = detail.linkedGroups.find((g) => g.id === fields.guestGroupId);
  const outcome = fields.outcome;
  return (
    <div className="decision-values">
      <div className="decision-meta">
        <span className="decision-status">{l[fields.status]}</span>
        <Due item={fields} locale={locale} />
        {fields.reminderDate && (
          <span>
            {l.reminderDate}{" "}
            <CalendarDate locale={locale} day={fields.reminderDate} />
          </span>
        )}
      </div>
      <dl>
        {fields.categoryId && (
          <>
            <dt>{l.category}</dt>
            <dd>{categoryLabel(locale, detail.catalog, fields.categoryId)}</dd>
          </>
        )}
        {fields.options.length > 0 && (
          <>
            <dt>{l.options}</dt>
            <dd>
              <ul>
                {fields.options.map((option) => (
                  <li key={option}>{option}</li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {outcome && (
          <>
            <dt>
              {l.outcome} · {l[outcome.kind]}
            </dt>
            <dd>{outcome.value}</dd>
            {outcome.rationale && (
              <>
                <dt>{l.rationale}</dt>
                <dd>{outcome.rationale}</dd>
              </>
            )}
          </>
        )}
        {group && (
          <>
            <dt>{l.links}</dt>
            <dd>
              <a
                href={
                  "/weddings/" +
                  weddingId +
                  "/guests?group=" +
                  group.id +
                  (locale === "en" ? "" : "&locale=" + locale)
                }
              >
                {group.name}
              </a>
            </dd>
          </>
        )}
      </dl>
    </div>
  );
}

export function DecisionRecord({
  scope,
  id,
  editing,
}: {
  scope: Scope;
  id: string;
  editing: boolean;
}) {
  const { locale } = scope,
    l = decisionMessages[locale];
  const {
    data,
    feedback,
    deny,
    reload,
    state,
    pagination,
    actionFeedback,
    accessChecked,
  } = useDecisions(scope, "/" + id + "/detail", decisionDetailResponseSchema);
  if (!data) return feedback;
  const { item, catalog, history } = data;
  if (item.id !== id) return <Unavailable scope={scope} />;
  if (editing)
    return (
      <>
        {feedback}
        <div hidden={state !== "ready"}>
          {data.editable ? (
            <DecisionEditor
              accessChecked={accessChecked}
              checking={state !== "ready"}
              reload={reload}
              scope={scope}
              canLink={item.guestGroupId !== undefined}
              detail={data}
              catalog={catalog}
              deny={deny}
            />
          ) : (
            <Unavailable scope={scope} />
          )}
        </div>
      </>
    );
  if (feedback) return feedback;
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "long",
  });
  return (
    <>
      <a href={href(scope)}>{l.all}</a>
      <header>
        <h1 id="decision-heading" tabIndex={-1}>
          {item.title}
        </h1>
        {data.editable && (
          <a
            className="button button--primary"
            href={href(scope, "/" + id + "/edit")}
          >
            {l.edit}
          </a>
        )}
      </header>
      {actionFeedback}
      <Values scope={scope} detail={data} fields={item} />
      <RecordControls
        key={[
          item.version,
          data.editable,
          data.shares?.members
            .map((m) =>
              [m.actorId, m.version, m.access, m.sharedAccess].join(":"),
            )
            .join("|") ?? "unavailable",
        ].join("-")}
        scope={scope}
        detail={data}
        deny={deny}
        reload={reload}
      />
      <h2>{l.history}</h2>
      {history.items.map((change) => (
        <details key={change.version} className="decision-change">
          <summary>
            <strong>{change.actorName}</strong>
            {change.accessRemoved && " · " + l.removed}
            {change.accessExpired && " · " + l.expired} ·{" "}
            <time dateTime={change.occurredAt}>
              {time.format(new Date(change.occurredAt))}
            </time>{" "}
            · {l[change.current.status]}
          </summary>
          <div>
            {change.previous && (
              <section>
                <h3>{l.previous}</h3>
                <strong>{change.previous.title}</strong>
                <Values scope={scope} detail={data} fields={change.previous} />
              </section>
            )}
            <section>
              <h3>{l.current}</h3>
              <strong>{change.current.title}</strong>
              <Values scope={scope} detail={data} fields={change.current} />
            </section>
          </div>
        </details>
      ))}
      {pagination(history.nextCursor, l.history)}
    </>
  );
}
