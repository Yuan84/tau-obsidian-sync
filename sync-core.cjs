'use strict';

const ATTACHMENT_TOKEN_PREFIX = 'tau-obsidian-attachment:';
const ATTACHMENT_TOKEN_RE = /tau-obsidian-attachment:([0-9a-f]{64})/g;
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'mkv', 'ogv', 'webm']);
const MIME_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac',
  mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', ogv: 'video/ogg', webm: 'video/webm',
  pdf: 'application/pdf', ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip', txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', json: 'application/json', html: 'text/html', epub: 'application/epub+zip',
};

const extensionOf = name => {
  const match = /\.([^./\\]+)$/.exec(String(name ?? ''));
  return match ? match[1].toLowerCase() : '';
};

function mimeTypeOf(name) {
  return MIME_TYPES[extensionOf(name)] ?? 'application/octet-stream';
}

function attachmentKindOf(name) {
  const ext = extensionOf(name);
  if (!ext || ext === 'md' || ext === 'markdown') return null;
  if (IMAGE_EXT.has(ext)) return 'image';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (VIDEO_EXT.has(ext)) return 'video';
  return 'file';
}

const dirOf = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

function resolveRelativePath(baseDir, target) {
  const parts = baseDir ? baseDir.split('/') : [];
  for (const segment of target.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join('/');
}

function decodeTarget(value) {
  let target = String(value ?? '').trim().replace(/^<|>$/g, '');
  try { target = decodeURIComponent(target); } catch { /* keep literal text */ }
  return target.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/');
}

/** 在本次扫描的附件清单里按 Obsidian 的规则定位引用：精确路径、相对当前笔记、唯一同名文件。 */
function createAttachmentResolver(attachments) {
  const byPath = new Map();
  const byBase = new Map();
  for (const item of attachments ?? []) {
    const lower = item.path.toLowerCase();
    byPath.set(lower, item);
    const base = lower.split('/').pop();
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push(item);
  }
  const matchBase = (target, noteDir) => {
    const candidates = byBase.get(target.split('/').pop().toLowerCase()) ?? [];
    if (candidates.length === 1) return candidates[0];
    if (!candidates.length) return null;
    const sameDir = candidates.filter(item => dirOf(item.path).toLowerCase() === noteDir.toLowerCase());
    return sameDir.length === 1 ? sameDir[0] : null;
  };
  return (rawTarget, notePath) => {
    const target = decodeTarget(rawTarget);
    if (!target) return null;
    if (/^[a-z][a-z\d+.-]*:/i.test(target) && !/^[a-zA-Z]:\//.test(target)) return null;
    if (attachmentKindOf(target) === null) return null;
    const noteDir = dirOf(notePath.replace(/\\/g, '/'));
    if (/^[a-zA-Z]:\//.test(target) || target.startsWith('/')) return matchBase(target, noteDir);
    const fromRoot = resolveRelativePath('', target);
    if (fromRoot && byPath.has(fromRoot.toLowerCase())) return byPath.get(fromRoot.toLowerCase());
    const fromNote = resolveRelativePath(noteDir, target);
    if (fromNote && byPath.has(fromNote.toLowerCase())) return byPath.get(fromNote.toLowerCase());
    if (target.includes('/')) {
      const suffix = '/' + target.toLowerCase();
      const matches = [...byPath.values()].filter(item => ('/' + item.path.toLowerCase()).endsWith(suffix));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        const sameDir = matches.filter(item => dirOf(item.path).toLowerCase() === noteDir.toLowerCase());
        return sameDir.length === 1 ? sameDir[0] : null;
      }
    }
    return matchBase(target, noteDir);
  };
}

const escapeAttribute = value => String(value).replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
const uuidFromToken = token => {
  const hex = token.replace(/[^0-9a-f]/gi, '').padEnd(32, '0').slice(0, 32).toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

function blockForAttachment(resolved) {
  const token = resolved.token;
  if (resolved.kind === 'audio') return `:::audio{src="${token}"}\n:::`;
  if (resolved.kind === 'video') return `:::video{src="${token}"}\n:::`;
  const attributes = [
    `fileName="${escapeAttribute(resolved.name)}"`,
    `filePath="${token}"`,
    'localFilePath=""',
    'isLocal=false',
  ];
  if (Number.isSafeInteger(resolved.size) && resolved.size >= 0) attributes.push(`fileSize=${resolved.size}`);
  attributes.push(`uuid="${uuidFromToken(token)}"`);
  return `:::file-attachment{${attributes.join(' ')}}\n:::`;
}

const MD_REF_RE = /(!?)\[\[([^\]\n]+?)\]\]|(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g;
const WHOLE_REF_RE = /^(?:!?\[\[[^\]\n]+?\]\]|!?\[[^\]\n]*\]\([^)\n]+\))$/;

