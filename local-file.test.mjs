import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { InputRejectedError, MAX_DOCUMENT_BYTES } from "./document-rules.js";
import {
  hasSupportedExtension,
  homeFolder,
  isWindowsNetworkPath,
  listedName,
  NameNotListedError,
  partsBelow,
  protectedPlace,
  readLocalDocument,
  underListedNames
} from "./local-file.js";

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
  await symlink(at("docs"), at("docs-link"), "dir"); // Node 18 on Windows needs the type for a folder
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

test("a path is put under the names its folders list, whatever names open it", async () => {
  assert.equal(await listedName(at("docs"), "report.pdf"), "report.pdf");
  await assert.rejects(listedName(at("docs"), "missing.pdf"), { code: "ENOENT" });
  // A name that opens something the folder does not list is never passed on as it was given.
  await assert.rejects(listedName(at("docs"), "."), NameNotListedError);
  assert.equal(await underListedNames(at("docs/report.pdf")), at("docs/report.pdf"));
  assert.equal(await underListedNames(path.parse(root).root), path.parse(root).root);
  const notListed = `${at("docs")}${path.sep}.${path.sep}report.pdf`; // `.` opens the folder itself, which it does not list
  await assert.rejects(underListedNames(notListed), NameNotListedError);
  await refused(at("docs/report.pdf"), /could not be found in its folder under the name that was given/, { realPath: async () => notListed });

  // Where the system takes another way to write an accented letter for the same name.
  const composed = "\u00d6zet \u0130\u015f.json";
  await writeFile(at("docs", composed), "document");
  if (await lstat(at("docs", composed.normalize("NFD"))).catch(() => null)) {
    assert.equal(await listedName(at("docs"), composed.normalize("NFD")), composed);
    assert.equal(await underListedNames(at("docs", composed.normalize("NFD"))), at("docs", composed));
  }
});

// The tests that need a system where another letter case opens the same name are skipped elsewhere.
const OTHER_CASE = "this file system tells letter case apart";
const opensInAnotherCase = async () => Boolean(await lstat(at("DOCS/REPORT.PDF")).catch(() => null));

test("a name in another letter case is put under the listed one", async (t) => {
  if (!(await opensInAnotherCase())) return t.skip(OTHER_CASE);
  assert.equal(await listedName(at("docs"), "REPORT.PDF"), "report.pdf");
  assert.equal(await underListedNames(at("DOCS/REPORT.PDF")), at("docs/report.pdf"));
  assert.equal(await underListedNames(at(".HIDDEN/Deep/CREDS.json")), at(".hidden/deep/creds.json"));
});

test("the rules see the listed names when the real path keeps a name as it was typed", async (t) => {
  // macOS does that on exFAT and FAT disks. Here the real path is left as typed, where the system takes another letter
  // case for the same name.
  if (!(await opensInAnotherCase())) return t.skip(OTHER_CASE);
  const asTyped = { realPath: async (file) => ((await lstat(file)), file) };
  const read = async (file, options) => (await readLocalDocument(file, { ...asTyped, ...options })).filename;
  assert.equal(await read(at("DOCS/REPORT.PDF")), "report.pdf"); // opened, and named, as its folder lists it
  await refused(at(".ENV.JSON"), /hidden/, asTyped);

  // The folder list is compared under listed names, whichever way the folders are written there.
  assert.equal(await read(at("DOCS/REPORT.PDF"), { allowedDirs: at("Docs") }), "report.pdf");
  await refused(at("DOCS-OTHER/REPORT.PDF"), /PACKFORAI_ALLOWED_DIRS/, { ...asTyped, allowedDirs: at("DOCS") });
  await refused(at(".HIDDEN/DEEP/CREDS.JSON"), /hidden/, { ...asTyped, allowedDirs: root.toUpperCase() });
  assert.equal(await read(at(".HIDDEN/DEEP/CREDS.JSON"), { allowedDirs: at(".Hidden") }), "creds.json");

  // App data stays app data under another letter case, of its own folder and of the home folder.
  // The macOS rules read a path by its `/`, so they cannot be tried on a Windows path.
  if (process.platform === "win32") return;
  const home = at("home-typed");
  for (const file of ["Library/Application Support/Claude/config.json", "Library/CloudStorage/Drive/report.pdf"]) {
    await mkdir(path.dirname(path.join(home, file)), { recursive: true });
    await writeFile(path.join(home, file), SECRET);
  }
  const mac = { ...asTyped, home, platform: "darwin" };
  await refused(path.join(home, "LIBRARY/application support/Claude/config.json"), /Library folder/, mac);
  await refused(at("HOME-TYPED/library/Application Support/Claude/config.json"), /Library folder/, { ...mac, home: at("Home-Typed") });
  await refused(path.join(home, "library/Application Support/Claude/config.json"), /Library folder/, { ...mac, allowedDirs: at("HOME-TYPED") });
  assert.equal(await read(path.join(home, "LIBRARY/cloudstorage/Drive/report.pdf"), mac), "report.pdf");
});

