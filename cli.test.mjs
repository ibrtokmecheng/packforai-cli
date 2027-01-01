// Runs cli.js as its own process against a local stand-in for the PackForAI API. No real key and no internet.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SECRET = "top-secret-content";
// Node 18 prints this when a document is uploaded: its fetch uses a File class that was still experimental there. The
// lines are Node's, not the CLI's, and the conversion is not affected.
const NODE_18_FILE_WARNING = /^\(node:\d+\) ExperimentalWarning: buffer\.File [^\n]*\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n/m;

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return server.address().port;
}

async function setup(t) {
  const requests = [];
  const uploads = [];
  const apiPort = await listen(t, (req, res) => {
    const chunks = [];
    requests.push(`${req.method} ${req.url}`);
    req.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
      if (req.method === "POST") uploads.push(Buffer.concat(chunks).toString());
      const body = req.method === "POST"
        ? { id: "job1" }
        : { status: "completed", markdown: "# Hello", tokens: { actualOriginal: 100, actualCompact: 80, sizeChangePercent: -20 } };
      res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body));
    });
  });
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "packforai-cli-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const appData = path.join(dir, process.platform === "win32" ? "AppData" : "Library", "Some App");
  for (const folder of [appData, path.join(dir, ".aws"), path.join(dir, "docs")]) await mkdir(folder, { recursive: true });
  await writeFile(path.join(dir, "docs", "report.pdf"), "document");
  for (const file of [path.join(dir, ".secret.json"), path.join(dir, ".aws", "keys.json"), path.join(appData, "x.json"), path.join(dir, "id_rsa")]) {
    await writeFile(file, SECRET);
  }
  await symlink(path.join(dir, "id_rsa"), path.join(dir, "docs", "link.pdf"));

  const run = (args, env = {}, nodeArgs = []) =>
    new Promise((done) => {
      const child = spawn(process.execPath, [...nodeArgs, path.join(here, "cli.js"), ...args], {
        cwd: dir,
        timeout: 30_000,
        env: { PACKFORAI_API_KEY: "fake-key-for-tests", PACKFORAI_BASE_URL: `http://127.0.0.1:${apiPort}`, HOME: dir, USERPROFILE: dir, ...env }
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => (stdout += data));
      child.stderr.on("data", (data) => (stderr += data));
      child.on("close", (code) => done({ code, stdout, stderr: stderr.replace(NODE_18_FILE_WARNING, "") }));
    });
  return { dir, appData, apiPort, requests, uploads, run };
}

test("a refused input exits with 1, prints only the reason and never reaches the API", async (t) => {
  const { dir, appData, apiPort, requests, run } = await setup(t);
  const inDir = (...parts) => path.join(dir, ...parts);
  const cases = [
    [inDir("id_rsa"), /Unsupported file type/],
    [dir, /Unsupported file type/],
    [inDir("missing.pdf"), /not found/],
    [inDir(".secret.json"), /hidden/],
    [".secret.json", /hidden/], // relative to the working folder
    [inDir(".aws", "keys.json"), /hidden/],
    [inDir(".aws", "keys.json"), /hidden/, { PACKFORAI_ALLOWED_DIRS: dir }],
    [inDir("docs", "link.pdf"), /Unsupported file type/],
    // The output file is in a listed folder here, so it is the input that is refused.
    [inDir("docs", "report.pdf"), /This file is outside the folders listed/, { PACKFORAI_ALLOWED_DIRS: [inDir(".aws"), inDir("out")].join(path.delimiter) }],
    [`http://127.0.0.1:${apiPort}/x.pdf`, /Only https/],
    ["http://docs.invalid/x.pdf", /Only https/],
    [`https://127.0.0.1:${apiPort}/x.pdf`, /public internet address/],
    ["HTTPS://LOCALHOST/x.pdf", /public internet address/],
    ["https://169.254.169.254/x.json", /public internet address/],
    ["https://user:pw@docs.invalid/x.pdf", /user name or password/],
    ["file:///etc/hosts", /not found/] // not a web address, so it is taken as a (missing) file name
  ];
  if (process.platform !== "linux") cases.push([path.join(appData, "x.json"), /where apps keep their data/]); // Linux has no such folder
  if (process.platform !== "win32") {
    cases.push(["/etc/hosts", /Unsupported file type/]); // a file outside the home folder
    execFileSync("mkfifo", [inDir("pipe.pdf")]); // opening a pipe would wait forever
    cases.push([inDir("pipe.pdf"), /regular file/]);
  }
  await mkdir(inDir("out"));
  await Promise.all(cases.map(async ([input, reason, env]) => {
    const { code, stdout, stderr } = await run([input, "-o", inDir("out", "out.md")], env);
    assert.equal(code, 1, input);
    assert.equal(stdout, "", input);
    assert.match(stderr, /^packforai: [^\n]+\n$/, input);
    assert.match(stderr, reason, input);
    assert.ok(!stderr.includes(SECRET) && !stderr.includes("Converting"), input);
  }));
  assert.deepEqual(requests, []);
  assert.deepEqual(await readdir(inDir("out")), []);
});

