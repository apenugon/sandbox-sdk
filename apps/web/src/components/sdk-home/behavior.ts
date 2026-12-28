import { writeClipboard } from "../../lib/clipboard";
import { mountStars } from "./stars";
import styles from "./theme.module.css";
import { isSdkSlug } from "./sdks";

/** Wires up server-rendered markup. Returns a cleanup function. */
export function mountSdkHome(root: HTMLElement): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const message = root.querySelector(`.${styles.shMessage}`);
  const slug = root.dataset.sdk;
  const stopStars = isSdkSlug(slug) ? mountStars(root, slug) : undefined;
  let messageTimer: ReturnType<typeof setTimeout> | undefined;

  async function copy(button: HTMLElement) {
    const kind = button.dataset.shCopy;

    const visible = button
      .closest(`.${styles.shPanel}`)
      ?.querySelector("code:not([hidden] *, [hidden])");

    const value = button.dataset.shValue ?? visible?.textContent;

    if (!value) return;

    const ok = await writeClipboard(value);

    if (signal.aborted) return;
    root.dispatchEvent(
      new CustomEvent("sdk-home:copy", {
        bubbles: true,
        detail: { kind, ok, command: kind === "install" ? value : undefined },
      }),
    );

    if (!message) return;
    clearTimeout(messageTimer);
    root.querySelector("[data-sh-copied]")?.removeAttribute("data-sh-copied");
    button.toggleAttribute("data-sh-copied", ok);
    message.toggleAttribute("data-sh-error", !ok);
    message.textContent = ok
      ? "Copied to clipboard"
      : "Couldn’t copy. Select the text to copy it manually.";
    messageTimer = setTimeout(() => {
      button.removeAttribute("data-sh-copied");
      message.textContent = "";
    }, 2000);
  }

  root.addEventListener(
    "click",
    (event) => {
      const button = event.target instanceof Element ? event.target.closest("button") : null;

      if (!button) return;
      const { shManager } = button.dataset;

      if (shManager) {
        for (const tab of root.querySelectorAll<HTMLElement>("[data-sh-manager]")) {
          tab.setAttribute("aria-pressed", String(tab === button));
        }

        for (const line of root.querySelectorAll<HTMLElement>("[data-sh-install]")) {
          line.hidden = line.dataset.shInstall !== shManager;
        }
      } else if (button.matches(`.${styles.shExpand}`)) {
        const expanded = button.getAttribute("aria-expanded") !== "true";
        button.setAttribute("aria-expanded", String(expanded));
        button.textContent = expanded ? "Hide setup" : "Show setup";
        root.querySelector(`.${styles.shSnippet}`)?.toggleAttribute("hidden", expanded);
        root.querySelector(`.${styles.shFull}`)?.toggleAttribute("hidden", !expanded);
      } else if (button.dataset.shCopy) {
        void copy(button);
      }
    },
    { signal },
  );

  return () => {
    stopStars?.();
    controller.abort();
    clearTimeout(messageTimer);
  };
}
