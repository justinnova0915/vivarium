export type SortKey = "artist" | "album" | "year" | "recent";

export type LibraryTrack = {
  id: string;
  key: string;
  path: string;
  mime: string;
  folder: string;
  title: string;
  artist: string;
  feat: string;
  album: string;
  art: string | null;
  duration: number;
};

export type AlbumGroup = { name: string; tracks: LibraryTrack[] };
export type RepeatMode = "off" | "all" | "one";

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