import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import {
  InputRejectedError,
  MAX_DOCUMENT_BYTES,
  SUPPORTED_EXTENSIONS,
  SUPPORTED_TYPES_TEXT,
  tooLargeMessage
} from "./document-rules.js";

// The setting can be given on the command line, so an assistant could write it too. The decision is the user's.
export const LEAVE_TO_USER = "An assistant running this command should report the refusal and leave that decision to the user.";

export function hasSupportedExtension(file) {
  return SUPPORTED_EXTENSIONS.includes(path.extname(file).slice(1).toLowerCase());
}

/**
 * True for a Windows network or device path (`\\server\share\...`, `//server/share/...`). Only looks at the text: on
 * Windows, merely checking whether such a file exists already connects to the server it names.
 */
export function isWindowsNetworkPath(input, platform = process.platform) {
  return platform === "win32" && /^[\\/]{2}/.test(input);
}

/**
 * The path parts of `file` below `dir` (none if they are the same), or null when `file` is not in `dir`. Compares whole
 * parts and returns the parts of `file` as they are written, so a name is never cut short: letters whose lower-case
 * form is longer (such as the Turkish `İ`) must not shift where a part like `.aws` begins.
 */
export function partsBelow(dir, file, platform = process.platform) {
  const windows = platform === "win32";
  const flavor = windows ? path.win32 : path.posix;
  const split = (value) => flavor.normalize(value).split(flavor.sep).filter(Boolean);
  const same = (a, b) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  const dirParts = split(dir);
  const fileParts = split(file);
  if (fileParts.length < dirParts.length || !dirParts.every((part, index) => same(part, fileParts[index]))) return null;
  return fileParts.slice(dirParts.length);
}

/** The folder in the home folder where apps keep their data, on the systems that have one. */
function appDataFolder(platform) {
  return platform === "darwin" ? "Library" : platform === "win32" ? "AppData" : null;
}

/**
 * The user's home folder, or null if it cannot be found. `homedir()` trusts the HOME variable, which can be empty or
 * not a full path; the system's own user record is asked then.
 */
export function homeFolder(fromEnv = homedir(), fromSystem = () => userInfo().homedir) {
  if (path.isAbsolute(fromEnv)) return fromEnv;
  try {
    const home = fromSystem();
    return path.isAbsolute(home) ? home : null;
  } catch {
    return null; // some accounts have no user record, for example in a container
  }
}

/**
 * Why a file must not be read because of where it is, or null if its place is fine. `root` is the folder from
 * PACKFORAI_ALLOWED_DIRS that contains the file. Listing a protected folder, or one inside it, opens it; listing a
 * folder above it (such as the home folder) does not. All paths must be real paths.
 */
export function protectedPlace(file, home, root, platform = process.platform) {
  const parts = root === null ? file.split(platform === "win32" ? "\\" : "/") : (partsBelow(root, file, platform) ?? []);
  if (parts.some(startsWithDot)) return "hidden or inside a hidden folder (a name starting with a dot)";

  // Apps keep settings, sessions and keys here, for example the keys in Claude Desktop's own configuration.
  const folder = appDataFolder(platform);
  if (!folder) return null;
  const appData = `${withoutDataVolume(home, platform)}/${folder}`;
  const isBelow = (dir) => Boolean(partsBelow(dir, withoutDataVolume(file, platform), platform)?.length);
  // The folder also counts under other spellings that can open it (`spellingKey`), not only under its listed name.
  if (!isInsideInAnySpelling(appData, withoutDataVolume(file, platform), platform)) return null;
  // Ordinary documents live here too: iCloud Drive (with the iCloud folders of apps) and other cloud drives on macOS,
  // the temporary folder on Windows. These are still compared as plain names, so only their usual names open them.
  const open = platform === "darwin" ? ["Mobile Documents", "CloudStorage"] : ["Local/Temp"];
  if (open.some((dir) => isBelow(`${appData}/${dir}`))) return null;
  if (root !== null && isInsideInAnySpelling(appData, withoutDataVolume(root, platform), platform, true)) return null;
  return `inside the ${folder} folder, where apps keep their data`;
}

// The listed name of a folder is not always the only name in the list that opens it. On exFAT and FAT disks macOS lists
// a file whose name ends in U+F000 without that character, so a home folder can list `library` next to `Library`, and
// `library/...` then opens the real `Library`. A folder that cannot be listed leaves a name as it was typed, too. So the
// app data folder is compared the way such file systems compare names: without the characters that are not shown, up to
// the first private-use character from U+F000 to U+F0FF (on exFAT macOS opens a name as if it ended at U+F000 or
// U+F02A), in one form for accented letters and in one letter case. Upper case comes first, as in the tables those
// disks use. On a volume that tells letter case apart, a folder such as `~/library` therefore counts as app data as well.
function spellingKey(name) {
  return name
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[\uF000-\uF0FF].*$/su, "")
    .normalize("NFC")
    .toUpperCase()
    .toLowerCase();
}

