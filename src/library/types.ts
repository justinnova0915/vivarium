export type SortKey = "artist" | "album" | "year" | "recent";

export interface LibraryRelease {
  key: string;
  title: string;
  artist: string;
  year?: number;
  addedAt?: number;
  coverUrl?: string;
  trackCount: number;
}

export interface SleeveSlot {
  release: LibraryRelease;
  x: number;
  y: number;
  matched: boolean;
  index: number;
}