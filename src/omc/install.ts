// Installs omc when there is none, so installing the extension is all a user has to do: the release OMCode is tested
// against, downloaded from GitHub, checked against the sha256 pinned here, and put where omc's own installer puts it, so
// the terminal and `omc update` share it. install.sh does the same from a shell (scripts/ci.sh test checks they agree).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { MIN_OMC_VERSION, omcInstallPath, omcVersion } from "./launcher";

export interface OmcAsset {
  /** archive name; the binary is in a folder named after it */
  file: string;
  sha256: string;
}

const SHA256: Record<string, string> = {
  "linux-x86_64.tar.gz": "194fe4b742fabe26073b1715f7c9cb090319054acc9d4edc0ea4beaeb8bb8ac6",
  "linux-arm64.tar.gz": "4bd5167e8a4aa78336887f546c0f8d3596a5e645f44fd4ad7f455db9f29fa918",
  "macos-arm64.tar.gz": "2ad018d1c252a49bef789701d3b248520ad4181e2d515373e05e0ce53c63035b",
  "windows-x86_64.zip": "099a7c688c0b3a2c3365455a643c7cf4bd613aad1b664b52daef5e5f3cad58c7",
};

/** The archive for this machine, or undefined when omc has no prebuilt binary for it. */
export function omcAsset(platform: string = process.platform, arch: string = process.arch, cpu: string = os.cpus()[0]?.model ?? ""): OmcAsset | undefined {
  let target: string | undefined;
  if (platform === "linux") target = arch === "arm64" ? "linux-arm64.tar.gz" : arch === "x64" ? "linux-x86_64.tar.gz" : undefined;
  // an Intel build of VS Code on Apple silicon reports x64
  else if (platform === "darwin") target = arch === "arm64" || cpu.startsWith("Apple") ? "macos-arm64.tar.gz" : undefined;
  // Windows on Arm runs x64 programs
  else if (platform === "win32") target = arch === "x64" || arch === "arm64" ? "windows-x86_64.zip" : undefined;
  return target ? { file: `omc-${MIN_OMC_VERSION}-${target}`, sha256: SHA256[target] } : undefined;
}

const STALL_MS = 60_000;

async function download(url: string, onProgress: (percent: number) => void): Promise<Buffer> {
  const abort = new AbortController();
  let timer = setTimeout(() => abort.abort(), STALL_MS);
  try {
    const r = await fetch(url, { signal: abort.signal });
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status} for ${url}`);
    const total = Number(r.headers.get("content-length"));
    const chunks: Uint8Array[] = [];
    let got = 0;
    for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(), STALL_MS);
      chunks.push(c);
      got += c.length;
      if (total) onProgress(Math.floor((got * 100) / total));
    }
    return Buffer.concat(chunks);
  } catch (e) {
    if (abort.signal.aborted) throw new Error(`no answer from ${new URL(url).host} for ${STALL_MS / 1000} s`);
    // fetch says only "fetch failed"; the reason is the cause
    const cause = (e as Error).cause;
    throw cause instanceof Error ? new Error(`${cause.message} (${url})`) : e;
  } finally {
    clearTimeout(timer);
  }
}

// Both readers see only archives whose hash matched, so they handle the format omc's releases use and nothing more.

/** One file of a .tar.gz. */
async function fromTarGz(archive: Buffer, name: string): Promise<Buffer> {
  const tar = await promisify<Buffer, Buffer>(zlib.gunzip)(archive);
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const entry = tar.toString("utf8", at, tar.indexOf(0, at));
    const size = parseInt(tar.toString("latin1", at + 124, at + 136), 8);
    if (entry === name) return tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`no ${name} in the archive`);
}

/** One deflated file of a .zip, found through the central directory. */
async function fromZip(archive: Buffer, name: string): Promise<Buffer> {
  const end = archive.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  let at = end < 0 ? archive.length : archive.readUInt32LE(end + 16);
  while (at + 46 <= end && archive.readUInt32LE(at) === 0x02014b50) {
    const nameLength = archive.readUInt16LE(at + 28);
    if (archive.toString("utf8", at + 46, at + 46 + nameLength) === name) {
      const local = archive.readUInt32LE(at + 42);
      const data = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
      return promisify<Buffer, Buffer>(zlib.inflateRaw)(archive.subarray(data, data + archive.readUInt32LE(at + 20)));
    }
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  throw new Error(`no ${name} in the archive`);
}

/** Downloads and installs omc; returns its path. Nothing is written unless the archive matches its hash. */
export async function installOmc(
  onProgress: (percent: number) => void = () => {},
  dest: string = omcInstallPath(),
  asset: OmcAsset | undefined = omcAsset(),
  releases = "https://github.com/buzzer-re/Oh-My-C/releases/download",
): Promise<string> {
  if (!asset) throw new Error(`omc has no prebuilt binary for ${process.platform} ${process.arch}; see https://github.com/buzzer-re/Oh-My-C#installing`);
  const archive = await download(`${releases}/v${MIN_OMC_VERSION}/${asset.file}`, onProgress);
  const got = createHash("sha256").update(archive).digest("hex");
  if (got !== asset.sha256) throw new Error(`${asset.file} does not match its pinned sha256 (got ${got}); nothing was installed`);
  const zip = asset.file.endsWith(".zip");
  const folder = asset.file.replace(/\.(?:zip|tar\.gz)$/, "");
  const binary = zip ? await fromZip(archive, `${folder}/omc.exe`) : await fromTarGz(archive, `${folder}/omc`);

  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const tmp = path.join(path.dirname(dest), `.omc-new-${process.pid}${path.extname(dest)}`);
  try {
    await fs.promises.writeFile(tmp, binary, { mode: 0o755 });
    if ((await omcVersion(tmp)) !== MIN_OMC_VERSION)
      throw new Error(`omc ${MIN_OMC_VERSION} does not run on this system${process.platform === "linux" ? " (it needs glibc 2.35 or newer and OpenSSL 3)" : ""}`);
    // another window may have installed it meanwhile, and Windows does not replace a running program
    if (!fs.existsSync(dest)) await fs.promises.rename(tmp, dest);
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
  return dest;
}