test("a refused output file exits with 1 before the document is read or sent, and nothing is written", async (t) => {
  const { dir, appData, requests, run } = await setup(t);
  const inDir = (...parts) => path.join(dir, ...parts);
  await symlink(inDir(".secret.json"), inDir("docs", "link-out.md"));
  await symlink(inDir(".aws", "new.md"), inDir("docs", "link-new.md")); // leads to a file that does not exist yet
  await writeFile(inDir("docs", "rc"), "kept in an ordinary folder");
  await symlink(inDir("docs", "rc"), inDir(".linked-rc")); // a hidden name that leads to it
  const before = (await readdir(dir, { recursive: true })).sort();
  const cases = [
    [".zshrc", /output file \(-o\) is hidden/], // relative to the working folder
    [inDir(".secret.json"), /output file \(-o\) is hidden/],
    [inDir(".aws", "keys.json"), /output file \(-o\) is hidden/],
    [inDir(".aws", "new.md"), /output file \(-o\) is hidden/],
    [inDir(".aws", "new.md"), /output file \(-o\) is hidden/, { PACKFORAI_ALLOWED_DIRS: dir }],
    [inDir("docs", "link-out.md"), /output file \(-o\) is hidden/],
    [inDir("docs", "link-new.md"), /link whose target was not found/],
    [inDir(".linked-rc"), /reached through a link that is hidden/],
    [inDir("docs"), /is a folder/],
    [inDir("docs", "new") + "/", /is a folder/],
    [inDir("missing", "out.md"), /folder for the output file \(-o\) was not found/],
    [inDir("out.md"), /output file \(-o\) is outside the folders listed/, { PACKFORAI_ALLOWED_DIRS: inDir("docs") }]
  ];
  if (process.platform !== "linux") cases.push([path.join(appData, "new.json"), /where apps keep their data/]); // Linux has no such folder
  // A web address that is never asked for: the output file is checked first.
  const inputs = [inDir("docs", "report.pdf"), "https://docs.invalid/report.pdf"];
  await Promise.all(cases.flatMap(([out, reason, env]) => inputs.map(async (input) => {
    const { code, stdout, stderr } = await run([input, "--out", out], env);
    assert.equal(code, 1, out);
    assert.equal(stdout, "", out);
    assert.match(stderr, /^packforai: [^\n]+\n$/, out);
    assert.match(stderr, reason, out);
    assert.ok(!stderr.includes(SECRET) && !stderr.includes("Converting"), out);
  })));
  assert.deepEqual(requests, []);
  assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before); // no file was created
  for (const file of [inDir(".secret.json"), inDir(".aws", "keys.json"), path.join(appData, "x.json")]) {
    assert.equal(await readFile(file, "utf8"), SECRET, file);
  }
  assert.equal(await readFile(inDir("docs", "rc"), "utf8"), "kept in an ordinary folder");
});

test("there is no option that skips the checks", async (t) => {
  const { requests, run } = await setup(t);
  for (const option of ["--allow", "--force", "--insecure"]) {
    const { code, stdout, stderr } = await run([".secret.json", option]);
    assert.deepEqual([code, stdout, stderr], [1, "", `packforai: Unexpected argument: ${option}\n`]);
  }
  assert.deepEqual(requests, []);
});

