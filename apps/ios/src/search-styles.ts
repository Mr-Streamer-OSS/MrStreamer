import { StyleSheet } from "react-native";
import { colors } from "./ui.tsx";

export const searchStyles = StyleSheet.create({
  bar: { flexDirection: "row", alignItems: "center", gap: 12, paddingBottom: 8 },
  field: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 40,
    borderRadius: 10,
    backgroundColor: colors.fill,
  },
  input: { flex: 1, color: colors.text, fontSize: 17, paddingVertical: 8 },
  section: {
    color: colors.text,
    fontSize: 20,
    fontWeight: "700",
    marginHorizontal: 16,
    marginTop: 16,
    marginBottom: 4,
  },
});
