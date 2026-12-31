'use strict';

const { createElement: h, useEffect, useState } = require('react');
const { definePlugin, SIDEBAR_GROUPS } = require('@tau/plugins');
const { Button, Input, Select, Tag } = require('@tau/ui');
const {
  attachmentKindOf, attachmentShas, buildSyncTree, createAttachmentResolver, createPreview,
  hashMarkdown, indexProjectTree, materializeAttachments, mimeTypeOf, rewriteAttachmentReferences, syncTree,
} = require('./sync-core.cjs');

const name = 'Obsidian → Tau 同步';
const metadata = { id: 'obsidian-vault-import', name, version: '0.1.0' };
const labels = { added: '新增', updated: '更新', unchanged: '无变化', conflict: '冲突／跳过', error: '错误' };
const colors = { added: 'green', updated: 'blue', unchanged: 'gray', conflict: 'yellow', error: 'red' };
const emptyCounts = { added: 0, updated: 0, unchanged: 0, conflict: 0, error: 0 };
const MAPPINGS_KEY = 'mappings.v1';
const LEGACY_KEY = 'vaults.v1';
const ATTACHMENT_CACHE_PREFIX = 'attachment.v1.';
const ATTACHMENT_TOKEN_PREFIX = 'tau-obsidian-attachment:';
const problem = cause => cause?.message || String(cause);
const newId = () => globalThis.crypto.randomUUID();

function markdownForTau(markdown) {
  // Keep task markers as note text: Tau otherwise indexes them as document tasks.
  let fence;
  let quoteDepth = 0;
  const listIndents = [];
  return markdown.replace(/[^\r\n]+/g, line => {
    const quote = line.match(/^(?: {0,3}>[ \t]?)+/)?.[0] ?? '';
    const depth = (quote.match(/>/g) ?? []).length;
    if (depth !== quoteDepth) {
      listIndents.length = 0;
      fence = undefined;
      quoteDepth = depth;
    }
    const body = line.slice(quote.length);
    const indent = body.match(/^ */)[0].length;
    const text = body.slice(indent);
    const marker = text.match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
      return line;
    }
    if (!text.trim()) return line;
    while (listIndents.length && indent < listIndents.at(-1)) listIndents.pop();
    if (indent - (listIndents.at(-1) ?? 0) > 3 || text.startsWith('\t')) return line;
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      return line;
    }
    const item = text.match(/^([-+*]|\d{1,9}[.)])([ \t]+)(\[(?:[ xX]|\t)\](?=[ \t]|$))?/);
    if (!item) return line;
    listIndents.push(indent + item[1].length + (item[2].length <= 4 ? item[2].length : 1));
    if (!item[3] || item[1].length !== 1) return line;
    const bracket = quote.length + indent + item[1].length + item[2].length;
    return line.slice(0, bracket) + '\\' + line.slice(bracket);
  });
}

