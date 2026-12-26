"use client";

import { useLayoutEffect } from "react";
import {
  directoryRoutePattern,
  isShellGuardTraversal,
} from "../lib/workspace-history";
const directoryPath = new RegExp(directoryRoutePattern);

/** Browser history can restore a Next route without running its authorization. */
export function DirectoryHistory() {
  useLayoutEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const target = window.location.pathname;
      // The shell uses same-path history entries to protect an unsaved form.
      if (!directoryPath.test(target) || isShellGuardTraversal()) return;
      // Capture before the router restores its previous RSC tree. A new
      // document checks the current session, area and record on the server.
      event.stopImmediatePropagation();
      document.documentElement.hidden = true;
      window.location.reload();
    };
    window.addEventListener("popstate", onPopState, true);
    return () => {
      window.removeEventListener("popstate", onPopState, true);
    };
  }, []);
  return null;
}
