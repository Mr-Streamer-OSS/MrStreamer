import { Menu } from "@base-ui/react/menu";
import { Check } from "lucide-react";
import { cn } from "../../lib/utils.ts";
import { menuItem } from "./menu.ts";

/** A menu row with a box that fills white with a black tick while `checked`. */
export function CheckRow({ children, ...props }: Omit<Menu.CheckboxItem.Props, "className">) {
  return (
    <Menu.CheckboxItem
      {...props}
      className={cn(menuItem, "group/item flex h-9 items-center gap-2.5 px-2")}
    >
      <span className="grid size-4 flex-none place-items-center rounded-[0.25rem] shadow-[inset_0_0_0_1.5px_rgb(255_255_255/45%)] group-data-checked/item:bg-white group-data-checked/item:shadow-none">
        <Menu.CheckboxItemIndicator>
          <Check className="size-3 text-black" strokeWidth={3} />
        </Menu.CheckboxItemIndicator>
      </span>
      {children}
    </Menu.CheckboxItem>
  );
}
