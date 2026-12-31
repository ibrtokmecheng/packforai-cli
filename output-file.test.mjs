import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { OutputRejectedError, resolveOutputFile, writeOutputFile } from "./output-file.js";

let root;
const at = (...parts) => path.join(root, ...parts);
const SECRET = "top-secret-content";

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "packforai-cli-")));
  for (const dir of ["docs", "docs-other", ".hidden/deep"]) await mkdir(at(dir), { recursive: true });
  await writeFile(at("docs/old.md"), "old");
  for (const file of [".zshrc", ".hidden/deep/creds.json"]) await writeFile(at(file), SECRET);
  await symlink(at("docs/old.md"), at("docs/link-ok.md"));
  await symlink(at(".hidden/deep/creds.json"), at("docs/link-to-hidden.md"));
  await symlink(at(".hidden/deep/new.md"), at("docs/link-to-new-hidden.md")); // leads to a file that does not exist yet
  await symlink(at("docs-other/new.md"), at("docs/link-to-new-outside.md"));
  await symlink(at(".hidden/deep"), at("docs/folder-link"));
  await symlink(at("docs"), at("docs-link"));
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
  // Links are followed first: to the file, and to the folder of a new file.
  assert.equal(await resolveOutputFile(at("docs/link-ok.md")), at("docs/old.md"));
  assert.equal(await resolveOutputFile(at("docs-link/new.md")), at("docs/new.md"));
});

test("refuses a hidden file and anything inside a hidden folder, new or existing", async () => {
  await refused(at(".zshrc"), /hidden/);
  await refused(at(".new-file"), /hidden/);
  await refused(at("docs/.new.md"), /hidden/);
  await refused(at(".hidden/deep/creds.json"), /hidden.*PACKFORAI_ALLOWED_DIRS/);
  await refused(at(".hidden/deep/new.md"), /hidden.*nothing was converted or written/);
  await refused(at(".hidden/deep/new.md"), /leave that decision to the user/);
  await refused(at(".hidden/deep/new.md"), /^(?!.*\b(copy|move)\b)/i); // no hint on how to get around it
  await refused(at("docs/../.hidden/deep/new.md"), /hidden/);
});

test("judges a link by where it leads", async () => {
  await refused(at("docs/link-to-hidden.md"), /hidden/);
  await refused(at("docs/folder-link/new.md"), /hidden/);
  await refused(at("docs/folder-link/creds.json"), /hidden/);
  // Writing through a link to a missing file would create that file, so such a link is never written through.
  await refused(at("docs/link-to-new-hidden.md"), /link whose target was not found/);
  await refused(at("docs/link-to-new-outside.md"), /link whose target was not found/);
});

test("refuses a folder, a missing folder and a name the system does not take", async () => {
  await refused(at("docs"), /is a folder/);
  await refused(at("docs-link"), /is a folder/);
  await refused(at("missing/new.md"), /folder for the output file \(-o\) was not found/);
  await refused(at("docs/old.md/new.md"), /folder for the output file \(-o\) was not found/); // a file on the way
  await refused(at("docs/bad\0name.md"), /folder for the output file \(-o\) was not found/);
});

test("PACKFORAI_ALLOWED_DIRS limits writing to the listed folders", async () => {
  const allowedDirs = [at("docs"), at("does-not-exist")].join(path.delimiter);
  assert.equal(await resolveOutputFile(at("docs/new.md"), { allowedDirs }), at("docs/new.md"));
  assert.equal(await resolveOutputFile(at("docs-link/new.md"), { allowedDirs }), at("docs/new.md"));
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
});

test("app data in the home folder is refused, cloud drives are not", async () => {
  const home = at("home");
  const agents = path.join(home, "Library/LaunchAgents");
  const cloud = path.join(home, "Library/CloudStorage/Drive");
  for (const dir of [agents, cloud, path.join(home, "Documents")]) await mkdir(dir, { recursive: true });
  const mac = { home, platform: "darwin" };
  await refused(path.join(agents, "run-me.plist"), /Library folder, where apps keep their data.*limits reading and writing/, mac);
  await refused(path.join(agents, "run-me.plist"), /Library folder/, { ...mac, allowedDirs: home });
  await refused(path.join(home, "Library/new.md"), /Library folder/, mac);
  assert.equal(await resolveOutputFile(path.join(agents, "x.md"), { ...mac, allowedDirs: path.join(home, "Library") }), path.join(agents, "x.md"));
  assert.equal(await resolveOutputFile(path.join(cloud, "new.md"), mac), path.join(cloud, "new.md"));
  assert.equal(await resolveOutputFile(path.join(home, "Documents/new.md"), mac), path.join(home, "Documents/new.md"));
  // Linux has no such folder.
  assert.equal(await resolveOutputFile(path.join(agents, "x.md"), { home, platform: "linux" }), path.join(agents, "x.md"));
});

test("without a home folder nothing is written where app data cannot be told apart", async () => {
  await refused(at("docs/new.md"), /home folder could not be found.*Set HOME /, { home: null, platform: "darwin" });
  await refused(at("docs/new.md"), /home folder could not be found.*Set USERPROFILE /, { home: null, platform: "win32" });
  assert.equal(await resolveOutputFile(at("docs/new.md"), { home: null, platform: "linux" }), at("docs/new.md"));
  await refused(at(".zshrc"), /hidden/, { home: null, platform: "linux" });
});

test("Windows network paths are refused from the text alone", async () => {
  for (const output of ["\\\\server\\share\\out.md", "//server/share/out.md", "\\\\?\\UNC\\server\\share\\out.md"]) {
    await refused(output, /Network paths are not written to.*mapped drive letter/, { platform: "win32" });
  }
  // The folder exists here, so only a refusal made before the file system is asked gives this message.
  await refused(`/${at("docs/new.md")}`, /mapped drive letter/, { platform: "win32" });
  assert.equal(await resolveOutputFile(`/${at("docs/new.md")}`, { platform: "linux" }), at("docs/new.md"));
});

test("writes the text, replacing what the file held", async () => {
  const target = await resolveOutputFile(at("docs/written.md"));
  await writeOutputFile(target, "a much longer first text");
  await writeOutputFile(await resolveOutputFile(at("docs/written.md")), "# Hello");
  assert.equal(await readFile(at("docs/written.md"), "utf8"), "# Hello");
});

test("a link put in the file's place after the check is not written through", { skip: process.platform === "win32" }, async () => {
  const target = await resolveOutputFile(at("docs/swapped.md"));
  await symlink(at(".zshrc"), at("docs/swapped.md")); // what could happen while the document is being converted
  await assert.rejects(writeOutputFile(target, "# Hello"), (error) => {
    assert.ok(error instanceof OutputRejectedError, String(error));
    assert.match(error.message, /replaced by a link/);
    return true;
  });
  assert.equal(await readFile(at(".zshrc"), "utf8"), SECRET);
});
