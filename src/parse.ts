// Turns messy downloader filenames ("HIGMA - ムーンゲイザー feat. 初音ミク (Official MV)") into clean fields.
const JUNK =
  /^(official( (music )?(video|audio|mv|lyric video))?|music video|mv|m\/v|pv|lyrics?( video)?|lyric video|audio|visuali[sz]er|hd|hq|4k|1080p|full( ver(sion)?)?|remaster(ed)?( \d{4})?)$/i;

export type Parsed = { artist: string; title: string; feat: string };

export function parseName(raw: string): Parsed {
  let feat = "";
  let s = raw.replace(/_/g, " ").replace(/\s+/g, " ").trim();

  // bracketed groups: drop junk like (Official Video), pull out (feat. X)
  s = s.replace(/[(\[（【「『]([^)\]）】」』]*)[)\]）】」』]/g, (m, inner: string) => {
    const t = inner.trim();
    if (JUNK.test(t)) return " ";
    const f = t.match(/^(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
    if (f) {
      feat = f[1].trim();
      return " ";
    }
    return m;
  });

  // trailing "feat. X" (optionally after a dash)
  s = s.replace(/(?:^|\s+)(?:[-–—]\s*)?(?:feat\.?|ft\.?|featuring)\s+(.+)$/i, (_m, f: string) => {
    feat = feat || f.trim();
    return "";
  });

  s = s.replace(/^\d{1,3}\s*[.)-]\s+(?=\S)/, "").replace(/\s+/g, " ").trim();

  const parts = s
    .split(/\s+[-–—]\s+/)
    .map((p) => p.trim().replace(/^["“”]+|["“”]+$/g, ""))
    .filter((p) => p && !JUNK.test(p));

  if (parts.length >= 2) return { artist: parts[0], title: parts.slice(1).join(" - "), feat };
  return { artist: "", title: parts[0] ?? raw.trim(), feat };
}
