import { useLayoutEffect, useRef, type ReactNode } from 'react';

// The native top layer keeps the workspace inert and restores the trigger on close.
export function Modal({ children, onDismiss, lightDismiss = false }: {
  children: ReactNode;
  onDismiss(): void;
  lightDismiss?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open', '');
    return () => dialog.close?.();
  }, []);

  return <dialog ref={ref} className="modal-backdrop" role="presentation"
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onDismiss();
      }
    }}
    onCancel={event => { event.preventDefault(); onDismiss(); }}
    onPointerDown={event => { if (lightDismiss && event.target === event.currentTarget) onDismiss(); }}>
    {children}
  </dialog>;
}
