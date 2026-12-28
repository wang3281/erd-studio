import { useEffect, useRef, type HTMLAttributes, type ReactNode } from "react";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { applyInertToSiblings } from "../hooks/inertSiblings";

interface ModalFrameProps extends Pick<HTMLAttributes<HTMLDivElement>, "onDragOver" | "onDragLeave" | "onDrop"> {
  ariaLabelledBy: string;
  ariaDescribedBy?: string;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}

export function ModalFrame({
  ariaLabelledBy,
  ariaDescribedBy,
  className,
  onClose,
  children,
  ...dropHandlers
}: ModalFrameProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);

  // 모달이 열린 동안 배경 콘텐츠를 inert 처리 (포커스/스크린리더 누출 방지)
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    return applyInertToSiblings(overlay);
  }, []);

  // After the effect above, because cleanups run in the same order: the page has
  // to stop being inert before the focus can go back to where it was.
  useFocusTrap(containerRef, onClose);

  const classes = ["modal", className].filter(Boolean).join(" ");

  return (
    <div
      ref={overlayRef}
      className="modal-overlay"
      {...dropHandlers}
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        // The press would take the focus away again right after it was given back.
        event.preventDefault();
        onClose();
      }}
      // Enter and Escape that end an IME composition, as when typing Korean, belong
      // to the IME. Chrome on macOS sends a second Enter for the page afterwards.
      onKeyDownCapture={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) event.stopPropagation();
      }}
    >
      <div
        ref={containerRef}
        className={classes}
        role="dialog"
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
