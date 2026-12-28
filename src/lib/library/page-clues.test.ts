import { describe, it, expect } from 'vitest';
import { findClues, findIsbnInText } from './page-clues';

describe('findIsbnInText', () => {
  it.each([
    ['ISBN-13: 978-0-14-143951-8', '9780141439518'],
    ['ISBN 978–0–14–143951–8 (pbk)', '9780141439518'],
    ['ISBN-10: 0-306-40615-2', '0306406152'],
    ['ISBN: 0306406152\nPrinted in 2001', '0306406152'],
  ])('finds %s', (text, isbn) => expect(findIsbnInText(text)).toBe(isbn));

  it('ignores wrong check digits and unlabelled ten-digit numbers', () => {
    expect(findIsbnInText('ISBN 978-0-14-143951-9')).toBeUndefined();
    expect(findIsbnInText('Call 0306406152 today')).toBeUndefined();
  });
});

describe('findClues', () => {
  it('finds a byline, on one line or two', () => {
    expect(findClues(['My Book\nby Jane Q. Smith']).byline).toBe('Jane Q. Smith');
    expect(findClues(['MY BOOK\nBY\nLUDWIG VAN DOREN']).byline).toBe('LUDWIG VAN DOREN');
    expect(findClues(['Written by Vincent van Gogh']).byline).toBe('Vincent van Gogh');
  });

  it('finds a person in a copyright line', () => {
    expect(findClues(['Copyright © 2019 by Jane Smith. All rights reserved.']).copyright).toBe('Jane Smith');
    expect(findClues(['© 2001, 2005 John O’Neil']).copyright).toBe('John O’Neil');
  });

  it('does not take publishers or ordinary sentences for people', () => {
    const c = findClues(['Copyright © 2019 Random House Books\nby the end of the day\nby Oxford University Press\nCopyright Act of 1976']);
    expect(c).toMatchObject({ byline: undefined, copyright: undefined });
  });

  it('tells a scan from a page with text', () => {
    expect(findClues(['', '3']).hasText).toBe(false);
    expect(findClues(['word '.repeat(80)]).hasText).toBe(true);
  });
});
