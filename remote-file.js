import { lookup as dnsLookup } from "node:dns";
import { Agent, request as httpsRequest } from "node:https";
import { pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip } from "node:zlib";
import { InputRejectedError, MAX_DOCUMENT_BYTES, tooLargeMessage } from "./document-rules.js";
import { isLocalHostname, isPublicAddress } from "./public-address.js";

const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 120_000; // DNS, every redirect and the body together

// Only for downloads that failed. An address refused by a rule gets the reason, not another way to fetch it.
const PASS_A_FILE = "You can also download the document yourself and pass the file.";

/** Parses a document URL and refuses everything that is not a plain https URL of a public host. */
export function parsePublicUrl(input, base) {
  let url;
  try {
    url = new URL(input, base);
  } catch {
    throw new InputRejectedError("The input is not a valid URL. Use the public https:// address of a document.");
  }
  if (url.protocol !== "https:") {
    throw new InputRejectedError("Only https:// URLs can be fetched.");
  }
  if (url.username || url.password) {
    throw new InputRejectedError("URLs that contain a user name or password are not fetched.");
  }
  // The URL parser has already turned unusual IPv4 spellings (decimal, octal, hex, short) into dotted form.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const isIpLiteral = host.includes(":") || /^[\d.]+$/.test(host);
  if (isIpLiteral ? !isPublicAddress(host) : isLocalHostname(host)) throw notPublic();
  return url;
}

/**
 * A DNS lookup for the socket itself: the addresses checked here are the ones the connection uses, so a name cannot
 * resolve to a public address for the check and to a private one for the connection.
 */
export function publicOnlyLookup(resolve = dnsLookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true, family: options.family, hints: options.hints }, (error, addresses) => {
      if (error) return callback(error, "", 0);
      if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
        return callback(notPublic(), "", 0);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/**
 * Downloads a document from a public https URL. Every redirect target passes the same checks as the first URL. The
 * options `resolve` and `request` are replaced in tests, so they need no network.
 */
export async function downloadDocument(input, options = {}) {
  const { timeoutMs = DOWNLOAD_TIMEOUT_MS } = options;
  const abort = new AbortController();
  let timer;
  // The time limit settles the result itself, before it closes the connection. Closing alone is not enough: a body
  // without a declared length then looks finished, and some responses (such as an upgrade) end without any event.
  const timeLimit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new InputRejectedError(`The download took longer than ${Math.ceil(timeoutMs / 1000)} seconds. ${PASS_A_FILE}`));
      abort.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchFollowingRedirects(input, abort.signal, options), timeLimit]);
  } catch (error) {
    if (error instanceof InputRejectedError) throw error;
    const reason = error.code ?? "network error";
    throw new InputRejectedError(`Could not download the URL (${reason}). Check the address. ${PASS_A_FILE}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFollowingRedirects(input, signal, options) {
  let url = parsePublicUrl(input);
  for (let redirects = 0; ; redirects++) {
    const response = await get(url, signal, options);
    const status = response.statusCode ?? 0;

    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      response.destroy();
      if (redirects === MAX_REDIRECTS) {
        throw new InputRejectedError(`The URL redirects more than ${MAX_REDIRECTS} times. Use the final document URL.`);
      }
      url = parsePublicUrl(response.headers.location, url);
      continue;
    }
    if (status < 200 || status > 299) {
      response.destroy();
      throw unexpectedStatus(status);
    }
    return await readBody(response, options.maxBytes ?? MAX_DOCUMENT_BYTES);
  }
}

function get(url, signal, { resolve, request = httpsRequest }) {
  return new Promise((onResponse, reject) => {
    const outgoing = request(
      url,
      {
        // An agent of its own: the global one can be set up to use a proxy, which would skip the lookup below.
        agent: new Agent({ keepAlive: false }),
        lookup: publicOnlyLookup(resolve),
        signal,
        headers: { accept: "*/*", "accept-encoding": "identity", "user-agent": "packforai-cli" }
      },
      (response) => {
        response.on("error", () => {}); // a response that is dropped must not crash the process
        // If the connection breaks during a body without a declared length, Node reports it only here.
        outgoing.on("error", (error) => response.destroy(error));
        onResponse(response);
      }
    );
    outgoing.on("error", reject);
    outgoing.on("upgrade", (response, socket) => {
      socket.destroy();
      reject(unexpectedStatus(response.statusCode ?? 101));
    });
    outgoing.end();
  });
}

// Counts the bytes as they arrive (after decompression), because Content-Length can be missing or wrong.
async function readBody(response, maxBytes) {
  if (Number(response.headers["content-length"]) > maxBytes) {
    response.destroy();
    throw new InputRejectedError(tooLargeMessage(maxBytes));
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of decoded(response)) {
    total += chunk.length;
    if (total > maxBytes) throw new InputRejectedError(tooLargeMessage(maxBytes)); // leaving the loop closes the stream
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

// The request asks for an uncompressed body, but some servers compress anyway.
function decoded(response) {
  const encoding = (response.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (encoding === "identity" || encoding === "") return response;
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "br"
        ? createBrotliDecompress()
        : null;
  if (!decoder) {
    response.destroy();
    throw new InputRejectedError(`The URL uses an unsupported content encoding. ${PASS_A_FILE}`);
  }
  return pipeline(response, decoder, () => {}); // errors reach the reader through the decoder
}

function unexpectedStatus(status) {
  return new InputRejectedError(`Could not fetch the URL: it returned HTTP ${status}.`);
}

function notPublic() {
  return new InputRejectedError("The URL does not lead to a public internet address, so it was not fetched.");
}