/**
 * Whether `file` is inside `dir`, or is `dir` itself with `orSame`, when every name is compared by its `spellingKey`.
 * On Windows two names are also the same when their lower-case forms are, as `partsBelow` compares them there: the key
 * alone tells the two forms of the sharp s (U+00DF and U+1E9E) apart.
 */
function isInsideInAnySpelling(dir, file, platform, orSame = false) {
  const windows = platform === "win32";
  const flavor = windows ? path.win32 : path.posix;
  const names = (value) => flavor.normalize(value).split(flavor.sep).filter(Boolean);
  const same = (a, b) => spellingKey(a) === spellingKey(b) || (windows && a.toLowerCase() === b.toLowerCase());
  const dirNames = names(dir);
  const fileNames = names(file);
  return fileNames.length >= dirNames.length + (orSame ? 0 : 1) && dirNames.every((name, index) => same(name, fileNames[index]));
}

// Characters that are not shown do not count: some file systems (HFS+ on macOS) skip them when they look a name up, so
// a name with one in front of its dot opens the hidden file itself. U+F029 counts as a dot: on exFAT disks macOS writes
// it to the disk as one, so a new file with that name would be a hidden one. Paths are judged under the names their
// folders list (`underListedNames`), but a folder cannot always be listed and a new file is not listed yet.
function startsWithDot(name) {
  return /^[.\uF029]/.test(name.replace(/\p{Default_Ignorable_Code_Point}/gu, ""));
}

// macOS shows the same folders under a second name, which realpath() does not turn into the usual one.
function withoutDataVolume(file, platform) {
  return platform === "darwin" ? file.replace(/^\/System\/Volumes\/Data(?=\/)/, "") : file;
}

/** A name opens something that its folder does not list, under that name or any other, so no rule can be applied to it. */
export class NameNotListedError extends Error {}

// A system can open a folder or a file under more names than the one its folder lists: another letter case, another
// way to write an accented letter, a name with characters the file system skips. A real path does not always have the
// listed name: on exFAT and FAT disks macOS keeps the name as it was typed. The rules are about listed names, so a path
// is put under those names before it is judged, and that is the path that is opened.

/** The name under which `folder` lists the entry that `name` opens there. */
export async function listedName(folder, name) {
  const names = await readdir(folder);
  if (names.includes(name)) return name;
  // Listed under another name: found by what it is, not by what it is called.
  const wanted = await lstat(path.join(folder, name), { bigint: true });
  for (const other of wanted.ino ? names : []) {
    const stats = await lstat(path.join(folder, other), { bigint: true }).catch(() => null);
    if (stats && stats.ino === wanted.ino && stats.dev === wanted.dev) return other;
  }
  throw new NameNotListedError();
}

/** Whether `error` says that nothing is there: the path does not exist, or a part of it is not a folder. */
function isMissing(error) {
  return ["ENOENT", "ENOTDIR"].includes(error?.code);
}

/** `file`, a real path, with every part under the name its folder lists. */
export async function underListedNames(file) {
  const root = path.parse(file).root;
  let listed = root;
  for (const part of file.slice(root.length).split(path.sep).filter(Boolean)) {
    const name = await listedName(listed, part).catch((error) => {
      // A folder that may be passed through but not listed: its names cannot be compared, so this one stays as given.
      if (error?.code === "EACCES" || error?.code === "EPERM") return part;
      throw error;
    });
    listed = path.join(listed, name);
  }
  return listed;
}

/**
 * Why this tool must not touch `file` because of where it is, or null if its place is fine. The one place rule, for the
 * document that is read and for the file that is written. `file` must be a real path under the names its folders list
 * (`underListedNames`); it does not have to exist. `realPath` is the system's own, except in tests.
 * `allowedDirs` is the raw PACKFORAI_ALLOWED_DIRS value; unset or blank means no folder list. The answer is one of
 * `{ reason: "outside" }` (not in a listed folder), `{ reason: "no-home", variable }` and `{ reason: "protected", place }`.
 * `passingThrough` is for a link on the way to a file: it does not have to be in a listed folder itself, but outside
 * them no list opens its place either.
 */
