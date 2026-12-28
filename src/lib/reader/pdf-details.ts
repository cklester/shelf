// Reads a PDF's own details with PDF.js, asking only for the pieces it needs.
import { getDocument, PDFDataRangeTransport } from 'pdfjs-dist';
import './pdf'; // points PDF.js at its worker
import type { BookDetails, ReadRange } from '$lib/library/epub-details';

const CHUNK = 65_536;
/** A damaged PDF can make PDF.js read the whole file; stop well before that. */
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

export async function readPdfDetails(read: ReadRange, fileSize: number): Promise<BookDetails> {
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
  });
  loading.onPassword = () => fail(new Error('password-protected'));
  const timer = setTimeout(() => fail(new Error('timed out')), TIMEOUT_MS);
  try {
    const work = loading.promise.then((doc) => doc.getMetadata());
    const { info, metadata } = await Promise.race([work, failed]);
    const i = info as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(list) : str(v) ? [str(v)!] : []);
    const infoAuthor = list(i.Author);
    return {
      title: str(i.Title) ?? list(metadata?.get('dc:title'))[0],
      authors: infoAuthor.length ? infoAuthor : list(metadata?.get('dc:creator')),
      subjects: [...list(i.Subject), ...list(i.Keywords)],
      date: str(i.CreationDate),
    };
  } finally {
    stopped = true;
    clearTimeout(timer);
    void loading.destroy().catch(() => {});
  }
}