function parseMarkdownUrl(raw) {
  const value = raw.trim();
  if (value.startsWith('<')) {
    const end = value.indexOf('>');
    return end > 0 ? value.slice(1, end) : value;
  }
  const titled = /^(\S+)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))$/.exec(value);
  return titled ? titled[1] : value;
}

function isExternalUrl(url) {
  return /^[a-z][a-z\d+.-]*:/i.test(url) && !/^[a-zA-Z]:[\\/]/.test(url);
}

function resolveReference(match, notePath, resolve) {
  if (match[2] !== undefined) {
    const [rawTarget, ...aliasParts] = match[2].split('|');
    const target = rawTarget.split('#')[0].replace(/\\+$/, '').trim();
    if (!target) return null;
    const alias = aliasParts.join('|').trim();
    const resolved = resolve(target, notePath);
    if (!resolved) return null;
    return { embed: match[1] === '!', alias, resolved };
  }
  const url = parseMarkdownUrl(match[5]);
  if (!url || isExternalUrl(url)) return null;
  const resolved = resolve(url, notePath);
  if (!resolved) return null;
  return { embed: match[3] === '!', alias: match[4].trim(), resolved };
}

function replacementFor(ref) {
  const { embed, alias, resolved } = ref;
  if (resolved.kind === 'image') {
    const alt = embed && alias && !/^\d+(?:x\d+)?$/.test(alias) ? alias : (embed ? '' : alias);
    return `![${alt}](${resolved.token})`;
  }
  if (!embed && alias) return alias;
  return resolved.name;
}

/**
 * 把 Obsidian 的附件引用改写为 Tau 可识别的形式：图片写成 Markdown 图片，音视频与其它附件在独占一行时写成指令块。
 * resolve(target, notePath) 返回 { token, name, size, kind } 或 null；返回 null 时保留原文。
 */
