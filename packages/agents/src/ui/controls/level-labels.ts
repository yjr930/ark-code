/**
 * The composer, the settings controls and the model preset tiers show one capitalised label per
 * thinking level, so every control reads `Off`, `Low`, `High` and `Max` for the same stored value.
 */
export function thinkingLevelLabel(level: string): string {
    return level.charAt(0).toUpperCase() + level.slice(1);
}
