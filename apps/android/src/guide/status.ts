import { t as sharedT } from "@mrstreamer/core/i18n";
import { guideCopy } from "@mrstreamer/mobile/guide/status";
import { t } from "./strings.ts";

/**
 * How a guide's download stands, a provider's as an added one's, and why a change to the added
 * guides wasn't taken, in the phones' shared words and Android's own.
 */
export const { statusLines, refusalText } = guideCopy({
  redirect: () => t("The link went somewhere this phone won't follow"),
  disk: () => t("There isn't enough space on this phone"),
  unavailable: () => t("The guide couldn't be read on this phone"),
  limit: (count) => t("{count} guides is the most this phone reads", { count }),
  saving: () => sharedT("Couldn't save. Nothing changed."),
});
