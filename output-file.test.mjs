import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { listedName, NameNotListedError, placeProblem } from "./local-file.js";
import { outputPath, OutputRejectedError, resolveOutputFile, writeOutputFile, writeWithoutFollowing } from "./output-file.js";

let root;
const at = (...parts) => path.join(root, ...parts);
const SECRET = "top-secret-content";

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "packforai-cli-")));
  for (const dir of ["docs", "docs-other", ".hidden/deep", "dotfiles/config", "dotfiles/fish"]) await mkdir(at(dir), { recursive: true });
  for (const file of ["docs/old.md", "docs/peek.md", "dotfiles/zshrc"]) await writeFile(at(file), "old");
  for (const file of [".zshrc", ".hidden/deep/creds.json", ".hidden/peek.md"]) await writeFile(at(file), SECRET);
  // Links in ordinary folders.
  await symlink(at("docs/old.md"), at("docs/link-ok.md"));
  await symlink(at(".hidden/deep/creds.json"), at("docs/link-to-hidden.md"));
  await symlink(at(".hidden/deep/new.md"), at("docs/link-to-new-hidden.md")); // leads to a file that does not exist yet
  await symlink(at("docs-other/new.md"), at("docs/link-to-new-outside.md"));
  await symlink(at(".hidden/deep"), at("docs/folder-link"), "dir"); // Node 18 on Windows needs the type for a folder
  await symlink(at("docs"), at("docs-link"), "dir");
  await symlink("folder-link/../peek.md", at("docs/dotdot.md")); // through the link, `..` is .hidden, not docs
  await symlink(at("loop-b"), at("loop-a"));
  await symlink(at("loop-a"), at("loop-b"));
  // Links in protected places that lead to ordinary ones, as a dotfiles folder or a hook kept in the project has them.
  await symlink(at("dotfiles/zshrc"), at(".linked-rc"));
  await symlink(at("dotfiles/config"), at(".linked-config"));
  await symlink(at("dotfiles/zshrc"), at(".hidden/hook"));
  await symlink(at("dotfiles/fish"), at(".hidden/fish"));
  await symlink(at(".hidden/deep"), at(".hidden/cur"), "dir");
  await symlink(at(".hidden"), at("cfg"), "dir"); // an ordinary name for a hidden folder
  await symlink(at(".linked-rc"), at("docs/via-rc.md"));
});
after(() => rm(root, { recursive: true, force: true }));

async function refused(output, pattern, options) {
  await assert.rejects(resolveOutputFile(output, options), (error) => {
    assert.ok(error instanceof OutputRejectedError, String(error));
    assert.match(error.message, pattern);
    return true;
  });
}

test("accepts a new or an existing file in an ordinary folder and returns its real path", async () => {
  assert.equal(await resolveOutputFile(at("docs/new.md")), at("docs/new.md"));
  assert.equal(await resolveOutputFile(at("docs/old.md")), at("docs/old.md"));
  assert.equal(await resolveOutputFile(path.relative(process.cwd(), at("docs/new.md"))), at("docs/new.md"));
  assert.equal(await resolveOutputFile(at("docs/no-extension")), at("docs/no-extension")); // any file type may be written
  // Links in ordinary folders are followed: to the file, and to the folder of a new file.
  assert.equal(await resolveOutputFile(at("docs/link-ok.md")), at("docs/old.md"));
  assert.equal(await resolveOutputFile(at("docs-link/new.md")), at("docs/new.md"));
  assert.equal(await resolveOutputFile(`${at("docs/folder-link")}/../new.md`), at("docs/new.md")); // `..` in what is typed is taken first
});

