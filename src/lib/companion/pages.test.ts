import { describe, expect, it } from 'vitest';
import { companionPage } from './pages';

describe('companionPage', () => {
  // The same links as in companion/tests/test_sources.py.
  it.each([
    ['https://archive.org/details/FranklinDelanoRooseveltDayOfInfamySpeech', 'internet-archive'],
    ['https://archive.org/details/item/', 'internet-archive'],
    ['https://archive.org/details/item?start=20&ref=x', 'internet-archive'],
    ['https://archive.org/details/item/speech%201.mp3', 'internet-archive'],
    ['https://archive.org/embed/item', 'internet-archive'],
    ['https://www.archive.org/details/item', 'internet-archive'],
    ['https://commons.wikimedia.org/wiki/File:Kennedy_berliner.ogg', 'wikimedia-commons'],
    ['https://commons.m.wikimedia.org/wiki/File:Kennedy_berliner.ogg', 'wikimedia-commons'],
  ])('recognizes %s', (link, source) => {
    expect(companionPage(new URL(link))?.source).toBe(source);
  });

  it.each([
    'https://archive.org/',
    'https://archive.org/details/',
    'https://archive.org/details/@somebody',
    'https://archive.org/download/item/talk.mp3',
    'https://archive.org.evil.example/details/item',
    'https://notarchive.org/details/item',
    'https://commons.wikimedia.org/wiki/Main_Page',
    'https://upload.wikimedia.org/wikipedia/commons/3/3a/Kennedy_berliner.ogg',
    'https://en.wikipedia.org/wiki/File:Kennedy_berliner.ogg',
    'https://media.example.com/details/item',
  ])('leaves %s to the browser', (link) => {
    expect(companionPage(new URL(link))).toBeNull();
  });
});
