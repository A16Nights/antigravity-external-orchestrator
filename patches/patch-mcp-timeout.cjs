#!/usr/bin/env node
"use strict";

/**
 * Antigravity MCP 工具调用超时放宽补丁（默认 180s -> 600s）
 *
 * 原理（跨版本自适应定位，不写死固定偏移）：
 *   1. 解析 PE64 节表，定位唯一报错字符串：
 *        "MCP tool call to server %q timed out after %s"
 *   2. 扫描 .text 段，定位引用该字符串 RVA 的唯一 RIP-relative LEA 指令（xref）。
 *   3. 在 [xref - 0x800, xref] 窗口内，精确定位 2 条 mov reg, imm64 指令：
 *        - 第一条：传给 context.WithTimeout 的真实超时值（time.Duration, ns）
 *        - 第二条：格式化超时报错文案用的 time.Duration（ns）
 *   4. 仅原地修改这 2 个 8 字节 int64 立即数（共 16 字节），不改变文件长度与 PE 结构。
 *
 * 用法：
 *   node patch-mcp-timeout.cjs --check   [--resources <dir>] [--target <exe>] [--timeout 600]
 *   node patch-mcp-timeout.cjs --apply   [--resources <dir>] [--target <exe>] [--timeout 600] [--no-backup]
 *   node patch-mcp-timeout.cjs --restore [--resources <dir>] [--target <exe>]
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const ORIGINAL_TIMEOUT_SEC = 180;
const DEFAULT_TARGET_TIMEOUT_SEC = 600;
const NS_PER_SEC = 1000000000n;
const ANCHOR_STR = "MCP tool call to server %q timed out after %s";
const SEARCH_BACK_WINDOW = 0x800;

function parseArgs(argv) {
  const opts = {
    mode: "check",
    resources: path.join(process.env.LOCALAPPDATA || "", "Programs", "antigravity", "resources"),
    target: "",
    timeoutSec: DEFAULT_TARGET_TIMEOUT_SEC,
    noBackup: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") opts.mode = "check";
    else if (a === "--apply") opts.mode = "apply";
    else if (a === "--restore") opts.mode = "restore";
    else if (a === "--no-backup") opts.noBackup = true;
    else if (a === "--resources" || a === "--target" || a === "--timeout") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        throw new Error(`选项 ${a} 缺少必填参数值`);
      }
      const v = argv[++i];
      if (a === "--resources") opts.resources = v;
      else if (a === "--target") opts.target = v;
      else opts.timeoutSec = Number(v);
    } else {
      throw new Error(`未识别的参数：${a}（请查阅脚本头部用法说明）`);
    }
  }
  if (!opts.target) {
    opts.target = path.join(opts.resources, "bin", "language_server.exe");
  }
  if (!Number.isInteger(opts.timeoutSec) || opts.timeoutSec < 60 || opts.timeoutSec > 3600) {
    throw new Error(`--timeout 必须是 60~3600 之间的整数秒，当前值：${opts.timeoutSec}`);
  }
  return opts;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex").toUpperCase();
}

function parsePeSections(buf) {
  if (buf.length < 0x100 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error("目标文件不是有效的 PE 可执行文件（缺少 MZ 头）");
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff + 24 >= buf.length || buf.readUInt32LE(peOff) !== 0x00004550) {
    throw new Error("目标文件不是有效的 PE 可执行文件（缺少 PE 签名）");
  }
  const magic = buf.readUInt16LE(peOff + 24);
  if (magic !== 0x20b) {
    throw new Error(`仅支持 Windows PE64 / x64 可执行文件（Optional Header magic=0x${magic.toString(16)}，期望 0x20b）`);
  }
  const numSec = buf.readUInt16LE(peOff + 6);
  const optSize = buf.readUInt16LE(peOff + 20);
  const secStart = peOff + 24 + optSize;
  if (secStart + numSec * 40 > buf.length) {
    throw new Error("PE 节表越界（节表范围超出文件长度），文件可能已损坏");
  }
  const sections = [];
  for (let i = 0; i < numSec; i++) {
    const o = secStart + i * 40;
    const name = buf.subarray(o, o + 8).toString("utf8").replace(/\0+$/, "");
    const vSize = buf.readUInt32LE(o + 8);
    const vAddr = buf.readUInt32LE(o + 12);
    const rSize = buf.readUInt32LE(o + 16);
    const rPtr = buf.readUInt32LE(o + 20);
    sections.push({ name, vSize, vAddr, rSize, rPtr });
  }
  return sections;
}

function fileOffToRva(sections, off) {
  for (const s of sections) {
    if (off >= s.rPtr && off < s.rPtr + s.rSize) {
      return s.vAddr + (off - s.rPtr);
    }
  }
  return -1;
}

function findAllBuffers(buf, needle) {
  const hits = [];
  let idx = 0;
  while ((idx = buf.indexOf(needle, idx)) !== -1) {
    hits.push(idx);
    idx += needle.length;
    if (hits.length > 10) break;
  }
  return hits;
}

function locateTimeoutSites(buf) {
  const sections = parsePeSections(buf);
  const textSec = sections.find((s) => s.name === ".text");
  if (!textSec) {
    throw new Error("未在 PE 节表中找到 .text 代码段");
  }

  const strHits = findAllBuffers(buf, Buffer.from(ANCHOR_STR, "utf8"));
  if (strHits.length !== 1) {
    throw new Error(`锚点字符串匹配数异常（期望 1，实际 ${strHits.length}），拒绝盲改`);
  }
  const strOff = strHits[0];
  const strRva = fileOffToRva(sections, strOff);
  if (strRva < 0) {
    throw new Error(`无法将字符串偏移 0x${strOff.toString(16)} 映射到 PE RVA`);
  }

  const xrefs = [];
  const textEnd = textSec.rPtr + textSec.rSize - 7;
  for (let i = textSec.rPtr; i < textEnd; i++) {
    const b0 = buf[i];
    const b1 = buf[i + 1];
    const b2 = buf[i + 2];
    if ((b0 === 0x48 || b0 === 0x4c) && b1 === 0x8d && (b2 & 0xc7) === 0x05) {
      const disp = buf.readInt32LE(i + 3);
      const nextRva = fileOffToRva(sections, i + 7);
      if (nextRva + disp === strRva) {
        xrefs.push(i);
      }
    }
  }
  if (xrefs.length !== 1) {
    throw new Error(`锚点字符串 LEA 交叉引用数异常（期望 1，实际 ${xrefs.length}），拒绝盲改`);
  }

  const xref = xrefs[0];
  const winStart = Math.max(textSec.rPtr, xref - SEARCH_BACK_WINDOW);
  const sites = [];
  for (let j = winStart; j < xref - 9; j++) {
    const c0 = buf[j];
    const c1 = buf[j + 1];
    // x64 mov r64, imm64: REX.W (0x48 / 0x49) + (0xB8..0xBF) + imm64
    if ((c0 === 0x48 || c0 === 0x49) && c1 >= 0xb8 && c1 <= 0xbf) {
      const imm = buf.readBigInt64LE(j + 2);
      if (imm >= 60n * NS_PER_SEC && imm <= 3600n * NS_PER_SEC && imm % NS_PER_SEC === 0n) {
        sites.push({
          instrOff: j,
          immOff: j + 2,
          valueNs: imm,
          valueSec: Number(imm / NS_PER_SEC)
        });
      }
    }
  }

  if (sites.length !== 2) {
    throw new Error(`MCP 超时立即数命中数量异常（期望 2，实际 ${sites.length}），拒绝盲改`);
  }
  if (sites[0].valueSec !== sites[1].valueSec) {
    throw new Error(`两处超时立即数不一致（${sites[0].valueSec}s vs ${sites[1].valueSec}s），拒绝盲改`);
  }

  return {
    strOff,
    strRva,
    xref,
    sites,
    currentSec: sites[0].valueSec
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.target)) {
    console.error(`[错误] 未找到目标文件：${opts.target}`);
    process.exit(1);
  }

  const buf = fs.readFileSync(opts.target);
  const beforeHash = sha256(buf);
  const info = locateTimeoutSites(buf);
  const offsLabel = info.sites.map((s) => `0x${s.immOff.toString(16)}`).join(", ");

  if (opts.mode === "check") {
    const state =
      info.currentSec === opts.timeoutSec
        ? `已注入 (${info.currentSec}s)`
        : info.currentSec === ORIGINAL_TIMEOUT_SEC
          ? `原版未注入 (${info.currentSec}s -> 待改为 ${opts.timeoutSec}s)`
          : `已修改为自定义值 (${info.currentSec}s)`;
    console.log(`  [OK] MCP 工具调用超时定位命中（xref=0x${info.xref.toString(16)}, imm=[${offsLabel}]），当前状态：${state}`);
    return;
  }

  const targetSec = opts.mode === "restore" ? ORIGINAL_TIMEOUT_SEC : opts.timeoutSec;
  if (info.currentSec === targetSec) {
    console.log(`  [OK] language_server.exe MCP 超时已是 ${targetSec}s（imm=[${offsLabel}]），无需重复写入。`);
    return;
  }

  const bakPath = `${opts.target}.bak-mcp-timeout`;
  if (opts.mode === "apply" && !opts.noBackup && !fs.existsSync(bakPath) && info.currentSec === ORIGINAL_TIMEOUT_SEC) {
    fs.copyFileSync(opts.target, bakPath);
    console.log(`  [备份] 已保留原版备份：${bakPath}`);
  }

  const targetNs = BigInt(targetSec) * NS_PER_SEC;
  const patched = Buffer.from(buf);
  for (const s of info.sites) {
    patched.writeBigInt64LE(targetNs, s.immOff);
  }

  // 验证确实只改动了 16 个字节
  let diffCount = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== patched[i]) diffCount++;
  }
  if (diffCount === 0 || diffCount > 16) {
    throw new Error(`字节差异校验异常（diff=${diffCount}），已中止写入`);
  }

  const tmpPath = `${opts.target}.tmp-mcp-timeout.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, patched);
    fs.renameSync(tmpPath, opts.target);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {
      // 忽略清理临时文件时的错误
    }
    throw new Error(`写入补丁文件失败（原文件未被改动）：${err?.message || err}`);
  }
  const verifyBuf = fs.readFileSync(opts.target);
  const afterInfo = locateTimeoutSites(verifyBuf);
  if (afterInfo.currentSec !== targetSec) {
    throw new Error(`写入后回读校验失败（期望 ${targetSec}s，实际 ${afterInfo.currentSec}s）`);
  }
  const afterHash = sha256(verifyBuf);
  console.log(
    `  [OK] 已将 language_server.exe MCP 工具调用超时从 ${info.currentSec}s 修改为 ${targetSec}s（改动 ${diffCount} 字节，imm=[${offsLabel}]）`
  );
  console.log(`       原 SHA-256: ${beforeHash}`);
  console.log(`       新 SHA-256: ${afterHash}`);
}

try {
  main();
} catch (err) {
  console.error(`  [错误] ${err?.message || err}`);
  process.exit(1);
}
