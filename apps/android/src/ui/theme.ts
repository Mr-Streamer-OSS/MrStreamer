import { useWindowDimensions } from "react-native";

// Paper A's colours: true black, white text, greys for secondary text, unselected destination
// icons and hairlines between sections, the raised surface of a modal sheet, and red for failures.
export const colors = {
  background: "#000000",
  text: "#FFFFFF",
  /** Secondary text over the picture, in player dialogs and programme descriptions. */
  dim: "#D0D0D0",
  secondary: "#A3A3A3",
  /** An unselected destination's icon, a step below its label. */
  inactive: "#8A8A8A",
  hairline: "#1C1C1C",
  /** A modal sheet over the scrim. */
  surface: "#141414",
  /** A snackbar, and the row whose detail pane shows beside its list. */
  raised: "#262626",
  /** What failed: a provider's status, a choice that can't be kept. */
  failure: "#FF5A4E",
  /** The drag handle at the top of a sheet. */
  handle: "#5C5C5C",
  scrim: "rgba(0, 0, 0, 0.6)",
  /** Press feedback on a control: Android's ripple, white at 16%. */
  ripple: "rgba(255, 255, 255, 0.16)",
  /** Behind the control the keyboard or D-pad has focused. */
  focus: "rgba(255, 255, 255, 0.24)",
} as const;

/** Font scale from which Android screens switch to stacked, multi-line large-text layouts. */
export const LARGE_TEXT_SCALE = 1.5;

/** From 840dp wide (Material's expanded window class) a detail shows beside its list. */
export const BESIDE = 840;

/** Paper's 200% text. From 1.5x rows and bars switch to stacked or wrapped layouts. */
export const useLargeText = () => useWindowDimensions().fontScale >= LARGE_TEXT_SCALE;
