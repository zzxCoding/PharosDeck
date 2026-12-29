/**
 * Writes text to clipboard with automatic fallback for non-HTTPS LAN origins
 * (e.g. http://172.x.x.x:8443 where navigator.clipboard is undefined because
 * window.isSecureContext === false).
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function' &&
    (typeof window === 'undefined' || window.isSecureContext)
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand copy below
    }
  }

  if (typeof document === 'undefined') return false;

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  // Mount inside an open modal dialog if present so focus traps / aria-modal never block selection
  const openDialogs = document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]');
  const mountTarget = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1]! : document.body;
  mountTarget.appendChild(textarea);

  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.value = '';
    textarea.remove();
    if (previousFocus && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}
