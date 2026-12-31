import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { InputRejectedError, MAX_DOCUMENT_BYTES } from "./document-rules.js";
import { hasSupportedExtension, homeFolder, isWindowsNetworkPath, partsBelow, protectedPlace, readLocalDocument } from "./local-file.js";

let root;
const at = (...parts) => path.join(root, ...parts);
const SECRET = "top-secret-content";

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "packforai-cli-")));
  for (const dir of ["docs", "docs-other", ".hidden/deep", "folder.pdf"]) await mkdir(at(dir), { recursive: true });
  for (const file of ["docs/report.pdf", "docs/REPORT2.PDF", "docs-other/report.pdf"]) await writeFile(at(file), "document");
  for (const file of ["docs/notes.txt", "id_rsa", ".env.json", ".hidden/deep/creds.json"]) await writeFile(at(file), SECRET);
  await symlink(at("id_rsa"), at("docs/link-to-key.pdf"));
  await symlink(at(".hidden/deep/creds.json"), at("docs/link-to-hidden.json"));
  await symlink(at("docs-other/report.pdf"), at("docs/link-outside.pdf"));
  await symlink(at("docs/report.pdf"), at("docs/link-ok"));
  await symlink(at("docs"), at("docs-link"));
});
after(() => rm(root, { recursive: true, force: true }));

