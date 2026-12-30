import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { InputRejectedError } from "./document-rules.js";
import { isLocalHostname, isPublicAddress } from "./public-address.js";
import { downloadDocument, parsePublicUrl, publicOnlyLookup } from "./remote-file.js";

const rejection = (pattern) => (error) => {
  assert.ok(error instanceof InputRejectedError, String(error));
  assert.match(error.message, pattern);
  return true;
};
// A refusal made by a rule must not suggest another way to fetch the same address.
const refusedByRule = (pattern) => (error) => rejection(pattern)(error) && !/download|curl|pass the file/i.test(error.message);
const resolvesTo = (...addresses) => (_host, _options, callback) =>
  callback(null, addresses.map((address) => ({ address, family: net.isIP(address) })));

test("only https URLs without credentials are accepted", () => {
  assert.equal(parsePublicUrl("https://example.com/a.pdf").href, "https://example.com/a.pdf");
  assert.equal(parsePublicUrl("https://8.8.8.8/a.pdf").hostname, "8.8.8.8");
  for (const url of ["http://example.com/a.pdf", "data:text/csv,a", "file:///etc/hosts", "blob:https://example.com/1", "ftp://example.com/a.pdf"]) {
    assert.throws(() => parsePublicUrl(url), refusedByRule(/Only https/), url);
  }
  for (const url of ["https://user:pw@example.com/a.pdf", "https://user@example.com/a.pdf"]) {
    assert.throws(() => parsePublicUrl(url), (error) => refusedByRule(/user name or password/)(error) && !error.message.includes("pw@"), url);
  }
  assert.throws(() => parsePublicUrl("not a url"), rejection(/not a valid URL/));
});

test("local and private hosts are refused, however the address is written", () => {
  const hosts = [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255",
    "2130706433", "0x7f000001", "0177.0.0.1", "0x7f.1", "127.1", "0", "127.0.0.1.", "%31%32%37.0.0.1", "\uff11\uff12\uff17.0.0.1", "2852039166",
    "[::1]", "[::]", "[fc00::1]", "[fd12:3456::1]", "[fe80::1]", "[::ffff:127.0.0.1]", "[::ffff:a9fe:a9fe]", "[::127.0.0.1]",
    "localhost", "LOCALHOST", "localhost.", "app.localhost", "printer.local", "metadata.google.internal"
  ];
  for (const host of hosts) assert.throws(() => parsePublicUrl(`https://${host}/a.pdf`), refusedByRule(/public internet address/), host);
});

test("address classification at the edges of the ranges", () => {
  const blocked = [
    "0.255.255.255", "10.255.255.255", "100.127.255.255", "127.255.255.255", "172.16.0.0", "192.0.0.1", "192.0.2.1",
    "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1", "239.0.0.1", "240.0.0.1",
    "fdff::1", "febf::1", "fec0::1", "ff02::1", "fe80::1%en0", "::ffff:10.0.0.1", "0:0:0:0:0:ffff:c0a8:0101", "64:ff9b::10.0.0.1",
    "64:ff9b:1::1", "2001:db8::1", "2001::1", "2002:7f00:1::1", "::8.8.8.8", "", "example.com", "127.1"
  ];
  const open = [
    "1.1.1.1", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "126.0.0.1", "128.0.0.1", "169.253.0.1", "169.255.0.1",
    "172.15.255.255", "172.32.0.0", "192.167.0.1", "192.169.0.1", "198.17.0.1", "198.20.0.1", "223.255.255.255",
    "2606:4700::1111", "2a00:1450:4001:81b::200e", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::8.8.8.8"
  ];
  for (const address of blocked) assert.equal(isPublicAddress(address), false, address);
  for (const address of open) assert.equal(isPublicAddress(address), true, address);
  assert.ok(!isLocalHostname("mylocal") && !isLocalHostname("localhost.example.com") && !isLocalHostname("internal.example.com"));
});

test("the lookup refuses a name if any of its addresses is not public, and passes DNS errors on", () => {
  const run = (resolve, options) => {
    let result;
    publicOnlyLookup(resolve)("docs.example.com", options, (...args) => (result = args));
    return result;
  };
  for (const all of [true, false]) {
    assert.ok(run(resolvesTo("10.0.0.5"), { all })[0] instanceof InputRejectedError);
    assert.ok(run(resolvesTo("8.8.8.8", "::1"), { all })[0] instanceof InputRejectedError);
    assert.ok(run(resolvesTo(), { all })[0] instanceof InputRejectedError);
    const failure = new Error("dns");
    assert.equal(run((_host, _options, callback) => callback(failure), { all })[0], failure);
  }
  assert.deepEqual(run(resolvesTo("8.8.8.8"), { all: true }), [null, [{ address: "8.8.8.8", family: 4 }]]);
  assert.deepEqual(run(resolvesTo("8.8.8.8"), { all: false }), [null, "8.8.8.8", 4]);
});

