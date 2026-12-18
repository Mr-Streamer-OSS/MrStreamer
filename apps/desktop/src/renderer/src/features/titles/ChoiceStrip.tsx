import { ChevronLeft, ChevronRight } from "lucide-react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { revealFocused } from "./RelatedTitles.tsx";

/**
 * One dark strip of buttons with the picked one white, as Movies and Series pick a tab and series
 * details a season. Each button says whether it is picked (`aria-pressed`); none is while
 * `picked` matches none, as while the page's search shows. A click leaves the keyboard where it
 * was, so the arrow keys keep driving the page.
 *
 * A strip wider than its room scrolls: a trackpad or Shift and the wheel scroll it, the keyboard
 * brings the button it reaches in whole, and an arrow at a hidden end pages it for a mouse. In a
 * row that wraps it keeps 16rem, so what stands beside it moves below before it is squeezed away.
 */
export function ChoiceStrip<T extends string | number>({
  choices,
  picked,
  onPick,
}: {
  choices: readonly { value: T; label: ReactNode }[];
  picked: T | null;
  onPick: (value: T) => void;
}) {
  const [strip, setStrip] = useState<HTMLDivElement | null>(null);
  const values = choices.map((each) => each.value).join("\n");
  const hidden = useHiddenEnds(strip, values);

  // The picked button shows, clear of the arrows, as details open on a late season or the window
  // narrows under the picked tab.
  useLayoutEffect(() => {
    if (!strip) return;

    const reveal = () => {
      const button = strip.querySelector('[aria-pressed="true"]');

      if (!button) return;

      const room = strip.getBoundingClientRect();
      const at = button.getBoundingClientRect();
      const clear = parseFloat(getComputedStyle(strip).scrollPaddingLeft) || 0;

      if (at.left < room.left + clear) strip.scrollLeft -= room.left + clear - at.left;
      else if (at.right > room.right - clear) strip.scrollLeft += at.right - (room.right - clear);
    };

    reveal();

    const observer = new ResizeObserver(reveal);
    observer.observe(strip);

    return () => observer.disconnect();
  }, [strip, picked, values]);

  // A page is what shows between the arrows, so no button passes from under one to the other.
  const page = (direction: -1 | 1) => {
    if (!strip) return;

    const clear = parseFloat(getComputedStyle(strip).scrollPaddingLeft) || 0;
    const step = Math.max(clear, (strip.clientWidth - 2 * clear) * 0.9);
    strip.scrollBy({ left: direction * step, behavior: "smooth" });
  };

  return (
    <div className="relative flex min-w-0 max-w-max grow basis-64">
      <div
        ref={setStrip}
        onFocus={revealFocused}
        className="flex min-w-0 scroll-px-14 gap-0.5 overflow-x-auto rounded-full bg-white/7 p-1 [scrollbar-width:none]"
      >
        {choices.map((each) => {
          const on = each.value === picked;

          return (
            <button
              key={each.value}
              type="button"
              aria-pressed={on}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(each.value)}
              className={cn(
                "h-8 flex-none cursor-default rounded-full px-3.5 text-[0.9375rem] whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white/90",
                on
                  ? "bg-primary font-semibold text-primary-foreground"
                  : "font-medium text-muted-foreground hover:bg-white/10 hover:text-foreground",
              )}
            >
              {each.label}
            </button>
          );
        })}
      </div>
      {hidden.start && <PageArrow side="start" onPage={() => page(-1)} />}
      {hidden.end && <PageArrow side="end" onPage={() => page(1)} />}
    </div>
  );
}

/**
 * A mouse's way to the strip's hidden buttons, over a fade into the page. Left out of the
 * keyboard's way and the accessibility tree: Tab reaches every button already.
 */
function PageArrow({ side, onPage }: { side: "start" | "end"; onPage: () => void }) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-y-0 flex w-14 items-center px-1",
        side === "start"
          ? "left-0 justify-start bg-linear-to-r from-background from-50% to-transparent"
          : "right-0 justify-end bg-linear-to-l from-background from-50% to-transparent",
      )}
    >
      <button
        type="button"
        tabIndex={-1}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onPage}
        className="pointer-events-auto flex size-8 cursor-default items-center justify-center rounded-full bg-white/14 text-foreground hover:bg-white/20"
      >
        {side === "start" ? (
          <ChevronLeft className="size-4" />
        ) : (
          <ChevronRight className="size-4" />
        )}
      </button>
    </div>
  );
}

/** Whether the strip hides buttons past its start or its end, kept as it scrolls or resizes. */
function useHiddenEnds(strip: HTMLElement | null, values: string) {
  const [hidden, setHidden] = useState({ start: false, end: false });

  useLayoutEffect(() => {
    if (!strip) return;

    const measure = () => {
      const start = strip.scrollLeft > 1;
      const end = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
      setHidden((now) => (now.start === start && now.end === end ? now : { start, end }));
    };

    measure();
    // The window resizes the strip; a language or text size resizes its buttons.
    const observer = new ResizeObserver(measure);
    observer.observe(strip);

    for (const button of strip.children) observer.observe(button);

    strip.addEventListener("scroll", measure, { passive: true });

    return () => {
      observer.disconnect();
      strip.removeEventListener("scroll", measure);
    };
  }, [strip, values]);

  return hidden;
}