function rewriteAttachmentReferences(markdown, notePath, resolve) {
  const lines = String(markdown ?? '').split('\n');
  const output = [];
  let fence = null;
  let frontMatter = lines.length > 0 && lines[0].trim() === '---';
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (frontMatter) {
      if (index > 0 && line.trim() === '---') frontMatter = false;
      output.push(line);
      continue;
    }
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      output.push(line);
      continue;
    }
    if (marker) {
      fence = marker[1];
      output.push(line);
      continue;
    }
    const segments = line.split(/(`+[^`]*`+)/);
    const hasCode = segments.length > 1;
    const trimmed = line.trim();
    if (!hasCode && WHOLE_REF_RE.test(trimmed)) {
      const ref = (() => {
        MD_REF_RE.lastIndex = 0;
        const match = MD_REF_RE.exec(trimmed);
        if (!match || match.index !== 0 || match[0].length !== trimmed.length) return null;
        return resolveReference(match, notePath, resolve);
      })();
      if (ref) {
        output.push(ref.resolved.kind === 'image' ? replacementFor(ref) : blockForAttachment(ref.resolved));
        continue;
      }
    }
    const replaced = segments.map((segment, part) => {
      if (part % 2 === 1) return segment;
      MD_REF_RE.lastIndex = 0;
      return segment.replace(MD_REF_RE, (whole, ...groups) => {
        const match = [whole, groups[0], groups[1], groups[2], groups[3], groups[4]];
        const ref = resolveReference(match, notePath, resolve);
        return ref ? replacementFor(ref) : whole;
      });
    }).join('');
    output.push(replaced);
  }
  return output.join('\n');
}

/** 同步写入前把附件占位符替换成 Tau 资源地址；refs: Map<sha, { ref }> */
function materializeAttachments(markdown, refs) {
  return String(markdown ?? '').replace(ATTACHMENT_TOKEN_RE, (whole, sha) => refs.get(sha)?.ref ?? whole);
}

function attachmentShas(markdown) {
  const found = new Set();
  for (const match of String(markdown ?? '').matchAll(ATTACHMENT_TOKEN_RE)) found.add(match[1]);
  return [...found];
}

async function hashMarkdown(markdown) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(markdown));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function buildSyncTree(notes, folder = '') {
  const nodes = new Map();
  const ensure = key => {
    if (!nodes.has(key)) {
      const slash = key.lastIndexOf('/');
      const title = key.slice(slash + 1);
      nodes.set(key, {
        key, title, parentKey: slash < 0 || key.slice(0, slash) === folder ? null : key.slice(0, slash),
        markdown: '', path: null, isFolder: true,
        error: !title.trim() || title.length > 500 ? '文件名无法用作 Tau 文档标题。' : null,
      });
    }
    return nodes.get(key);
  };

  for (const note of notes) {
    const key = note.path.replace(/\.md$/i, '');
    for (let slash = key.indexOf('/', folder ? folder.length + 1 : 0); slash >= 0; slash = key.indexOf('/', slash + 1)) {
      ensure(key.slice(0, slash));
    }
    const node = ensure(key);
    if (!node.isFolder) {
      node.error = `多个 Markdown 文件映射到同一位置：${node.path}、${note.path}。`;
      continue;
    }
    node.markdown = note.markdown ?? '';
    node.path = note.path;
    node.isFolder = false;
    node.error ||= note.error;
  }

  return [...nodes.values()].sort((a, b) => {
    const depth = a.key.split('/').length - b.key.split('/').length;
    return depth || a.key.localeCompare(b.key, 'zh-CN', { numeric: true });
  });
}

const PROJECT_TREE_LIMIT = 5000;

function indexProjectTree(tree) {
  const positions = new Map();
  let count = 0;
  function visit(nodes, parentId) {
    for (const { documentId, title, children } of nodes) {
      if (++count >= PROJECT_TREE_LIMIT) throw new Error('Tau 最多返回 5000 个目录节点，无法确认目标位置。请选择较小的目标项目。');
      if (!positions.has(documentId)) positions.set(documentId, []);
      positions.get(documentId).push({ parentId, title });
      visit(children, documentId);
    }
  }
  visit(tree, null);
  return positions;
}

const outcome = (status, reason) => ({ status, reason });
const problem = cause => cause?.message || String(cause);
const slot = (parentId, title) => JSON.stringify([parentId, title]);

function hasMount(positions, id, parentId, title) {
  const mounts = positions.get(id);
  return mounts?.length === 1 && mounts[0].parentId === parentId && mounts[0].title === title;
}

async function readRevision(readDocument, entry) {
  const remote = await readDocument(entry);
  if (!remote?.contentRevision) throw new Error('Tau 文档正文无法读取，已跳过。');
  return remote;
}

async function walk(tree, entries, positions, readDocument, projectId, write, approved, { targetParent = null, onProgress } = {}) {
  const available = new Map();
  const taken = new Set();
  for (const mounts of positions.values()) {
    for (const { parentId, title } of mounts) taken.add(slot(parentId, title));
  }
  const items = [];
  const counts = { added: 0, updated: 0, unchanged: 0, conflict: 0, error: 0 };
  for (const node of tree) {
    const { key, title, path, isFolder, parentKey } = node;
    onProgress?.({ current: path ?? key + '/', processed: items.length, total: tree.length });
    const parentId = parentKey === null ? targetParent : available.get(parentKey)?.id;
    const entry = entries.get(key);
    let result;
    let remote;
    let obsidianHash;
    let usableId;
    if (node.error) {
      result = outcome('error', node.error);
    } else if (parentId === undefined) {
      result = outcome('conflict', '父文档不可用或位置有冲突，已跳过。');
    } else if (entry?.otherProject) {
      result = outcome('conflict', '此来源在另一个 Tau 项目已有同步记录，已跳过以避免副本。');
    } else if (entry && !entry.documentId) {
      result = outcome('error', '上次创建结果无法确认，为防止副本已跳过。请在 Tau 中核对。');
    } else if (entry) {
      if (!hasMount(positions, entry.documentId, parentId, title)) {
        result = outcome('conflict', 'Tau 文档已移动、改名、不在目标位置或存在多处挂载，已跳过。');
      } else if (!entry.contentRevision) {
        result = outcome('error', '文档已创建，但未能确认初始正文版本；为保护 Tau 内容已跳过。');
      } else {
        try {
          remote = await readRevision(readDocument, entry);
        } catch (cause) {
          result = outcome('error', problem(cause));
        }
        if (!result && (remote.projectIds.length !== 1 || remote.projectIds[0] !== projectId)) {
          result = outcome('conflict', 'Tau 文档与其他项目共享或已移出目标项目，已跳过。');
        }
        if (!result) {
          usableId = entry.documentId;
          if (remote.contentRef !== entry.contentRef || remote.contentRevision !== entry.contentRevision) {
            result = outcome('conflict', 'Tau 正文或版本已变更，已跳过以保护 Tau 内容。');
          } else if (isFolder && entry.hadNote) {
            result = outcome('unchanged', '源 Markdown 已不在 Vault，保留 Tau 正文与子文档。');
          } else {
            obsidianHash = await hashMarkdown(node.markdown);
            result = obsidianHash === entry.obsidianHash
              ? outcome('unchanged', '两边正文与上次同步一致。')
              : outcome('updated', 'Obsidian 正文已修改。');
          }
        }
      }
    } else if (taken.has(slot(parentId, title))) {
      result = outcome('conflict', '目标位置已有同名 Tau 文档；插件不会接管或覆盖它。');
    } else {
      result = outcome('added', '尚未建立 Tau 文档映射。');
    }

    if (result.status === 'added' || result.status === 'updated') {
      if (write && approved && approved.get(key) !== result.status) {
        result = outcome('conflict', '预览后目标状态已变化，请重新预览。');
      } else if (write) {
        const written = await write(node, entry, parentId, remote, obsidianHash, available);
        result = written.result;
        usableId = written.invalidMount ? undefined : written.id ?? usableId;
      } else if (result.status === 'added') {
        // A planned parent is usable for preview only; it is not a Tau document ID.
        usableId = `preview:${key}`;
      }
    }
    if (usableId !== undefined) available.set(key, { id: usableId, parentId, title, parentKey });
    if (result.status === 'added') taken.add(slot(parentId, title));
    items.push({ key, path, isFolder, ...result });
    counts[result.status] += 1;
    onProgress?.({ item: items.at(-1), processed: items.length, total: tree.length, counts: { ...counts } });
  }
  return { items, counts };
}

function assertProjectCapacity(positions, additions) {
  let mounts = 0;
  for (const items of positions.values()) mounts += items.length;
  if (mounts + additions >= PROJECT_TREE_LIMIT) {
    throw new Error('本次新增可能使项目达到 Tau 的 5000 个目录节点读取上限。请选择较小的目标项目。');
  }
}

async function createPreview(tree, entries, positions, readDocument, projectId, options) {
  const report = await walk(tree, entries, positions, readDocument, projectId, undefined, undefined, options);
  assertProjectCapacity(positions, report.counts.added);
  return report;
}

async function syncTree(tree, entries, positions, projectId, api, approved, options) {
  approved ??= new Map((await createPreview(tree, entries, positions, api.readDocument, projectId, { targetParent: options?.targetParent })).items.map(item => [item.key, item.status]));
  assertProjectCapacity(positions, [...approved.values()].filter(status => status === 'added').length);
  return walk(tree, entries, positions, api.readDocument, projectId, async (node, entry, parentId, remote, hash, available) => {
    const save = mapping => api.persistEntry(node.key, mapping);
    const source = { obsidianHash: hash ?? await hashMarkdown(node.markdown), hadNote: !node.isFolder };
    const misplaced = { invalidMount: true, result: outcome('conflict', '同步期间 Tau 目标位置已变化，已跳过。') };
    async function confirmMount(documentId) {
      if (!api.readPositions) return true;
      const fresh = await api.readPositions();
      for (let key = node.parentKey; key !== null;) {
        const parent = available.get(key);
        if (!hasMount(fresh, parent.id, parent.parentId, parent.title)) return false;
        key = parent.parentKey;
      }
      if (documentId !== undefined) return hasMount(fresh, documentId, parentId, node.title);
      assertProjectCapacity(fresh, 1);
      for (const mounts of fresh.values()) {
        if (mounts.some(mount => mount.parentId === parentId && mount.title === node.title)) return false;
      }
      return true;
    }

    let mapping = entry;
    if (!entry) {
      if (!await confirmMount()) return misplaced;
      // The host has no idempotent create. Keep an uncertain reservation even after restart.
      await save({ pending: true });
      let created;
      try {
        const input = { projectId, title: node.title };
        if (parentId !== null) input.parentId = parentId;
        created = await api.createDocument(input);
      } catch (cause) {
        return { result: outcome('error', `创建结果无法确认，后续不会自动重试：${problem(cause)}`) };
      }
      mapping = { documentId: created.id, contentRef: created.contentRef ?? null, ...source };
      await save(mapping);
      try {
        remote = await readRevision(api.readInitialDocument, mapping);
      } catch (cause) {
        return { result: outcome('error', `已创建文档，但未能确认初始正文版本：${problem(cause)}`) };
      }
      if (!remote.isBlank || remote.contentRef !== mapping.contentRef || remote.projectIds.length !== 1 || remote.projectIds[0] !== projectId) {
        return { result: outcome('conflict', '新建后的 Tau 正文或项目归属已变化，未写入 Obsidian 正文。') };
      }
    }

    if (!await confirmMount(mapping.documentId)) return misplaced;
    let revision = remote.contentRevision;
    if (entry || node.markdown.trim()) {
      try {
        revision = (await api.updateDocument(remote, node)).revision;
      } catch (cause) {
        return { result: outcome(cause?.name === 'PluginConflictError' ? 'conflict' : 'error', problem(cause)) };
      }
    }
    await save({ ...mapping, ...source, contentRevision: revision });
    return { id: mapping.documentId, result: entry ? outcome('updated', '已更新 Tau 正文。') : outcome('added', '已创建 Tau 文档。') };
  }, approved, options);
}

module.exports = {
  attachmentKindOf,
  attachmentShas,
  buildSyncTree,
  createAttachmentResolver,
  createPreview,
  hashMarkdown,
  indexProjectTree,
  materializeAttachments,
  mimeTypeOf,
  rewriteAttachmentReferences,
  syncTree,
};