test("refuses a hidden file and anything inside a hidden folder, new or existing", async () => {
  await refused(at(".zshrc"), /output file \(-o\) is hidden/);
  await refused(at(".new-file"), /hidden/);
  await refused(at("docs/.new.md"), /hidden/);
  await refused(at(".hidden/deep/creds.json"), /hidden.*PACKFORAI_ALLOWED_DIRS/);
  await refused(at(".hidden/deep/new.md"), /hidden.*nothing was converted or written/);
  await refused(at(".hidden/deep/new.md"), /leave that decision to the user/);
  await refused(at(".hidden/deep/new.md"), /^(?!.*\b(copy|move)\b)/i); // no hint on how to get around it
  await refused(at("docs/../.hidden/deep/new.md"), /hidden/);
  // Characters that are not shown do not make a name less hidden: some file systems skip them and open the hidden file.
  for (const unseen of ["\u200c", "\u200d", "\ufeff", "\u202e\u200b"]) {
    await refused(at(`${unseen}.zshrc`), /hidden/);
    await refused(at(`docs/${unseen}.new.md`), /hidden/);
    await refused(at(`${unseen}.linked-rc`), /hidden/);
  }
  assert.equal(await resolveOutputFile(at("docs/a\u200cb.md")), at("docs/a\u200cb.md")); // not in front of a dot
  // U+F029 is written to an exFAT disk as a dot, so a new file with that name would be a hidden one.
  await refused(at("\uf029zshenv"), /hidden/);
  await refused(at("docs/\u200c\uf029new.md"), /hidden/);
  await refused(at("docs/a\uf029b.md"), /private-use character/); // not hidden, but no new name gets such a character
});

test("a file or a link is judged under the name its folder lists, whatever name opens it", async () => {
  assert.equal(await listedName(at("docs"), "old.md"), "old.md");
  await assert.rejects(listedName(at("docs"), "missing.md"), { code: "ENOENT" });
  // A name that opens something the folder does not list is never passed on as it was given.
  await assert.rejects(listedName(at("docs"), "."), NameNotListedError);
  assert.deepEqual(await outputPath(at("docs/via-rc.md")), { target: at("dotfiles/zshrc"), links: [at("docs/via-rc.md"), at(".linked-rc")] });
  assert.deepEqual(await outputPath(at("cfg/fish/new.fish")), { target: at("dotfiles/fish/new.fish"), links: [at("cfg"), at(".hidden/fish")] });
  // A name on the way that its folder does not list under any name: nothing can be checked.
  await refused(at("docs/new.md"), /A name in the output path \(-o\) could not be found in its folder as it was given/, {
    realPath: async () => `${at("docs")}${path.sep}.`
  });
});

// The tests that need a system where another letter case opens the same name are skipped elsewhere.
const OTHER_CASE = "this file system tells letter case apart";
const opensInAnotherCase = async () => Boolean(await lstat(at("DOCS/OLD.MD")).catch(() => null));

test("a file or a link named in another letter case is judged under the listed name", async (t) => {
  if (!(await opensInAnotherCase())) return t.skip(OTHER_CASE);
  assert.equal(await listedName(at("docs"), "OLD.MD"), "old.md");
  assert.equal(await listedName(root, "DOTFILES"), "dotfiles");
  assert.equal(await listedName(root, ".LINKED-RC"), ".linked-rc");
  assert.equal(await resolveOutputFile(at("DOCS/OLD.MD")), at("docs/old.md"));
  assert.equal(await resolveOutputFile(at("docs/LINK-OK.MD")), at("docs/old.md"));
  assert.equal(await resolveOutputFile(at("DOCS/New.md")), at("docs/New.md")); // a new file keeps the name it is given
  await refused(at(".LINKED-RC"), /reached through a link that is hidden/);
  await refused(at("CFG/HOOK"), /reached through a link that is hidden/);
  assert.deepEqual(await outputPath(at("DOCS/VIA-RC.MD")), { target: at("dotfiles/zshrc"), links: [at("docs/via-rc.md"), at(".linked-rc")] });
  assert.deepEqual(await outputPath(at("CFG/HOOK")), { target: at("dotfiles/zshrc"), links: [at("cfg"), at(".hidden/hook")] });
});

