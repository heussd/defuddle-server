import Fastify from 'fastify';
import { parseHTML } from 'linkedom';
import { parse, serialize } from 'parse5';
import { Defuddle } from 'defuddle/node';
import * as schemas from './schemas.js';
import { createHtmlFetcher, MAX_PAGE_BYTES } from './fetch-html.js';

const MAX_REQUEST_BYTES = 2 * MAX_PAGE_BYTES;

const strictValidation = {
  customOptions: { removeAdditional: false, coerceTypes: false },
};

const healthRoute = {
  schema: {
    response: { 200: { $ref: 'HealthResponse#' } },
  },
};

const parseRoute = {
  schema: {
    body: { $ref: 'ParseRequest#' },
    response: {
      200: { $ref: 'ParseResult#' },
      '4xx': { $ref: 'ErrorResponse#' },
      '5xx': { $ref: 'ErrorResponse#' },
    },
  },
};

function parseCompleteDocument(html) {
  const htmlWithMissingTagsAdded = serialize(parse(html));

  return parseHTML(htmlWithMissingTagsAdded).document;
}

export default async function buildApp({ blockedNetworks, ...fastifyOptions } = {}) {
  const app = Fastify({ ...fastifyOptions, ajv: strictValidation, bodyLimit: MAX_REQUEST_BYTES });
  const { fetchHtml, close } = createHtmlFetcher({ blockedNetworks });

  Object.values(schemas).forEach((schema) => app.addSchema(schema));
  app.addHook('onClose', close);

  app.get('/health', healthRoute, async () => ({ status: 'ok' }));

  app.post('/parse', parseRoute, async (request) => {
    const { url, html, options } = request.body;
    const document = parseCompleteDocument(html ?? (await fetchHtml(url, options?.language)));

    return Defuddle(document, url, options);
  });

  return app;
}
