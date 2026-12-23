# defuddle-server

REST API around [defuddle](https://github.com/kepano/defuddle): send a URL or HTML, get the main content and metadata of the page back as JSON.

## Running

```sh
docker compose up
```

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Port to listen on. |
| `ALLOW_PRIVATE_NETWORKS` | `false` | Set to `true` to allow fetching URLs that resolve to private, loopback or link-local addresses. |

## Sites which refuse bots

Pages are fetched as `defuddle-server`. If a site answers `403`, the page is fetched once more with [impit](https://github.com/apify/impit), which imitates the connection of a Firefox browser. The private network blocking, page size limit and timeout apply to this retry too. Each retry is logged.

## API

### `GET /health`

Returns `{"status": "ok"}` while the service is running.

### `POST /parse`

Extracts the main content and metadata of a web page.

```sh
curl -X POST http://localhost:3000/parse \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://en.wikipedia.org/wiki/Web_scraping", "options": {"markdown": true}}'
```

Request body:

| Field | Description |
|---|---|
| `url` | Page to fetch (`http`/`https` only). Private network addresses are refused unless `ALLOW_PRIVATE_NETWORKS=true`. |
| `html` | Raw HTML to parse instead of fetching `url`. If both are given, `url` is only used to resolve links and pick site-specific extractors. |
| `options` | Passed through to defuddle, see [defuddle options](https://github.com/kepano/defuddle#options). Supported options are listed in [schemas.js](schemas.js). |

The response is the defuddle result as JSON, see [defuddle response](https://github.com/kepano/defuddle#response).

Errors are returned as `{"statusCode", "error", "message"}`: `400` for invalid requests, `403` for blocked addresses, `502` when fetching the page fails.
