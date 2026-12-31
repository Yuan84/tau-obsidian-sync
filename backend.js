'use strict';

const { defineBackend } = require('@tau/plugins/backend');
const { Buffer } = require('node:buffer');
const { randomUUID } = require('node:crypto');
const { lstat, readdir, readFile, realpath } = require('node:fs/promises');
const path = require('node:path');

const MAX_NOTE_CHARACTERS = 2_000_000;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const NOTE_TOO_LARGE = `笔记超过 ${MAX_NOTE_CHARACTERS} 字符，已跳过。`;
const ATTACHMENT_TOO_LARGE = `附件超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB，已跳过。`;
const ATTACHMENT_LIMIT = 3000;
const ATTACHMENT_METADATA_CHARS = 200_000;
// Leave room for Tau's result frame (generation, request ID, and other fields).
const PAGE_BYTES = 256 * 1024 - 1024;
const ATTACHMENT_CHUNK_BYTES = 180 * 1024;
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const EMPTY_PAGE_BYTES = jsonBytes({ notes: [] });

function parseScanInput(input) {
  const root = typeof input?.root === 'string' ? input.root.trim() : '';
  if (!path.isAbsolute(root)) throw new Error('请输入文件夹的绝对路径。');
  const folder = typeof input?.folder === 'string' ? input.folder.trim() : '';
  return { root, folder };
}

async function resolveScope({ root, folder }) {
  root = await realpath(root);
  if (!(await lstat(root)).isDirectory()) throw new Error('请选择来源文件夹。');
  if (!folder) return { root, folder: '' };
  const relative = path.relative(root, path.resolve(root, folder));
  const parts = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || parts[0] === '..') {
    throw new Error('请选择来源文件夹内的子文件夹。');
  }
  let current = root;
  for (const part of parts) {
    if (part.startsWith('.')) throw new Error('请选择非隐藏文件夹。');
    current = path.join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error('来源文件夹不能是链接。');
    if (!info.isDirectory()) throw new Error('请选择来源文件夹。');
  }
  const canonical = path.relative(root, await realpath(current));
  if (canonical.split(path.sep).join('/').toLowerCase() !== relative.split(path.sep).join('/').toLowerCase()) {
    throw new Error('来源文件夹的位置已变化，请重新选择。');
  }
  return { root, folder: canonical.split(path.sep).join('/') };
}

function parsePageInput(input) {
  const { scanId, index } = input ?? {};
  if (typeof scanId !== 'string' || !scanId || !Number.isSafeInteger(index) || index < 0) {
    throw new Error('Vault 扫描页参数无效。');
  }
  return { scanId, index };
}

function parseAttachmentInput(input) {
  const { scanId, path: relative, index } = input ?? {};
  if (typeof scanId !== 'string' || !scanId || typeof relative !== 'string' || !relative ||
    !Number.isSafeInteger(index) || index < 0) {
    throw new Error('附件读取参数无效。');
  }
  return { scanId, path: relative, index };
}

function partEnd(markdown, start, byteBudget) {
  const boundary = end => /[\uDC00-\uDFFF]/.test(markdown.charAt(end)) ? end - 1 : end;
  // Measuring only complete code points keeps the byte count monotonic when
  // JSON would otherwise escape an isolated half of a surrogate pair.
  let low = start;
  let high = Math.min(markdown.length, start + byteBudget);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    // Subtract the JSON string's quotes, already counted in the entry budget.
    if (jsonBytes(markdown.slice(start, boundary(middle))) - 2 <= byteBudget) low = middle;
    else high = middle - 1;
  }
  return boundary(low);
}