function defaultName(folder) {
  const parts = String(folder ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? String(folder ?? '');
}

function decodeBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readAttachment(backend, scan, relative) {
  const parts = [];
  let size = null;
  for (let index = 0; ; index += 1) {
    const chunk = await backend.call('vault.attachment', { scanId: scan.scanId, path: relative, index });
    if (chunk?.path !== relative) throw new Error('附件已变化，请重新扫描。');
    if (size === null) size = chunk.size;
    else if (chunk.size !== size) throw new Error('附件已变化，请重新扫描。');
    parts.push(decodeBase64(chunk.data));
    if (chunk.last) break;
    if (index + 1 >= chunk.total) throw new Error('附件分片不完整，请重新扫描。');
  }
  const bytes = new Uint8Array(size ?? 0);
  let offset = 0;
  for (const part of parts) {
    if (offset + part.length > bytes.length) throw new Error('附件大小不一致，请重新扫描。');
    bytes.set(part, offset);
    offset += part.length;
  }
  if (offset !== bytes.length) throw new Error('附件读取不完整，请重新扫描。');
  return bytes;
}

async function scanVault(backend, root) {
  const scan = await backend.call('vault.scan', { root, folder: '' });
  if (scan.root.toLowerCase() !== root.toLowerCase() || (scan.folder ?? '') !== '') {
    throw new Error('来源路径已变化，请重新设置映射。');
  }
  const notes = [];
  let pending;
  for (let index = 0; index < scan.pages; index += 1) {
    const page = await backend.call('vault.page', { scanId: scan.scanId, index });
    for (const note of page.notes) {
      if (note.part === undefined && !pending) {
        notes.push(note);
        continue;
      }
      if (note.part === 0 && !pending) pending = { path: note.path, parts: [] };
      if (!pending || pending.path !== note.path || pending.parts.length !== note.part) {
        throw new Error('Vault 正文分片不完整，请重新扫描。');
      }
      pending.parts.push(note.markdown);
      if (note.last) {
        notes.push({ path: note.path, markdown: pending.parts.join('') });
        pending = undefined;
      }
    }
  }
  if (pending) throw new Error('Vault 正文分片不完整，请重新扫描。');
  return {
    root: scan.root, scanId: scan.scanId, notes,
    attachments: scan.attachments ?? [], errors: scan.errors ?? [],
  };
}

/** 扫描后解析附件引用：读取被引用的附件，按内容 sha 记录，并把引用改写成占位符。 */
async function prepareScan(backend, scan) {
  const resolve = createAttachmentResolver(scan.attachments);
  const used = new Map();
  for (const note of scan.notes) {
    rewriteAttachmentReferences(note.markdown, note.path, (target, notePath) => {
      const hit = resolve(target, notePath);
      if (!hit) return null;
      used.set(hit.path, hit);
      return { token: ATTACHMENT_TOKEN_PREFIX, name: defaultName(hit.path), size: hit.size, kind: attachmentKindOf(hit.path) };
    });
  }
  const failed = new Set();
  const info = new Map();
  const shas = new Map();
  for (const hit of used.values()) {
    try {
      const bytes = await readAttachment(backend, scan, hit.path);
      const sha = await sha256Hex(bytes);
      shas.set(hit.path, sha);
      if (!info.has(sha)) info.set(sha, { name: defaultName(hit.path), size: bytes.length, bytes });
    } catch (cause) {
      failed.add(hit.path);
      scan.errors.push('附件 ' + hit.path + '：' + problem(cause));
    }
  }
  const resolveReady = (target, notePath) => {
    const hit = resolve(target, notePath);
    if (!hit || failed.has(hit.path)) return null;
    const sha = shas.get(hit.path);
    return { token: ATTACHMENT_TOKEN_PREFIX + sha, name: defaultName(hit.path), size: hit.size, kind: attachmentKindOf(hit.path) };
  };
  const notes = scan.notes.map(note => ({
    path: note.path,
    markdown: rewriteAttachmentReferences(note.markdown, note.path, resolveReady),
    ...(note.error ? { error: note.error } : {}),
  }));
  scan.tree = buildSyncTree(notes, '');
  scan.attachmentInfo = info;
  scan.shaByPath = shas;
  return scan;
}

function VaultIcon() {
  return h('svg', {
    width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.75, 'aria-hidden': true,
  }, h('path', { d: 'M4 4h12l4 4v12H4z M8 12h8 M8 16h8' }));
}

function FolderIcon() {
  return h('svg', {
    width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.75, 'aria-hidden': true,
  }, h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }));
}

function PencilIcon() {
  return h('svg', {
    width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.75, 'aria-hidden': true,
  }, h('path', { d: 'M4 20l4-1 10-10-3-3L5 16z' }));
}