export async function placeProblem(
  file,
  { allowedDirs, home = homeFolder(), platform = process.platform, passingThrough = false, realPath = realpath } = {}
) {
  const listedRealPath = async (entry) => underListedNames(await realPath(entry));
  // Without a folder list there is one candidate: no root.
  let roots = allowedDirs?.trim() ? await listedFoldersContaining(file, allowedDirs, platform, listedRealPath) : [null];
  if (!roots.length && !passingThrough) return { reason: "outside" };
  if (!roots.length) roots = [null];
  // The home folder under its listed names, like the file. One that does not exist holds no file, so it stays as given;
  // one that cannot be looked at, or cannot be put under those names, counts as not found.
  const realHome = home === null ? null : await listedRealPath(home).catch((error) => (isMissing(error) ? home : null));
  if (realHome === null && appDataFolder(platform)) {
    // Without the home folder, app data cannot be told apart from documents.
    return { reason: "no-home", variable: platform === "win32" ? "USERPROFILE" : "HOME" };
  }
  const problems = roots.map((root) => protectedPlace(file, realHome ?? "", root, platform));
  return problems.every((problem) => problem !== null) ? { reason: "protected", place: problems[0] } : null;
}

/**
 * Reads a local document after checking it. Every check on the file runs on its real path under the names its folders
 * list, so a symbolic link is judged by the file it points to and a name by what its folder calls it. `allowedDirs` is
 * the raw PACKFORAI_ALLOWED_DIRS value; unset or blank means no folder list. `realPath` is the system's own, except in
 * tests.
 */
export async function readLocalDocument(
  input,
  { allowedDirs, maxBytes = MAX_DOCUMENT_BYTES, home = homeFolder(), platform = process.platform, realPath = realpath } = {}
) {
  if (isWindowsNetworkPath(input, platform)) {
    throw new InputRejectedError("Network paths are not read. Use a mapped drive letter instead, such as Z:\\report.pdf.");
  }

  let file;
  try {
    file = await underListedNames(await realPath(path.resolve(input)));
  } catch (error) {
    if (error instanceof NameNotListedError) {
      throw new InputRejectedError(
        "The file could not be found in its folder under the name that was given, so it could not be checked and was " +
          "not read. Give the path with every name exactly as its folder lists it."
      );
    }
    throw new InputRejectedError("The file was not found or cannot be accessed. Check the path.");
  }

  const problem = await placeProblem(file, { allowedDirs, home, platform, realPath });
  if (problem?.reason === "outside") {
    throw new InputRejectedError(
      "This file is outside the folders listed in PACKFORAI_ALLOWED_DIRS, so it was not read. To allow it, the user " +
        "can add its folder to that setting (absolute folders; ~ is not expanded). " +
        LEAVE_TO_USER
    );
  }
  if (problem?.reason === "no-home") {
    // Nothing is read then.
    throw new InputRejectedError(
      `This computer's home folder could not be found (the ${problem.variable} variable is empty or not a full path), so the ` +
        `file could not be checked and was not read. Set ${problem.variable} to your home folder and try again.`
    );
  }
  if (problem) {
    throw new InputRejectedError(
      `This file is ${problem.place}, so it was not read. Such places often hold keys and settings. To allow it, ` +
        "the user can list the hidden or app data folder itself in PACKFORAI_ALLOWED_DIRS. That setting limits reading " +
        "and writing to only the folders it lists, so document folders must be listed there too. " +
        LEAVE_TO_USER
    );
  }

  if (!hasSupportedExtension(file)) {
    throw new InputRejectedError(`Unsupported file type. The input must be a ${SUPPORTED_TYPES_TEXT} file.`);
  }

  // Checked before opening, because opening a pipe or a device can block or have side effects.
  if (!(await lstat(file)).isFile()) throw notRegularFile();

  // From here on the open handle is used, so replacing the file with a link cannot redirect the read.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw notRegularFile();
    if (stats.size > maxBytes) throw new InputRejectedError(tooLargeMessage(maxBytes));

    // Reads at most the size that was checked, even if the file grows meanwhile.
    const buffer = Buffer.alloc(stats.size);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return { bytes: buffer.subarray(0, length), filename: path.basename(file) };
  } finally {
    await handle.close();
  }
}

async function listedFoldersContaining(file, allowedDirs, platform, listedRealPath) {
  const roots = [];
  for (const entry of allowedDirs.split(path.delimiter)) {
    const dir = entry.trim();
    if (!path.isAbsolute(dir)) continue;
    try {
      const root = await listedRealPath(dir);
      if (partsBelow(root, file, platform)?.length) roots.push(root);
    } catch {
      // A folder that does not exist, or that cannot be put under its listed names, allows nothing.
    }
  }
  return roots;
}

function notRegularFile() {
  return new InputRejectedError("The input must be a regular file, not a folder or a device.");
}
