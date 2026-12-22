export const directoryRoutePattern =
  "^/weddings/[^/]+/(?:contacts|guests)(?:/|$)";

// Install before any protected server-rendered HTML can enter the browser's
// document cache, including navigation before React finishes hydrating.
export const nativeDirectoryHistoryScript = `(() => {
  const isDirectory = () => new RegExp(${JSON.stringify(directoryRoutePattern)}).test(location.pathname);
  addEventListener("pagehide", event => {
    if (event.persisted && isDirectory()) document.documentElement.hidden = true;
  });
  addEventListener("pageshow", event => {
    if (event.persisted && isDirectory()) {
      document.documentElement.hidden = true;
      location.reload();
    }
  });
})();`;

// The shell owns synthetic same-URL history entries used to protect dirty
// forms. The directory history handler must leave those entries to the shell.
let managesTraversal: (() => boolean) | undefined;

export function registerShellHistoryGuard(check: () => boolean) {
  managesTraversal = check;
  return () => {
    if (managesTraversal === check) managesTraversal = undefined;
  };
}

export function isShellGuardTraversal() {
  return managesTraversal?.() ?? false;
}
