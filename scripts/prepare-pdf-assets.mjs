import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packageRoot = join(root, "node_modules/pdfjs-dist");
const target = join(root, "public/pdfjs");
const version = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
const stamp = join(target, "version.txt");
if (existsSync(stamp) && readFileSync(stamp, "utf8") === version
  && existsSync(join(target, "cmaps/Adobe-GB1-UCS2.bcmap"))
  && existsSync(join(target, "standard_fonts/LiberationSans-Regular.ttf"))) process.exit(0);

mkdirSync(target, { recursive: true });
for (const name of ["cmaps", "standard_fonts", "LICENSE"]) {
  cpSync(join(packageRoot, name), join(target, name), { recursive: true });
}
writeFileSync(stamp, version);
console.log(`Prepared local PDF.js ${version} fonts and character maps.`);
