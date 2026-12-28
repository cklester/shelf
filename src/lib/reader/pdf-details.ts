// Reads a PDF's own details, and the text of its first pages if asked, with
// PDF.js, downloading only the pieces it needs.
import { getDocument, PDFDataRangeTransport, type PDFDocumentProxy } from 'pdfjs-dist';
import './pdf'; // points PDF.js at its worker
import type { BookDetails, ReadRange } from '$lib/library/epub-details';

const ASSETS = `${import.meta.env.BASE_URL}pdfjs/`;
const CHUNK = 65_536;
/** A damaged PDF can make PDF.js read the whole file; stop well before that. */
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

export interface PdfDetails extends BookDetails {
  /** Text of the first pages, one string per page. */
  pages: string[];
  /** Why fewer pages than asked for were read, if so. */
  pagesError?: string;
}

async function pageText(doc: PDFDocumentProxy, n: number): Promise<string> {
  const page = await doc.getPage(n);
  const { items } = await page.getTextContent();
  return items.map((i) => ('str' in i ? i.str + (i.hasEOL ? '\n' : '') : '')).join('');
}

export async function readPdfDetails(read: ReadRange, fileSize: number, firstPages = 0): Promise<PdfDetails> {
  let fail!: (e: unknown) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  let asked = 0;
  let stopped = false;

  class Transport extends PDFDataRangeTransport {
    requestDataRange(begin: number, end: number) {
      if (stopped) return;
      asked += end - begin;
      if (asked > MAX_BYTES) return fail(new Error('needs too much of the file to read its details'));
      read(begin, end).then((chunk) => {
        if (!stopped) this.onDataRange(begin, chunk);
      }, fail);
    }
  }

  const loading = getDocument({
    range: new Transport(fileSize, null),
    rangeChunkSize: CHUNK,
    disableAutoFetch: true,
    disableStream: true,
    cMapUrl: `${ASSETS}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
  });
  loading.onPassword = () => fail(new Error('password-protected'));
  const timer = setTimeout(() => fail(new Error('timed out')), TIMEOUT_MS);
  try {
    const doc = await Promise.race([loading.promise, failed]);
    const { info, metadata } = await Promise.race([doc.getMetadata(), failed]);
    const i = info as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(list) : str(v) ? [str(v)!] : []);
    const infoAuthor = list(i.Author);
    const details: PdfDetails = {
      title: str(i.Title) ?? list(metadata?.get('dc:title'))[0],
      authors: infoAuthor.length ? infoAuthor : list(metadata?.get('dc:creator')),
      subjects: [...list(i.Subject), ...list(i.Keywords)],
      date: str(i.CreationDate),
      pages: [],
    };
    // Trouble with a page keeps the details already read.
    try {
      for (let n = 1; n <= Math.min(firstPages, doc.numPages); n++) {
        details.pages.push(await Promise.race([pageText(doc, n), failed]));
      }
    } catch (e) {
      details.pagesError = (e as Error)?.message ?? String(e);
    }
    return details;
  } finally {
    stopped = true;
    clearTimeout(timer);
    void loading.destroy().catch(() => {});
  }
}
