import { nextTick, onBeforeUnmount, watch, type ComputedRef, type Ref } from 'vue';

interface DialogEntry {
  containerRef: Ref<HTMLElement | null>;
  onClose: () => void;
  previousFocus: HTMLElement | null;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const dialogStack: DialogEntry[] = [];
let listenerAttached = false;

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && el.tabIndex !== -1 && el.offsetParent !== null,
  );
}

function handleStackKeydown(e: KeyboardEvent) {
  if (!dialogStack.length) return;
  const top = dialogStack[dialogStack.length - 1]!;
  const container = top.containerRef.value;

  if (e.key === 'Escape') {
    if (e.isComposing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    top.onClose();
    return;
  }

  if (e.key === 'Tab' && container) {
    const focusables = getFocusableElements(container);
    if (!focusables.length) {
      e.preventDefault();
      container.focus({ preventScroll: true });
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement as HTMLElement | null;

    if (!active || !container.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus({ preventScroll: true });
      return;
    }

    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus({ preventScroll: true });
    }
  }
}

function syncGlobalListener() {
  if (dialogStack.length > 0 && !listenerAttached) {
    window.addEventListener('keydown', handleStackKeydown, true);
    listenerAttached = true;
  } else if (dialogStack.length === 0 && listenerAttached) {
    window.removeEventListener('keydown', handleStackKeydown, true);
    listenerAttached = false;
  }
}

export function hasOpenDialog(): boolean {
  return dialogStack.length > 0;
}

export function useDialogLayer(
  isOpen: Ref<boolean> | ComputedRef<boolean>,
  containerRef: Ref<HTMLElement | null>,
  onClose: () => void,
  options: { initialFocusSelector?: string } = {},
) {
  let entry: DialogEntry | null = null;

  function focusDialog() {
    const container = containerRef.value;
    if (!container) return;
    if (!container.hasAttribute('tabindex')) {
      container.setAttribute('tabindex', '-1');
    }
    const preferred = options.initialFocusSelector
      ? container.querySelector<HTMLElement>(options.initialFocusSelector)
      : container.querySelector<HTMLElement>('[autofocus], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])');
    if (preferred && preferred.offsetParent !== null) {
      preferred.focus({ preventScroll: true });
      return;
    }
    const focusables = getFocusableElements(container);
    if (focusables[0]) {
      focusables[0].focus({ preventScroll: true });
    } else {
      container.focus({ preventScroll: true });
    }
  }

  function detach(restoreFocus: boolean) {
    if (!entry) return;
    const idx = dialogStack.indexOf(entry);
    const prev = entry.previousFocus;
    if (idx >= 0) dialogStack.splice(idx, 1);
    entry = null;
    syncGlobalListener();

    if (restoreFocus) {
      void nextTick(() => {
        if (dialogStack.length > 0) {
          const under = dialogStack[dialogStack.length - 1]!.containerRef.value;
          if (under && !under.contains(document.activeElement)) {
            const items = getFocusableElements(under);
            (items[0] ?? under).focus({ preventScroll: true });
          }
        } else if (prev && prev.isConnected) {
          prev.focus({ preventScroll: true });
        }
      });
    }
  }

  watch(
    isOpen,
    (open) => {
      if (open) {
        if (entry) return;
        entry = {
          containerRef,
          onClose,
          previousFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
        };
        dialogStack.push(entry);
        syncGlobalListener();
        void nextTick(() => {
          // Wait one animation frame if Transition is mounting container
          if (containerRef.value) {
            focusDialog();
          } else {
            requestAnimationFrame(() => focusDialog());
          }
        });
      } else {
        detach(true);
      }
    },
    { immediate: true },
  );

  onBeforeUnmount(() => detach(false));
}
