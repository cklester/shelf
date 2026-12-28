import { describe, it, expect } from 'vitest';
import { findIsbn, parseOpf, readEpubDetails, type ReadRange } from './epub-details';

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
