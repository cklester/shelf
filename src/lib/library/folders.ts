// What a folder row shows about the folder it opens: what's directly inside,
// how many of its books are on this device, and a few covers. Worked out from
// the folder's last saved listing, so it costs no Drive calls and works
// offline. A name starting with "_" is a pinned folder (people use "_" to keep
// a folder at the top): shown without it, with a pin, sorted first.
import { titleFromName, type Entry } from '$lib/sources';

export interface FolderSummary {
  folders: number;
  books: number;
  /** Books in this folder that are on this device. */
  here: number;
  /** Up to three books to show as small covers, ones with a cover first. */
  thumbs: { key: string; title: string }[];
}

export function summarize(
  entries: Entry[],
  keyOf: (e: Entry) => string,
  isHere: (key: string) => boolean,
  hasCover: (key: string) => boolean,
): FolderSummary {
  const books = entries.filter((e) => e.kind === 'book');
  const keyed = books.map((e) => ({ key: keyOf(e), title: titleFromName(e.name) }));
  const withCover = keyed.filter((b) => hasCover(b.key));
  const without = keyed.filter((b) => !hasCover(b.key));
  return {
    folders: entries.length - books.length,
    books: books.length,
    here: keyed.filter((b) => isHere(b.key)).length,
    thumbs: [...withCover, ...without].slice(0, 3),
  };
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "6 folders · 12 books", "1 book", "Empty". */
export function describeContents(s: FolderSummary): string {
  const parts: string[] = [];
  if (s.folders) parts.push(count(s.folders, 'folder', 'folders'));
  if (s.books) parts.push(count(s.books, 'book', 'books'));
  return parts.join(' · ') || 'Empty';
}

/** The name to show, and whether the folder is pinned. */
export function folderLabel(name: string): { label: string; pinned: boolean } {
  const label = name.replace(/^_+\s*/, '');
  return label && label !== name ? { label, pinned: true } : { label: name, pinned: false };
}

/** Pinned folders first; otherwise keeps the listing's order. */
export function pinnedFirst<T extends { name: string }>(folders: T[]): T[] {
  const pinned = folders.filter((f) => folderLabel(f.name).pinned);
  return pinned.length ? [...pinned, ...folders.filter((f) => !folderLabel(f.name).pinned)] : folders;
}

/** A steady colour for a title, used for title cards and blank covers. */
export function titleHue(title: string): number {
  return [...title].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 360;
}