test("a home folder that cannot be checked counts as not found; one that does not exist holds no file", async () => {
  const mac = { home: at("docs"), platform: "darwin" };
  assert.equal((await readLocalDocument(at("docs/report.pdf"), mac)).filename, "report.pdf");
  // It exists, but a name on its path opens something that its folder does not list.
  await refused(at("docs/report.pdf"), /home folder could not be found/, { ...mac, home: `${at("docs")}${path.sep}.`, realPath: async (file) => file });
  // It cannot be looked at.
  const unreadable = async (file) => {
    if (file === mac.home) throw Object.assign(new Error("input/output error"), { code: "EIO" });
    return realpath(file);
  };
  await refused(at("docs/report.pdf"), /home folder could not be found/, { ...mac, realPath: unreadable });
  assert.equal((await readLocalDocument(at("docs/report.pdf"), { ...mac, home: at("no-such-folder") })).filename, "report.pdf");
});

test("a folder that cannot be listed leaves its names as they are given, and the other rules still apply", { skip: process.platform === "win32" }, async () => {
  await mkdir(at("no-list/inner"), { recursive: true });
  await writeFile(at("no-list/inner/report.pdf"), "document");
  await writeFile(at("no-list/.env.json"), SECRET);
  await chmod(at("no-list"), 0o300); // may be passed through and written to, not listed
  try {
    assert.equal(await underListedNames(at("no-list/inner/report.pdf")), at("no-list/inner/report.pdf"));
    assert.equal((await readLocalDocument(at("no-list/inner/report.pdf"))).filename, "report.pdf");
    await refused(at("no-list/.env.json"), /hidden/);
  } finally {
    await chmod(at("no-list"), 0o700);
  }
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

// On Windows the next test takes this one's place: the macOS rules read a path by its `/`.
test("app data in the home folder is refused, cloud drives are not", { skip: process.platform === "win32" }, async () => {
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

test("on Windows, app data in the home folder is refused and the temporary folder is not", { skip: process.platform !== "win32" }, async () => {
  const home = at("win-home");
  const settings = path.join(home, "AppData", "Roaming", "Claude", "config.json");
  const temp = path.join(home, "AppData", "Local", "Temp", "report.pdf");
  for (const file of [settings, temp]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, SECRET);
  }
  const options = { home };
  await refused(settings, /AppData folder.*limits reading and writing to only/, options);
  await refused(path.join(home, "APPDATA", "roaming", "Claude", "config.json"), /AppData folder/, options); // another letter case
  await refused(settings, /AppData folder/, { ...options, allowedDirs: home });
  assert.equal((await readLocalDocument(settings, { ...options, allowedDirs: path.join(home, "AppData", "Roaming") })).filename, "config.json");
  assert.equal((await readLocalDocument(temp, options)).filename, "report.pdf");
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

test("the app data folder also counts under other spellings that can open it", () => {
  const mac = (file, root = null, home = "/Users/me") => protectedPlace(file, home, root, "darwin");
  // Another letter case, characters that are not shown, and a private-use character from U+F000 to U+F0FF with what
  // follows it.
  const spellings = ["library", "LIBRARY", "LibrarY", "\ufeffLibrary", "Library\u200c", "Lib\u200drary", "Library\uf000", "library\uf02a.md", "LIBRARY\uf000x"];
  for (const name of spellings) {
    assert.match(mac(`/Users/me/${name}/Preferences/x.json`), /Library/, JSON.stringify(name));
    assert.match(mac(`/Users/me/${name}/Preferences/x.json`, "/Users/me"), /Library/, JSON.stringify(name));
    assert.match(mac(`/Users/me/${name}/new.md`), /Library/, JSON.stringify(name)); // a file directly in it
  }
  // The names on the home folder's own path count the same way.
  assert.match(mac("/Volumes/USB/EV/library/x.json", null, "/Volumes/usb/ev"), /Library/);
  assert.match(mac("/Volumes/usb/ev\uf000/Library/x.json", null, "/Volumes/usb/ev"), /Library/);
  // Other names stay other names.
  for (const name of ["Lib\uf000rary", "\uf000Library", "Libraries", "Librar", "Library2"]) {
    assert.equal(mac(`/Users/me/${name}/x.pdf`), null, JSON.stringify(name));
  }
  assert.equal(mac("/Users/me/Documents/library/x.pdf"), null);
  assert.equal(mac("/Users/me/library"), null); // the folder itself is not a file inside it
  // The cloud drives are open under their usual names only.
  assert.equal(mac("/Users/me/Library/CloudStorage/Drive/x.pdf"), null);
  assert.match(mac("/Users/me/library/CloudStorage/Drive/x.pdf"), /Library/);
  // Listing the folder itself, or one inside it, still opens it, however it is spelled there.
  assert.equal(mac("/Users/me/library/Preferences/x.json", "/Users/me/library"), null);
  assert.equal(mac("/Users/me/library/Preferences/x.json", "/Users/me/library/Preferences"), null);

  const windows = (file, root = null) => protectedPlace(file, "C:\\Users\\me", root, "win32");
  assert.match(windows("C:\\Users\\me\\\u200bAppData\\Roaming\\x.json"), /AppData/);
  assert.match(windows("C:\\Users\\me\\APPDATA\uf000\\Roaming\\x.json"), /AppData/);
  assert.equal(windows("C:\\Users\\me\\AppData\\Local\\Temp\\x.pdf"), null);
  // On Windows names are also the same when their lower-case forms are: the two forms of the sharp s.
  const sharp = (file, root = null) => protectedPlace(file, "C:\\Users\\Gro\u00df", root, "win32");
  assert.match(sharp("C:\\Users\\GRO\u1e9e\\AppData\\Roaming\\x.json"), /AppData/);
  assert.match(sharp("C:\\Users\\GRO\u1e9e\\AppData\\Roaming\\x.json", "C:\\Users\\GRO\u1e9e"), /AppData/);
  assert.equal(sharp("C:\\Users\\GRO\u1e9e\\AppData\\Roaming\\x.json", "C:\\Users\\GRO\u1e9e\\AppData\\Roaming"), null);
  assert.equal(sharp("C:\\Users\\GRO\u1e9e\\AppData\\Local\\Temp\\x.pdf"), null);
  assert.equal(sharp("C:\\Users\\GRO\u1e9e\\Documents\\x.pdf"), null);
  // Listing the app data folder opens it when the list writes the other form, too.
  assert.equal(sharp("C:\\Users\\Gro\u00df\\AppData\\Roaming\\x.json", "C:\\Users\\GRO\u1e9e\\AppData"), null);
});

test("a second entry in the home folder under another spelling of the app data folder does not open it", { skip: process.platform === "win32" }, async () => {
  // On exFAT and FAT disks macOS can list such an entry: its name then opens the real folder, and the real path keeps
  // the name as it was typed. A link under that name stands in for it here, with the real path left as typed.
  const home = at("home-second");
  const settings = "Application Support/Claude/config.json";
  await mkdir(path.dirname(path.join(home, "Library", settings)), { recursive: true });
  await writeFile(path.join(home, "Library", settings), SECRET);
  await symlink(path.join(home, "Library"), path.join(home, "Library\uf000"), "dir");
  const typed = path.join(home, "Library\uf000", settings);
  assert.equal(await underListedNames(typed), typed); // the name is in the list, so the listed names do not help
  const mac = { realPath: async (file) => ((await lstat(file)), file), home, platform: "darwin" };
  await refused(typed, /Library folder/, mac);
  await refused(typed, /Library folder/, { ...mac, allowedDirs: home });
});

test("Windows network paths are refused from the text alone", async () => {
  const share = "\\\\server\\share\\report.pdf";
  for (const input of [share, "//server/share/report.pdf", "\\/server/share/report.pdf", "\\\\?\\UNC\\server\\share\\report.pdf"]) {
    assert.ok(isWindowsNetworkPath(input, "win32"), input);
    assert.ok(!isWindowsNetworkPath(input, "darwin"), input);
  }
  for (const input of ["Z:\\report.pdf", "C:/docs/report.pdf", "\\docs\\report.pdf", "report.pdf"]) assert.ok(!isWindowsNetworkPath(input, "win32"), input);
  // The file exists here, so only a refusal made before the file system is asked gives this message.
  // A second slash in front of the path does that here; on Windows itself the `\\?\` form of the path does.
  const existing = process.platform === "win32" ? `\\\\?\\${at("docs/report.pdf")}` : `/${at("docs/report.pdf")}`;
  await refused(existing, /mapped drive letter/, { platform: "win32" });
  if (process.platform !== "win32") assert.equal((await readLocalDocument(existing, { platform: "linux" })).filename, "report.pdf");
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
  // The Linux rules read a path by its `/`, so a hidden name in a Windows path is not seen by them.
  if (process.platform !== "win32") await refused(at(".env.json"), /hidden/, { home: null, platform: "linux" });
});
