import Button from "../Button";
import { SortKey } from "./types";

const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: "artist", label: "Artist" },
  { key: "album", label: "Album" },
  { key: "year", label: "Year" },
  { key: "recent", label: "Recent" },
];

export interface LibraryBarProps {
  query: string;
  onQueryChange: (q: string) => void;
  sort: SortKey;
  onSortChange: (sort: SortKey) => void;
  matchCount: number;
  totalCount: number;
  queueCount: number;
  queueOpen: boolean;
  onToggleQueue: () => void;
  onClose: () => void;
  pressLabel: string;
  onOpenPress: () => void;
}

export function LibraryBar({
  query,
  onQueryChange,
  sort,
  onSortChange,
  matchCount,
  totalCount,
  queueCount,
  queueOpen,
  onToggleQueue,
  onClose,
  pressLabel,
  onOpenPress,
}: LibraryBarProps) {
  return (
    <header className="lib-bar">
      <div className="lib-search-wrap">
        <input
          type="text"
          className="lib-search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search artist, album, year..."
          aria-label="Search library"
          spellCheck={false}
        />
        <span className="lib-count">
          {query.trim() ? `${matchCount} / ${totalCount}` : `${totalCount}`}
        </span>
      </div>

      <div className="lib-sorts" role="group" aria-label="Sort library">
        {SORT_OPTIONS.map((opt) => (
          <button
            key={opt.key}
            type="button"
            className={`lib-sort ${sort === opt.key ? "active" : ""}`}
            onClick={() => onSortChange(opt.key)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      <div className="lib-actions">
        <Button activeDot={queueOpen} onClick={onToggleQueue}>
          {"Queue"}
        </Button>
        <Button onClick={onClose}>Deck</Button>
        <Button onClick={onOpenPress}>{pressLabel}</Button>
      </div>
    </header>
  );
}

export default LibraryBar;