// Builds omcode-<version>.vsix (a ZIP) from an allowlist of files, without vsce. The manifest carries what the
// VS Code Marketplace and Open VSX read from a vsce-built package: keywords, repository links, the license and the
// changelog. Relative links and images in README.md and CHANGELOG.md become absolute GitHub URLs at the release tag,
// since the docs and screenshots they point to are not in the package.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const repo = String(pkg.repository?.url ?? pkg.repository ?? "").match(/github\.com[/:]([^/]+\/[^/.]+)/)?.[1];
if (!repo) {
  console.error("package.json needs repository.url on github.com (README links are made absolute against it)");
  process.exit(1);
}
const tag = `v${pkg.version}`;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function walk(rel, filter = () => true) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return filter(rel) ? [rel] : [];
  const out = [];
  for (const name of fs.readdirSync(abs).sort()) out.push(...walk(path.posix.join(rel, name), filter));
  return out;
}

// LICENSE has no extension; like vsce, it is packaged as LICENSE.txt so it gets a content type
const PACKAGED_AS = { LICENSE: "LICENSE.txt" };
const files = [
  "package.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  ...walk("out/src", (f) => !f.endsWith(".map")),
  ...walk("media", (f) => !f.endsWith(".map")),
];
for (const f of files.slice(0, 4).concat(["out/src/extension.js", "media/out/webview/main.js", "media/chat.css", "media/omcode.svg"])) {
  if (!fs.existsSync(path.join(root, f))) {
    console.error(`missing ${f} (run make compile first)`);
    process.exit(1);
  }
}
const packaged = (f) => PACKAGED_AS[f] ?? f;

// ](target) and src="target" that are relative: images to raw files, links to the blob view, both at the tag
function absolutize(md) {
  const rel = (t) => !/^([a-z][a-z0-9+.-]*:|#|\/)/i.test(t);
  const url = (t, image) => {
    const p = t.replace(/^\.\//, "");
    return image ? `https://raw.githubusercontent.com/${repo}/${tag}/${p}` : `https://github.com/${repo}/blob/${tag}/${p}`;
  };
  return md
    .replace(/(!?)\[([^\]\n]*)\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g, (m, bang, text, t, title) =>
      rel(t) ? `${bang}[${text}](${url(t, bang === "!")}${title})` : m)
    .replace(/(<img\b[^>]*?\bsrc=")([^"]+)"/g, (m, pre, t) => (rel(t) ? `${pre}${url(t, true)}"` : m));
}
const read = (f) => {
  const data = fs.readFileSync(path.join(root, f));
  return f === "README.md" || f === "CHANGELOG.md" ? Buffer.from(absolutize(data.toString("utf8"))) : data;
};

const MIME = {
  json: "application/json",
  js: "application/javascript",
  css: "text/css",
  md: "text/markdown",
  png: "image/png",
  svg: "image/svg+xml",
  txt: "text/plain",
  xml: "text/xml",
  vsixmanifest: "text/xml",
};
const exts = new Set(files.map((f) => path.extname(packaged(f)).slice(1)).filter(Boolean));
exts.add("vsixmanifest");
exts.add("xml");
for (const e of exts) if (!MIME[e]) {
  console.error(`no MIME type for .${e}`);
  process.exit(1);
}
const contentTypes =
  `<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  [...exts].sort().map((e) => `<Default Extension=".${e}" ContentType="${MIME[e]}"/>`).join("") +
  `</Types>\n`;

const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${esc(pkg.name)}" Version="${esc(pkg.version)}" Publisher="${esc(pkg.publisher)}"/>
    <DisplayName>${esc(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${esc(pkg.description)}</Description>
    <Tags>${esc((pkg.keywords ?? []).join(","))}</Tags>
    <Categories>${esc(pkg.categories.join(","))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${esc(pkg.engines.vscode)}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${esc(pkg.extensionKind.join(","))}"/>
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value=""/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="https://github.com/${esc(repo)}.git"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Getting Started" Value="https://github.com/${esc(repo)}.git"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="https://github.com/${esc(repo)}.git"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="${esc(pkg.bugs?.url ?? `https://github.com/${repo}/issues`)}"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Learn" Value="${esc(pkg.homepage ?? `https://github.com/${repo}#readme`)}"/>${pkg.galleryBanner?.color ? `
      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="${esc(pkg.galleryBanner.color)}"/>` : ""}${pkg.galleryBanner?.theme ? `
      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="${esc(pkg.galleryBanner.theme)}"/>` : ""}
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true"/>
      <Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free"/>
    </Properties>
    <License>extension/LICENSE.txt</License>${pkg.icon ? `\n    <Icon>extension/${esc(pkg.icon)}</Icon>` : ""}
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true"/>${pkg.icon ? `\n    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${esc(pkg.icon)}" Addressable="true"/>` : ""}
  </Assets>
</PackageManifest>
`;

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const entries = [
  { name: "[Content_Types].xml", data: Buffer.from(contentTypes) },
  { name: "extension.vsixmanifest", data: Buffer.from(manifest) },
  ...files.map((f) => ({ name: `extension/${packaged(f)}`, data: read(f) })),
];

// fixed DOS timestamp (1980-01-01 00:00) so archives are reproducible
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;
const locals = [];
const centrals = [];
let offset = 0;
for (const e of entries) {
  const name = Buffer.from(e.name, "utf8");
  const deflated = zlib.deflateRawSync(e.data, { level: 9 });
  const crc = crc32(e.data);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(0x0800, 6); // UTF-8 names
  lh.writeUInt16LE(8, 8);
  lh.writeUInt16LE(DOS_TIME, 10);
  lh.writeUInt16LE(DOS_DATE, 12);
  lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(deflated.length, 18);
  lh.writeUInt32LE(e.data.length, 22);
  lh.writeUInt16LE(name.length, 26);
  lh.writeUInt16LE(0, 28);
  locals.push(lh, name, deflated);
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0);
  ch.writeUInt16LE(20, 4);
  ch.writeUInt16LE(20, 6);
  ch.writeUInt16LE(0x0800, 8);
  ch.writeUInt16LE(8, 10);
  ch.writeUInt16LE(DOS_TIME, 12);
  ch.writeUInt16LE(DOS_DATE, 14);
  ch.writeUInt32LE(crc, 16);
  ch.writeUInt32LE(deflated.length, 20);
  ch.writeUInt32LE(e.data.length, 24);
  ch.writeUInt16LE(name.length, 28);
  ch.writeUInt32LE(offset, 42);
  centrals.push(ch, name);
  offset += lh.length + name.length + deflated.length;
}
const central = Buffer.concat(centrals);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(entries.length, 8);
end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(central.length, 12);
end.writeUInt32LE(offset, 16);

const out = path.join(root, "dist", `${pkg.name}-${pkg.version}.vsix`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.concat([...locals, central, end]));
console.log(`dist/${path.basename(out)}: ${entries.length} entries`);
