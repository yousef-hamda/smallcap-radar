import { constants, createGzip } from "node:zlib";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { Plugin } from "vite";

const COMPRESSIBLE = /^(application\/json|application\/(x-)?javascript|application\/manifest\+json|image\/svg\+xml|text\/(html|css|javascript|plain|x-component))\b/i;

/** Gzip text responses of the production preview server. Miniflare decodes any
 * encoding the Worker sets, and nothing in front of this process compresses. */
export function compressResponse(request: IncomingMessage, response: ServerResponse) {
  if (request.method === "HEAD" || !/\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""))) return;
  const writeHead = response.writeHead.bind(response) as (status: number, headers?: OutgoingHttpHeaders) => ServerResponse;
  const write = response.write.bind(response), end = response.end.bind(response);
  response.writeHead = ((status: number, ...rest: unknown[]) => {
    const given = rest.find(value => value && typeof value === "object");
    // Raw header arrays are left alone: only the object form is used here.
    if (Array.isArray(given)) return (writeHead as (...args: unknown[]) => ServerResponse)(status, ...rest);
    const headers = Object.fromEntries(Object.entries({ ...response.getHeaders(), ...(given as OutgoingHttpHeaders | undefined) }).map(([name, value]) => [name.toLowerCase(), value])) as OutgoingHttpHeaders;
    const length = Number(headers["content-length"] ?? Infinity);
    // Downloads stay byte-identical for the backup scripts that read them.
    if (status < 200 || status === 204 || status === 206 || status === 304 || length < 1024 || headers["content-encoding"]
      || headers["content-disposition"] || !COMPRESSIBLE.test(String(headers["content-type"] ?? ""))) return writeHead(status, headers);
    response.removeHeader("content-length");
    delete headers["content-length"];
    headers["content-encoding"] = "gzip";
    headers.vary = [headers.vary, "Accept-Encoding"].flat().filter(Boolean).join(", ");
    // Flush per chunk so a streamed page still paints as it arrives.
    const gzip = createGzip({ level: 5, flush: constants.Z_SYNC_FLUSH });
    gzip.on("data", (chunk: Buffer) => { if (!write(chunk)) { gzip.pause(); response.once("drain", () => gzip.resume()); } });
    gzip.on("end", () => end());
    gzip.on("error", () => response.destroy());
    response.on("close", () => gzip.destroy());
    const result = writeHead(status, headers);
    response.write = ((chunk: Buffer | string, encoding?: BufferEncoding) => {
      const ready = gzip.write(chunk, typeof encoding === "string" ? encoding : "utf8");
      if (!ready) gzip.once("drain", () => response.emit("drain"));
      return ready;
    }) as typeof response.write;
    response.end = ((chunk?: unknown) => {
      if (chunk && typeof chunk !== "function") gzip.end(chunk as Buffer); else gzip.end();
      return response;
    }) as typeof response.end;
    return result;
  }) as typeof response.writeHead;
}

export function compressResponses(): Plugin {
  return {
    name: "compress-responses",
    enforce: "pre",
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => { compressResponse(request, response); next(); });
    },
  };
}
