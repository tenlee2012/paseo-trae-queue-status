const desktop = {
  height: 34,
  fontSize: 13,
  lineHeight: 18,
  paddingHorizontal: 12,
  paddingVertical: 6,
  radius: 8,
  gap: 10,
  segmentPadding: 2,
  segmentBorderWidth: 1,
  segmentHeight: 28,
  segmentRadius: 6,
} as const;

// Keep touch targets comfortable while sharing the desktop toolbar's proportions.
const compact = { ...desktop, height: 44, paddingVertical: 12, segmentHeight: 38 } as const;

export function modelStatusToolbarMetrics(isCompact = false) {
  return isCompact ? compact : desktop;
}
