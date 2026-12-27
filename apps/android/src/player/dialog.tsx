import type { ReactNode } from "react";
import { Text } from "react-native";
import { DialogShell } from "../ui/dialog.tsx";
import { colors } from "../ui/theme.ts";

/** Paper A's secondary text over the picture and in dialogs. */
export const DIM = colors.dim;

/**
 * Watch's dialog over a 60% scrim, as Paper A's media controls and online subtitles draw it: a
 * 20sp title, a 14sp body, an optional field, then its text buttons along the end. Back and the
 * scrim do `onClose`, which `closeLabel` names for TalkBack.
 */
export function PlayerDialog({
  title,
  body,
  children,
  actions,
  closeLabel,
  onClose,
}: {
  title: string;
  body?: string | undefined;
  children?: ReactNode;
  actions: ReactNode;
  closeLabel: string;
  onClose: () => void;
}) {
  return (
    <DialogShell
      title={title}
      titleSize={20}
      maxWidth={400}
      paddingVertical={24}
      paddingBottom={12}
      gap={16}
      closeLabel={closeLabel}
      onClose={onClose}
      actions={actions}
      actionsStyle={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end" }}
    >
      {body ? <Text style={{ color: DIM, fontSize: 14, lineHeight: 20 }}>{body}</Text> : null}
      {children}
    </DialogShell>
  );
}
