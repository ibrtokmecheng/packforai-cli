import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { homeFolder, isWindowsNetworkPath, LEAVE_TO_USER, listedName, NameNotListedError, placeProblem, underListedNames } from "./local-file.js";

/** An output file (-o) this tool refuses to write. The message is safe to print. */
export class OutputRejectedError extends Error {}

// More links than a system itself follows on one path.
const MAX_LINKS = 40;

/**
 * Checks where the Markdown would be written and returns the real path to write to. The place rule is the one for the
 * document that is read (`placeProblem`). It applies to the real file and to every link on the way to it: writing
 * through a link changes what the link's own name gives, so `~/.zshrc` is refused even when it is a link to a file in
 * an ordinary folder. Meant to run before the document is read or uploaded, so a refusal costs nothing.
 * `allowedDirs` is the raw PACKFORAI_ALLOWED_DIRS value; unset or blank means no folder list. `realPath` is the
 * system's own, except in tests.
 */
export async function resolveOutputFile(
  output,
  { allowedDirs, home = homeFolder(), platform = process.platform, realPath = realpath } = {}
) {
  if (isWindowsNetworkPath(output, platform)) {
    throw new OutputRejectedError(
      "Network paths are not written to. For the output file (-o), use a mapped drive letter instead, such as Z:\\report.md."
    );
  }
  // A path that ends with a separator, `.` or `..` names a folder. path.resolve() would drop that ending and turn the
  // folder name into a file name.
  if (["", ".", ".."].includes(output.split(platform === "win32" ? /[\\/]/ : "/").at(-1))) throw isFolder();

  const { target, links } = await outputPath(output, platform, realPath);
  const options = { allowedDirs, home, platform, realPath };
  let problem = await placeProblem(target, options);
  let subject = "is";
  for (const link of problem ? [] : links) {
    problem = await placeProblem(link, { ...options, passingThrough: true });
    if (problem) {
      subject = "is reached through a link that is";
      break;
    }
  }
  if (problem?.reason === "outside") {
    throw new OutputRejectedError(
      "The output file (-o) is outside the folders listed in PACKFORAI_ALLOWED_DIRS, so nothing was converted or " +
        "written. To allow it, the user can add its folder to that setting (absolute folders; ~ is not expanded). " +
        LEAVE_TO_USER
    );
  }
  if (problem?.reason === "no-home") {
    throw new OutputRejectedError(
      `This computer's home folder could not be found (the ${problem.variable} variable is empty or not a full path), so the ` +
        `output file (-o) could not be checked and nothing was converted or written. Set ${problem.variable} to your home ` +
        "folder and try again."
    );
  }
  if (problem) {
    throw new OutputRejectedError(
      `The output file (-o) ${subject} ${problem.place}, so nothing was converted or written. Such places often hold ` +
        "keys and settings. To allow it, the user can list the hidden or app data folder itself in " +
        "PACKFORAI_ALLOWED_DIRS. That setting limits reading and writing to only the folders it lists, so document " +
        "folders must be listed there too. " +
        LEAVE_TO_USER
    );
  }
  // A new file is not in its folder's list yet, so only the name as it is written can be judged. On exFAT and FAT disks
  // macOS lists a file whose name ends in U+F000 without that character: a new `library` + U+F000 in the home folder
  // would be listed as a second `library`. No new name gets a character from U+F000 to U+F0FF.
  if (/[\uF000-\uF0FF]/u.test(path.basename(target)) && !(await lstat(target).catch(() => null))) throw privateUseName();
  return target;
}

/**
 * Where `output` leads: the file to write (`target`) and every link passed on the way to it (`links`), each under the
 * names its folders list. Refuses a path that names a folder or leads nowhere that can be checked.
 */
export async function outputPath(output, platform = process.platform, realPath = realpath) {
  const { file, exists, links, folder } = await followLinks(path.resolve(output), platform);
  if (folder) throw isFolder();
  const target = exists ? await underListedName(file, realPath) : await atListedFolder(file, realPath);
  const listed = [];
  for (const link of links) listed.push(await underListedName(link, realPath));
  return { target, links: listed };
}

/**
 * Writes the Markdown to `target`, the path `resolveOutputFile` returned for `output`. Converting takes a while, so the
 * path is walked again first: if it leads somewhere else by now, or is refused by now, nothing is written.
 */
export async function writeOutputFile(output, target, text, options) {
  let now;
  try {
    now = await resolveOutputFile(output, options);
  } catch (error) {
    if (!(error instanceof OutputRejectedError)) throw error;
  }
  if (now !== target) {
    throw new OutputRejectedError(
      "The output file (-o) no longer leads to the same place as when it was checked, so nothing was written."
    );
  }
  await writeWithoutFollowing(target, text);
}