module.exports.default = definePlugin({
  ...metadata,
  create: () => ({
    activate(context) {
      let syncing = false;

      async function readDocument(entry, initial = false) {
        const document = await context.data.documents.get(entry.documentId);
        if (!document?.contentRef) return null;
        const snapshot = await context.content.read(document.contentRef, { format: 'nodes' });
        if (!snapshot) return null;
        const result = { contentRef: document.contentRef, contentRevision: snapshot.revision, projectIds: document.projectIds };
        if (initial) {
          // Check the native starter, not its potentially lossy Markdown export.
          const [block] = snapshot.nodes ?? [];
          const [leaf] = block?.children ?? [];
          result.isBlank = snapshot.nodes?.length === 1 && block?.type === 'paragraph' && block.children?.length === 1 &&
            Object.keys(block).every(key => ['type', 'children', 'collabId', 'tauContract'].includes(key)) &&
            leaf?.type === 'formatted' && leaf.text === '' && Object.keys(leaf).length === 2;
        }
        return result;
      }

      async function queryProjects() {
        const items = [];
        let cursor;
        do {
          const page = await context.data.projects.query({ limit: 200, ...(cursor ? { cursor } : {}) });
          items.push(...page.items);
          cursor = page.cursor;
        } while (cursor);
        return items;
      }

      async function projectTree(projectId) {
        const tree = await context.data.projects.tree(projectId);
        if (!tree) throw new Error('目标项目已不存在，请重新选择。');
        return { tree, positions: indexProjectTree(tree) };
      }

      async function validateParent(positions, projectId, parentId) {
        if (parentId === null) return;
        const doc = positions.get(parentId)?.length === 1 && await context.data.documents.get(parentId);
        if (doc?.projectIds?.length !== 1 || doc.projectIds[0] !== projectId) {
          throw new Error('目标父文档已不存在、被共享或在项目中出现多次，请重新选择。');
        }
      }

      function parentOptions(tree, positions) {
        const options = [{ value: '', label: '项目根目录' }];
        function visit(nodes, prefix) {
          for (const node of nodes) {
            const label = prefix + node.title;
            options.push({ value: node.documentId, label, disabled: positions.get(node.documentId).length !== 1 });
            visit(node.children, label + ' / ');
          }
        }
        visit(tree, '');
        // A multiply mounted document is ineligible and must not duplicate Select values.
        return [...new Map(options.map(option => [option.value, option])).values()];
      }

      function withLock(action) {
        if (!globalThis.navigator?.locks) throw new Error('当前 Tau 环境不支持跨窗口同步锁。');
        return navigator.locks.request(metadata.id, action);
      }

      function migrateVaults(vaults) {
        const migrated = [];
        for (const vault of vaults ?? []) {
          const rules = (vault?.rules ?? []).filter(rule => rule?.enabled);
          if (rules.length) {
            for (const rule of rules) {
              const folder = rule.folder ? String(vault.root).replace(/[\\/]+$/, '') + '/' + rule.folder : vault.root;
              migrated.push({
                id: rule.id || newId(),
                name: defaultName(rule.folder || vault.root) || '整个知识库',
                folder, projectId: vault.projectId, parentId: rule.parentId ?? null,
              });
            }
          } else if (vault?.root) {
            migrated.push({
              id: newId(),
              name: defaultName(vault.root) || '我的知识库',
              folder: vault.root, projectId: vault.projectId, parentId: null,
            });
          }
        }
        return migrated;
      }

      async function loadMappings() {
        const saved = await context.storage.get(MAPPINGS_KEY);
        if (Array.isArray(saved)) return saved;
        const legacy = await context.storage.get(LEGACY_KEY);
        if (!Array.isArray(legacy) || !legacy.length) return [];
        const migrated = migrateVaults(legacy);
        if (!migrated.length) return [];
        return withLock(async () => {
          const existing = await context.storage.get(MAPPINGS_KEY);
          if (Array.isArray(existing)) {
            await context.storage.delete(LEGACY_KEY);
            return existing;
          }
          await context.storage.set(MAPPINGS_KEY, migrated);
          await context.storage.delete(LEGACY_KEY);
          return migrated;
        });
      }

      async function ensureAttachment(sha, scan) {
        const key = ATTACHMENT_CACHE_PREFIX + sha;
        const cached = await context.storage.get(key);
        if (cached?.ref) return cached;
        const info = scan.attachmentInfo?.get(sha);
        if (!info) throw new Error('附件内容已变化，请重新预览。');
        const ref = await context.upload.save({ name: info.name, mimeType: mimeTypeOf(info.name), content: info.bytes });
        if (typeof ref !== 'string' || !ref) throw new Error('附件保存失败。');
        const saved = { ref, name: info.name, size: info.size };
        await context.storage.set(key, saved);
        return saved;
      }

      async function readTarget(scan, projectId, parentId) {
        const { positions } = await projectTree(projectId);
        await validateParent(positions, projectId, parentId);
        const entries = new Map();
        const keys = new Map();
        const owners = new Map();
        const otherProjects = (await queryProjects()).map(project => project.id).filter(id => id !== projectId);
        for (const node of scan.tree) {
          const mapKey = async id => 'map.' + await hashMarkdown(JSON.stringify([scan.root, id, node.key]));
          const key = await mapKey(projectId);
          const ownerKey = 'origin.' + await hashMarkdown(JSON.stringify([scan.root, node.key]));
          keys.set(node.key, key);
          owners.set(node.key, ownerKey);
          const owner = await context.storage.get(ownerKey);
          let entry = await context.storage.get(key);
          if (owner && owner !== projectId) {
            entry = { otherProject: true };
          } else if (!entry) {
            for (const other of otherProjects) {
              if (await context.storage.get(await mapKey(other))) {
                entry = { otherProject: true };
                break;
              }
            }
          }
          if (entry) entries.set(node.key, entry);
        }
        return { entries, keys, owners, positions };
      }

      const card = { background: 'var(--tau-bg-surface)', border: '1px solid var(--tau-line-1)', borderRadius: 'var(--tau-radius-lg, 12px)' };
      const row = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' };
      const fieldLabel = { fontSize: 12.5, fontWeight: 600, color: 'var(--tau-ink-1)' };
      const hintLine = { margin: '10px 0 0', fontSize: 11.5, color: 'var(--tau-ink-3)', lineHeight: 1.55 };
      const slotValue = {
        display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, fontSize: 12.5, fontWeight: 600,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      };
      const slotStyle = {
        display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gridTemplateRows: 'auto auto', columnGap: 6,
        alignItems: 'center', padding: '6px 10px 7px', font: 'inherit', textAlign: 'left', color: 'inherit',
        background: 'var(--tau-bg-surface-hover)', border: '1px solid var(--tau-line-1)', borderRadius: 10,
        cursor: 'pointer', minWidth: 0,
      };
      const iconButtonStyle = {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, padding: 0,
        color: 'var(--tau-ink-3)', background: 'transparent', border: 'none', borderRadius: 6, cursor: 'pointer',
      };

      function ScanPage() {
        const [mappings, setMappings] = useState([]);
        const [projects, setProjects] = useState([]);
        const [trees, setTrees] = useState({});
        const [draft, setDraft] = useState(null);
        const [reports, setReports] = useState({});
        const [renaming, setRenaming] = useState(null);
        const [resetting, setResetting] = useState(null);
        const [notice, setNotice] = useState('');
        const [busy, setBusy] = useState('加载');
        const [error, setError] = useState('');
        const projectOptions = projects.map(project => ({ value: project.id, label: project.title }));

        async function loadTree(projectId) {
          const { tree, positions } = await projectTree(projectId);
          const value = { positions, options: parentOptions(tree, positions) };
          setTrees(previous => ({ ...previous, [projectId]: value }));
          return value;
        }

        useEffect(() => {
          let current = true;
          (async () => {
            try {
              const [saved, items] = await Promise.all([loadMappings(), queryProjects()]);
              if (!current) return;
              setProjects(items);
              setMappings(saved);
              for (const id of new Set(saved.map(item => item.projectId).filter(Boolean))) {
                try {
                  await loadTree(id);
                } catch {
                  // The row shows the target as unavailable until the mapping is edited.
                }
              }
            } catch (cause) {
              if (current) setError(problem(cause));
            } finally {
              if (current) setBusy('');
            }
          })();
          return () => { current = false; };
        }, []);

        async function run(label, action) {
          if (busy) return;
          setBusy(label);
          setError('');
          setNotice('');
          try {
            await action();
          } catch (cause) {
            setError(problem(cause));
          } finally {
            setBusy('');
          }
        }

        function saveMappings(mutate) {
          return withLock(async () => {
            const saved = await context.storage.get(MAPPINGS_KEY);
            const current = Array.isArray(saved) ? saved : [];
            const next = mutate(current);
            await context.storage.set(MAPPINGS_KEY, next);
            setMappings(next);
            return next;
          });
        }

        function setReport(id, value) {
          setReports(previous => ({ ...previous, [id]: value }));
        }

        function openDraft(mapping) {
          return run('读取目标位置', async () => {
            const next = mapping
              ? {
                  id: mapping.id, name: mapping.name, folder: mapping.folder, projectId: mapping.projectId,
                  parentId: mapping.parentId, creatingProject: false, newProjectTitle: '',
                }
              : {
                  id: null, name: '', folder: '', projectId: projects[0]?.id ?? null,
                  parentId: null, creatingProject: false, newProjectTitle: '',
                };
            setDraft(next);
            if (next.projectId) {
              try {
                await loadTree(next.projectId);
              } catch (cause) {
                setError(problem(cause));
              }
            }
          });
        }

        function browseFolder() {
          return run('选择文件夹', async () => {
            const [value] = await context.app.pickLocalPaths({ type: 'directory' });
            if (value) setDraft(previous => previous ? { ...previous, folder: value } : previous);
          });
        }

        function changeProject(projectId) {
          setDraft(previous => previous ? { ...previous, projectId, parentId: null, creatingProject: false } : previous);
          return run('读取目标位置', async () => {
            try {
              await loadTree(projectId);
            } catch (cause) {
              setError(problem(cause));
            }
          });
        }

        function createProject() {
          return run('新建项目', async () => {
            const title = (draft?.newProjectTitle ?? '').trim();
            if (!title) throw new Error('请输入项目名称。');
            if (!await context.permissions.request(['projects:write'])) {
              throw new Error('未获得 Tau 项目创建权限。');
            }
            const project = await context.data.projects.create({ title });
            const items = await queryProjects();
            setProjects(items.some(item => item.id === project.id) ? items : [...items, project]);
            setDraft(previous => previous ? {
              ...previous, projectId: project.id, parentId: null, creatingProject: false, newProjectTitle: '',
            } : previous);
            await loadTree(project.id);
          });
        }

        function saveMapping() {
          return run('保存映射', async () => {
            if (!draft) return;
            const folderInput = draft.folder.trim();
            if (!folderInput) throw new Error('请选择 Obsidian 文件夹。');
            if (!draft.projectId) throw new Error('请选择 Tau 项目。');
            const { root } = await context.backend.call('vault.resolve', { root: folderInput, folder: '' });
            const { positions } = await projectTree(draft.projectId);
            await validateParent(positions, draft.projectId, draft.parentId);
            const mapping = {
              id: draft.id ?? newId(),
              name: draft.name.trim() || defaultName(root) || '我的知识库',
              folder: root,
              projectId: draft.projectId,
              parentId: draft.parentId ?? null,
            };
            const normalized = value => String(value).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
            const source = normalized(mapping.folder);
            await saveMappings(saved => {
              if (saved.some(item => {
                if (item.id === mapping.id) return false;
                const other = normalized(item.folder);
                return source === other || source.startsWith(other + '/') || other.startsWith(source + '/');
              })) throw new Error('来源文件夹不能重复或互相包含，请选择其他文件夹。');
              return draft.id ? saved.map(item => item.id === mapping.id ? mapping : item) : [...saved, mapping];
            });
            if (draft.id) {
              setReports(previous => {
                const next = { ...previous };
                delete next[draft.id];
                return next;
              });
            }
            setDraft(null);
          });
        }

        function removeMapping(mapping) {
          return run('删除映射', async () => {
            await saveMappings(saved => saved.filter(item => item.id !== mapping.id));
            setReports(previous => {
              const next = { ...previous };
              delete next[mapping.id];
              return next;
            });
            setDraft(previous => previous?.id === mapping.id ? null : previous);
            setRenaming(previous => previous?.id === mapping.id ? null : previous);
            setResetting(previous => previous === mapping.id ? null : previous);
          });
        }

        function resetSyncRecords(mapping) {
          return run('重置同步记录', async () => {
            setResetting(null);
            if (!await context.permissions.request(['documents:read'])) {
              throw new Error('未获得 Tau 文档读取权限，无法确认旧记录是否失效。');
            }
            await withLock(async () => {
              const saved = await context.storage.get(MAPPINGS_KEY);
              const actual = saved?.find(item => item.id === mapping.id);
              if (JSON.stringify(actual) !== JSON.stringify(mapping)) throw new Error('映射已修改，请重新打开页面。');
              const scan = await scanVault(context.backend, mapping.folder);
              const projects = (await queryProjects()).map(project => project.id);
              const stale = [];
              for (const { key } of buildSyncTree(scan.notes)) {
                const ownerKey = 'origin.' + await hashMarkdown(JSON.stringify([scan.root, key]));
                const owner = await context.storage.get(ownerKey);
                for (const id of new Set([...projects, mapping.projectId, ...(owner ? [owner] : [])])) {
                  const mapKey = 'map.' + await hashMarkdown(JSON.stringify([scan.root, id, key]));
                  const entry = await context.storage.get(mapKey);
                  if (entry?.documentId && await context.data.documents.get(entry.documentId) === null) {
                    stale.push({ mapKey, ownerKey: owner === id ? ownerKey : null });
                  }
                }
              }
              setReport(mapping.id, null);
              for (const { mapKey, ownerKey } of stale) {
                if (ownerKey) await context.storage.delete(ownerKey);
                await context.storage.delete(mapKey);
              }
              setNotice(stale.length ? `已清除 ${stale.length} 条失效记录，请重新预览。` : '没有可安全清除的同步记录，请重新预览。');
            });
          });
        }

        function saveRename() {
          if (!renaming) return;
          return run('重命名', async () => {
            const value = renaming.value.trim();
            if (!value) throw new Error('请输入映射名称。');
            await saveMappings(saved => saved.map(item => item.id === renaming.id ? { ...item, name: value } : item));
            setRenaming(null);
          });
        }

        function preview(mapping) {
          return run('预览 ' + mapping.name, async () => {
            setReport(mapping.id, null);
            if (!await context.permissions.request(['documents:read'])) {
              throw new Error('未获得 Tau 文档读取权限，无法预览。');
            }
            const scan = await prepareScan(context.backend, await scanVault(context.backend, mapping.folder));
            const { entries, positions } = await readTarget(scan, mapping.projectId, mapping.parentId);
            const result = await createPreview(scan.tree, entries, positions, readDocument, mapping.projectId, { targetParent: mapping.parentId });
            setReport(mapping.id, { ...result, scan, preview: true });
          });
        }

        function sync(mapping) {
          const approved = reports[mapping.id];
          if (!approved?.preview || syncing || busy) return;
          syncing = true;
          return run('同步 ' + mapping.name, async () => {
            const scan = approved.scan;
            let progress = { scan, items: [], counts: emptyCounts, processed: 0, total: scan.tree.length, running: true };
            setReport(mapping.id, progress);
            try {
              if (!await context.permissions.request(['documents:read', 'documents:write'])) {
                throw new Error('未获得 Tau 文档读写权限，请重新预览后再试。');
              }
              await withLock(async () => {
                const saved = await context.storage.get(MAPPINGS_KEY);
                const actual = Array.isArray(saved) ? saved.find(item => item.id === mapping.id) : undefined;
                if (JSON.stringify(actual) !== JSON.stringify(mapping)) throw new Error('映射已修改，请重新打开页面并预览。');
                const fresh = await prepareScan(context.backend, await scanVault(context.backend, mapping.folder));
                if (fresh.tree.length !== scan.tree.length || fresh.tree.some((node, index) => {
                  const previous = scan.tree[index];
                  return node.key !== previous.key || node.path !== previous.path ||
                    node.markdown !== previous.markdown || node.error !== previous.error;
                }) || JSON.stringify(fresh.errors) !== JSON.stringify(scan.errors) ||
                  JSON.stringify([...fresh.shaByPath]) !== JSON.stringify([...scan.shaByPath])) {
                  throw new Error('来源内容已变化，请重新预览。');
                }
                const { entries, keys, owners, positions } = await readTarget(scan, mapping.projectId, mapping.parentId);
                const result = await syncTree(scan.tree, entries, positions, mapping.projectId, {
                  readDocument,
                  async readPositions() {
                    const freshPositions = (await projectTree(mapping.projectId)).positions;
                    await validateParent(freshPositions, mapping.projectId, mapping.parentId);
                    return freshPositions;
                  },
                  readInitialDocument: entry => readDocument(entry, true),
                  createDocument: input => context.data.documents.create(input),
                  async updateDocument(remote, node) {
                    const refs = new Map();
                    for (const sha of attachmentShas(node.markdown)) refs.set(sha, await ensureAttachment(sha, fresh));
                    return context.content.edit(
                      remote.contentRef,
                      { op: 'replaceAll', content: { markdown: markdownForTau(materializeAttachments(node.markdown, refs)) } },
                      { expectedRevision: remote.contentRevision }
                    );
                  },
                  persistEntry: async (key, value) => {
                    if (value.pending) await context.storage.set(owners.get(key), mapping.projectId);
                    await context.storage.set(keys.get(key), value);
                  },
                }, new Map(approved.items.map(item => [item.key, item.status])), {
                  targetParent: mapping.parentId,
                  onProgress({ item, current, processed, total, counts }) {
                    progress = {
                      ...progress, current, processed, total, counts: counts ?? progress.counts,
                      items: item && item.status !== 'unchanged' ? [...progress.items, item] : progress.items,
                    };
                    setReport(mapping.id, progress);
                  },
                });
                setReport(mapping.id, { ...result, scan });
              });
            } catch (cause) {
              setReport(mapping.id, { ...progress, running: false, stopped: true });
              throw new Error('同步已停止。' + problem(cause));
            } finally {
              syncing = false;
            }
          });
        }

        function button(label, onClick, disabled = false, variant = 'secondary', size = 'sm') {
          return h(Button, { type: 'button', size, variant, onClick, disabled: Boolean(busy) || disabled }, label);
        }

        function slot(label, value, icon, onClick) {
          return h('button', { type: 'button', onClick, disabled: Boolean(busy), 'aria-label': label, style: slotStyle },
            h('span', { style: { gridColumn: '1 / -1', fontSize: 11, lineHeight: 1.4, color: 'var(--tau-ink-3)' } }, label),
            h('span', { style: slotValue }, icon, h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, value)),
            h('span', { style: { color: 'var(--tau-ink-3)', fontSize: 11 } }, '▾')
          );
        }

        function reportView(report) {
          if (!report) return null;
          const heading = report.preview ? '变更预览' : report.running ? '正在同步' : report.stopped ? '已处理的结果' : '同步结果';
          return h('div', {
            'aria-label': heading,
            style: { marginTop: 11, padding: '10px 12px', background: 'var(--tau-bg-surface-hover)', border: '1px solid var(--tau-line-1)', borderRadius: 10 },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
              h('strong', { role: 'status', 'aria-atomic': true, style: { fontSize: 12.5, fontWeight: 600 } },
                heading + (report.running ? ' · 已处理 ' + report.processed + ' / ' + report.total : '')),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                Object.entries(labels).map(([status, label]) =>
                  h(Tag, { key: status, color: colors[status], style: { minWidth: 84, justifyContent: 'center' } },
                    label + ' ' + report.counts[status])
                )
              )
            ),
            report.running && h('progress', {
              'aria-label': '同步进度', max: Math.max(1, report.total), value: report.processed,
              style: { width: '100%', height: 6, accentColor: 'var(--tau-accent)' },
            }),
            report.running && report.current && h('p', { style: { margin: '7px 0 0', fontSize: 12, color: 'var(--tau-ink-2)' } },
              '正在处理 ' + report.current),
            report.scan.errors.length > 0 && h('ul', { 'aria-label': '目录扫描错误', style: { margin: '8px 0 0', paddingLeft: 18, fontSize: 12 } },
              report.scan.errors.map((message, index) => h('li', { key: index }, message))),
            h('ul', { style: { margin: '8px 0 0', padding: 0, listStyle: 'none', fontSize: 12 } },
              report.items.filter(item => item.status !== 'unchanged').map(item =>
                h('li', { key: item.key, style: { padding: '3px 0', overflowWrap: 'anywhere' } },
                  (item.path ?? item.key + '/') + ' · ' + labels[item.status] + '（' + item.reason + '）')))
          );
        }

        function renderMapping(mapping) {
          const report = reports[mapping.id];
          const editing = renaming?.id === mapping.id;
          const projectName = projectOptions.find(option => option.value === mapping.projectId)?.label ?? '项目不可用';
          const target = mapping.parentId === null
            ? '项目根目录'
            : trees[mapping.projectId]?.positions.get(mapping.parentId)?.[0]?.title ?? '目标文档不可用';
          return h('article', { key: mapping.id, 'aria-label': mapping.name, style: { padding: '13px 18px 15px' } },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 10 } },
              h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 } },
                editing
                  ? h('div', { style: row },
                      h(Input, {
                        id: 'obsidian-rename-input', value: renaming.value, disabled: Boolean(busy), 'aria-label': '映射名称',
                        onChange: event => setRenaming({ ...renaming, value: event.target.value }),
                      }),
                      button('保存', saveRename, !renaming.value.trim()),
                      button('取消', () => setRenaming(null)))
                  : [
                      h('strong', {
                        key: 'name',
                        style: { fontSize: 13.5, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                      }, mapping.name),
                      h('button', {
                        key: 'rename', type: 'button', title: '重命名', 'aria-label': '重命名', disabled: Boolean(busy),
                        onClick: () => setRenaming({ id: mapping.id, value: mapping.name }), style: iconButtonStyle,
                      }, PencilIcon()),
                    ]
              ),
              h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 6 } },
                button('预览', () => preview(mapping), Boolean(report?.running)),
                button(report?.running ? '同步中…' : '同步', () => sync(mapping), !report?.preview || Boolean(report?.running), report?.preview ? 'primary' : 'secondary'),
                button('重置同步记录', () => setResetting(mapping.id), resetting === mapping.id, 'ghost'),
                button('删除', () => removeMapping(mapping), Boolean(report?.running), 'ghost')
              )
            ),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1.55fr) 22px minmax(0, 0.8fr) minmax(0, 1fr)', gap: 8, alignItems: 'stretch' } },
              slot('Obsidian 文件夹', mapping.folder, h('span', { style: { flex: 'none', display: 'inline-flex', color: 'var(--tau-ink-2)' } }, FolderIcon()), () => openDraft(mapping)),
              h('span', { style: { display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--tau-ink-3)', fontSize: 15 } }, '→'),
              slot('Tau 项目', projectName, null, () => openDraft(mapping)),
              slot('目标位置', target, null, () => openDraft(mapping))
            ),
            resetting === mapping.id && h('div', { style: { ...card, marginTop: 10, padding: '8px 12px' } },
              h('p', { style: { ...hintLine, marginTop: 0 } }, '只清除本来源中对应 Tau 文档已不存在的记录。不会删除文件或文档，也不会自动同步。'),
              h('div', { style: row },
                button('确认重置', () => resetSyncRecords(mapping), false, 'secondary'),
                button('取消', () => setResetting(null), false, 'ghost')
              )
            ),
            reportView(report)
          );
        }

        function renderDraft() {
          const options = trees[draft.projectId]?.options ?? [{ value: '', label: '项目根目录' }];
          return h('section', { 'aria-labelledby': 'mapping-form-title', style: { ...card, marginTop: 14, padding: '16px 18px 18px' } },
            h('h3', { id: 'mapping-form-title', style: { margin: 0, fontSize: 14.5, fontWeight: 600 } }, draft.id ? '编辑映射' : '添加映射'),
            h('p', { style: { margin: '2px 0 0', fontSize: 12, color: 'var(--tau-ink-2)' } }, '选好来源和目标后保存。保存不会立即同步，可以先预览。'),
            h('div', { style: { display: 'grid', gap: 5, marginTop: 13 } },
              h('label', { htmlFor: 'obsidian-mapping-name', style: fieldLabel }, '名称'),
              h(Input, {
                id: 'obsidian-mapping-name', value: draft.name, disabled: Boolean(busy),
                placeholder: draft.folder ? defaultName(draft.folder) : '例如：我的知识库',
                onChange: event => setDraft({ ...draft, name: event.target.value }),
              })
            ),
            h('div', { style: { display: 'grid', gap: 5, marginTop: 13 } },
              h('label', { htmlFor: 'obsidian-mapping-folder', style: fieldLabel }, 'Obsidian 文件夹'),
              h('div', { style: row },
                h(Input, {
                  id: 'obsidian-mapping-folder', value: draft.folder, disabled: Boolean(busy),
                  placeholder: '选择整个知识库或其中的子文件夹', style: { flex: '1 1 240px' },
                  onChange: event => setDraft({ ...draft, folder: event.target.value }),
                }),
                button('浏览…', browseFolder)
              ),
              h('p', { style: hintLine }, '选整个知识库文件夹会同步其中的全部笔记；选其中的子文件夹只同步该文件夹。隐藏文件夹跳过，笔记属性原样保留，图片和附件一并同步。')
            ),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 12, marginTop: 13 } },
              h('div', { style: { display: 'grid', gap: 5 } },
                h('label', { htmlFor: 'obsidian-mapping-project', style: fieldLabel }, 'Tau 项目'),
                h('div', { style: row },
                  h('div', { style: { flex: '1 1 160px', minWidth: 0 } },
                    h(Select, {
                      id: 'obsidian-mapping-project', options: projectOptions, value: draft.projectId, disabled: Boolean(busy),
                      searchable: true, placeholder: '请选择 Tau 项目', onValueChange: changeProject,
                    })),
                  button('＋ 新建项目', () => setDraft({ ...draft, creatingProject: true, newProjectTitle: '' }))
                ),
                draft.creatingProject && h('div', { style: { ...row, marginTop: 6 } },
                  h(Input, {
                    id: 'obsidian-new-project-title', value: draft.newProjectTitle, disabled: Boolean(busy), placeholder: '项目名称',
                    'aria-label': '新项目名称', style: { flex: '1 1 140px' },
                    onChange: event => setDraft({ ...draft, newProjectTitle: event.target.value }),
                  }),
                  button('创建项目', createProject, !draft.newProjectTitle.trim(), 'primary'),
                  button('取消新建', () => setDraft({ ...draft, creatingProject: false, newProjectTitle: '' }))
                )
              ),
              h('div', { style: { display: 'grid', gap: 5 } },
                h('label', { htmlFor: 'obsidian-mapping-target', style: fieldLabel }, '目标位置'),
                h(Select, {
                  id: 'obsidian-mapping-target', options, value: draft.parentId ?? '', disabled: Boolean(busy),
                  searchable: true, placeholder: '请选择目标位置',
                  onValueChange: value => setDraft({ ...draft, parentId: value || null }),
                })
              )
            ),
            h('p', { style: hintLine }, '目标位置可以是项目根目录，也可以是项目里的某篇文档。同步的笔记会成为它的子文档；Tau 项目里没有单独的文件夹。'),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 16 } },
              button('保存映射', saveMapping, !draft.folder.trim() || !draft.projectId, 'primary', 'md'),
              button('取消', () => setDraft(null), false, 'secondary', 'md')
            )
          );
        }

        return h('main', { style: {
          padding: 24, boxSizing: 'border-box', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)',
          maxWidth: 'min(1000px, calc(100vw - var(--tau-sidebar-w, 0px) - 4px))',
        } },
          h('header', { style: { marginBottom: 18 } },
            h('h1', { style: { margin: '0 0 5px', fontSize: 'var(--tau-text-title-lg, 20px)', fontWeight: 600, letterSpacing: '-0.01em' } }, name),
            h('p', { style: { margin: 0, fontSize: 12.5, color: 'var(--tau-ink-2)' } },
              '把 Obsidian 里的知识库或文件夹，同步到 Tau 项目。每条映射独立保存，可单独预览和同步。')
          ),
          h('section', { 'aria-labelledby': 'mappings-title', style: card },
            h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, padding: '16px 18px 14px' } },
              h('div', null,
                h('h2', { id: 'mappings-title', style: { margin: '0 0 4px', fontSize: 15, fontWeight: 600 } }, '同步映射'),
                h('p', { style: { margin: 0, fontSize: 12, color: 'var(--tau-ink-2)', maxWidth: 640 } },
                  '左边选 Obsidian 的文件夹（整个知识库或其中的子文件夹），右边选 Tau 项目和目标位置。同步的笔记会成为目标位置下的子文档。')
              ),
              button('＋ 添加映射', () => openDraft(null), false, 'soft', 'md')
            ),
            mappings.length > 0
              ? h('div', { style: { borderTop: '1px solid var(--tau-line-1)' } },
                  mappings.map((mapping, index) => h('div', {
                    key: mapping.id, style: index ? { borderTop: '1px solid var(--tau-line-1)' } : undefined,
                  }, renderMapping(mapping))))
              : h('p', { style: { margin: 0, padding: '16px 18px 18px', borderTop: '1px solid var(--tau-line-1)', color: 'var(--tau-ink-2)', fontSize: 12.5 } },
                  '还没有同步映射。点「＋ 添加映射」选择 Obsidian 文件夹和 Tau 目标位置。')
          ),
          draft && renderDraft(),
          busy && !busy.startsWith('同步 ') && h('p', { role: 'status' }, busy + '…'),
          notice && h('p', { role: 'status' }, notice),
          error && h('p', { role: 'alert', style: { color: 'var(--tau-danger)' } }, error)
        );
      }

      const page = context.pages.register({ id: 'vault-scan', title: name, dockable: true, component: ScanPage });
      context.register(page);
      context.register(context.sidebar.registerItem({
        id: 'vault-scan-entry', title: name, icon: VaultIcon, group: SIDEBAR_GROUPS.ai, page,
      }));
    },
  }),
});
