import type { ComponentProps } from "react";
import { t } from "@mrstreamer/core/i18n";
import { cn } from "../../lib/utils.ts";

/**
 * Why a read failed, then an underlined button that reads it again. Its user lays out the line
 * with `className`.
 */
export function ReadFailure({
  children,
  onRetry,
  action = t("Try again"),
  plain = false,
  actionClassName,
  ...props
}: ComponentProps<"p"> & {
  onRetry: () => void;
  action?: string;
  /** A white link with the browser's own focus outline, in place of the app's focus ring. */
  plain?: boolean;
  actionClassName?: string;
}) {
  return (
    <p role="alert" {...props}>
      {children}
      <button
        onClick={onRetry}
        className={cn(
          "underline underline-offset-4",
          plain
            ? "text-white"
            : "text-foreground outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring",
          actionClassName,
        )}
      >
        {action}
      </button>
    </p>
  );
}