test("a name that resolves to this machine never gets a connection (real https request)", async (t) => {
  let connections = 0;
  const server = net.createServer((socket) => { connections++; socket.destroy(); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const url = `https://docs.example.com:${server.address().port}/a.pdf`;
  await assert.rejects(downloadDocument(url, { resolve: resolvesTo("127.0.0.1") }), rejection(/public internet address/));
  assert.equal(connections, 0);
});

test("DNS failure refuses the URL", async () => {
  const resolve = (_host, _options, callback) => callback(Object.assign(new Error("no such host"), { code: "ENOTFOUND" }));
  await assert.rejects(downloadDocument("https://docs.example.com/a.pdf", { resolve }), rejection(/Could not download.*ENOTFOUND.*pass the file/));
});

// Stands in for the public internet: names resolve to a public address, the real lookup guard runs, and only an
// address it has approved is then connected to the local test server, over plain http.
async function fakeInternet(t, handler) {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(`${req.headers.host.split(":")[0]}${req.url}`); handler(req, res); });
  t.after(() => server.closeAllConnections());
  return { seen, download: await downloaderFor(t, server) };
}

// The same, with a server that answers with the raw text and socket behaviour a test needs.
async function rawInternet(t, answer) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", (data) => answer(socket, data.toString().split(" ")[1]));
  });
  t.after(() => sockets.forEach((socket) => socket.destroy()));
  return downloaderFor(t, server);
}

async function downloaderFor(t, server) {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const request = (url, { agent, lookup, ...options }, onResponse) =>
    http.request(`http://${url.host}${url.pathname}`, {
      ...options,
      port: server.address().port,
      lookup: (host, lookupOptions, callback) =>
        lookup(host, lookupOptions, (error) => {
          if (error) return callback(error);
          if (lookupOptions.all) return callback(null, [{ address: "127.0.0.1", family: 4 }]);
          callback(null, "127.0.0.1", 4);
        })
    }, onResponse);
  const resolve = (host, options, callback) => resolvesTo(host === "rebind.example.com" ? "192.168.1.1" : "93.184.216.34")(host, options, callback);
  return (url, options) => downloadDocument(url, { request, resolve, ...options });
}

test("downloads a document, following redirects between public hosts", async (t) => {
  const { download, seen } = await fakeInternet(t, (req, res) => {
    if (req.url === "/start") return res.writeHead(302, { location: "/next" }).end();
    if (req.url === "/next") return res.writeHead(307, { location: "https://cdn.example.com/a.pdf" }).end();
    if (req.url === "/gzip") return res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync("zipped"));
    if (req.url === "/br") return res.writeHead(200, { "content-encoding": "br" }).end(brotliCompressSync("brotli"));
    res.end("document");
  });
  assert.equal(Buffer.from(await download("https://docs.example.com/start")).toString(), "document");
  assert.deepEqual(seen, ["docs.example.com/start", "docs.example.com/next", "cdn.example.com/a.pdf"]);
  assert.equal(Buffer.from(await download("https://docs.example.com/gzip")).toString(), "zipped");
  assert.equal(Buffer.from(await download("https://docs.example.com/br")).toString(), "brotli");
});

test("refuses a redirect to a private, local or non-https address, before connecting to it", async (t) => {
  let location;
  const { download, seen } = await fakeInternet(t, (_req, res) => res.writeHead(302, { location }).end());
  for (const [target, pattern] of [
    ["https://169.254.169.254/latest/meta-data", /public internet address/],
    ["https://localhost/a.pdf", /public internet address/],
    ["https://rebind.example.com/a.pdf", /public internet address/],
    ["http://docs.example.com/a.pdf", /Only https/],
    ["file:///etc/hosts", /Only https/],
    ["https://user:pw@docs.example.com/a.pdf", /user name or password/]
  ]) {
    location = target;
    seen.length = 0;
    await assert.rejects(download("https://docs.example.com/start"), rejection(pattern), target);
    assert.equal(seen.length, 1, target);
  }
});

test("allows 3 redirects and refuses a 4th", async (t) => {
  const { download, seen } = await fakeInternet(t, (req, res) => {
    const left = Number(req.url.slice(1));
    if (left) res.writeHead(302, { location: `/${left - 1}` }).end();
    else res.end("document");
  });
  assert.equal((await download("https://docs.example.com/3")).length, 8);
  seen.length = 0;
  await assert.rejects(download("https://docs.example.com/4"), rejection(/redirects more than 3 times/));
  assert.equal(seen.length, 4);
});

