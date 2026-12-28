import { describe, it, expect } from 'vitest';
import { ReconnectNeededError, type Entry } from '$lib/sources/types';
import { findIsbn, parseOpf, readEpubDetails, type ReadRange } from './epub-details';
import { fictionFrom, fictionFromFolders, formatReport, matchFolder, runBookCheck, sameAuthor, spread, usableAuthor, usableTitle } from './bookcheck';

async function deflate(raw: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A small ZIP. `extra` pads local headers, as some EPUB tools do. */
async function zip(files: [string, string | Uint8Array<ArrayBuffer>, boolean?][], extra = 0): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const dir: Uint8Array<ArrayBuffer>[] = [];
  let at = 0;
  const head = (size: number, set: (d: DataView) => void) => {
    const b = new Uint8Array(size);
    set(new DataView(b.buffer));
    return b;
  };
  for (const [name, content, store] of files) {
    const raw = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    const data = store ? raw : await deflate(raw);
    const n = new TextEncoder().encode(name);
    dir.push(head(46, (d) => {
      d.setUint32(0, 0x02014b50, true);
      d.setUint16(10, store ? 0 : 8, true);
      d.setUint32(20, data.length, true);
      d.setUint16(28, n.length, true);
      d.setUint32(42, at, true);
    }), n);
    const local = head(30, (d) => {
      d.setUint32(0, 0x04034b50, true);
      d.setUint16(26, n.length, true);
      d.setUint16(28, extra, true);
    });
    parts.push(local, n, new Uint8Array(extra), data);
    at += 30 + n.length + extra + data.length;
  }
  const dirSize = dir.reduce((s, p) => s + p.length, 0);
  const end = head(22, (d) => {
    d.setUint32(0, 0x06054b50, true);
    d.setUint32(12, dirSize, true);
    d.setUint32(16, at, true);
  });
  return new Uint8Array(await new Blob([...parts, ...dir, end]).arrayBuffer());
}

const CONTAINER = '<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="x"/></rootfiles></container>';
const opf = (inner: string) => `<?xml version="1.0"?><package><metadata xmlns:dc="d">${inner}</metadata><manifest/></package>`;
const epub = (inner: string, extra = 0) =>
  zip([['META-INF/container.xml', CONTAINER], ['images/big.jpg', new Uint8Array(300_000), true], ['OEBPS/content.opf', opf(inner)]], extra);

describe('readEpubDetails', () => {
  it.each([0, 1000])('reads details without the whole file (extra field %i)', async (extra) => {
    const file = await epub('<dc:title>Dune</dc:title><dc:creator>Frank Herbert</dc:creator>', extra);
    let bytes = 0;
    const read: ReadRange = async (s, e) => ((bytes += e - s), file.slice(s, e));
    expect(await readEpubDetails(read, file.length)).toMatchObject({ title: 'Dune', authors: ['Frank Herbert'] });
    expect(bytes).toBeLessThan(80_000);
  });

  it('fetches a directory that is larger than the first read', async () => {
    const many = Array.from({ length: 1500 }, (_, i): [string, string, boolean] => [`text/${'x'.repeat(40)}${i}.xhtml`, '', true]);
    const file = await zip([['META-INF/container.xml', CONTAINER], ['OEBPS/content.opf', opf('<dc:title>Long</dc:title>')], ...many]);
    expect((await readEpubDetails(async (s, e) => file.slice(s, e), file.length)).title).toBe('Long');
  });

  it('rejects a file that is not a ZIP', async () => {
    const file = new Uint8Array(500);
    await expect(readEpubDetails(async (s, e) => file.slice(s, e), 500)).rejects.toThrow('not a valid EPUB');
  });
});

describe('parseOpf', () => {
  it('reads EPUB 2 details, authors before other contributors', () => {
    const d = parseOpf(opf(`
      <!-- <dc:title>Old</dc:title> -->
      <dc:title id='t'>Pride &amp; Prejudice &#8212; A Novel</dc:title>
      <dc:creator opf:role="ill">Hugh Thomson</dc:creator><dc:creator opf:role="aut">Jane Austen</dc:creator>
      <dc:identifier opf:scheme="ISBN">978-0-14-143951-8</dc:identifier>
      <dc:subject/><dc:subject>Fiction</dc:subject><dc:date>1813</dc:date>
      <meta name="cover" content="c"/><meta name="calibre:series" content="Austen"/>`));
    expect(d).toEqual({
      title: 'Pride & Prejudice — A Novel', authors: ['Jane Austen'], subjects: ['Fiction'],
      isbn: '9780141439518', date: '1813', series: 'Austen',
    });
  });

  it('follows EPUB 3 refinements', () => {
    const d = parseOpf(opf(`
      <dc:title id="s">A Subtitle</dc:title><dc:title id="m">The Main One</dc:title>
      <meta refines="#m" property="title-type">main</meta>
      <dc:creator id="e">Ed Itor</dc:creator><meta refines="#e" property="role">edt</meta>
      <dc:creator id="a">Au Thor</dc:creator><meta refines="#a" property="role">aut</meta>
      <meta property="belongs-to-collection" id="c">The Saga</meta>`));
    expect(d).toMatchObject({ title: 'The Main One', authors: ['Au Thor'], series: 'The Saga' });
  });

  it('copes with missing details', () => {
    expect(parseOpf(opf('<dc:title></dc:title>'))).toMatchObject({ title: undefined, authors: [], subjects: [] });
  });
});

