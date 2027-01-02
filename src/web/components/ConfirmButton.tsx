import { useEffect, useId, useRef, useState, type ReactNode } from "react";

interface ConfirmButtonProps {
  onConfirm: () => void | Promise<void>;
  confirmTitle: string;
  confirmDescription?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  ariaLabel: string;
  title?: string;
  disabled?: boolean;
  align?: "left" | "right";
  placement?: "top" | "bottom";
  className?: string;
  children: ReactNode;
}

export function ConfirmButton({
  onConfirm,
  confirmTitle,
  confirmDescription,
  confirmLabel = "Delete",
  cancelLabel = "Cancel",
  ariaLabel,
  title,
  disabled = false,
  align = "right",
  placement = "bottom",
  className = "",
  children,
}: ConfirmButtonProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const dialogId = useId();

  useEffect(() => {
    if (!open) return;
    cancelRef.current?.focus();

    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const autoClose = setTimeout(() => setOpen(false), 8000);

    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      clearTimeout(autoClose);
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const origin = `${placement === "top" ? "bottom" : "top"} ${align}`;

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onConfirm();
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      ref={rootRef}
      className="relative inline-flex"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onBlur={(e) => {
        if (open && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled || busy}
        title={title ?? ariaLabel}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? dialogId : undefined}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className={`pressable ${className}`}
      >
        {children}
      </button>

      {open && (
        <div
          id={dialogId}
          role="alertdialog"
          aria-modal="false"
          aria-label={confirmTitle}
          style={{ ["--popover-origin" as string]: origin }}
          className={`fair-popover absolute z-50 w-56 rounded-xl border border-[#E4E8E0] bg-white p-3 text-left text-[12px] text-[#111813] shadow-[0_12px_32px_-8px_rgba(17,24,19,0.2)] ${
            align === "right" ? "right-0" : "left-0"
          } ${placement === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5"}`}
        >
          <p className="font-semibold text-[#111813]">{confirmTitle}</p>
          {confirmDescription && (
            <p className="mt-0.5 text-[11px] leading-snug text-[#5E6961]">{confirmDescription}</p>
          )}
          <div className="mt-2.5 flex items-center justify-end gap-1.5">
            <button
              ref={cancelRef}
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              className="pressable rounded-full border border-[#E4E8E0] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#515D54] hover:bg-[#F1F3EE]"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleConfirm()}
              className="pressable rounded-full bg-[#B42318] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#912018] disabled:opacity-60"
            >
              {busy ? "..." : confirmLabel}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
