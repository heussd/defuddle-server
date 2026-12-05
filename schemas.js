import { MAX_PAGE_BYTES } from './fetch-html.js';

const flag = { type: 'boolean' };

export const ParseOptions = {
  $id: 'ParseOptions',
  type: 'object',
  additionalProperties: false,
  properties: {
    markdown: flag,
    separateMarkdown: flag,
    language: { type: 'string' },
    contentSelector: { type: 'string' },
    includeReplies: { anyOf: [{ type: 'boolean' }, { const: 'extractors' }] },
    removeExactSelectors: flag,
    removePartialSelectors: flag,
    removeImages: flag,
    removeSmallImages: flag,
    removeHiddenElements: flag,
    removeLowScoring: flag,
    removeContentPatterns: flag,
    standardize: flag,
    useAsync: flag,
    debug: flag,
    profile: flag,
  },
};

export const ParseRequest = {
  $id: 'ParseRequest',
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string', format: 'uri', pattern: '^https?://' },
    html: { type: 'string', maxLength: MAX_PAGE_BYTES },
    options: { $ref: 'ParseOptions#' },
  },
  anyOf: [{ required: ['url'] }, { required: ['html'] }],
};
