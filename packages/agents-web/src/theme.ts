import { palettes, type PaletteId } from "@arkcode/palette";

/**
 * The three colors that the appearance picker renders for a palette: the interface background, the
 * raised surface and the accent. `palette.generated.css` carries the same values, so the picker and
 * the applied theme cannot drift apart.
 */
function previewColors(id: PaletteId): [string, string, string] {
  const { colors } = palettes[id];
  return [colors.bg, colors.surface2, colors.accent];
}

export const themes = [
  { id: "ark-dark", name: "Ark Dark", group: "dark", description: "Neutral charcoal with mint accents", colors: previewColors("ark-dark") },
  { id: "graphite", name: "Graphite", group: "dark", description: "Soft gray with amber accents", colors: previewColors("graphite") },
  { id: "midnight", name: "Midnight", group: "dark", description: "Deep navy with blue accents", colors: previewColors("midnight") },
  { id: "paper", name: "Paper", group: "light", description: "Warm paper with forest accents", colors: previewColors("paper") },
  { id: "snow", name: "Snow", group: "light", description: "Cool white with indigo accents", colors: previewColors("snow") },
] as const;

export type ThemeId = (typeof themes)[number]["id"];

export function applyTheme(themeId: string): ThemeId {
  const theme = themes.find((item) => item.id === themeId) || themes[0];
  document.documentElement.dataset.theme = theme.id;
  document.documentElement.dataset.themeGroup = theme.group;
  document.documentElement.style.colorScheme = theme.group;
  return theme.id;
}
