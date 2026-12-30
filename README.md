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
- `PACKFORAI_ALLOWED_DIRS` (optional) — only read files in these folders. See [Security](#security).

## Security

This tool runs on your computer with your permissions. The file you name, or the document downloaded from the URL you give, is **uploaded to PackForAI** for conversion. Don't convert documents you are not willing to send to PackForAI.

Scripts and AI assistants can run this command too, and an assistant can be misled by instructions hidden in a page or document it reads. To limit what such instructions could reach through this tool, it checks each input first. If a check fails, it uploads nothing, prints the reason to stderr and exits with code 1.

**Local files**

- Only `.pdf`, `.docx`, `.pptx`, `.xlsx`, `.csv` and `.json` files, up to 50 MB (your plan's own limits still apply).
- Only regular files. Symbolic links are followed first, and the checks apply to the real file.
- Hidden files, and files inside hidden folders (names starting with a dot, such as `~/.aws`), are refused.
- Files in the folders where apps keep their data are refused: `~/Library` on macOS and `AppData` in your Windows user folder. Three folders inside them stay readable, because ordinary documents live there: `~/Library/Mobile Documents` (iCloud Drive, including the iCloud folders of individual apps), `~/Library/CloudStorage` (other cloud drives) and `AppData\Local\Temp` (the Windows temporary folder).
- On Windows, network paths such as `\\server\share\report.pdf` are refused. Use a mapped drive letter instead.
- To limit the tool to certain folders, set `PACKFORAI_ALLOWED_DIRS` to a list of absolute folders, separated by `:` on macOS and Linux or `;` on Windows (`~` is not expanded). Files outside them are refused.
- Hidden and app data folders stay refused inside the folders you list. If you list your home folder, `~/.aws` is still refused. To allow such a folder, list that folder itself, and list your document folders too, because only listed folders can be read.

```bash
export PACKFORAI_ALLOWED_DIRS="/Users/you/Documents:/Users/you/Downloads"
```

**URLs**

- Only `https://`, without a user name or password in the URL.
- Only public internet addresses. Local, private-network and other reserved addresses are refused, including names that resolve to them. The check applies to the address the connection actually uses.
- At most 3 redirects, each checked in the same way, with a limit of 50 MB and 2 minutes.

There is no option to skip these checks. They cover only what this tool reads and downloads: whoever writes the whole command line can also set `PACKFORAI_ALLOWED_DIRS` in it, or use other programs.

These checks reduce the risk; they do not remove it. A sensitive document with an allowed file type in an ordinary folder can still be converted, so review the commands an assistant wants to run before you approve them, and set `PACKFORAI_ALLOWED_DIRS` if you want a tighter limit.

## Links

- Website: [packforai.com](https://packforai.com) · Docs: [packforai.com/docs](https://packforai.com/docs)

## License

MIT