/**
 * Writes to a path that had no link in it when it was checked. Where the system can do so (not on Windows), the last
 * part is opened without following a link, so one put in its place since the check is not written through.
 */
export async function writeWithoutFollowing(target, text) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(target, flags);
  } catch (error) {
    // What opening a link without following it reports (EMLINK on some systems).
    if (error?.code === "ELOOP" || error?.code === "EMLINK") {
      throw new OutputRejectedError(
        "The output file (-o) was replaced by a link while the document was being converted, so nothing was written."
      );
    }
    throw error;
  }
  try {
    await handle.writeFile(text, "utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Walks `file` part by part, the way the system does when it opens a file. Returns the path it leads to (with no link
 * left in it), whether something exists there and whether that is a folder, and every link passed on the way. The
 * last part may be missing: that is a file about to be created. It may not be missing at the end of a link, because
 * writing through such a link would create whatever file the link names.
 */
async function followLinks(file, platform) {
  const split = (text) => text.split(platform === "win32" ? /[\\/]+/ : /\/+/).filter(Boolean);
  const links = [];
  let done = path.parse(file).root;
  let rest = split(file.slice(done.length));
  let folder = true; // what `done` is
  let endsInLink = false;
  while (rest.length) {
    const part = rest.shift();
    if (part === ".") continue;
    if (part === "..") {
      done = path.dirname(done);
      folder = true;
      continue;
    }
    const entry = path.join(done, part);
    let stats;
    try {
      stats = await lstat(entry);
    } catch (error) {
      // Anything but a missing last part: a missing folder, a file on the way, no access, a name the system refuses.
      if (error?.code !== "ENOENT" || rest.length) throw folderNotFound();
      if (endsInLink) throw brokenLink();
      return { file: entry, exists: false, links, folder: false };
    }
    if (stats.isSymbolicLink()) {
      links.push(entry);
      if (links.length > MAX_LINKS) throw brokenLink();
      if (!rest.length) endsInLink = true;
      // The link's own text is walked as it is written, so a `..` in it is taken after the links before it.
      const to = await readlink(entry);
      const root = path.parse(to).root;
      if (root) done = path.parse(path.resolve(done, root)).root;
      rest = [...split(to.slice(root.length)), ...rest];
      folder = true;
    } else if (rest.length && !stats.isDirectory()) {
      throw folderNotFound();
    } else {
      done = entry;
      folder = stats.isDirectory();
    }
  }
  return { file: done, exists: true, links, folder };
}

// A system may open a folder or a file under more names than the one its folder lists: another letter case, a short
// name, a name with characters the file system skips. The place rule has to see the listed names, or a folder such as
// `Library` and a file such as `.zshrc` could be named past it. These two give a path under those names.

// For a file that does not exist yet: its folder under its real path, every part of it as its own folder lists it.
async function atListedFolder(file, realPath) {
  try {
    return path.join(await underListedNames(await realPath(path.dirname(file))), path.basename(file));
  } catch (error) {
    throw error instanceof NameNotListedError ? nameNotListed() : folderNotFound();
  }
}

// For a file or a link that exists (the link itself, not what it leads to): also its own name as its folder lists it.
// Its folder has to be one that can be listed.
async function underListedName(entry, realPath) {
  const inFolder = await atListedFolder(entry, realPath);
  try {
    return path.join(path.dirname(inFolder), await listedName(path.dirname(inFolder), path.basename(inFolder)));
  } catch (error) {
    throw error instanceof NameNotListedError ? nameNotListed() : folderNotFound();
  }
}

function nameNotListed() {
  return new OutputRejectedError(
    "A name in the output path (-o) could not be found in its folder as it was given, so the path could not be checked " +
      "and nothing was converted or written. Give every name exactly as its folder lists it."
  );
}

function privateUseName() {
  return new OutputRejectedError(
    "The name of the new output file (-o) has a private-use character (U+F000 to U+F0FF). Some disks list such a name " +
      "without that character, like the name of another file, so nothing was converted or written. Give the file " +
      "another name."
  );
}

function folderNotFound() {
  return new OutputRejectedError("The folder for the output file (-o) was not found or cannot be accessed. Check the path.");
}

function isFolder() {
  return new OutputRejectedError("The output path (-o) is a folder. Give a file name, such as report.md.");
}

function brokenLink() {
  return new OutputRejectedError(
    "The output file (-o) is a link whose target was not found or cannot be accessed, so nothing was converted or " +
      "written. Give the file's own path."
  );
}