test("every folder on the way is judged under its listed name when the real path keeps a name as it was typed", async (t) => {
  // macOS does that on exFAT and FAT disks. Here the real path is left as typed, where the system takes another letter
  // case for the same name.
  if (!(await opensInAnotherCase())) return t.skip(OTHER_CASE);
  const asTyped = { realPath: async (file) => ((await lstat(file)), file) };
  assert.equal(await resolveOutputFile(at("DOCS/new.md"), asTyped), at("docs/new.md"));
  assert.equal(await resolveOutputFile(at("DOCS/OLD.MD"), asTyped), at("docs/old.md"));
  assert.equal(await resolveOutputFile(at("DOTFILES/CONFIG/new.md"), asTyped), at("dotfiles/config/new.md"));
  await refused(at(".HIDDEN/DEEP/new.md"), /hidden/, asTyped);

  // The folder list is compared under listed names, whichever way the folders are written there.
  assert.equal(await resolveOutputFile(at("DOCS/new.md"), { ...asTyped, allowedDirs: at("Docs") }), at("docs/new.md"));
  await refused(at("DOCS-OTHER/new.md"), /outside the folders/, { ...asTyped, allowedDirs: at("DOCS") });

  // App data stays app data under another letter case, of its own folder and of the home folder.
  // The macOS rules read a path by its `/`, so they cannot be tried on a Windows path.
  if (process.platform === "win32") return;
  const home = at("home-typed");
  await mkdir(path.join(home, "Library/Preferences"), { recursive: true });
  await mkdir(path.join(home, "Library/CloudStorage/Drive"), { recursive: true });
  const mac = { ...asTyped, home, platform: "darwin" };
  await refused(path.join(home, "LIBRARY/preferences/new.plist"), /Library folder/, mac);
  await refused(at("HOME-TYPED/library/Preferences/new.plist"), /Library folder/, { ...mac, home: at("Home-Typed") });
  assert.equal(await resolveOutputFile(path.join(home, "LIBRARY/cloudstorage/DRIVE/new.md"), mac), path.join(home, "Library/CloudStorage/Drive/new.md"));
});

test("a home folder that cannot be checked counts as not found; one that does not exist holds no file", async () => {
  const mac = { home: at("docs"), platform: "darwin" };
  assert.equal(await resolveOutputFile(at("docs/new.md"), mac), at("docs/new.md"));
  // It exists, but a name on its path opens something that its folder does not list.
  const listedElsewhere = async (file) => (file === `${at("docs")}${path.sep}.` ? file : realpath(file));
  await refused(at("docs/new.md"), /home folder could not be found/, { ...mac, home: `${at("docs")}${path.sep}.`, realPath: listedElsewhere });
  // It cannot be looked at.
  const unreadable = async (file) => {
    if (file === at("dotfiles")) throw Object.assign(new Error("input/output error"), { code: "EIO" });
    return realpath(file);
  };
  await refused(at("docs/new.md"), /home folder could not be found/, { ...mac, home: at("dotfiles"), realPath: unreadable });
  assert.equal(await resolveOutputFile(at("docs/new.md"), { ...mac, home: at("no-such-folder") }), at("docs/new.md"));
});

test("a folder that cannot be listed: a new file keeps its folder's name as given, an existing file is refused", { skip: process.platform === "win32" }, async () => {
  await mkdir(at("no-list/inner"), { recursive: true });
  await writeFile(at("no-list/old.md"), "old");
  await chmod(at("no-list"), 0o300); // may be passed through and written to, not listed
  try {
    assert.equal(await resolveOutputFile(at("no-list/inner/new.md")), at("no-list/inner/new.md"));
    assert.equal(await resolveOutputFile(at("no-list/new.md")), at("no-list/new.md"));
    await refused(at("no-list/.new.md"), /hidden/);
    await refused(at("no-list/old.md"), /was not found or cannot be accessed/);
  } finally {
    await chmod(at("no-list"), 0o700);
  }
});

test("judges a link by where it leads", async () => {
  await refused(at("docs/link-to-hidden.md"), /output file \(-o\) is hidden/);
  await refused(at("docs/folder-link/new.md"), /output file \(-o\) is hidden/);
  await refused(at("docs/folder-link/creds.json"), /hidden/);
  await refused(at("cfg/deep/new.md"), /output file \(-o\) is hidden/);
  await refused(at("docs/dotdot.md"), /output file \(-o\) is hidden/); // a `..` inside a link is taken after the link before it
  // Writing through a link to a missing file would create that file, so such a link is never written through.
  await refused(at("docs/link-to-new-hidden.md"), /link whose target was not found/);
  await refused(at("docs/link-to-new-outside.md"), /link whose target was not found/);
  await refused(at("loop-a"), /link whose target was not found/);
});

