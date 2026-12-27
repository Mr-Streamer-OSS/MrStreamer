import type { LucideIcon } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { keep } from "../../components/ui/menu.ts";
import { cn } from "../../lib/utils.ts";

/**
 * A channel row's button for a menu or popover. A plain button stands in until the pointer or the
 * focus reaches it, so a long list mounts no menus; then `children` draws the menu, with the props
 * of its trigger, and the focus moves on to that trigger. `onOpenChange` also hears of a menu that
 * leaves with its row while open.
 */
export function RowMenu({
  label,
  title,
  icon: Icon,
  popup,
  shown,
  onOpenChange,
  children,
}: {
  label: string;
  title: string;
  icon: LucideIcon;
  popup: "menu" | "dialog";
  /** Whether the button shows while the pointer isn't on its row. */
  shown: boolean;
  onOpenChange?: ((open: boolean) => void) | undefined;
  children: (
    menu: { readonly open: boolean; readonly onOpenChange: (open: boolean) => void },
    trigger: ComponentProps<"button"> & { className: string },
  ) => ReactNode;
}) {
  const [engaged, setEngaged] = useState(false);
  const [open, setOpen] = useState(false);
  const opened = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);

  const changeOpen = (next: boolean) => {
    if (opened.current === next) return;
    opened.current = next;
    setOpen(next);
    onOpenChange?.(next);
  };

  useEffect(
    () => () => {
      if (opened.current) onOpenChange?.(false);
    },
    [onOpenChange],
  );
  useLayoutEffect(() => {
    if (!engaged || !restoreFocus.current) return;
    restoreFocus.current = false;
    triggerRef.current?.focus({ preventScroll: true });
  }, [engaged]);

  const button = {
    "aria-label": label,
    title,
    onMouseDown: (event) => event.preventDefault(),
    className: cn(
      "grid size-8 place-items-center rounded-full text-muted-foreground outline-none hover:bg-white/10 hover:text-white focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-white/10 data-popup-open:text-white data-popup-open:opacity-100",
      !shown && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
    ),
    children: <Icon className="size-4" />,
  } satisfies ComponentProps<"button">;

  return (
    <span onClick={keep} onKeyDown={keep}>
      {engaged ? (
        children({ open, onOpenChange: changeOpen }, { ...button, ref: triggerRef })
      ) : (
        <button
          type="button"
          {...button}
          aria-haspopup={popup}
          aria-expanded={false}
          onPointerEnter={(event) => {
            if (document.activeElement !== event.currentTarget) setEngaged(true);
          }}
          onFocus={() => {
            restoreFocus.current = true;
            setEngaged(true);
          }}
          onClick={() => {
            setEngaged(true);
            changeOpen(true);
          }}
        />
      )}
    </span>
  );
}
