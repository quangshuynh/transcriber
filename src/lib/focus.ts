type Candidate = () => HTMLElement | null | undefined;

/**
 * Restores keyboard focus after an action removed the control that had it (removing a file,
 * cancelling a job, deleting a saved transcript). Without this, focus falls back to the top of
 * the page and keyboard and screen-reader users lose their place. Runs after React has committed
 * the update; does nothing if focus is still on a usable element.
 */
export function focusAfterRender(...candidates: Candidate[]): void {
  // A task rather than an animation frame: React has committed by then, and timers still run
  // when the browser is not producing frames (for example, a window that is covered).
  setTimeout(() => {
    if (!focusLost()) return;
    for (const find of candidates) {
      const element = find();
      if (element) {
        element.focus();
        return;
      }
    }
  }, 0);
}

/**
 * True when nothing useful has focus: the page itself, or an element that was removed, disabled,
 * or hidden. Browsers only move focus off disabled or hidden elements at their next rendering
 * step, so such an element can still look focused right after the update.
 */
export function focusLost(): boolean {
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    !active.isConnected ||
    active.matches(':disabled') ||
    // Not rendered, e.g. a button inside a dialog that just closed.
    active.getClientRects().length === 0
  );
}

/**
 * The first enabled button inside a container. Buttons marked data-destructive (Cancel, Delete,
 * Start over) are skipped, so a second key press can never discard work by accident.
 */
export function firstButton(container: ParentNode | null | undefined): HTMLElement | null {
  return (
    container?.querySelector<HTMLElement>('button:not([disabled]):not([data-destructive])') ?? null
  );
}

/** The page's main action (Transcribe), when it can be used. */
export function primaryAction(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-primary-action]:not([disabled])');
}

/** Where media is added: the button that opens the file picker, or the link field. */
export function addFilesButton(): HTMLElement | null {
  const candidates = document.querySelectorAll<HTMLElement>('[data-add-files]:not([disabled])');
  // The one in the tab that is shown (the other tab's panel is hidden).
  return [...candidates].find((element) => !element.closest('[hidden]')) ?? null;
}

/** The main landmark, which accepts focus (tabindex="-1") as a last resort. */
export function mainLandmark(): HTMLElement | null {
  return document.getElementById('main');
}