test("refuses a link that is in a protected place itself, even one that leads to an ordinary folder", async () => {
  const throughLink = /reached through a link that is hidden or inside a hidden folder.*nothing was converted or written/;
  await refused(at(".linked-rc"), throughLink); // ~/.zshrc kept in a dotfiles folder
  await refused(at(".linked-config/new.fish"), throughLink); // ~/.config kept in a dotfiles folder
  await refused(at(".hidden/hook"), throughLink); // .git/hooks/pre-commit kept in the project
  await refused(at(".hidden/fish/new.fish"), throughLink);
  await refused(at("cfg/hook"), throughLink); // the same links, reached under an ordinary name
  await refused(at("cfg/fish/new.fish"), throughLink);
  await refused(at("docs/via-rc.md"), throughLink); // a link to such a link
  await refused(at(".linked-rc"), /leave that decision to the user/);
  for (const file of ["dotfiles/config/new.fish", "dotfiles/fish/new.fish"]) await assert.rejects(lstat(at(file)), { code: "ENOENT" });
});

test("refuses a folder, a missing folder and a name the system does not take", async () => {
  await refused(at("docs"), /is a folder/);
  await refused(at("docs-link"), /is a folder/);
  await refused(root + path.sep, /is a folder/);
  // A separator at the end names a folder, even where a file of that name exists or none does.
  await refused(at("docs/old.md") + "/", /is a folder/);
  await refused(at("docs/new-folder") + "/", /is a folder/);
  await refused(at("docs/new-folder") + "/.", /is a folder/);
  await refused(at("docs/new-folder") + "/..", /is a folder/);
  await refused(at("docs/old.md") + "/.", /is a folder/);
  await refused(at("docs/new.md") + "\\", /is a folder/, { platform: "win32" });
  await refused(at("missing/new.md"), /folder for the output file \(-o\) was not found/);
  await refused(at("docs/old.md/new.md"), /folder for the output file \(-o\) was not found/); // a file on the way
  await refused(at("docs/bad\0name.md"), /folder for the output file \(-o\) was not found/);
});

test("PACKFORAI_ALLOWED_DIRS limits writing to the listed folders", async () => {
  const allowedDirs = [at("docs"), at("does-not-exist")].join(path.delimiter);
  assert.equal(await resolveOutputFile(at("docs/new.md"), { allowedDirs }), at("docs/new.md"));
  assert.equal(await resolveOutputFile(at("docs-link/new.md"), { allowedDirs }), at("docs/new.md")); // the link itself may be outside
  await refused(at("docs-other/new.md"), /outside the folders listed in PACKFORAI_ALLOWED_DIRS.*leave that decision to the user/, { allowedDirs });
  await refused(at("docs/../docs-other/new.md"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs });
  await refused(at("new.md"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs }); // the folder above a listed one
  await refused(at("docs"), /is a folder/, { allowedDirs });
  for (const unusable of [path.delimiter, "docs", "~/Documents", at("does-not-exist")]) {
    await refused(at("docs/new.md"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs: unusable });
  }
  await refused(at(".zshrc"), /hidden/, { allowedDirs: " " }); // blank counts as unset
});

test("a hidden folder is opened for writing by listing it, not by listing a folder above it", async () => {
  for (const allowedDirs of [at(".hidden"), at(".hidden/deep"), [root, at(".hidden")].join(path.delimiter)]) {
    assert.equal(await resolveOutputFile(at(".hidden/deep/new.md"), { allowedDirs }), at(".hidden/deep/new.md"));
  }
  await refused(at(".hidden/deep/new.md"), /hidden.*limits reading and writing to only the folders it lists/, { allowedDirs: root });
  await refused(at(".zshrc"), /hidden/, { allowedDirs: root });
  // A link inside the listed hidden folder is open with it. A hidden link outside the list is not, wherever it leads.
  assert.equal(await resolveOutputFile(at(".hidden/cur/new.md"), { allowedDirs: at(".hidden") }), at(".hidden/deep/new.md"));
  await refused(at(".hidden/cur/new.md"), /reached through a link that is hidden/, { allowedDirs: at(".hidden/deep") });
  await refused(at(".linked-rc"), /reached through a link that is hidden/, { allowedDirs: at("dotfiles") });
  await refused(at(".linked-rc"), /reached through a link that is hidden/, { allowedDirs: root });
  await refused(at(".hidden/hook"), /outside the folders listed/, { allowedDirs: at(".hidden") }); // it leads out of the list
});