async function scanVault(root, folder, ensureCurrent, signal) {
  const paths = [];
  const attachments = [];
  const errors = [];
  let omittedErrors = 0;
  let omittedAttachments = 0;

  async function visit(relative) {
    ensureCurrent();
    let entries;
    try {
      entries = await readdir(path.join(root, relative), { withFileTypes: true });
    } catch (error) {
      if (relative === folder) throw error;
      // Directory diagnostics are part of the single scan metadata frame.
      if (errors.length < 20) errors.push(`${relative}: ${error.message}`.slice(0, 1000));
      else omittedErrors++;
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const child = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.md') paths.push(child);
      else if (entry.isFile() && !entry.isSymbolicLink()) {
        if (attachments.length >= ATTACHMENT_LIMIT) {
          omittedAttachments++;
          continue;
        }
        try {
          const info = await lstat(path.join(root, child));
          if (info.isFile() && !info.isSymbolicLink()) attachments.push({ path: child, size: info.size });
          else omittedAttachments++;
        } catch {
          omittedAttachments++;
        }
      }
    }
  }

  await visit(folder);
  if (omittedErrors) errors.push(`另外 ${omittedErrors} 个目录无法读取。`);
  if (omittedAttachments) errors.push(`附件数量超过 ${ATTACHMENT_LIMIT} 个，其余 ${omittedAttachments} 个未扫描。`);
  paths.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
  attachments.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }));

  const pages = [];
  let notes = [];
  let bytes = EMPTY_PAGE_BYTES;
  function append(entry, entryBytes = jsonBytes(entry)) {
    if (notes.length && bytes + 1 + entryBytes > PAGE_BYTES) {
      pages.push({ notes });
      notes = [];
      bytes = EMPTY_PAGE_BYTES;
    }
    bytes += entryBytes + (notes.length ? 1 : 0);
    notes.push(entry);
  }

  for (const relative of paths) {
    ensureCurrent();
    let markdown;
    try {
      const file = path.join(root, relative);
      const info = await lstat(file);
      ensureCurrent();
      if (!info.isFile()) throw new Error('笔记已不再是普通文件。');
      // A decoded UTF-16 code unit accounts for at most three UTF-8 bytes.
      if (info.size > 3 * MAX_NOTE_CHARACTERS) throw new Error(NOTE_TOO_LARGE);
      markdown = await readFile(file, { encoding: 'utf8', signal });
    } catch (error) {
      ensureCurrent();
      append({ path: relative, error: (error.message || String(error)).slice(0, 1000) });
      continue;
    }
    ensureCurrent();
    const characters = markdown.length;
    if (characters > MAX_NOTE_CHARACTERS) {
      append({ path: relative, characters, error: NOTE_TOO_LARGE });
      continue;
    }

    const note = { path: relative, markdown, characters };
    const entryBytes = jsonBytes(note);
    if (EMPTY_PAGE_BYTES + entryBytes <= PAGE_BYTES) {
      append(note, entryBytes);
      continue;
    }
    for (let start = 0, part = 0; start < characters; part++) {
      const entry = { path: relative, markdown: '', characters, part, last: false };
      const end = partEnd(markdown, start, PAGE_BYTES - EMPTY_PAGE_BYTES - jsonBytes(entry));
      entry.markdown = markdown.slice(start, end);
      entry.last = end === characters;
      append(entry);
      start = end;
    }
  }
  if (notes.length) pages.push({ notes });

  // Keep the scan metadata inside one bounded reply.
  const kept = [];
  let metadataChars = 0;
  for (const attachment of attachments) {
    const size = jsonBytes(attachment);
    if (metadataChars + size > ATTACHMENT_METADATA_CHARS) break;
    metadataChars += size;
    kept.push(attachment);
  }
  if (kept.length < attachments.length) errors.push('附件数量过多，超出部分未扫描。');

  return { pages, errors, attachments: kept };
}

module.exports.default = defineBackend({
  create() {
    let currentScan;
    return {
      activate(context) {
        context.register(context.rpc.register(
          'vault.resolve',
          { input: { parse: parseScanInput }, output: { parse: result => result } },
          resolveScope
        ));
        context.register(context.rpc.register(
          'vault.scan',
          { input: { parse: parseScanInput }, output: { parse: result => result } },
          async (input, { signal } = {}) => {
            const scan = currentScan = {
              scanId: randomUUID(), pages: [], attachments: new Map(), buffers: new Map(), root: '',
            };
            const ensureCurrent = () => {
              signal?.throwIfAborted();
              if (scan !== currentScan) throw new Error('此 Vault 扫描已被新扫描替换。');
            };
            const { root, folder } = await resolveScope(input);
            scan.root = root;
            const { pages, errors, attachments } = await scanVault(root, folder, ensureCurrent, signal);
            ensureCurrent();
            scan.pages = pages;
            scan.attachments = new Map(attachments.map(attachment => [attachment.path, attachment]));
            return {
              root, ...(folder ? { folder } : {}), scanId: scan.scanId, pages: pages.length, errors,
              attachments,
            };
          }
        ));
        context.register(context.rpc.register(
          'vault.page',
          { input: { parse: parsePageInput }, output: { parse: result => result } },
          ({ scanId, index }) => {
            if (scanId !== currentScan?.scanId) throw new Error('Vault 扫描已失效，请重新扫描。');
            const page = currentScan.pages[index];
            if (!page) throw new Error('Vault 扫描页不存在。');
            return page;
          }
        ));
        context.register(context.rpc.register(
          'vault.attachment',
          { input: { parse: parseAttachmentInput }, output: { parse: result => result } },
          async ({ scanId, path: relative, index }, { signal } = {}) => {
            if (scanId !== currentScan?.scanId) throw new Error('Vault 扫描已失效，请重新扫描。');
            const scan = currentScan;
            const entry = scan.attachments.get(relative);
            if (!entry) throw new Error('附件不在本次扫描范围内，请重新扫描。');
            let buffer = scan.buffers.get(relative);
            if (!buffer) {
              const file = path.join(scan.root, relative);
              const info = await lstat(file);
              signal?.throwIfAborted();
              if (!info.isFile() || info.isSymbolicLink()) throw new Error('附件已不再是普通文件。');
              if (info.size > MAX_ATTACHMENT_BYTES) throw new Error(ATTACHMENT_TOO_LARGE);
              buffer = await readFile(file, { signal });
              if (buffer.length !== info.size) throw new Error('附件在读取期间发生了变化。');
              scan.buffers.set(relative, buffer);
            }
            const total = Math.max(1, Math.ceil(buffer.length / ATTACHMENT_CHUNK_BYTES));
            if (index >= total) throw new Error('附件分片不存在。');
            const start = index * ATTACHMENT_CHUNK_BYTES;
            const end = Math.min(buffer.length, start + ATTACHMENT_CHUNK_BYTES);
            const last = end >= buffer.length;
            if (last) scan.buffers.delete(relative);
            return {
              path: relative, size: buffer.length, index, total, last,
              data: buffer.subarray(start, end).toString('base64'),
            };
          }
        ));
      },
    };
  },
});