test("stops at the size limit: announced, streamed without a length, or compressed", async (t) => {
  let sent = 0;
  const { download } = await fakeInternet(t, (req, res) => {
    if (req.url === "/announced") return res.writeHead(200, { "content-length": 1001 }).flushHeaders();
    if (req.url === "/bomb") return res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(Buffer.alloc(5_000_000)));
    if (req.url === "/exact") return res.end(Buffer.alloc(1000));
    const timer = setInterval(() => { sent += 400; res.write(Buffer.alloc(400)); }, 1); // never ends by itself
    res.on("close", () => clearInterval(timer));
  });
  for (const path of ["/announced", "/endless", "/bomb"]) {
    await assert.rejects(download(`https://docs.example.com${path}`, { maxBytes: 1000 }), rejection(/limit/), path);
  }
  assert.ok(sent > 0);
  assert.equal((await download("https://docs.example.com/exact", { maxBytes: 1000 })).length, 1000);
});

test("one time limit covers DNS, headers and body; HTTP errors are refused", async (t) => {
  const { download } = await fakeInternet(t, (req, res) => {
    if (req.url === "/missing") return res.writeHead(404).end("secret page");
    if (req.url === "/slow-body") res.write("start"); // and never finishes
  });
  await assert.rejects(download("https://docs.example.com/missing"), rejection(/HTTP 404/));
  await assert.rejects(download("https://docs.example.com/slow-headers", { timeoutMs: 100 }), rejection(/took longer/));
  await assert.rejects(download("https://docs.example.com/slow-body", { timeoutMs: 100 }), rejection(/took longer/));
  await assert.rejects(download("https://docs.example.com/a.pdf", { timeoutMs: 100, resolve: () => {} }), rejection(/took longer/));
});

test("a body without a declared length counts only if the server finished it", async (t) => {
  const download = await rawInternet(t, (socket, url) => {
    socket.write(url.startsWith("/http10") ? "HTTP/1.0 200 OK\r\n\r\nHALF" : "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nHALF");
    if (url.endsWith("-whole")) socket.end("+HALF");
    if (url.endsWith("-reset")) setTimeout(() => socket.resetAndDestroy(), 50);
    if (url.endsWith("-drip")) {
      const timer = setInterval(() => socket.write("a"), 10);
      socket.on("close", () => clearInterval(timer));
    }
  });
  for (const kind of ["/http10", "/close"]) {
    const url = `https://docs.example.com${kind}`;
    assert.equal(Buffer.from(await download(`${url}-whole`)).toString(), "HALF+HALF");
    await assert.rejects(download(`${url}-stall`, { timeoutMs: 150 }), rejection(/took longer/), kind);
    await assert.rejects(download(`${url}-drip`, { timeoutMs: 150 }), rejection(/took longer/), kind);
    await assert.rejects(download(`${url}-reset`), rejection(/ECONNRESET/), kind);
  }
});

test("a body cut short of its declared length is refused", async (t) => {
  const download = await rawInternet(t, (socket, url) =>
    socket.end(url === "/chunked"
      ? "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nHALF\r\n"
      : "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nHALF"));
  for (const url of ["/chunked", "/length"]) {
    await assert.rejects(download(`https://docs.example.com${url}`), rejection(/Could not download/), url);
  }
});

test("a protocol switch is refused at once", async (t) => {
  const download = await rawInternet(t, (socket) =>
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: foo\r\nConnection: Upgrade\r\n\r\n"));
  await assert.rejects(download("https://docs.example.com/a.pdf", { timeoutMs: 5000 }), rejection(/HTTP 101/));
});

test("the time limit always ends the download, even if nothing usable ever arrives", async (t) => {
  const download = await rawInternet(t, (socket) => {
    const timer = setInterval(() => socket.write("HTTP/1.1 102 Processing\r\n\r\n"), 10);
    socket.on("close", () => clearInterval(timer));
  });
  await assert.rejects(download("https://docs.example.com/a.pdf", { timeoutMs: 150 }), rejection(/took longer/));
  // A request that never reports anything, not even that it was closed.
  const request = () => Object.assign(new EventEmitter(), { end() {} });
  await assert.rejects(downloadDocument("https://docs.example.com/a.pdf", { timeoutMs: 50, request }), rejection(/took longer/));
});

test("an encoding this tool cannot open is refused with a reason", async (t) => {
  const { download } = await fakeInternet(t, (_req, res) => res.writeHead(200, { "content-encoding": "deflate" }).end("x"));
  await assert.rejects(download("https://docs.example.com/a.pdf"), rejection(/unsupported content encoding/));
});