// On Windows the test after this one takes its place: the macOS rules read a path by its `/`.
test("app data in the home folder is refused, cloud drives are not", { skip: process.platform === "win32" }, async () => {
  const home = at("home");
  const agents = path.join(home, "Library/LaunchAgents");
  const cloud = path.join(home, "Library/CloudStorage/Drive");
  for (const dir of [agents, cloud, path.join(home, "Documents")]) await mkdir(dir, { recursive: true });
  const mac = { home, platform: "darwin" };
  await refused(path.join(agents, "run-me.plist"), /output file \(-o\) is inside the Library folder, where apps keep their data.*limits reading and writing/, mac);
  await refused(path.join(agents, "run-me.plist"), /Library folder/, { ...mac, allowedDirs: home });
  await refused(path.join(home, "Library/new.md"), /Library folder/, mac);
  assert.equal(await resolveOutputFile(path.join(agents, "x.md"), { ...mac, allowedDirs: path.join(home, "Library") }), path.join(agents, "x.md"));
  assert.equal(await resolveOutputFile(path.join(cloud, "new.md"), mac), path.join(cloud, "new.md"));
  assert.equal(await resolveOutputFile(path.join(home, "Documents/new.md"), mac), path.join(home, "Documents/new.md"));
  // Linux has no such folder.
  assert.equal(await resolveOutputFile(path.join(agents, "x.md"), { home, platform: "linux" }), path.join(agents, "x.md"));

  // A link among the app data that leads to an ordinary folder, and a link in a cloud drive.
  await writeFile(path.join(home, "Documents/agent.plist"), "old");
  await symlink(path.join(home, "Documents/agent.plist"), path.join(agents, "linked.plist"));
  await symlink(path.join(home, "Documents"), path.join(cloud, "shortcut"), "dir");
  await refused(path.join(agents, "linked.plist"), /reached through a link that is inside the Library folder/, mac);
  assert.equal(await resolveOutputFile(path.join(cloud, "shortcut/new.md"), mac), path.join(home, "Documents/new.md"));
  // Where letter case does not matter to the system, it does not get a path past the rule either.
  const shouted = path.join(home, "LIBRARY/launchagents/linked.plist");
  if (await lstat(shouted).catch(() => null)) {
    await refused(shouted, /reached through a link that is inside the Library folder/, mac);
    await refused(path.join(home, "LIBRARY/launchagents/new.plist"), /output file \(-o\) is inside the Library folder/, mac);
  }
});

test("on Windows, app data in the home folder is not written into and the temporary folder is", { skip: process.platform !== "win32" }, async () => {
  const home = at("win-home");
  const roaming = path.join(home, "AppData", "Roaming", "App");
  const temp = path.join(home, "AppData", "Local", "Temp");
  for (const dir of [roaming, temp]) await mkdir(dir, { recursive: true });
  await refused(path.join(roaming, "new.md"), /output file \(-o\) is inside the AppData folder/, { home });
  await refused(path.join(home, "APPDATA", "roaming", "App", "new.md"), /AppData folder/, { home }); // another letter case
  await refused(path.join(roaming, "new.md"), /AppData folder/, { home, allowedDirs: home });
  assert.equal(await resolveOutputFile(path.join(temp, "new.md"), { home }), path.join(temp, "new.md"));
});

test("a folder that opens the app data folder under another spelling is not written into", { skip: process.platform === "win32" }, async () => {
  // The path that is about to be written is judged by placeProblem. On exFAT and FAT disks macOS can list a second
  // entry next to `Library` under another spelling, and that path then keeps the spelling that was typed.
  const home = at("home-second");
  await mkdir(path.join(home, "Library"), { recursive: true });
  const mac = { home, platform: "darwin" };
  for (const name of ["library", "LIBRARY", "Library\uf000"]) {
    const problem = await placeProblem(path.join(home, name, "run-me.plist"), mac);
    assert.match(problem?.place ?? "", /Library folder/, JSON.stringify(name));
  }
  assert.equal(await placeProblem(path.join(home, "Documents", "new.md"), mac), null);
});

test("refuses a new file whose name has a private-use character from U+F000 to U+F0FF", async () => {
  // On exFAT and FAT disks macOS lists a file whose name ends in U+F000 without that character, like another file.
  for (const name of ["report\uf000.md", "library\uf000", "report.md\uf02a", "\uf0ffreport.md"]) {
    await refused(at("docs", name), /private-use character/);
  }
  assert.equal(await resolveOutputFile(at("docs/report\uf8ff.md")), at("docs/report\uf8ff.md")); // outside that range
  // A file that is there is handled as before. Here its folder lists it under that name, so it can be written.
  await writeFile(at("docs/kept\uf000.md"), "old");
  assert.equal(await resolveOutputFile(at("docs/kept\uf000.md")), at("docs/kept\uf000.md"));
});