async function refused(input, pattern, options) {
  await assert.rejects(readLocalDocument(input, options), (error) => {
    assert.ok(error instanceof InputRejectedError, String(error));
    assert.match(error.message, pattern);
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
}

test("reads supported documents, whatever the letter case, relative or absolute", async () => {
  const { bytes, filename } = await readLocalDocument(at("docs/report.pdf"));
  assert.equal(Buffer.from(bytes).toString(), "document");
  assert.equal(filename, "report.pdf");
  assert.equal((await readLocalDocument(at("docs/REPORT2.PDF"))).filename, "REPORT2.PDF");
  assert.equal((await readLocalDocument(path.relative(process.cwd(), at("docs/report.pdf")))).filename, "report.pdf");
  assert.equal((await readLocalDocument(at("docs/link-ok"))).filename, "report.pdf");
});

test("accepts exactly the file types the API accepts", () => {
  for (const ext of ["pdf", "docx", "pptx", "xlsx", "csv", "json", "PDF", "Json"]) assert.ok(hasSupportedExtension(`/a/b.${ext}`), ext);
  for (const name of ["b.txt", "b.pem", "b", "b.pdf.key", "b.pdf ", "pdf", "b.env"]) assert.ok(!hasSupportedExtension(`/a/${name}`), name);
});

test("refuses other types, folders and missing files", async () => {
  await refused(at("docs/notes.txt"), /Unsupported file type.*PDF/);
  await refused(at("id_rsa"), /Unsupported file type/);
  await refused(at("folder.pdf"), /regular file/);
  await refused(at("docs/missing.pdf"), /not found/);
  await refused("bad\0name.pdf", /not found/);
});

test("refuses a file over the size limit and accepts one at the limit", async () => {
  await writeFile(at("docs/big.pdf"), "");
  await truncate(at("docs/big.pdf"), MAX_DOCUMENT_BYTES + 1); // sparse, takes no disk space
  await refused(at("docs/big.pdf"), /50 MB/);
  await refused(at("docs/report.pdf"), /limit/, { maxBytes: 7 });
  assert.equal((await readLocalDocument(at("docs/report.pdf"), { maxBytes: 8 })).bytes.length, 8);
});

test("refuses hidden files and anything inside hidden folders", async () => {
  await refused(at(".env.json"), /hidden/);
  await refused(at(".hidden/deep/creds.json"), /hidden.*PACKFORAI_ALLOWED_DIRS/);
  await refused(at(".hidden/deep/creds.json"), /leave that decision to the user/);
  await refused(at(".hidden/deep/creds.json"), /^(?!.*\b(copy|move)\b)/i); // no hint on how to get around it
  await refused(at("docs/../.hidden/deep/creds.json"), /hidden/);
  assert.match(protectedPlace("C:\\Users\\me\\.aws\\x.json", "C:\\Users\\me", null, "win32"), /hidden/);
  assert.equal(protectedPlace("/Users/me/v1.2/report.final.pdf", "/Users/me", null, "darwin"), null);
  // Characters that are not shown do not count: some file systems skip them and open the hidden file itself.
  assert.match(protectedPlace("/Users/me/\u200c.zshrc", "/Users/me", null, "darwin"), /hidden/);
  assert.match(protectedPlace("/Users/me/\u202e\ufeff.aws/keys.json", "/Users/me", "/Users/me", "darwin"), /hidden/);
  assert.equal(protectedPlace("/Users/me/docs/a\u200cb.pdf", "/Users/me", null, "darwin"), null);
  // U+F029 is written to an exFAT disk as a dot.
  assert.match(protectedPlace("/Volumes/usb/\uf029zshenv", "/Users/me", null, "darwin"), /hidden/);
  assert.match(protectedPlace("/Volumes/usb/\u200c\uf029ssh/config", "/Users/me", null, "darwin"), /hidden/);
  assert.equal(protectedPlace("/Volumes/usb/report\uf029final.pdf", "/Users/me", null, "darwin"), null);
});

test("judges a symbolic link by the file it points to", async () => {
  await refused(at("docs/link-to-key.pdf"), /Unsupported file type/);
  await refused(at("docs/link-to-hidden.json"), /hidden/);
});

test("PACKFORAI_ALLOWED_DIRS limits reading to the listed folders", async () => {
  const allowedDirs = [at("docs"), at("does-not-exist")].join(path.delimiter);
  assert.equal((await readLocalDocument(at("docs/report.pdf"), { allowedDirs })).filename, "report.pdf");
  await refused(at("docs-other/report.pdf"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs }); // shares the "docs" prefix
  await refused(at("docs/link-outside.pdf"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs });
  await refused(at("docs/../docs-other/report.pdf"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs });
  await refused(at("docs/notes.txt"), /Unsupported file type/, { allowedDirs });
  // The listed folder may itself be a link.
  assert.equal((await readLocalDocument(at("docs/report.pdf"), { allowedDirs: at("docs-link") })).filename, "report.pdf");
});

test("a list without a usable folder allows nothing; a blank one counts as unset", async () => {
  for (const allowedDirs of [path.delimiter, "docs", "~/Documents", at("does-not-exist")]) {
    await refused(at("docs/report.pdf"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs });
  }
  await refused(at(".env.json"), /hidden/, { allowedDirs: " " });
});

test("a hidden folder is opened by listing it, not by listing a folder above it", async () => {
  const hidden = at(".hidden/deep/creds.json");
  for (const allowedDirs of [at(".hidden"), at(".hidden/deep"), [root, at(".hidden")].join(path.delimiter)]) {
    assert.equal((await readLocalDocument(hidden, { allowedDirs })).filename, "creds.json");
  }
  await refused(hidden, /hidden.*limits reading and writing to only the folders it lists, so document folders must be listed/, { allowedDirs: root });
  await refused(at(".env.json"), /hidden/, { allowedDirs: root });
});

test("app data in the home folder is refused, cloud drives are not", async () => {
  const home = at("home");
  const settings = path.join(home, "Library/Application Support/Claude/config.json");
  const cloud = path.join(home, "Library/CloudStorage/Drive/report.pdf");
  for (const file of [settings, cloud]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, SECRET);
  }
  const options = { home, platform: "darwin" };
  await refused(settings, /Library folder.*limits reading and writing to only/, options);
  await refused(settings, /Library folder/, { ...options, allowedDirs: home });
  assert.equal((await readLocalDocument(settings, { ...options, allowedDirs: path.join(home, "Library") })).filename, "config.json");
  assert.equal((await readLocalDocument(cloud, options)).filename, "report.pdf");
});

test("app data rules per platform", () => {
  const mac = (file, root = null) => protectedPlace(file, "/Users/me", root, "darwin");
  assert.match(mac("/Users/me/Library/Preferences/x.json"), /Library/);
  assert.match(mac("/System/Volumes/Data/Users/me/Library/Preferences/x.json"), /Library/); // the same folder on macOS
  assert.match(mac("/System/Volumes/Data/Users/me/Library/Preferences/x.json", "/"), /Library/);
  assert.match(mac("/Users/me/Library/CloudStorage2/x.json"), /Library/);
  assert.equal(mac("/Users/me/Library/Mobile Documents/com~apple~CloudDocs/x.pdf"), null);
  assert.match(mac("/Users/me/Library/Mobile Documents/.Trash/x.pdf"), /hidden/);
  assert.equal(mac("/Users/me/Library/Preferences/x.json", "/Users/me/Library/Preferences"), null);
  assert.equal(mac("/Users/me/Documents/Library/x.pdf"), null);
  assert.equal(mac("/Users/me/LibraryBooks/x.pdf"), null);
  assert.equal(protectedPlace("/home/me/Library/x.pdf", "/home/me", null, "linux"), null);

  const windows = (file, root = null) => protectedPlace(file, "C:\\Users\\me", root, "win32");
  assert.match(windows("C:\\Users\\me\\AppData\\Roaming\\Claude\\x.json"), /AppData/);
  assert.match(windows("C:\\Users\\me\\AppData\\Roaming\\Claude\\x.json", "C:\\Users\\me"), /AppData/);
  assert.equal(windows("C:\\Users\\me\\AppData\\Roaming\\Claude\\x.json", "C:\\Users\\me\\AppData\\Roaming"), null);
  assert.equal(windows("C:\\Users\\me\\Documents\\x.pdf"), null);
  // The temporary folder is open, its neighbours are not.
  assert.equal(windows("C:\\Users\\me\\AppData\\Local\\Temp\\x.pdf"), null);
  assert.equal(windows("C:\\Users\\me\\AppData\\Local\\Temp\\job\\x.pdf", "C:\\Users\\me"), null);
  assert.equal(windows("c:\\users\\me\\appdata\\local\\temp\\x.pdf"), null);
  assert.match(windows("C:\\Users\\me\\AppData\\Local\\Temp\\.cache\\x.json"), /hidden/);
  for (const file of ["Local\\Temp2\\x.pdf", "Local\\Templates\\x.pdf", "Local\\x.pdf", "LocalLow\\Temp\\x.pdf", "Roaming\\Claude\\claude_desktop_config.json"]) {
    assert.match(windows(`C:\\Users\\me\\AppData\\${file}`), /AppData/, file);
  }
});

test("Windows network paths are refused from the text alone", async () => {
  const share = "\\\\server\\share\\report.pdf";
  for (const input of [share, "//server/share/report.pdf", "\\/server/share/report.pdf", "\\\\?\\UNC\\server\\share\\report.pdf"]) {
    assert.ok(isWindowsNetworkPath(input, "win32"), input);
    assert.ok(!isWindowsNetworkPath(input, "darwin"), input);
  }
  for (const input of ["Z:\\report.pdf", "C:/docs/report.pdf", "\\docs\\report.pdf", "report.pdf"]) assert.ok(!isWindowsNetworkPath(input, "win32"), input);
  // The file exists here, so only a refusal made before the file system is asked gives this message.
  await refused(`/${at("docs/report.pdf")}`, /mapped drive letter/, { platform: "win32" });
  assert.equal((await readLocalDocument(`/${at("docs/report.pdf")}`, { platform: "linux" })).filename, "report.pdf");
});

test("folder comparison uses whole path parts, on Windows too", () => {
  assert.deepEqual(partsBelow("/a/b", "/a/b/c/d.pdf", "linux"), ["c", "d.pdf"]);
  assert.deepEqual(partsBelow("/a/b", "/a/b", "linux"), []);
  assert.deepEqual(partsBelow("/", "/a/c.pdf", "linux"), ["a", "c.pdf"]);
  assert.equal(partsBelow("/a/b", "/a/bc/c.pdf", "linux"), null);
  assert.equal(partsBelow("/a/b", "/a", "linux"), null);
  assert.deepEqual(partsBelow("/a/b", "/a/b/..c.pdf", "linux"), ["..c.pdf"]);
  assert.deepEqual(partsBelow("C:\\a\\b", "C:\\a\\b\\c.pdf", "win32"), ["c.pdf"]);
  assert.equal(partsBelow("C:\\a\\b", "C:\\a\\bc\\c.pdf", "win32"), null);
  assert.equal(partsBelow("C:\\a\\b", "D:\\a\\b\\c.pdf", "win32"), null);
  // Windows ignores letter case and takes both separators; other systems do not.
  assert.deepEqual(partsBelow("c:/users/ME/", "C:\\Users\\me\\Docs\\x.pdf", "win32"), ["Docs", "x.pdf"]);
  assert.equal(partsBelow("/a/B", "/a/b/c.pdf", "linux"), null);
});

test("a name is never cut short by letters whose lower-case form is longer", () => {
  const home = "C:\\Users\\İbrahim";
  assert.deepEqual(partsBelow(home, `${home}\\.aws\\x.json`, "win32"), [".aws", "x.json"]);
  assert.deepEqual(partsBelow("C:\\İİİ", "C:\\İİİ\\.ssh\\x.json", "win32"), [".ssh", "x.json"]);
  assert.match(protectedPlace(`${home}\\.aws\\x.json`, home, home, "win32"), /hidden/);
  assert.match(protectedPlace(`${home}\\AppData\\Roaming\\x.json`, home, home, "win32"), /AppData/);
  assert.equal(protectedPlace(`${home}\\Documents\\x.pdf`, home, home, "win32"), null);
});

test("the home folder comes from the system's user record when HOME is unusable", async () => {
  const system = () => "/Users/me";
  assert.equal(homeFolder("/Users/from-env", system), "/Users/from-env");
  assert.equal(homeFolder("", system), "/Users/me");
  assert.equal(homeFolder("relative/home", system), "/Users/me");
  assert.equal(homeFolder("", () => ""), null);
  assert.equal(homeFolder("", () => { throw new Error("no user record"); }), null);
  assert.ok(path.isAbsolute(homeFolder()));
  // Without a home folder, app data cannot be told apart, so nothing is read on the systems that have such a folder.
  await refused(at("docs/report.pdf"), /home folder could not be found.*Set HOME /, { home: null, platform: "darwin" });
  await refused(at("docs/report.pdf"), /home folder could not be found.*Set USERPROFILE /, { home: null, platform: "win32" });
  assert.equal((await readLocalDocument(at("docs/report.pdf"), { home: null, platform: "linux" })).filename, "report.pdf");
  await refused(at(".env.json"), /hidden/, { home: null, platform: "linux" });
});
