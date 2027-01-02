# packforai-cli

Convert **PDF, DOCX, PPTX, XLSX, CSV and JSON** into clean, compact, AI-ready Markdown from your terminal. Powered by [PackForAI](https://packforai.com).

## Install

Run without installing:

```bash
export PACKFORAI_API_KEY="your_key"   # from https://packforai.com/account (any plan)
npx packforai-cli report.pdf
```

Or install globally:

```bash
npm install -g packforai-cli
packforai report.pdf
```

## Usage

```
packforai <file-or-url> [options]

Options:
  --ocr           Force OCR for scanned / image-only PDFs (paid plans: Pro, Scale, Day Pass).
  --full          Return the full document.md instead of the compact version.
  -o, --out FILE  Write the Markdown to FILE instead of stdout.
  -h, --help      Show help.
```

The input is a local PDF, DOCX, PPTX, XLSX, CSV or JSON file, or the public `https://` URL of one. `http://` URLs are refused. See [Security](#security) for what else is refused.

### Examples

```bash
packforai report.pdf                          # print clean Markdown
packforai https://example.com/spec.docx -o spec.md
packforai scan.pdf --ocr                      # OCR a scanned PDF
packforai data.xlsx --full > data.md          # full spreadsheet tables
```

Markdown goes to stdout (so you can pipe it), progress and the token comparison go to stderr.

## Config

- `PACKFORAI_API_KEY` (required) — your PackForAI API key. Create one at [packforai.com/account](https://packforai.com/account). Every plan includes API access; the free plan allows 3 conversions a day.
- `PACKFORAI_BASE_URL` (optional) — override the API base.
- `PACKFORAI_ALLOWED_DIRS` (optional) — only read and write files in these folders. See [Security](#security).

## Security

This tool runs on your computer with your permissions. The file you name, or the document downloaded from the URL you give, is **uploaded to PackForAI** for conversion. Don't convert documents you are not willing to send to PackForAI.

Scripts and AI assistants can run this command too, and an assistant can be misled by instructions hidden in a page or document it reads. To limit what such instructions could reach through this tool, it checks each input, and the file named with `-o`, first. If a check fails, it uploads nothing, writes nothing, prints the reason to stderr and exits with code 1.

**Local files**

- Only `.pdf`, `.docx`, `.pptx`, `.xlsx`, `.csv` and `.json` files, up to 50 MB (your plan's own limits still apply).
- Only regular files. Symbolic links are followed first, and the checks apply to the real file.
- Hidden files, and files inside hidden folders (names starting with a dot, such as `~/.aws`), are refused.
- Files in the folders where apps keep their data are refused: `~/Library` on macOS and `AppData` in your Windows user folder. Three folders inside them stay readable, because ordinary documents live there: `~/Library/Mobile Documents` (iCloud Drive, including the iCloud folders of individual apps), `~/Library/CloudStorage` (other cloud drives) and `AppData\Local\Temp` (the Windows temporary folder).
- On Windows, network paths such as `\\server\share\report.pdf` are refused. Use a mapped drive letter instead.
- To limit the tool to certain folders, set `PACKFORAI_ALLOWED_DIRS` to a list of absolute folders, separated by `:` on macOS and Linux or `;` on Windows (`~` is not expanded). Files outside them are refused.
- Hidden and app data folders stay refused inside the folders you list. If you list your home folder, `~/.aws` is still refused. To allow such a folder, list that folder itself, and list your document folders too, because only listed folders can be read or written.

```bash
export PACKFORAI_ALLOWED_DIRS="/Users/you/Documents:/Users/you/Downloads"
```

**How names are checked**

- Before a path is judged, each folder and file name on its real path is replaced by the name its own folder lists for it. The rules above apply to that path, and that path is the one that is read or written. The home folder and the folders in `PACKFORAI_ALLOWED_DIRS` are treated the same way.
- An input file is named as its folder lists it, in the `Converting "…"` line and in the upload. If you pass `REPORT.PDF` and the folder lists `report.pdf`, the name is `report.pdf`.
- If a name opens something that its folder does not list under any name, the path is refused.
- A name also counts as hidden when its dot comes after characters that are not shown (such as a byte order mark or a zero-width non-joiner), or when it starts with the character U+F029, which macOS takes for a dot on exFAT disks.
- The app data folder is also recognised when its name, or the name of a folder above it, is written in another letter case, with characters that are not shown, or followed by a private-use character from U+F000 to U+F0FF.
- On a macOS volume that tells upper and lower case apart, a folder in the home folder whose name differs from `Library` only in letter case (such as `library`) therefore counts as app data. To read from it or write to it, list that folder in `PACKFORAI_ALLOWED_DIRS`, and list your document folders there too.
- A folder in `PACKFORAI_ALLOWED_DIRS` whose path cannot be matched with what its folders list allows nothing.
- On macOS and Windows, if the home folder cannot be checked (for example, a folder above it does not let you pass through, or the disk returns an error), local files are refused with the message that the home folder could not be found.
- For an input file or a new `-o` file, if a folder on the way cannot be listed (you may pass through it but not see its contents), the names in it are taken as they were given, and the rules apply to them as written. An existing `-o` file in a folder that cannot be listed is refused.

We tested these name checks on macOS 27 with APFS, HFS+, exFAT and FAT32 disk images; those trials are not part of the automated tests. The automated tests run on Linux, macOS and Windows with Node.js 18, 20, 22 and 24, on machines hosted by GitHub; not every test runs on every system. On Linux and Windows we did not test exFAT, FAT32 or any disk format other than the one on GitHub's machines. We did not test network disks on any system.

**URLs**

- Only `https://`, without a user name or password in the URL.
- Only public internet addresses. Local, private-network and other reserved addresses are refused, including names that resolve to them. The check applies to the address the connection actually uses.
- At most 3 redirects, each checked in the same way, with a limit of 50 MB and 2 minutes.

**Output file (`-o`)**

- The file named with `-o` follows the same place rules as a local input file. It is refused if it is hidden or inside a hidden folder (such as `~/.zshrc` or `.git/config`), if it is in an app data folder (with the same three exceptions), if it is a Windows network path, or if it is outside the folders in `PACKFORAI_ALLOWED_DIRS` when that is set.
- Symbolic links are followed, and the rules apply to the real file. The hidden and app data rules also apply to every link on the way to it: a link in a hidden or app data folder is refused even if it leads to a file in an ordinary folder. A link to a file that does not exist is refused too.
- The output file is checked before the document is read, downloaded or uploaded, so a refused output file uses no conversion. It is checked again just before it is written; if it is refused at that point, nothing is written, but the document has already been uploaded and converted.
- The file is written under the listed folder names. If you pass `-o DOCS/new.md` and the folder is listed as `docs`, the file is written as `docs/new.md`.
- A new `-o` file has no listed name yet, so its own name is checked as you wrote it. It is refused if the name has a private-use character from U+F000 to U+F0FF, because some disks list a name without some of these characters (U+F000, for example), like the name of another file. This rule does not change how an existing `-o` file is handled.
- Apart from that, the rules are about the place only. Any file type is accepted, and an existing file in an ordinary folder is overwritten.

There is no option to skip these checks. They cover only what this tool reads, downloads and writes with `-o`: whoever writes the whole command line can also set `PACKFORAI_ALLOWED_DIRS` in it, redirect the output to any file with `>`, or use other programs.

These checks reduce the risk; they do not remove it. A sensitive document with an allowed file type in an ordinary folder can still be converted, and a file in an ordinary folder can still be overwritten with `-o`, so review the commands an assistant wants to run before you approve them, and set `PACKFORAI_ALLOWED_DIRS` if you want a tighter limit.

## Links

- Website: [packforai.com](https://packforai.com) · Docs: [packforai.com/docs](https://packforai.com/docs)

## License

MIT
