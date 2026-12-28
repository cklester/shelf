// Reads an EPUB's own details (title, author, subjects ...) from a few small
// pieces of the file: the ZIP directory at the end, then container.xml and
// the package file it names. The rest of the book is never downloaded.

/** Returns bytes `start` to `end`, end not included. */
export type ReadRange = (start: number, end: number) => Promise<Uint8Array<ArrayBuffer>>;

export interface BookDetails {
  title?: string;
  authors: string[];
  subjects: string[];
  isbn?: string;
  date?: string;
  series?: string;
}

/** Enough for the ZIP end record with its longest comment, and usually the whole directory. */
const TAIL = 66_000;
/** Allowance for a local header's extra field, whose size isn't known up front. */
const EXTRA_GUESS = 256;

interface ZipEntry {
  method: number;
  size: number;
  nameLength: number;
  offset: number;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

async function readDirectory(read: ReadRange, fileSize: number): Promise<Map<string, ZipEntry>> {
  const tailStart = Math.max(0, fileSize - TAIL);
  const tail = await read(tailStart, fileSize);
  const t = view(tail);
  let end = tail.length - 22;
  while (end >= 0 && t.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a valid EPUB (no ZIP directory)');

  const size = t.getUint32(end + 12, true);
  const start = t.getUint32(end + 16, true);
  if (start === 0xffffffff || size === 0xffffffff) throw new Error('ZIP64 EPUB, not supported');
  if (start + size > fileSize) throw new Error('damaged ZIP directory');
  const dir = start >= tailStart ? tail.subarray(start - tailStart, start - tailStart + size) : await read(start, start + size);

  const d = view(dir);
  const entries = new Map<string, ZipEntry>();
  for (let p = 0; p + 46 <= dir.length && d.getUint32(p, true) === 0x02014b50; ) {
    const nameLength = d.getUint16(p + 28, true);
    const name = new TextDecoder().decode(dir.subarray(p + 46, p + 46 + nameLength));
    entries.set(name, {
      method: d.getUint16(p + 10, true),
      size: d.getUint32(p + 20, true),
      nameLength,
      offset: d.getUint32(p + 42, true),
    });
    p += 46 + nameLength + d.getUint16(p + 30, true) + d.getUint16(p + 32, true);
  }
  return entries;
}

async function readText(read: ReadRange, fileSize: number, e: ZipEntry): Promise<string> {
  const guess = Math.min(fileSize, e.offset + 30 + e.nameLength + EXTRA_GUESS + e.size);
  const chunk = await read(e.offset, guess);
  const h = view(chunk);
  if (chunk.length < 30 || h.getUint32(0, true) !== 0x04034b50) throw new Error('damaged ZIP entry');
  const from = 30 + h.getUint16(26, true) + h.getUint16(28, true);
  const data =
    from + e.size <= chunk.length
      ? chunk.subarray(from, from + e.size)
      : await read(e.offset + from, e.offset + from + e.size);
  if (e.method === 0) return decodeXml(data);
  if (e.method !== 8) throw new Error(`unsupported ZIP compression (${e.method})`);
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return decodeXml(new Uint8Array(await new Response(stream).arrayBuffer()));
}

function decodeXml(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const declared = new TextDecoder('latin1').decode(bytes.subarray(0, 120)).match(/encoding=["']([\w-]+)["']/)?.[1];
  try {
    return new TextDecoder(declared ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

export async function readEpubDetails(read: ReadRange, fileSize: number): Promise<BookDetails> {
  const entries = await readDirectory(read, fileSize);
  const container = entries.get('META-INF/container.xml');
  if (!container) throw new Error('no container.xml');
  const xml = stripComments(await readText(read, fileSize, container));
  const path = elements(xml, 'rootfile').map((e) => e.attrs['full-path']).find(Boolean);
  if (!path) throw new Error('container.xml names no package file');
  const opf = entries.get(path) ?? entries.get(safeDecode(path));
  if (!opf) throw new Error('package file missing');
  return parseOpf(await readText(read, fileSize, opf));
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// --- Package file -----------------------------------------------------------
// Scanned by pattern rather than parsed as XML: many real EPUBs have small XML
// mistakes that would make a strict parser give up on otherwise good details.

interface Element {
  attrs: Record<string, string>;
  text: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function unescape(s: string): string {
  return s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const stripComments = (xml: string) => xml.replace(/<!--[\s\S]*?-->/g, '');

/** Elements by local name, whatever their namespace prefix. */
function elements(xml: string, name: string): Element[] {
  const re = new RegExp(`<((?:[\\w.-]+:)?${name})(\\s(?:"[^"]*"|'[^']*'|[^>"'])*)?>(?:([\\s\\S]*?)</\\1\\s*>)?`, 'gi');
  const out: Element[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const raw = m[2] ?? '';
    const selfClosed = /\/\s*$/.test(raw);
    // A self-closed tag has no text; carry on right after it, not after the
    // closing tag of some later element.
    if (selfClosed) re.lastIndex = m.index + m[0].indexOf('>', 1 + m[1].length + raw.length) + 1;
    const attrs: Record<string, string> = {};
    for (const a of raw.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[a[1].toLowerCase()] = unescape(a[2] ?? a[3] ?? '');
    }
    const inner = selfClosed ? '' : (m[3] ?? '');
    const text = unescape(inner.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, ' '));
    out.push({ attrs, text: text.replace(/\s+/g, ' ').trim() });
  }
  return out;
}

export function parseOpf(opf: string): BookDetails {
  const clean = stripComments(opf);
  const xml = clean.match(/<(?:[\w.-]+:)?metadata[\s>][\s\S]*?<\/(?:[\w.-]+:)?metadata\s*>/i)?.[0] ?? clean;
  const metas = elements(xml, 'meta');
  /** EPUB 3 says more about an element with a <meta refines="#its-id">. */
  const refined = (e: Element, property: string) =>
    e.attrs.id ? metas.find((m) => m.attrs.refines === `#${e.attrs.id}` && m.attrs.property === property)?.text : undefined;

  const titles = elements(xml, 'title').filter((e) => e.text);
  const title = titles.find((e) => refined(e, 'title-type') === 'main') ?? titles[0];

  const creators = elements(xml, 'creator').filter((e) => e.text);
  const role = (e: Element) => e.attrs['opf:role'] ?? e.attrs.role ?? refined(e, 'role');
  const authors = creators.filter((e) => (role(e) ?? 'aut').toLowerCase() === 'aut');

  const isbn = elements(xml, 'identifier')
    .concat(elements(xml, 'source'))
    .map((e) => findIsbn(e.text))
    .find(Boolean);

  const collection = metas.find((m) => m.attrs.property === 'belongs-to-collection' && m.text)?.text;
  return {
    title: title?.text,
    authors: (authors.length ? authors : creators).map((e) => e.text),
    subjects: elements(xml, 'subject').map((e) => e.text).filter(Boolean),
    isbn,
    date: elements(xml, 'date').map((e) => e.text).find(Boolean),
    series: metas.find((m) => m.attrs.name === 'calibre:series')?.attrs.content || collection,
  };
}

/** An ISBN-13 or ISBN-10 with a correct check digit. */
export function findIsbn(text: string): string | undefined {
  const s = text.replace(/^(?:urn:)?isbn(?:-1[03])?[:\s]*/i, '').replace(/[-\s]/g, '').toUpperCase();
  if (/^97[89]\d{10}$/.test(s)) {
    const sum = [...s].reduce((n, c, i) => n + Number(c) * (i % 2 ? 3 : 1), 0);
    return sum % 10 === 0 ? s : undefined;
  }
  if (/^\d{9}[\dX]$/.test(s)) {
    const sum = [...s].reduce((n, c, i) => n + (c === 'X' ? 10 : Number(c)) * (10 - i), 0);
    return sum % 11 === 0 ? s : undefined;
  }
  return undefined;
}
