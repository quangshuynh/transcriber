import { describe, expect, it } from 'vitest';
import { modelSupportsLanguage } from './languages';

describe('modelSupportsLanguage', () => {
  it('offers Cantonese only with the large-v3 model, which has a token for it', () => {
    expect(modelSupportsLanguage('large-v3-turbo', 'yue')).toBe(true);
    for (const model of ['tiny', 'base', 'small', 'medium']) {
      expect(modelSupportsLanguage(model, 'yue')).toBe(false);
      expect(modelSupportsLanguage(model, 'zh')).toBe(true);
    }
  });
});
