import { useLayoutEffect, useRef, type ReactNode } from 'react';

export default function WorkspaceDialog({ label, className = '', busy = false, close, children }: {
  label: string; className?: string; busy?: boolean; close: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({preventScroll:true});
    };
  }, []);
  return <dialog ref={ref} className={`cl-modal ${className}`} aria-label={label}
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    {children}
  </dialog>;
}
