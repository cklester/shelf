// Looks for who wrote a book in the text of its first pages: an ISBN, a
// "by ..." line, or a copyright line that names a person.
import { findIsbn } from './epub-details';

export interface PageClues {
  /** Enough text to be worth reading; scans have none. */
  hasText: boolean;
  isbn?: string;
  byline?: string;
  /** Who the copyright line names, when it looks like a person. */
  copyright?: string;
}

const MIN_LETTERS = 200;

// A person's name: two to five words, capitalised apart from "van", "de" ...
// No "i" flag on patterns using this: it would let \p{Lu} match lower case.
// A full stop only follows initials, so a name ends where its sentence does.
const WORD = "\\p{Lu}(?:\\.(?:-?\\p{Lu}\\.)*|[\\p{L}'’-]*)";
const NAME = `${WORD}(?:[ \\t]+(?:${WORD}|de|da|del|der|den|di|la|le|van|von)){1,4}`;
const BYLINE = new RegExp(`^(?:[Ww]ritten |WRITTEN )?(?:[Bb]y|BY):?\\s+(${NAME})`, 'u');
const ONLY_BY = /^(?:written )?by:?$/i;
const STARTS_WITH_NAME = new RegExp(`^(${NAME})`, 'u');
const COPYRIGHT = new RegExp(
  `(?:[Cc]opyright|COPYRIGHT|©|\\([Cc]\\))(?:\\s|©|\\([Cc]\\)|\\d{4}|[,–-]|[Bb]y\\b|BY\\b)*(${NAME})`,
  'u',
);
const NOT_A_PERSON =
  /\b(press|publish\w*|publications?|inc|llc|ltd|limited|gmbh|corp\w*|company|co|university|college|school|books?|foundation|institute|society|association|group|media|games?|studios?|entertainment|productions?|international|department|ministr\w+|church|center|centre|team|staff|software|systems|technolog\w+|act|office|library|the|this|all|no|any|and|notice|permission|using|contents?|chapter|page|edition|version)\b/i;

function person(raw?: string): string | undefined {
  const name = raw
    ?.replace(/\s+(all rights.*|illustrat\w+.*|first (published|edition|printing).*|published.*|printed.*)$/i, '')
    .replace(/[\s.,-]+$/, '')
    .trim();
  return name && /\s/.test(name) && !NOT_A_PERSON.test(name) ? name : undefined;
}

export function findIsbnInText(text: string): string | undefined {
  const t = text.replace(/[\u2010-\u2015\u2212]/g, '-');
  for (const m of t.matchAll(/(?<!\d)97[89](?:[-\s]?\d){10}(?!\d)/g)) {
    const isbn = findIsbn(m[0]);
    if (isbn) return isbn;
  }
  // Ten digits alone could be anything, so these must be labelled.
  for (const m of t.matchAll(/ISBN(?:[-\s]*10)?[^\d]{0,30}?(\d(?:[-\s]?\d){8}[-\s]?[\dXx])(?![-\s]?\d)/gi)) {
    const isbn = findIsbn(m[1]);
    if (isbn) return isbn;
  }
  return undefined;
}

/** `pages` holds each page's text, one line per line. */
export function findClues(pages: string[]): PageClues {
  const text = pages.join('\n');
  const lines = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const clues: PageClues = {
    hasText: (text.match(/\p{L}/gu)?.length ?? 0) >= MIN_LETTERS,
    isbn: findIsbnInText(text),
  };
  lines.forEach((line, i) => {
    clues.byline ??= person(ONLY_BY.test(line) ? lines[i + 1]?.match(STARTS_WITH_NAME)?.[1] : line.match(BYLINE)?.[1]);
    clues.copyright ??= person(line.match(COPYRIGHT)?.[1]);
  });
  return clues;
}
