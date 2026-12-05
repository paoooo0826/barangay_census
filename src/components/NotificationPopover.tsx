import type { ReactNode } from "react";
import { X } from "lucide-react";

export default function NotificationPopover({
  id,
  title,
  subtitle,
  onClose,
  children,
}: {
  id: string;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-heading`}
      className="notification-popover"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
        <div className="min-w-0">
          <h2 id={`${id}-heading`} className="font-bold text-slate-900">
            {title}
          </h2>
          {subtitle && <p className="text-xs text-slate-500">{subtitle}</p>}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close notifications"
          className="icon-button"
        >
          <X size={18} />
        </button>
      </div>
      <div
        role="region"
        aria-label="Notification feed"
        tabIndex={0}
        className="min-h-0 overflow-y-auto overscroll-contain focus-visible:-outline-offset-2"
      >
        {children}
      </div>
    </section>
  );
}