test("without a home folder nothing is written where app data cannot be told apart", async () => {
  await refused(at("docs/new.md"), /home folder could not be found.*Set HOME /, { home: null, platform: "darwin" });
  await refused(at("docs/new.md"), /home folder could not be found.*Set USERPROFILE /, { home: null, platform: "win32" });
  assert.equal(await resolveOutputFile(at("docs/new.md"), { home: null, platform: "linux" }), at("docs/new.md"));
  // The Linux rules read a path by its `/`, so a hidden name in a Windows path is not seen by them.
  if (process.platform !== "win32") await refused(at(".zshrc"), /hidden/, { home: null, platform: "linux" });
});

test("Windows network paths are refused from the text alone", async () => {
  for (const output of ["\\\\server\\share\\out.md", "//server/share/out.md", "\\\\?\\UNC\\server\\share\\out.md"]) {
    await refused(output, /Network paths are not written to.*mapped drive letter/, { platform: "win32" });
  }
  // The folder exists here, so only a refusal made before the file system is asked gives this message.
  // A second slash in front of the path does that here; on Windows itself the `\\?\` form of the path does.
  const existing = process.platform === "win32" ? `\\\\?\\${at("docs/new.md")}` : `/${at("docs/new.md")}`;
  await refused(existing, /mapped drive letter/, { platform: "win32" });
  if (process.platform !== "win32") assert.equal(await resolveOutputFile(existing, { platform: "linux" }), at("docs/new.md"));
});

test("writes the text, replacing what the file held", async () => {
  const output = at("docs/written.md");
  await writeOutputFile(output, await resolveOutputFile(output), "a much longer first text");
  await writeOutputFile(output, await resolveOutputFile(output), "# Hello");
  assert.equal(await readFile(output, "utf8"), "# Hello");
  // Through a link in an ordinary folder, the file it leads to is written and the link stays.
  await writeOutputFile(at("docs/link-ok.md"), await resolveOutputFile(at("docs/link-ok.md")), "# Linked");
  assert.equal(await readFile(at("docs/old.md"), "utf8"), "# Linked");
  assert.ok((await lstat(at("docs/link-ok.md"))).isSymbolicLink());
});

test("a path that leads somewhere else after the check is not written to", async () => {
  const changed = /no longer leads to the same place/;
  const notWritten = async (output, target) => {
    await assert.rejects(writeOutputFile(output, target, "# Hello"), (error) => {
      assert.ok(error instanceof OutputRejectedError, String(error));
      assert.match(error.message, changed);
      return true;
    });
  };
  // What could happen while the document is being converted: a link takes the place of the file...
  const file = await resolveOutputFile(at("docs/swapped.md"));
  await symlink(at(".zshrc"), at("docs/swapped.md"));
  await notWritten(at("docs/swapped.md"), file);
  // ...or of its folder...
  await mkdir(at("swapped-folder"));
  const inFolder = await resolveOutputFile(at("swapped-folder/out.md"));
  await rm(at("swapped-folder"), { recursive: true });
  await symlink(at(".hidden/deep"), at("swapped-folder"), "dir");
  await notWritten(at("swapped-folder/out.md"), inFolder);
  // ...or a link in an ordinary folder is turned to another ordinary file.
  await symlink(at("docs/old.md"), at("docs/turned.md"));
  const first = await resolveOutputFile(at("docs/turned.md"));
  await rm(at("docs/turned.md"));
  await symlink(at("docs/peek.md"), at("docs/turned.md"));
  await notWritten(at("docs/turned.md"), first);

  assert.equal(await readFile(at(".zshrc"), "utf8"), SECRET);
  assert.equal(await readFile(at("docs/peek.md"), "utf8"), "old");
  await assert.rejects(lstat(at(".hidden/deep/out.md")), { code: "ENOENT" });
});

test("the write itself does not follow a link in the file's place", { skip: process.platform === "win32" }, async () => {
  await symlink(at(".zshrc"), at("docs/late-link.md"));
  await assert.rejects(writeWithoutFollowing(at("docs/late-link.md"), "# Hello"), (error) => {
    assert.ok(error instanceof OutputRejectedError, String(error));
    assert.match(error.message, /replaced by a link/);
    return true;
  });
  assert.equal(await readFile(at(".zshrc"), "utf8"), SECRET);
});
