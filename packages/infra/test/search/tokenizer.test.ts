import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  stem,
  stemV2,
  tokenize,
} from '../../src/search/tokenizer';

describe('tokenizer', () => {
  it('lowercases and splits on non-word chars', () => {
    const out = tokenize('Hello, Terraform World!');
    expect(out).toStrictEqual(['hello', 'terraform', 'world']);
  });

  it('splits camelCase', () => {
    expect(tokenize('reviewTerraformModule')).toStrictEqual(['review', 'terraform', 'module']);
  });

  it('drops stopwords and very short tokens', () => {
    const out = tokenize('I am a Rust mentor for you');
    expect(out.includes('i')).toBe(false);
    expect(out.includes('a')).toBe(false);
    expect(out.includes('for')).toBe(false);
    expect(out.includes('rust')).toBe(true);
    expect(out.includes('mentor')).toBe(true);
  });

  it('returns [] on null/empty', () => {
    expect(tokenize('')).toStrictEqual([]);
    expect(tokenize(null)).toStrictEqual([]);
    expect(tokenize(undefined)).toStrictEqual([]);
  });

  it('stem() strips common suffixes conservatively', () => {
    expect(stem('reviewers')).toBe('review');
    expect(stem('reviewing')).toBe('review');
    expect(stem('code')).toBe('code');
    expect(stem('rs')).toBe('rs');
  });

  it('stem() unifies -ies/-ied plurals with their -y singular', () => {
    expect(stem('queries')).toBe('query');
    expect(stem('query')).toBe('query');
    expect(stem('studied')).toBe('study');
    // A document term and its query variant now tokenise identically.
    expect(tokenize('queries')).toStrictEqual(tokenize('query'));
  });

  it('keepStopwords honours caller intent', () => {
    const out = tokenize('for the module', { keepStopwords: true, stem: false });
    expect(out.includes('for')).toBe(true);
    expect(out.includes('the')).toBe(true);
  });

  describe('ranking version 2 options', () => {
    const v2 = (text: string): string[] => tokenize(text, { stemmer: 'v2', splitDigits: true });

    it('matches plurals with their singular', () => {
      expect(v2('databases')).toEqual(v2('database'));
      expect(v2('services')).toEqual(v2('service'));
      expect(v2('postgres')).toEqual(['postgre']);
      expect(v2('PostgreSQL')).toEqual(['postgre', 'sql']);
      expect(v2('tests testers')).toEqual(['test', 'test']);
    });

    it('matches plurals in ches, shes and xes with their singular, and keeps cache and caches together', () => {
      expect(v2('branches')).toEqual(v2('branch'));
      expect(v2('patches')).toEqual(v2('patch'));
      expect(v2('flashes')).toEqual(v2('flash'));
      expect(v2('boxes')).toEqual(v2('box'));
      expect(v2('caches')).toEqual(v2('cache'));
      expect(v2('niches')).toEqual(v2('niche'));
    });

    it('keeps words ending in ss, us and is, and shortens sses to ss', () => {
      expect(['class', 'status', 'analysis', 'addresses'].map((w) => stemV2(w))).toEqual(['class', 'status', 'analysis', 'address']);
    });

    it('splits letters from digits', () => {
      expect(v2('react18-batching-patterns')).toEqual(['react', '18', 'batch', 'pattern']);
      expect(v2('react 18')).toEqual(['react', '18']);
      expect(v2('a1b2c3')).toEqual([]);
      expect(v2('gpt4o')).toEqual(['gpt']);
    });

    it('leaves the default tokenizer unchanged', () => {
      expect(tokenize('databases react18')).toEqual(['databas', 'react18']);
    });
  });
});