describe('findIsbn', () => {
  it('accepts real ISBNs only', () => {
    expect(findIsbn('urn:isbn:0-306-40615-2')).toBe('0306406152');
    expect(findIsbn('9780141439519')).toBeUndefined();
    expect(findIsbn('urn:uuid:1234')).toBeUndefined();
  });
});

describe('scoring', () => {
  it('spots unusable titles and authors', () => {
    expect(['Dune', '1984', 'It'].every(usableTitle)).toBe(true);
    expect([undefined, 'Untitled', 'Microsoft Word - ch1', 'draft.indd', '9780141439518'].some(usableTitle)).toBe(false);
    expect(usableAuthor('Ursula K. Le Guin')).toBe(true);
    expect([undefined, 'Unknown', 'www.example.com', 'admin'].some(usableAuthor)).toBe(false);
  });

  it('matches spelling variants of an author, not different people', () => {
    expect(sameAuthor('Frank Herbert', 'frank herbert')).toBe('same');
    for (const [a, b] of [
      ['J. R. R. Tolkien', 'Tolkien, J.R.R.'], ['JRR Tolkien', 'John Tolkien'], ['Tolkien', 'J.R.R. Tolkien'],
      ['Le Guin, Ursula K.', 'Ursula K. Le Guin'], ['Gabriel García Márquez', 'Garcia Marquez, Gabriel'],
      ['Terry Pratchett & Neil Gaiman', 'Neil Gaiman'], ['Kurt Vonnegut, Jr.', 'Kurt Vonnegut'],
    ]) expect(sameAuthor(a, b), `${a} / ${b}`).toBe('variant');
    expect(sameAuthor('Brian Herbert', 'Frank Herbert')).toBe(false);
    expect(matchFolder(['Frank Herbert'], ['Fiction', '_Frank Herbert', 'Dune'])).toBe('same');
  });

  it('decides fiction from subjects and folders', () => {
    expect(fictionFrom(['Science fiction'])).toBe('fiction');
    expect(fictionFrom(['Nonfiction', 'History'])).toBe('nonfiction');
    expect(fictionFrom([])).toBe('unsorted');
    expect(fictionFromFolders(['Non-Fiction', 'X'])).toBe('nonfiction');
    expect(fictionFromFolders(['fiction', 'X'])).toBe('fiction');
    expect(fictionFromFolders(['Manuals'])).toBeUndefined();
  });

  it('spreads a sample over the list', () => {
    expect(spread([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 5)).toEqual([0, 2, 4, 6, 8]);
    expect(spread([1, 2], 5)).toEqual([1, 2]);
  });
});

describe('runBookCheck', async () => {
  const file = await epub('<dc:title>Dune</dc:title><dc:creator>Herbert, Frank</dc:creator><dc:subject>Science fiction</dc:subject>');
  const folder = (id: string, name: string): Entry => ({ id, name, kind: 'folder', modified: '', version: '' });
  const tree: Record<string, Entry[]> = {
    root: [folder('f', 'fiction')],
    f: [folder('a', 'Frank Herbert'), folder('root', 'loop')],
    a: [
      { id: 'b', name: 'Dune.epub', kind: 'book', format: 'epub', size: file.length, modified: '', version: '' },
      { id: 'c', name: 'Bad.epub', kind: 'book', format: 'epub', size: 0, modified: '', version: '' },
      { id: 'd', name: 'Frank Herbert - Notes.txt', kind: 'book', format: 'txt', size: 5, modified: '', version: '' },
    ],
  };
  const list = async (f: { id: string }) => tree[f.id];
  const root = { id: 'root', name: 'Books' };
  const noPdf = async () => ({ authors: [], subjects: [] });
  const slice = async (_: unknown, o?: { range?: [number, number] }) => new Blob([file.slice(o!.range![0], o!.range![1] + 1)]);

  it('walks folders, reads books and reports', async () => {
    const scan = await runBookCheck({ list, download: slice }, root, noPdf, () => {}, new AbortController().signal);
    expect(scan.stopped).toBeUndefined();
    const report = formatReport(scan);
    expect(report).toContain('3 books in 3 folders (EPUB 2, PDF 0, TXT 1, HTML 0)');
    expect(report).toContain('Author matches a folder above: 100% (1 of 1), target 90%: PASS');
    expect(report).toContain('empty file  |  fiction/Frank Herbert/Bad.epub');
  });

  it('reports what PDF pages gave, and skips EPUBs when told to', async () => {
    const pdf: Entry = { id: 'p', name: 'Smith notes.pdf', kind: 'book', format: 'pdf', size: 9, modified: '', version: '' };
    const readPdf = async () => ({ authors: [], subjects: [], pages: ['by Jane Smith\nISBN 978-0-14-143951-8'] });
    const scan = await runBookCheck(
      { list: async () => [pdf, ...tree.a], download: slice }, root, readPdf, () => {}, new AbortController().signal, { epub: 0, pdf: 5 },
    );
    const report = formatReport(scan);
    expect(report).toContain('Sampled: 0 EPUBs, 1 PDFs');
    expect(report).toContain('Identified either way: 100% (1 of 1)');
    expect(report).toContain('ISBN 9780141439518; by Jane Smith; no text  |  Smith notes.pdf');
  });

  it('stops when partial downloads are ignored or sign-in runs out', async () => {
    const go = (download: () => Promise<Blob>) =>
      runBookCheck({ list, download }, root, noPdf, () => {}, new AbortController().signal);
    expect((await go(async () => new Blob([file]))).stopped).toContain('whole file');
    expect((await go(async () => { throw new ReconnectNeededError(); })).stopped).toContain('Reconnect');
  });
});
