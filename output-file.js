import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { homeFolder, isWindowsNetworkPath, LEAVE_TO_USER, placeProblem } from "./local-file.js";

/** An output file (-o) this tool refuses to write. The message is safe to print. */
export class OutputRejectedError extends Error {}

/**
 * Checks where the Markdown would be written and returns the real path to write to. The place rule is the one for the
 * document that is read (`placeProblem`), and it runs on the real path: an existing name is judged by the file it leads
 * to, a new one by its real folder. Meant to run before the document is read or uploaded, so a refusal costs nothing.
 * `allowedDirs` is the raw PACKFORAI_ALLOWED_DIRS value; unset or blank means no folder list.
 */
export async function resolveOutputFile(output, { allowedDirs, home = homeFolder(), platform = process.platform } = {}) {
  if (isWindowsNetworkPath(output, platform)) {
    throw new OutputRejectedError(
      "Network paths are not written to. For the output file (-o), use a mapped drive letter instead, such as Z:\\report.md."
    );
  }

  const given = path.resolve(output);
  let target;
  if (await isThere(given)) {
    try {
      target = await realpath(given);
    } catch {
      // The name exists but leads nowhere that can be checked. Writing would create the file the link names.
      throw new OutputRejectedError(
        "The output file (-o) is a link whose target was not found or cannot be accessed, so nothing was converted or " +
          "written. Give the file's own path."
      );
    }
    if ((await stat(target)).isDirectory()) {
      throw new OutputRejectedError("The output path (-o) is a folder. Give a file name, such as report.md.");
    }
  } else {
    target = path.join(await realFolder(path.dirname(given)), path.basename(given));
  }

  const problem = await placeProblem(target, { allowedDirs, home, platform });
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
      `The output file (-o) is ${problem.place}, so nothing was converted or written. Such places often hold keys and ` +
        "settings. To allow it, the user can list the hidden or app data folder itself in PACKFORAI_ALLOWED_DIRS. That " +
        "setting limits reading and writing to only the folders it lists, so document folders must be listed there too. " +
        LEAVE_TO_USER
    );
  }
  return target;
}

/**
 * Writes the Markdown to a path that `resolveOutputFile` returned. That path was a real one when it was checked, so its
 * last part is opened without following a link: a link put in its place meanwhile cannot redirect the write.
 */
export async function writeOutputFile(target, text) {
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

// Whether the name exists, as a file, a folder or a link (even one that leads nowhere).
async function isThere(file) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw folderNotFound(); // a file on the way, no access, a name the system does not take
  }
}

async function realFolder(dir) {
  try {
    const folder = await realpath(dir);
    if ((await stat(folder)).isDirectory()) return folder;
  } catch {
    // reported below
  }
  throw folderNotFound();
}

function folderNotFound() {
  return new OutputRejectedError("The folder for the output file (-o) was not found or cannot be accessed. Check the path.");
}
