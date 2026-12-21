// jsdom has popover hiding styles but no native show/hide methods, so keep
// column menus visible for component tests; native popover visibility and
// placement are verified in scripts/grid-column-header-browser-acceptance.mjs.
if (
  typeof document !== "undefined" &&
  typeof HTMLElement !== "undefined" &&
  typeof HTMLElement.prototype.showPopover !== "function"
) {
  for (const method of ["showPopover", "hidePopover"] as const) {
    Object.defineProperty(HTMLElement.prototype, method, {
      configurable: true,
      value() {}
    });
  }
  const style = document.createElement("style");
  style.textContent = ".columnMenuContent[popover] { display: block !important; }";
  document.head.append(style);
}
