export type SortDirection = "asc" | "desc";

export function compareMetric(
  left: number | null | undefined,
  right: number | null | undefined,
  direction: SortDirection,
) {
  // Unknown values stay last in either direction, rather than becoming zero.
  if (left == null) return right == null ? 0 : 1;
  if (right == null) return -1;
  return (left - right) * (direction === "asc" ? 1 : -1);
}
