# Private files through nginx (contract `private-files/1`)

The application decides, nginx sends. For each request nginx asks the application. A **no** is any answer without
`X-Accel-Redirect`: the visitor receives it unchanged. A **yes** makes nginx fetch the file from the store and send it.

A yes is a 200 to a GET, with an empty body and these headers:

| Header | Rule |
|---|---|
| `X-Accel-Redirect` | `@private_file_1` for identity or `@private_text_1` for a whole eligible text file |
| `X-Object-Contract` | `1` |
| `X-Object` | signed path and query, never a host; signed for the host of `installation.conf` |
| `X-Object-Account` | 64 lower-case hexadecimal characters |
| `X-Object-Type`, `X-Object-Cache` | required; the visitor receives them as `Content-Type` and `Cache-Control`. The cache rule is `no-store`, `private` or `private, max-age=N`, never public |
| `X-Object-Disposition` | optional; the visitor receives it as `Content-Disposition` |
| `X-Object-Range` | optional, `bytes=a-b`, part of the signature; forbidden for `text/html` |
| `X-Object-Find`, `X-Object-Replace` | required for `text/html`, forbidden otherwise: the first occurrence of Find, case of ASCII letters ignored, becomes Replace |
| `Content-Security-Policy` | required, sent as given; `Vary`, `X-Frame-Options`, `Cross-Origin-Resource-Policy`, `Permissions-Policy` if present |

A yes never carries `Content-Type`, `Cache-Control`, `Content-Disposition`, `Accept-Ranges`, `Expires` or `Set-Cookie`.
nginx copies these six names before the redirect and cannot remove them: they would stay in a refusal. It refuses such a yes.
The header lines of a yes stay within 15 KiB together (nginx reads the head of an answer into one buffer of 16 KiB, and refuses
more with a 503). `proxyAnswerHeaders` throws `ProxyYesTooLargeError` above that: the application then serves the file itself.
nginx hides the headers of the store by name, and has no rule for a prefix: a name missing from `private-object.conf` passes. So the
objects must carry no user metadata (`x-amz-meta-*`); this package writes none.
Everything that is not a valid yes gives `503 {"code":"storage_unavailable"}`. Header values are bytes: write UTF-8 text as latin1.

`sub_filter` always ignores the case of ASCII letters, and of these only. The application that computes Find must search the page in the
same way, on bytes, and check that the first occurrence is the intended place: `<head>` also matches a `<HEAD>` in an earlier comment.
`toLowerCase()` on decoded text is not the same rule. The proxy never sees the intended place, so it cannot check this.

The application selects gzip for HTML, CSS, JavaScript, JSON and SVG from 1 KiB when the client accepts it.
Both locations share the storage rules and reader insertion. The gzip location uses level 5 and four 8 KiB buffers.
nginx checks the type and refuses ranges on the gzip target. It admits gzip below 350 active transfers
across both locations. The plain target admits up to 500 and both share the 256-per-account limit.
At a connection limit nginx returns the existing 503 with `Retry-After: 5`.
The application supplies one `Vary` value containing `Accept-Encoding` for eligible files.

`nginx.conf`, `private-files.conf` and `private-object.conf` are generic and mounted unchanged. `installation.conf` holds what depends on
the place (DNS, certificates, store host, socket, ports); `$store_host` is the host the application signs, with its port
when it is not 443, and nginx removes the port for TLS; `installation.example.conf` is the one of Pages. The four files
form the whole `/etc/nginx`. `sndbuf=32k` in `listen` bounds the memory of slow visitors: keep it. The container keeps the start
line and the stop signal of its image: no `command`, no `args`.
`contract-vectors.json` holds valid and invalid answers for the tests of an application or of another engine.

The bench offers 500 slow readers to the gzip location, gates nginx peak memory below 210 MiB,
and samples CPU for one and ten pages at 200m.

    make -f packages/artifacts/nginx/bench.mk test-private-files ENV=test-ci-private-files

It uses the pinned nginx image, MinIO behind a TLS front, a store double for what MinIO cannot do, and a small application on
a Unix socket. The double checks no signature. The bench receives the insertion place of each page; computing it is the application's work.