test("an accepted file keeps the output format, on stdout and with -o", async (t) => {
  const { dir, requests, uploads, run } = await setup(t);
  const file = path.join(dir, "docs", "report.pdf");
  assert.deepEqual(await run([file]), {
    code: 0,
    stdout: "# Hello\n",
    stderr: 'Converting "report.pdf"...\nDone: 100 to 80 tokens (20% fewer).\n'
  });
  assert.deepEqual(requests, ["POST /convert", "GET /jobs/job1"]);
  assert.match(uploads[0], /filename="report\.pdf"[^]*\r\n\r\ndocument\r\n/);

  const out = path.join(dir, "docs", "out.md");
  await writeFile(out, "what the file held before, longer than the new text");
  assert.deepEqual(await run(["docs/report.pdf", "--full", "-o", out], { PACKFORAI_ALLOWED_DIRS: path.join(dir, "docs") }), {
    code: 0,
    stdout: "",
    stderr: `Converting "report.pdf"...\nDone: 100 to 80 tokens (20% fewer).\nWrote ${out}\n`
  });
  assert.equal(await readFile(out, "utf8"), "# Hello");
  assert.equal(requests.at(-1), "GET /jobs/job1?format=full");

  // Without a folder list, a new file in an ordinary folder, named relative to the working folder.
  assert.deepEqual(await run([file, "-o", "new.md"]), {
    code: 0,
    stdout: "",
    stderr: 'Converting "report.pdf"...\nDone: 100 to 80 tokens (20% fewer).\nWrote new.md\n'
  });
  assert.equal(await readFile(path.join(dir, "new.md"), "utf8"), "# Hello");
});

// macOS names the open output by a link in /dev. Other systems name it differently.
test("-o /dev/stdout and /dev/null keep working", { skip: process.platform !== "darwin" }, async (t) => {
  const { dir, run } = await setup(t);
  const file = path.join(dir, "docs", "report.pdf");
  const progress = 'Converting "report.pdf"...\nDone: 100 to 80 tokens (20% fewer).\n';
  assert.deepEqual(await run([file, "-o", "/dev/stdout"]), { code: 0, stdout: "# Hello", stderr: `${progress}Wrote /dev/stdout\n` });
  assert.deepEqual(await run([file, "-o", "/dev/null"]), { code: 0, stdout: "", stderr: `${progress}Wrote /dev/null\n` });
});

test("an accepted URL is downloaded, named after its path and uploaded", async (t) => {
  const { dir, uploads, run } = await setup(t);
  const hostPort = await listen(t, (_req, res) => res.writeHead(200, { connection: "close" }).end("downloaded"));
  // Loaded before cli.js: names resolve to a public address, and an address the CLI has approved leads to the server above.
  const preload = path.join(dir, "fake-internet.cjs");
  await writeFile(preload, `
    const http = require("node:http"), https = require("node:https"), dns = require("node:dns");
    dns.lookup = (_host, _options, callback) => callback(null, [{ address: "93.184.216.34", family: 4 }]);
    https.request = (url, { agent, lookup, ...options }, onResponse) => http.request("http://" + url.host + url.pathname, {
      ...options, port: ${hostPort},
      lookup: (host, o, callback) => lookup(host, o, (error) =>
        error ? callback(error) : o.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4))
    }, onResponse);
    require("node:module").syncBuiltinESMExports();
  `);
  const results = await Promise.all([["/files/My%20report.pdf", "My report.pdf"], ["/bad%zz.pdf", "document"]].map(async ([url, name]) => {
    const { code, stdout, stderr } = await run([`https://docs.example.com${url}`], {}, ["--require", preload]);
    assert.equal(stderr, `Converting "${name}"...\nDone: 100 to 80 tokens (20% fewer).\n`);
    return [code, stdout];
  }));
  assert.deepEqual(results, [[0, "# Hello\n"], [0, "# Hello\n"]]);
  assert.equal(uploads.length, 2);
  for (const upload of uploads) assert.match(upload, /\r\n\r\ndownloaded\r\n/);
});

test("--help names the setting; the package lists every module", async (t) => {
  const { run } = await setup(t);
  const { code, stdout } = await run(["--help"]);
  assert.equal(code, 0);
  assert.match(stdout, /PACKFORAI_ALLOWED_DIRS  Only read and write files in these folders/);
  assert.match(stdout, /https:\/\//);
  assert.match(stdout, /--out FILE .* A FILE that is\n +hidden or in a hidden or app data folder is refused\./);
  const { files } = JSON.parse(await readFile(path.join(here, "package.json"), "utf8"));
  const modules = (await readdir(here)).filter((name) => name.endsWith(".js"));
  assert.deepEqual(files.filter((name) => name.endsWith(".js")).sort(), modules.sort());
});
