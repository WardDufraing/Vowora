import * as Dialog from "@radix-ui/react-dialog";
import {
  useState,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
} from "react";
import {
  guestGroupResponseSchema,
  guestExportPreviewResponseSchema,
  type GuestGroup,
  type GuestCatalog,
  type GuestFilter,
  type GuestExport,
} from "@vowora/contracts";
import type { AppLocale } from "../../../../i18n/messages";
import { directoryMessages } from "../../../../lib/guest-directory-messages";
import { guestMessages } from "../../../../lib/guest-messages";
import { labelMessages } from "../../../../lib/guest-label-messages";
import { DirectoryFilters, useFilterFocus } from "./directory";
import { Summary } from "./labels";

type PanelProps = {
  api: string;
  tag: string;
  locale: AppLocale;
  catalog: GuestCatalog;
  filters: GuestFilter;
  close: (outcome: "cancel" | "denied" | "refresh" | "changed") => void;
};

export function GuestPanel(
  props: PanelProps & {
    target: string;
    checking: boolean;
    revision: number;
    restoreFocus: () => void;
  },
) {
  const { target, locale, close, restoreFocus, revision, checking } = props;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close("cancel");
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
          {target === "export" ? (
            <ExportPreview {...props} />
          ) : checking ? (
            <>
              <Dialog.Title>{directoryMessages[locale].view}</Dialog.Title>
              <Dialog.Description role="status">
                {guestMessages[locale].loading}
              </Dialog.Description>
            </>
          ) : (
            <GuestDetail key={revision} {...props} id={target} />
          )}
          <Dialog.Close className="button button--secondary">
            {labelMessages[locale].close}
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function GuestDetail({
  api,
  tag,
  locale,
  id,
  filters,
  close,
}: PanelProps & { id: string }) {
  const l = guestMessages[locale];
  const [record, setRecord] = useState<
    GuestGroup & { catalog: Pick<GuestCatalog, "labels" | "version"> }
  >();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const deny = useEffectEvent(() => close("denied"));
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      const response = await fetch(api + "/" + id, {
        headers: { "x-vowora-guest-session": tag },
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if ([401, 403].includes(response.status)) return deny();
      if (!response.ok) throw new Error();
      const { data } = guestGroupResponseSchema.parse(await response.json());
      if (data.id !== id || !data.catalog) throw new Error();
      if (!controller.signal.aborted)
        setRecord({ ...data, catalog: data.catalog });
    }
    void read().catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [api, tag, id, attempt]);
  const number = new Intl.NumberFormat(locale);
  return (
    <>
      <Dialog.Title>
        {record?.name ?? directoryMessages[locale].view}
      </Dialog.Title>
      <Dialog.Description>
        {record ? (
          <>
            {record.confirmed ? l.confirmed : l.unconfirmed} · {l.adults}{" "}
            {number.format(record.adults)} · {l.children}{" "}
            {number.format(record.children)}
          </>
        ) : (
          <span role={failed ? "alert" : "status"}>
            {failed ? l.failed : l.loading}
          </span>
        )}
      </Dialog.Description>
      {failed && (
        <button
          onClick={() => {
            setFailed(false);
            setAttempt(attempt + 1);
          }}
        >
          {l.retry}
        </button>
      )}
      {record?.details && (
        <>
          <h3>{labelMessages[locale].details}</h3>
          <Summary
            locale={locale}
            catalog={record.catalog}
            details={record.details}
            filter={filters.labels}
            search={filters.search}
          />
        </>
      )}
    </>
  );
}

function ExportPreview({
  catalog,
  api,
  tag,
  locale,
  filters,
  checking,
  revision,
  close,
}: PanelProps & { checking: boolean; revision: number }) {
  const d = directoryMessages[locale];
  const [options, setOptions] = useState<GuestExport>({
    filters,
    catalogVersion: catalog.version,
    format: "pdf",
    includeCapacity: false,
  });
  // Keep the search field and disclosure mounted, but bind every result
  // and in-flight request to the directory revision that authorized it.
  type Result = number | "loading" | "failed";
  const [selection, setSelection] = useState<{
    revision: number;
    value: Result;
  }>();
  const result = selection?.revision === revision ? selection.value : undefined;
  const rememberFocus = useFilterFocus(checking || result === "loading");
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), [revision]);
  function setResult(value: Result) {
    setSelection({ revision, value });
  }
  function change(patch: Partial<GuestExport>) {
    setOptions({ ...options, ...patch });
    setSelection(undefined);
  }
  async function check() {
    rememberFocus();
    const controller = new AbortController();
    request.current = controller;
    setResult("loading");
    try {
      const response = await fetch(api + "/export-preview", {
        method: "POST",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "x-vowora-guest-session": tag,
          "content-type": "application/json",
        },
        body: JSON.stringify(options),
      });
      if (controller.signal.aborted) return;
      if (response.status === 401) return close("denied");
      // A member can lose Download/Export while retaining View.
      if (response.status === 403 || response.status === 409)
        return close("changed");
      if (!response.ok) throw new Error();
      const { data } = guestExportPreviewResponseSchema.parse(
        await response.json(),
      );
      if (!controller.signal.aborted) setResult(data.matchingGroups);
    } catch {
      if (!controller.signal.aborted) setResult("failed");
    }
  }
  return (
    <>
      <Dialog.Title>{d.preview}</Dialog.Title>
      <Dialog.Description>{d.description}</Dialog.Description>
      <fieldset data-guest-controls disabled={result === "loading"}>
        <legend>{d.format}</legend>
        <label className="field">
          <span className="sr-only">{d.format}</span>
          <select
            disabled={checking}
            value={checking ? "pdf" : options.format}
            onChange={(e) =>
              change({ format: e.target.value === "xlsx" ? "xlsx" : "pdf" })
            }
          >
            <option value="pdf">PDF</option>
            <option value="xlsx">Excel (.xlsx)</option>
          </select>
        </label>
        <label className="guest-confirm">
          <input
            type="checkbox"
            disabled={checking}
            checked={!checking && options.includeCapacity}
            onChange={(e) => change({ includeCapacity: e.target.checked })}
          />
          {d.capacity}
        </label>
        <DirectoryFilters
          checking={checking}
          catalog={catalog}
          locale={locale}
          filters={options.filters}
          change={(filters) => change({ filters })}
        />
        <button
          className="button button--primary"
          disabled={checking}
          onClick={check}
        >
          {d.check}
        </button>
      </fieldset>
      {(checking || result === "loading") && (
        <p role="status">{guestMessages[locale].loading}</p>
      )}
      {result === "failed" && <p role="alert">{d.error}</p>}
      {typeof result === "number" && (
        <p role="status">
          {d.results} · {new Intl.NumberFormat(locale).format(result)}
        </p>
      )}
    </>
  );
}
