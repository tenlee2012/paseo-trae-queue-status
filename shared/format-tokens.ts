const tokenFormatter = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 2,
  useGrouping: false,
});
const compactTokenFormatter = createCompactTokenFormatter();
const compactUnits = ["", "K", "M", "B", "T"];

function createCompactTokenFormatter(): Intl.NumberFormat | null {
  try {
    const formatter = new Intl.NumberFormat("en-US", {
      notation: "compact",
      maximumFractionDigits: 2,
    });
    // Some Hermes Intl implementations silently ignore compact notation.
    return formatter.format(1_000) === "1K" ? formatter : null;
  } catch {
    return null;
  }
}

export function formatTokens(tokens: number): string {
  if (compactTokenFormatter) return compactTokenFormatter.format(tokens);
  if (!Number.isFinite(tokens)) return tokenFormatter.format(tokens);
  let scaled = tokens;
  let unit = 0;
  while (Math.abs(scaled) >= 1_000 && unit < compactUnits.length - 1) {
    scaled /= 1_000;
    unit++;
  }
  // Native Intl may round ties to even. Round decimal digits first to match
  // compact Intl, avoiding binary errors such as 1.005 * 100 < 100.5.
  const [coefficient, exponent = "0"] = Math.abs(scaled).toString().split("e");
  let rounded = Math.round(Number(`${coefficient}e${Number(exponent) + 2}`)) / 100;
  // Choose the final unit after rounding, so 999.995K becomes 1M.
  if (rounded >= 1_000 && unit < compactUnits.length - 1) {
    rounded /= 1_000;
    unit++;
  }
  return `${tokenFormatter.format(scaled < 0 ? -rounded : rounded)}${compactUnits[unit]}`;
}
