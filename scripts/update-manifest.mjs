#!/usr/bin/env node
// 生成更新签名密钥、给安装包签名并写入更新清单（2.0 I5）。格式与 src-tauri/src/updater.rs 一致。
//
//   node scripts/update-manifest.mjs keygen <目录>
//     生成 Ed25519 私钥 <目录>/oneomi-update.key（只有本人可读），并打印公钥。
//     构建时把公钥设为 ONEOMI_UPDATE_PUBKEY，把清单地址设为 ONEOMI_UPDATE_URL。私钥不得提交到仓库。
//
//   node scripts/update-manifest.mjs sign --key <私钥> --version 2.0.1 --platform darwin-aarch64 \
//     --file <安装包> --url https://…/安装包 [--manifest latest.json] [--notes "更新说明"]
//     计算字节数与 SHA-256，签名后写进清单；同一版本的其他平台条目保留，版本变了就换成新清单。
//
// 平台名：darwin-aarch64、darwin-x86_64、windows-x86_64、windows-aarch64。

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SIGNATURE_DOMAIN = "oneomi-update-v1";
export const PLATFORMS = ["darwin-aarch64", "darwin-x86_64", "windows-x86_64", "windows-aarch64"];

export function signedMessage(platform, version, size, sha256) {
  return `${SIGNATURE_DOMAIN}\n${platform}\n${version}\n${size}\n${sha256}\n`;
}

/** 32 字节原始公钥的 base64，即 ONEOMI_UPDATE_PUBKEY。 */
export function publicKeyBase64(privateKey) {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  return Buffer.from(jwk.x, "base64url").toString("base64");
}

export function signAsset(privateKey, { platform, version, url, bytes }) {
  if (!PLATFORMS.includes(platform)) throw new Error(`未知平台：${platform}`);
  if (!/^https:\/\//.test(url)) throw new Error("下载地址必须是 https");
  if (!/^v?\d+(\.\d+){0,3}(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`版本号无效：${version}`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const size = bytes.length;
  const signature = sign(null, Buffer.from(signedMessage(platform, version, size, sha256)), privateKey).toString("base64");
  return { url, size, sha256, signature };
}

/** 把一个平台的条目并进清单。版本变了就从新清单开始，旧版本的条目不留。 */
export function mergeManifest(existing, { version, notes, pubDate, platform, asset }) {
  const base = existing && existing.version === version ? existing : { version, platforms: {} };
  return {
    version,
    notes: notes ?? base.notes ?? "",
    pubDate: pubDate ?? base.pubDate ?? new Date().toISOString().slice(0, 10),
    platforms: { ...base.platforms, [platform]: asset },
  };
}

function args(list) {
  const out = {};
  for (let i = 0; i < list.length; i += 1) {
    if (!list[i].startsWith("--")) throw new Error(`无法识别的参数：${list[i]}`);
    out[list[i].slice(2)] = list[i + 1];
    i += 1;
  }
  return out;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === "keygen") {
    const dir = rest[0];
    if (!dir) throw new Error("用法：keygen <目录>");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "oneomi-update.key");
    if (existsSync(file)) throw new Error(`${file} 已存在，不覆盖`);
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
    chmodSync(file, 0o600);
    console.log(`私钥：${file}（不得提交到仓库）`);
    console.log(`ONEOMI_UPDATE_PUBKEY=${publicKeyBase64(privateKey)}`);
    return;
  }
  if (command === "sign") {
    const options = args(rest);
    for (const name of ["key", "version", "platform", "file", "url"]) {
      if (!options[name]) throw new Error(`缺少 --${name}`);
    }
    const privateKey = createPrivateKey(readFileSync(options.key));
    const asset = signAsset(privateKey, { platform: options.platform, version: options.version, url: options.url, bytes: readFileSync(options.file) });
    const existing = options.manifest && existsSync(options.manifest) ? JSON.parse(readFileSync(options.manifest, "utf8")) : null;
    const manifest = mergeManifest(existing, { version: options.version, notes: options.notes, platform: options.platform, asset });
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    if (options.manifest) writeFileSync(options.manifest, text);
    else process.stdout.write(text);
    return;
  }
  throw new Error("用法：keygen <目录> | sign --key … --version … --platform … --file … --url … [--manifest …] [--notes …]");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
