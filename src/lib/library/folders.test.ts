import { describe, it, expect } from 'vitest';
import type { Entry } from '$lib/sources/types';
import { summarize, describeContents, folderLabel, pinnedFirst } from './folders';

const e = (id: string, name: string, kind: Entry['kind'] = 'book'): Entry => ({ id, name, kind, modified: '', version: '' });
const keyOf = (x: Entry) => `gdrive:${x.id}`;

describe('summarize', () => {
  const entries = [e('f1', 'Bradbury', 'folder'), e('f2', 'Heinlein', 'folder'), e('b1', 'One.epub'), e('b2', 'Two.pdf'), e('b3', 'Three.epub'), e('b4', 'Four.txt')];

  it('counts folders, books and books on this device', () => {
    const s = summarize(entries, keyOf, (k) => k === 'gdrive:b2' || k === 'gdrive:b4', () => false);
    expect(s).toMatchObject({ folders: 2, books: 4, here: 2 });
  });

  it('picks up to three covers, books with a cover first', () => {
    const s = summarize(entries, keyOf, () => false, (k) => k === 'gdrive:b3');
    expect(s.thumbs).toEqual([
      { key: 'gdrive:b3', title: 'Three' },
      { key: 'gdrive:b1', title: 'One' },
      { key: 'gdrive:b2', title: 'Two' },
    ]);
  });

  it('handles an empty folder', () => {
    expect(summarize([], keyOf, () => true, () => true)).toEqual({ folders: 0, books: 0, here: 0, thumbs: [] });
  });
});

describe('describeContents', () => {
  const s = (folders: number, books: number) => ({ folders, books, here: 0, thumbs: [] });
  it('says what is inside', () => {
    expect(describeContents(s(6, 12))).toBe('6 folders · 12 books');
    expect(describeContents(s(1, 0))).toBe('1 folder');
    expect(describeContents(s(0, 1))).toBe('1 book');
    expect(describeContents(s(0, 0))).toBe('Empty');
  });
});

describe('folderLabel', () => {
  it('treats a leading underscore as pinned', () => {
    expect(folderLabel('_My Authored Books')).toEqual({ label: 'My Authored Books', pinned: true });
    expect(folderLabel('__ Drafts')).toEqual({ label: 'Drafts', pinned: true });
  });
  it('leaves other names alone', () => {
    expect(folderLabel('Fiction')).toEqual({ label: 'Fiction', pinned: false });
    expect(folderLabel('my_books')).toEqual({ label: 'my_books', pinned: false });
    expect(folderLabel('___')).toEqual({ label: '___', pinned: false });
  });
});

describe('pinnedFirst', () => {
  it('moves pinned folders to the top and keeps the rest in order', () => {
    const names = pinnedFirst([{ name: 'Art' }, { name: '_Mine' }, { name: 'Zoo' }, { name: '_Also' }]).map((f) => f.name);
    expect(names).toEqual(['_Mine', '_Also', 'Art', 'Zoo']);
  });
});
