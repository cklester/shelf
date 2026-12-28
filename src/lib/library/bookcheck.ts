// TEMPORARY (Diagnostics → Check book details): samples the library and scores
// how good the books' own details are, to decide how the v1.0 index should
// work. Read-only: it lists folders and downloads small pieces of files, and
// saves nothing. Remove with components/BookCheck.svelte once the owner has
// the report.
import { ReconnectNeededError, titleFromName, type BookFormat, type Entry, type FolderRef, type SourceAdapter } from '$lib/sources/types';
import { readEpubDetails, type BookDetails, type ReadRange } from './epub-details';
import { findClues, type PageClues } from './page-clues';

const PARALLEL = 4;

export interface FoundBook {
  id: string;
  name: string;
  format: BookFormat;
  size?: number;
  /** Folder names from just below the library folder down to the book. */
  folders: string[];
}

type PdfReader = (read: ReadRange, size: number) => Promise<BookDetails & { pages?: string[]; pagesError?: string }>;

export interface Result {
  book: FoundBook;
  details?: BookDetails;
  /** What a PDF's first pages say; only the clues are kept, not the text. */
  clues?: PageClues;
  pagesError?: string;
  error?: string;
  bytes: number;
  requests: number;
  ms: number;
}

export interface Scan {
  books: FoundBook[];
  folders: number;
  results: Result[];
  /** Why the check ended early, if it did. */
  stopped?: string;
}

/** Ends the whole check, unlike one book that can't be read. */
class StopCheck extends Error {}

// --- Scanning ---------------------------------------------------------------

export async function runBookCheck(
  source: Pick<SourceAdapter, 'list' | 'download'>,
  root: FolderRef,
  readPdf: PdfReader,
  onProgress: (message: string) => void,
  signal: AbortSignal,
  max = { epub: 200, pdf: 50 },
): Promise<Scan> {
  const scan: Scan = { books: [], folders: 0, results: [] };
  try {
    await listAll(source, root, scan, onProgress, signal);
    const byPath = [...scan.books].sort((a, b) => pathOf(a).localeCompare(pathOf(b)));
    const sample = [
      ...spread(byPath.filter((b) => b.format === 'epub'), max.epub),
      ...spread(byPath.filter((b) => b.format === 'pdf'), max.pdf),
    ];
    let done = 0;
    onProgress(`Reading details: 0 of ${sample.length} books`);
    await inParallel(sample, async (book) => {
      signal.throwIfAborted();
      scan.results.push(await readBook(source, book, readPdf, signal));
      onProgress(`Reading details: ${++done} of ${sample.length} books`);
    });
  } catch (e) {
    if (signal.aborted) scan.stopped = 'cancelled';
    else if (e instanceof ReconnectNeededError) scan.stopped = 'the Google sign-in ran out; tap Reconnect and run it again';
    else scan.stopped = (e as Error)?.message ?? String(e);
  }
  return scan;
}

async function listAll(
  source: Pick<SourceAdapter, 'list'>,
  root: FolderRef,
  scan: Scan,
  onProgress: (message: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const seen = new Set([root.id]);
  let level: { ref: FolderRef; path: string[] }[] = [{ ref: root, path: [] }];
  while (level.length) {
    const next: typeof level = [];
    await inParallel(level, async ({ ref, path }) => {
      signal.throwIfAborted();
      const entries: Entry[] = await source.list(ref);
      scan.folders++;
      for (const e of entries) {
        if (e.kind === 'book' && e.format) {
          scan.books.push({ id: e.id, name: e.name, format: e.format, size: e.size, folders: path });
        } else if (e.kind === 'folder' && !seen.has(e.id)) {
          seen.add(e.id);
          next.push({ ref: { id: e.id, name: e.name }, path: [...path, e.name] });
        }
      }
      onProgress(`Listing folders: ${scan.folders} so far, ${scan.books.length} books`);
    });
    level = next;
  }
}

async function readBook(
  source: Pick<SourceAdapter, 'download'>,
  book: FoundBook,
  readPdf: PdfReader,
  signal: AbortSignal,
): Promise<Result> {
  const r: Result = { book, bytes: 0, requests: 0, ms: 0 };
  const began = performance.now();
  let fatal: unknown;
  const read: ReadRange = async (start, end) => {
    r.requests++;
    try {
      const blob = await source.download(book, { range: [start, end - 1], signal });
      r.bytes += blob.size;
      if (blob.size > end - start) throw new StopCheck('partial downloads don’t work here: Drive sent a whole file');
      if (blob.size < end - start) throw new Error('download was cut short');
      return new Uint8Array(await blob.arrayBuffer());
    } catch (e) {
      if (e instanceof ReconnectNeededError || e instanceof StopCheck || e instanceof TypeError || signal.aborted) fatal = e;
      throw e;
    }
  };
  try {
    if (!book.size) throw new Error('empty file');
    if (book.format === 'pdf') {
      const { pages, pagesError, ...details } = await readPdf(read, book.size);
      r.details = details;
      r.pagesError = pagesError;
      if (pages) r.clues = findClues(pages);
    } else r.details = await readEpubDetails(read, book.size);
    if (fatal) throw fatal; // a page that failed for want of sign-in, say
  } catch (e) {
    if (fatal) throw fatal;
    r.error = (e as Error)?.message ?? String(e);
  }
  r.ms = performance.now() - began;
  return r;
}

/** Runs `work` on every item, a few at a time. The first failure stops the rest. */
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      try {
        await work(items[next++]);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: PARALLEL }, worker));
  const bad = settled.find((s) => s.status === 'rejected');
  if (bad) throw bad.reason;
}

