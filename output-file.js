import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { homeFolder, isWindowsNetworkPath, LEAVE_TO_USER, placeProblem } from "./local-file.js";

/** An output file (-o) this tool refuses to write. The message is safe to print. */
export class OutputRejectedError extends Error {}

// More links than a system itself follows on one path.
const MAX_LINKS = 40;

/**
 * Checks where the Markdown would be written and returns the real path to write to. The place rule is the one for the
 * document that is read (`placeProblem`). It applies to the real file and to every link on the way to it: writing
 * through a link changes what the link's own name gives, so `~/.zshrc` is refused even when it is a link to a file in
 * an ordinary folder. Meant to run before the document is read or uploaded, so a refusal costs nothing.
 * `allowedDirs` is the raw PACKFORAI_ALLOWED_DIRS value; unset or blank means no folder list.
 */
export async function resolveOutputFile(output, { allowedDirs, home = homeFolder(), platform = process.platform } = {}) {
  if (isWindowsNetworkPath(output, platform)) {
    throw new OutputRejectedError(
      "Network paths are not written to. For the output file (-o), use a mapped drive letter instead, such as Z:\\report.md."
    );
  }
  // path.resolve() would drop the last separator and turn the folder name into a file name.
  if (output.endsWith("/") || (platform === "win32" && output.endsWith("\\"))) throw isFolder();

  const { file, links, folder } = await followLinks(path.resolve(output), platform);
  if (folder) throw isFolder();
  const target = await atRealFolder(file);

  const options = { allowedDirs, home, platform };
  let problem = await placeProblem(target, options);
  let subject = "is";
  for (const link of problem ? [] : links) {
    problem = await placeProblem(await atRealFolder(link), { ...options, passingThrough: true });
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
  return target;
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
 * left in it), every link passed on the way, and whether a folder is there. The last part may be missing: that is a
 * file about to be created. It may not be missing at the end of a link, because writing through such a link would
 * create whatever file the link names.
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
      return { file: entry, links, folder: false };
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
  return { file: done, links, folder };
}

// The same path with its folder under the folder's real name: the letter case and the short names a system accepts in
// place of that name would otherwise hide a folder such as `Library` from the place rule.
async function atRealFolder(file) {
  try {
    return path.join(await realpath(path.dirname(file)), path.basename(file));
  } catch {
    throw folderNotFound();
  }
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
