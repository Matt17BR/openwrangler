export interface WebviewConfig {
  fetchBlockSize: number;
  fetchColumnBlockSize: number;
  defaultColumnWidth: number;
  insightsOnOpen: boolean;
  filterMode: "basic" | "advanced";
  canChangeImportOptions: boolean;
}

export function readWebviewConfig(): WebviewConfig {
  const fetchBlockSize = Number(document.body.dataset.fetchBlockSize ?? 200);
  const fetchColumnBlockSize = Number(document.body.dataset.fetchColumnBlockSize ?? 16);
  const defaultColumnWidth = Number(document.body.dataset.defaultColumnWidth ?? 190);
  return {
    fetchBlockSize: Number.isFinite(fetchBlockSize) ? Math.max(25, Math.min(2000, fetchBlockSize)) : 200,
    fetchColumnBlockSize: Number.isFinite(fetchColumnBlockSize)
      ? Math.max(1, Math.min(256, Math.floor(fetchColumnBlockSize)))
      : 16,
    defaultColumnWidth: Number.isFinite(defaultColumnWidth) ? Math.max(80, Math.min(640, defaultColumnWidth)) : 190,
    insightsOnOpen: document.body.dataset.insightsOnOpen !== "false",
    filterMode: document.body.dataset.filterMode === "advanced" ? "advanced" : "basic",
    canChangeImportOptions: document.body.dataset.canChangeImportOptions === "true"
  };
}

export function scheduleWebviewFocusRestoration(restore: () => void): number {
  const webviewOwnedFocus = document.hasFocus();
  return window.requestAnimationFrame(() => {
    if (!webviewOwnedFocus || !document.hasFocus()) return;
    restore();
  });
}

export function canRestoreFocusTo(target: HTMLElement | null | undefined): target is HTMLElement {
  return Boolean(
    target?.isConnected &&
    target.tabIndex >= 0 &&
    !target.matches(":disabled") &&
    target.closest("[inert], [hidden], details:not([open])") === null
  );
}

export function isEditableKeyboardTarget(target: EventTarget): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
  );
}