/** Up to `max` items, evenly spaced through the list. */
export function spread<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  return Array.from({ length: max }, (_, i) => items[Math.floor((i * items.length) / max)]);
}

const pathOf = (b: FoundBook) => [...b.folders, b.name].join('/');

// --- Scoring ----------------------------------------------------------------

const plain = (s: string) =>
  s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function usableTitle(title?: string): boolean {
  if (!title) return false;
  const t = plain(title);
  if (!t || /^(untitled|unknown|title|no title|document|cover|book)( \d+)?$/.test(t)) return false;
  if (/^microsoft word\b/.test(t) || /\.(docx?|rtf|indd|qxd|pdf|epub|tex|dvi|html?|txt)$/i.test(title.trim())) return false;
  return !/^[\dx ]{8,}$/.test(t); // an ISBN or serial number; "1984" is fine
}

export function usableAuthor(author?: string): boolean {
  if (!author) return false;
  const a = plain(author);
  if (!/\p{L}{2}/u.test(a) || /https?:|www\.|@/.test(author)) return false;
  return !/^(unknown|unknown author|author|anonymous|various|various authors|admin|administrator|user|owner|calibre|n a)$/.test(a);
}

const SUFFIX = /\b(jr|sr|ii|iii|iv|phd|ph d|md|m d)$/;

/** Ways a name might be read, as words in first-to-last order. */
function readings(name: string): string[][] {
  const words = (s: string) => plain(s).replace(SUFFIX, '').trim().split(' ').filter(Boolean);
  const out: string[][] = [];
  for (const part of name.split(/\s*(?:;|&|\band\b)\s*/i)) {
    const commas = part.split(',').map((s) => s.trim()).filter(Boolean);
    if (commas.length === 2) out.push([...words(commas[1]), ...words(commas[0])]); // "Last, First"
    if (commas.length > 1) out.push(...commas.map(words)); // "First Last, First Last"
    else out.push(words(part));
  }
  return out.filter((w) => w.length);
}

/** 'same' text, a 'variant' ("Tolkien, J.R.R." and "John Tolkien"), or false. */
export function sameAuthor(a: string, b: string): 'same' | 'variant' | false {
  if (plain(a) && plain(a) === plain(b)) return 'same';
  for (const x of readings(a)) {
    for (const y of readings(b)) {
      if ([...x].sort().join(' ') === [...y].sort().join(' ')) return 'variant';
      if (x.at(-1) !== y.at(-1)) continue;
      // Same surname: first initials must agree, unless one is a surname alone.
      if (x.length === 1 || y.length === 1 || x[0][0] === y[0][0]) return 'variant';
    }
  }
  return false;
}

export function matchFolder(authors: string[], folders: string[]): 'same' | 'variant' | false {
  let best: 'variant' | false = false;
  for (const f of folders) {
    for (const a of authors) {
      const m = sameAuthor(a, f.replace(/^_+/, ''));
      if (m === 'same') return m;
      best ||= m;
    }
  }
  return best;
}

const FICTION = /\b(fiction|novels?|fantasy|thrillers?|short stories|romance|horror tales)\b/;

