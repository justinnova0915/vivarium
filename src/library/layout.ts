import type { LibraryRelease, SleeveSlot, SortKey } from "./types";

export const SLEEVE_SIZE = 224;
export const SLEEVE_GAP = 84;
export const BAR_HEIGHT = 64;

function matchesQuery(release: LibraryRelease, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    release.title.toLowerCase().includes(q) ||
    release.artist.toLowerCase().includes(q) ||
    (release.year !== undefined && String(release.year).includes(q))
  );
}

function compareReleases(a: LibraryRelease, b: LibraryRelease, sort: SortKey): number {
  switch (sort) {
    case "artist":
      return a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title);
    case "album":
      return a.title.localeCompare(b.title) || a.artist.localeCompare(b.artist);
    case "year":
      return (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title);
    case "recent":
      return (b.addedAt ?? 0) - (a.addedAt ?? 0) || a.title.localeCompare(b.title);
  }
}

/**
 * Generates integer grid coordinates expanding from (0, 0) in a diamond (Manhattan distance).
 * Swap dist to `gx * gx + gy * gy` for a pixelated circle fill.
 */
function buildCenterOutCoords(count: number): { gx: number; gy: number }[] {
  const radius = Math.max(1, Math.ceil(Math.sqrt(count)) + 1);
  const coords: { gx: number; gy: number; dist: number; angle: number }[] = [];

  for (let gy = -radius; gy <= radius; gy++) {
    for (let gx = -radius; gx <= radius; gx++) {
      const dist = Math.abs(gx) + Math.abs(gy);
      const angle = Math.atan2(gy, gx);
      coords.push({ gx, gy, dist, angle });
    }
  }

  coords.sort((a, b) => a.dist - b.dist || a.angle - b.angle);
  return coords.slice(0, count).map(({ gx, gy }) => ({ gx, gy }));
}

export function computeGridLayout(
  releases: LibraryRelease[],
  query: string,
  sort: SortKey,
  viewportWidth: number,
  viewportHeight = 720
): { slots: SleeveSlot[]; height: number; cols: number } {
  const matched = releases
    .filter((r) => matchesQuery(r, query))
    .sort((a, b) => compareReleases(a, b, sort));

  const unmatched = releases
    .filter((r) => !matchesQuery(r, query))
    .sort((a, b) => compareReleases(a, b, sort));

  const coords = buildCenterOutCoords(matched.length + unmatched.length);
  const step = SLEEVE_SIZE + SLEEVE_GAP;
  const cx = Math.round(viewportWidth / 2 - SLEEVE_SIZE / 2);
  const cy = Math.round(viewportHeight / 2 - SLEEVE_SIZE / 2 + BAR_HEIGHT * 0.5);

  const slots: SleeveSlot[] = [];
  let maxExtentY = 0;

  matched.forEach((release, index) => {
    const { gx, gy } = coords[index];
    const x = cx + gx * step;
    const y = cy - gy * step;
    maxExtentY = Math.max(maxExtentY, Math.abs(gy) * step);
    slots.push({ release, x, y, matched: true, index });
  });

  unmatched.forEach((release, i) => {
    const { gx, gy } = coords[matched.length + i];
    slots.push({
      release,
      x: cx + gx * step * 1.15,
      y: cy - gy * step * 1.15,
      matched: false,
      index: matched.length + i,
    });
  });

  const height = Math.max(viewportHeight, maxExtentY * 2 + SLEEVE_SIZE + 200);
  const cols = Math.max(1, Math.ceil(Math.sqrt(Math.max(1, matched.length))));

  return { slots, height, cols };
}