/** The rule in SPEC.md ("Library and metadata"), with a few more fiction words. */
export function fictionFrom(subjects: string[]): 'fiction' | 'nonfiction' | 'unsorted' {
  const known = subjects.map(plain).filter(Boolean);
  if (!known.length) return 'unsorted';
  const isFiction = (s: string) => FICTION.test(s.replace(/\bnon ?fiction\b/g, '')) && !/\bcriticism\b/.test(s);
  return known.some(isFiction) ? 'fiction' : 'nonfiction';
}

/** What the owner's folders say: any folder called fiction or nonfiction. */
export function fictionFromFolders(folders: string[]): 'fiction' | 'nonfiction' | undefined {
  for (const f of folders.map(plain)) {
    if (/\bnon ?fiction\b/.test(f)) return 'nonfiction';
    if (/\bfiction\b/.test(f)) return 'fiction';
  }
  return undefined;
}

// --- Report -----------------------------------------------------------------

const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}% (${n} of ${of})` : 'none to check');
const verdict = (n: number, of: number, target: number) =>
  `${pct(n, of)}${of ? `, target ${target}%: ${n / of >= target / 100 ? 'PASS' : 'BELOW'}` : ''}`;
const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

function section(title: string, lines: string[], max: number): string[] {
  if (!lines.length) return [];
  const more = lines.length > max ? [`  … and ${lines.length - max} more`] : [];
  return ['', `${title} (${lines.length})`, ...lines.slice(0, max).map((l) => `  ${l}`), ...more];
}

function cost(label: string, rs: Result[]): string {
  const read = rs.filter((r) => r.details);
  if (!read.length) return `${label}: none read`;
  const m = (pick: (r: Result) => number) => median(read.map(pick));
  return `${label}: ${kb(m((r) => r.bytes))}, ${m((r) => r.requests)} requests, ${(m((r) => r.ms) / 1000).toFixed(1)} s (median per book); largest ${kb(Math.max(...read.map((r) => r.bytes)))}`;
}

export function formatReport(scan: Scan): string {
  const { books, results } = scan;
  const count = (f: BookFormat) => books.filter((b) => b.format === f).length;
  const epubs = results.filter((r) => r.book.format === 'epub');
  const pdfs = results.filter((r) => r.book.format === 'pdf');
  const read = epubs.filter((r) => r.details);
  const pdfRead = pdfs.filter((r) => r.details);

  const goodTitle = (r: Result) => usableTitle(r.details?.title);
  const goodAuthor = (r: Result) => !!r.details?.authors.some(usableAuthor);
  const has = (key: 'isbn' | 'date' | 'series') => pct(read.filter((r) => r.details![key]).length, read.length);

  // Books at least two folders deep (Fiction/Author/...) should have an author
  // folder above them. Shallower ones have no answer to compare with.
  const comparable = read.filter((r) => goodAuthor(r) && r.book.folders.length >= 2);
  const matches = comparable.map((r) => ({ r, match: matchFolder(r.details!.authors, r.book.folders) }));
  const matched = matches.filter((m) => m.match);
  const tops = new Map<string, { hit: number; all: number }>();
  for (const { r, match } of matches) {
    const t = tops.get(r.book.folders[0]) ?? { hit: 0, all: 0 };
    t.all++;
    if (match) t.hit++;
    tops.set(r.book.folders[0], t);
  }

  const kinds = read.map((r) => ({ r, says: fictionFrom(r.details!.subjects), folder: fictionFromFolders(r.book.folders) }));
  const settled = kinds.filter((k) => k.says !== 'unsorted');
  const checkable = settled.filter((k) => k.folder);
  const wrongKind = checkable.filter((k) => k.says !== k.folder);

  const withPages = pdfs.filter((r) => r.clues);
  const named = (r: Result) => goodTitle(r) && goodAuthor(r);
  const pageAuthor = (r: Result) => r.clues?.byline ?? r.clues?.copyright;
  const rescued = withPages.filter((r) => !named(r) && (r.clues!.isbn || pageAuthor(r)));
  const inPath = withPages.filter((r) => pageAuthor(r) && [...r.book.folders, r.book.name].some((p) => plain(p).includes(plain(pageAuthor(r)!).split(' ').at(-1)!)));

  const nameOnly = books.filter((b) => b.format !== 'epub');
  const splitName = nameOnly.filter((b) => /\S\s+[-–—]\s+\S/.test(titleFromName(b.name)));
  const authorsOf = (r: Result) => r.details!.authors.join('; ') || '(none)';

  return [
    'Shelf book details check',
    ...(scan.stopped ? [`STOPPED EARLY: ${scan.stopped}. Results so far:`] : []),
    `Library: ${books.length} books in ${scan.folders} folders (EPUB ${count('epub')}, PDF ${count('pdf')}, TXT ${count('txt')}, HTML ${count('html')})`,
    `Sampled: ${epubs.length} EPUBs, ${pdfs.length} PDFs`,
    ...(epubs.length ? ['',
    'EPUBs',
    `Readable: ${pct(read.length, epubs.length)}`,
    `Usable title and author: ${verdict(epubs.filter((r) => goodTitle(r) && goodAuthor(r)).length, epubs.length, 90)}`,
    `Author matches a folder above: ${verdict(matched.length, comparable.length, 90)}`,
    `  same spelling ${matched.filter((m) => m.match === 'same').length}, variant spelling ${matched.filter((m) => m.match === 'variant').length}`,
    ...[...tops].map(([name, t]) => `  in ${name}: ${pct(t.hit, t.all)}`),
    `Has subjects, so fiction or nonfiction can be decided: ${verdict(settled.length, epubs.length, 70)}`,
    `  agrees with your fiction/nonfiction folder: ${pct(checkable.length - wrongKind.length, checkable.length)}`,
    `ISBN: ${has('isbn')}`,
    `Date: ${has('date')}`,
    `Series: ${has('series')}`] : []),
    '',
    'PDFs',
    `Readable: ${pct(pdfRead.length, pdfs.length)}`,
    `Usable title: ${pct(pdfs.filter(goodTitle).length, pdfs.length)}`,
    `Usable title and author: ${pct(pdfs.filter(named).length, pdfs.length)}`,
    '',
    'PDF first pages (up to 6)',
    `Readable text: ${pct(withPages.filter((r) => r.clues!.hasText).length, pdfs.length)}`,
    `ISBN: ${pct(withPages.filter((r) => r.clues!.isbn).length, pdfs.length)}`,
    `"By" line: ${pct(withPages.filter((r) => r.clues!.byline).length, pdfs.length)}`,
    `Copyright line naming a person: ${pct(withPages.filter((r) => r.clues!.copyright).length, pdfs.length)}`,
    `  that author's surname is also in the file or folder name: ${pct(inPath.length, withPages.filter(pageAuthor).length)}`,
    `Rescued (no usable title and author stored, but an ISBN or author on the pages): ${rescued.length}`,
    `Identified either way: ${pct(pdfs.filter(named).length + rescued.length, pdfs.length)}`,
    '',
    `File names like "Author - Title" (PDF, TXT and HTML): ${pct(splitName.length, nameOnly.length)}`,
    '',
    'Cost',
    cost('EPUB', epubs),
    cost('PDF', pdfs),
    ...section('Author not found in the folders above', matches.filter((m) => !m.match).map(({ r }) => `${authorsOf(r)}  |  ${pathOf(r.book)}`), 40),
    ...section('Subjects disagree with your folder', wrongKind.map((k) => `${k.says}: ${k.r.details!.subjects.slice(0, 4).join(', ')}  |  ${pathOf(k.r.book)}`), 20),
    ...section(
      'EPUBs without a usable title or author',
      read.filter((r) => !goodTitle(r) || !goodAuthor(r)).map((r) => `"${r.details!.title ?? ''}" by ${authorsOf(r)}  |  ${pathOf(r.book)}`),
      20,
    ),
    ...section(
      'What each PDF gave',
      withPages.map((r) => {
        const c = r.clues!;
        const got = [
          named(r) && `stored: ${r.details!.title} by ${authorsOf(r)}`,
          c.isbn && `ISBN ${c.isbn}`,
          c.byline && `by ${c.byline}`,
          c.copyright && `© ${c.copyright}`,
          !c.hasText && 'no text',
          r.pagesError && `pages: ${r.pagesError}`,
        ].filter(Boolean);
        return `${got.join('; ') || 'nothing'}  |  ${pathOf(r.book)}`;
      }),
      50,
    ),
    ...section('Could not read', results.filter((r) => r.error).map((r) => `${r.error}  |  ${pathOf(r.book)}`), 20),
  ].join('\n');
}
