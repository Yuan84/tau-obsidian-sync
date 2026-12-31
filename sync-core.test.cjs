'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  attachmentKindOf, attachmentShas, buildSyncTree, createAttachmentResolver, createPreview, hashMarkdown,
  materializeAttachments, mimeTypeOf, rewriteAttachmentReferences, syncTree,
} = require('./sync-core.cjs');

const notes = [
  { path: '收件箱.md', markdown: '# 收件箱' },
  { path: '1/1.1.md', markdown: '# 阅读计划' },
  { path: '1/1.1/摘录.md', markdown: '# 读书' },
  { path: '1/1.2/观察.md', markdown: '# 观察' },
  { path: '10/10.3/待办.md', markdown: '- [ ] 处理' },
  { path: '2/2.1/摘录.md', markdown: '# 会议' },
];

function setup(initial = []) {
  const saved = new Map();
  const documents = new Map(initial.map(doc => [doc.id, doc]));
  const calls = [];
  const api = {
    async persistEntry(key, entry) { saved.set(key, structuredClone(entry)); },
    async readDocument(entry) { return documents.get(entry.documentId) ?? null; },
    async readInitialDocument(entry) {
      const remote = await api.readDocument(entry);
      return remote && { ...remote, isBlank: remote.markdown === '' };
    },
    async createDocument(input) {
      calls.push(['create', input]);
      const id = `plugin-${calls.length}`;
      documents.set(id, {
        id, title: input.title, parentId: input.parentId ?? null, projectIds: [input.projectId],
        contentRef: `ref:${id}`, contentRevision: 'blank', markdown: '',
      });
      return { id, contentRef: `ref:${id}` };
    },
    async updateDocument(remote, node) {
      assert.equal(remote.contentRevision, documents.get(remote.id).contentRevision);
      if (remote.contentRevision !== 'blank') calls.push(['update', remote.id, node.markdown]);
      const contentRevision = remote.contentRevision === 'blank' ? 'r1' : 'r2';
      documents.set(remote.id, { ...remote, contentRevision, markdown: node.markdown.trim() + '\n' });
      return { revision: contentRevision };
    },
  };
  const positions = () => new Map([...documents.values()].map(doc => [doc.id, [{ parentId: doc.parentId, title: doc.title }]]));
  const run = (tree, runner = api) => syncTree(tree, saved, positions(), 'project-9', runner);
  const preview = tree => createPreview(tree, saved, positions(), api.readDocument, 'project-9');
  return { api, run, preview, saved, documents, calls, positions };
}

const treeOf = (path, markdown = '') => buildSyncTree([{ path, markdown }]);

test('reports six notes and six folder documents without merging distinct excerpts', async () => {
  const tree = buildSyncTree(notes);
  const parent = tree.find(node => node.key === '1/1.1');
  assert.equal(parent.markdown, '# 阅读计划');
  assert.equal(tree.find(node => node.key === '1/1.1/摘录').parentKey, parent.key);
  assert.equal(tree.filter(node => node.title === '摘录').length, 2);
  const f = setup();
  const preview = await f.preview(tree);
  assert.equal(preview.items.filter(item => item.isFolder).length, 6);
  assert.equal(preview.counts.added, 12);
  assert.equal(f.calls.length, 0);
  assert.equal(f.saved.size, 0);
});

test('sync preserves IDs, ignores Markdown export normalization and uses current native revision', async () => {
  const f = setup();
  const tree = buildSyncTree(notes);
  await f.run(tree);
  assert.equal(f.calls.length, 12);
  const root = f.calls.find(([, input]) => input.title === '收件箱')[1];
  assert.ok(!Object.hasOwn(root, 'parentId'));
  assert.equal((await f.preview(tree)).counts.unchanged, 12);
  const id = f.saved.get('收件箱').documentId;
  const changed = buildSyncTree(notes.map(note => note.path === '收件箱.md' ? { ...note, markdown: '新正文' } : note));
  await f.run(changed);
  assert.deepEqual(f.calls.at(-1), ['update', id, '新正文']);
  assert.equal(f.saved.get('收件箱').documentId, id);
  assert.equal(f.saved.get('收件箱').contentRevision, 'r2');
  assert.equal((await f.preview(changed)).counts.unchanged, 12);
  assert.ok(!Object.hasOwn(f.saved.get('收件箱'), 'markdown'));
});

test('skips a later update when Tau moves its document during the batch', async () => {
  const f = setup();
  const notes = ['a.md', 'b.md'].map(path => ({ path, markdown: 'old' }));
  await f.run(buildSyncTree(notes));
  const id = f.saved.get('b').documentId;
  const update = f.api.updateDocument;
  f.api.readPositions = async () => f.positions();
  f.api.updateDocument = async (remote, node) => {
    const result = await update(remote, node);
    if (node.key === 'a') f.documents.get(id).parentId = 'elsewhere';
    return result;
  };
  const result = await f.run(buildSyncTree(notes.map(note => ({ ...note, markdown: 'new' }))));
  assert.equal(result.counts.updated, 1);
  assert.equal(result.counts.conflict, 1);
  assert.equal(f.documents.get(id).markdown, 'old\n');
});

test('does not overwrite a newer native revision, even if the export looks unchanged', async () => {
  const f = setup();
  await f.run(treeOf('a.md', '原文'));
  const id = f.saved.get('a').documentId;
  f.documents.get(id).contentRevision = 'manual';
  const changed = treeOf('a.md', '新正文');
  assert.equal((await f.preview(changed)).counts.conflict, 1);
  assert.equal((await f.run(changed)).counts.conflict, 1);
  assert.equal(f.calls.length, 1);
});

test('does not overwrite a replaced Tau content reference with the same revision', async () => {
  const f = setup();
  await f.run(treeOf('a.md', '原文'));
  const id = f.saved.get('a').documentId;
  f.documents.get(id).contentRef = 'another-body';
  assert.equal((await f.run(treeOf('a.md', '新正文'))).counts.conflict, 1);
  assert.equal(f.calls.length, 1);
});

test('preserves an exact filename-derived title, including leading spaces', async () => {
  const f = setup();
  const tree = treeOf(' a.md', '原文');
  await f.run(tree);
  assert.equal((await f.preview(tree)).counts.unchanged, 1);
});

test('a native write revision race is shown as a conflict without replacing the baseline', async () => {
  const f = setup();
  await f.run(treeOf('a.md', 'old'));
  f.api.updateDocument = async () => { throw Object.assign(new Error('正文更新冲突'), { name: 'PluginConflictError' }); };
  assert.equal((await f.run(treeOf('a.md', 'new'))).counts.conflict, 1);
  assert.equal(f.saved.get('a').contentRevision, 'r1');
});

test('removing a source file leaves its folder-parent body intact', async () => {
  const f = setup();
  const child = { path: 'a/child.md', markdown: 'child' };
  await f.run(buildSyncTree([{ path: 'a.md', markdown: 'parent body' }, child]));
  await f.run(buildSyncTree([child]));
  assert.equal(f.calls.length, 2);
  assert.equal(f.documents.get(f.saved.get('a').documentId).markdown, 'parent body\n');
});

test('keeps the create ID before reading and does not recreate on an unreadable baseline', async () => {
  const f = setup();
  const tree = treeOf('a.md', 'A');
  const readDocument = f.api.readDocument;
  f.api.readDocument = async () => { throw new Error('read failed'); };
  assert.equal((await f.run(tree)).counts.error, 1);
  assert.equal(f.saved.get('a').documentId, 'plugin-1');
  assert.equal(f.saved.get('a').contentRevision, undefined);
  f.api.readDocument = readDocument;
  assert.equal((await f.run(tree)).counts.error, 1);
  assert.equal(f.calls.length, 1);
});

test('does not accept a manual update between native create and its first read', async () => {
  const f = setup();
  const create = f.api.createDocument;
  f.api.createDocument = async input => {
    const result = await create(input);
    Object.assign(f.documents.get(result.id), { contentRevision: 'manual', markdown: '用户刚编辑的正文' });
    return result;
  };
  await f.run(treeOf('a.md', '源正文'));
  const result = await f.run(treeOf('a.md', 'Obsidian 后续更新'));
  assert.equal(result.counts.updated, 0);
  assert.equal(f.documents.get('plugin-1').markdown, '用户刚编辑的正文');
  assert.equal(f.calls.length, 1);
});

test('does not retry an ambiguous create or write below that parent', async () => {
  const f = setup();
  const tree = buildSyncTree([{ path: 'a/child.md', markdown: 'child' }, { path: 'z.md', markdown: 'Z' }]);
  const create = f.api.createDocument;
  f.api.createDocument = async input => {
    if (input.title === 'a') {
      await create(input);
      f.documents.delete('plugin-1');
      throw new Error('connection lost after write');
    }
    return create(input);
  };
  assert.equal((await f.run(tree)).counts.error, 1);
  assert.equal((await f.run(tree)).counts.error, 1);
  assert.deepEqual(f.calls.map(([, input]) => input.title), ['a', 'z']);
});

test('a checkpoint failure stops further writes and the next run honors the saved reservation', async () => {
  const f = setup();
  const tree = buildSyncTree([{ path: 'a.md', markdown: 'A' }, { path: 'b.md', markdown: 'B' }]);
  const persistEntry = f.api.persistEntry;
  f.api.persistEntry = async (key, entry) => {
    if (entry.documentId) throw new Error('storage failed');
    await persistEntry(key, entry);
  };
  await assert.rejects(f.run(tree), /storage failed/);
  assert.deepEqual(f.calls.map(([, input]) => input.title), ['a']);
  f.api.persistEntry = persistEntry;
  await f.run(tree);
  assert.deepEqual(f.calls.map(([, input]) => input.title), ['a', 'b']);
});

test('does not write under a moved mapped ancestor or adopt same-title Tau documents', async () => {
  const f = setup([{ id: 'manual', title: 'manual', parentId: null }]);
  await f.run(treeOf('a/b.md', 'old'));
  f.documents.get(f.saved.get('a').documentId).parentId = 'manual';
  const tree = buildSyncTree([{ path: 'a/b.md', markdown: 'new' }, { path: 'a/c.md', markdown: 'C' }, { path: 'manual.md', markdown: 'should not overwrite' }]);
  assert.equal((await f.run(tree)).counts.conflict, 4);
  assert.equal(f.calls.length, 2);
});

test('skips linked documents and descendants when a mapped parent is shared with another project', async () => {
  const f = setup();
  await f.run(treeOf('a/b.md', 'old'));
  f.documents.get(f.saved.get('a').documentId).projectIds.push('another-project');
  const tree = buildSyncTree([{ path: 'a.md', markdown: 'A' }, { path: 'a/b.md', markdown: 'new' }, { path: 'a/c.md', markdown: 'C' }]);
  assert.equal((await f.preview(tree)).counts.conflict, 3);
  assert.equal((await f.run(tree)).counts.conflict, 3);
  assert.equal(f.calls.length, 2);
});

test('does not write an addition that was skipped in the approved preview', async () => {
  const f = setup([{ id: 'manual', title: 'a', parentId: null }]);
  const tree = treeOf('a.md', 'A');
  const preview = await f.preview(tree);
  assert.equal(preview.counts.conflict, 1);
  f.documents.delete('manual');
  const result = await syncTree(tree, f.saved, new Map(), 'project-9', f.api,
    new Map(preview.items.map(item => [item.key, item.status])));
  assert.equal(result.counts.conflict, 1);
  assert.equal(f.calls.length, 0);
});

test('reports unavailable mapped content per item and still syncs an unrelated note', async () => {
  const f = setup();
  await f.run(treeOf('a.md', 'A'));
  const readDocument = f.api.readDocument;
  f.api.readDocument = entry => {
    if (entry.documentId === f.saved.get('a').documentId) throw new Error('Tau read failed');
    return readDocument(entry);
  };
  const tree = buildSyncTree([{ path: 'a.md', markdown: 'changed' }, { path: 'b.md', markdown: 'B' }]);
  assert.equal((await f.preview(tree)).counts.error, 1);
  const result = await f.run(tree);
  assert.match(result.items[0].reason, /Tau read failed/);
  assert.equal(result.items[1].status, 'added');
});

test('keeps prototype-like keys distinct and refuses colliding or unreadable sources', async () => {
  const f = setup();
  const tree = buildSyncTree([
    { path: '__proto__.md', markdown: 'A' }, { path: 'constructor.md', markdown: 'B' },
    { path: 'dup.md', markdown: 'C' }, { path: 'dup.MD', markdown: 'D' },
    { path: 'fail.md', error: 'file read failed' },
  ]);
  const counts = (await f.run(tree)).counts;
  assert.equal(counts.error, 2);
  assert.deepEqual([...f.saved.keys()].sort(), ['__proto__', 'constructor']);
});

test('computes standard UTF-8 fingerprints without Node renderer modules', async () => {
  const { createHash } = require('node:crypto');
  const value = '一级 🍃';
  assert.equal(await hashMarkdown(value), createHash('sha256').update(value).digest('hex'));
});

test('resolves Obsidian attachment references by path, note folder and unique basename', () => {
  const resolve = createAttachmentResolver([
    { path: 'img/a.png', size: 10 },
    { path: 'img/b.png', size: 20 },
    { path: 'papers/paper.pdf', size: 30 },
    { path: 'notes/deep/c.png', size: 40 },
    { path: 'other/c.png', size: 50 },
  ]);
  assert.equal(resolve('img/a.png', 'note.md').path, 'img/a.png');
  assert.equal(resolve('./img/a.png', 'note.md').path, 'img/a.png');
  assert.equal(resolve('/img/a.png', 'note.md').path, 'img/a.png');
  assert.equal(resolve('a.png', 'note.md').path, 'img/a.png');
  assert.equal(resolve('c.png', 'notes/deep/x.md').path, 'notes/deep/c.png');
  assert.equal(resolve('c.png', 'elsewhere.md'), null);
  assert.equal(resolve('deep/c.png', 'notes/x.md').path, 'notes/deep/c.png');
  assert.equal(resolve('img%2Fa.png', 'note.md').path, 'img/a.png');
  assert.equal(resolve('https://example.com/a.png', 'note.md'), null);
  assert.equal(resolve('notes/other.md', 'note.md'), null);
  assert.equal(resolve('missing.png', 'note.md'), null);
});

test('classifies attachment kinds and MIME types by extension', () => {
  assert.equal(attachmentKindOf('a.PNG'), 'image');
  assert.equal(attachmentKindOf('a.svg'), 'image');
  assert.equal(attachmentKindOf('a.mp3'), 'audio');
  assert.equal(attachmentKindOf('a.mp4'), 'video');
  assert.equal(attachmentKindOf('a.pdf'), 'file');
  assert.equal(attachmentKindOf('a.pptx'), 'file');
  assert.equal(attachmentKindOf('a.md'), null);
  assert.equal(attachmentKindOf('noext'), null);
  assert.equal(mimeTypeOf('a.png'), 'image/png');
  assert.equal(mimeTypeOf('a.PDF'), 'application/pdf');
  assert.equal(mimeTypeOf('a.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  assert.equal(mimeTypeOf('unknown.bin'), 'application/octet-stream');
});

test('rewrites Obsidian embeds and links to Tau attachment syntax while leaving code and frontmatter intact', () => {
  const attachments = [
    { path: 'assets/pic.png', size: 12 },
    { path: 'assets/voice.mp3', size: 34 },
    { path: 'assets/demo.mp4', size: 56 },
    { path: 'files/paper.pdf', size: 78 },
  ];
  const resolve = createAttachmentResolver(attachments);
  const sha = name => name.repeat(64 / name.length);
  const ref = (target, notePath) => {
    const hit = resolve(target, notePath);
    if (!hit) return null;
    const token = 'tau-obsidian-attachment:' + sha(hit.path.includes('pic') ? 'a' : hit.path.includes('voice') ? 'b' : hit.path.includes('demo') ? 'c' : 'd');
    return { token, name: hit.path.split('/').pop(), size: hit.size, kind: attachmentKindOf(hit.path) };
  };
  const source = [
    '---',
    'tags: [a]',
    'cover: "![[assets/pic.png]]"',
    '---',
    '# 标题',
    '',
    '![[assets/pic.png|封面]]',
    '',
    '![[assets/pic.png|320]]',
    '',
    '![[assets/voice.mp3]]',
    '',
    '![[assets/demo.mp4]]',
    '',
    '![[files/paper.pdf]]',
    '',
    '见 [论文](files/paper.pdf) 和 ![[assets/pic.png]] 以及 [外链](https://example.com/a.png)。',
    '',
    '行内代码 `![[assets/pic.png]]` 不变。',
    '',
    '```md',
    '![[assets/pic.png]]',
    '```',
  ].join('\n');
  const result = rewriteAttachmentReferences(source, 'notes/note.md', ref);
  assert.match(result, /^---\ntags: \[a\]\ncover: "!\[\[assets\/pic\.png\]\]"\n---/);
  assert.match(result, /!\[封面\]\(tau-obsidian-attachment:a{64}\)/);
  assert.match(result, /!\[\]\(tau-obsidian-attachment:a{64}\)/);
  assert.match(result, /:::audio\{src="tau-obsidian-attachment:b{64}"\}\n:::/);
  assert.match(result, /:::video\{src="tau-obsidian-attachment:c{64}"\}\n:::/);
  assert.match(result, /:::file-attachment\{fileName="paper\.pdf" filePath="tau-obsidian-attachment:d{64}" localFilePath="" isLocal=false fileSize=78 uuid="[0-9a-f-]{36}"\}\n:::/);
  assert.match(result, /见 论文 和 !\[\]\(tau-obsidian-attachment:a{64}\) 以及 \[外链\]\(https:\/\/example\.com\/a\.png\)。/);
  assert.match(result, /`!\[\[assets\/pic\.png\]\]`/);
  assert.match(result, /```md\n!\[\[assets\/pic\.png\]\]\n```/);
});

test('resolves Obsidian image size suffixes in wikilinks', () => {
  const image = 'a'.repeat(64);
  const result = rewriteAttachmentReferences(
    '| ![[98 附件/SQLite 图片/picture.png\\|150]] |',
    '跃莱产品图.md',
    target => target === '98 附件/SQLite 图片/picture.png' ? {
      token: 'tau-obsidian-attachment:' + image, name: 'picture.png', size: 1, kind: 'image',
    } : null,
  );
  assert.equal(result, '| ![](tau-obsidian-attachment:' + image + ') |');
});

test('leaves unresolved references untouched and only materializes known tokens', () => {
  const resolve = () => null;
  const source = '![[missing.png]]\n\n[链接](missing.pdf)';
  assert.equal(rewriteAttachmentReferences(source, 'note.md', resolve), source);
  const token = 'tau-obsidian-attachment:' + 'e'.repeat(64);
  const markdown = `![x](${token})\n\n:::audio{src="${token}"}\n:::`;
  assert.deepEqual(attachmentShas(markdown), ['e'.repeat(64)]);
  assert.equal(
    materializeAttachments(markdown, new Map([['e'.repeat(64), { ref: 'tau-resource:' + 'f'.repeat(64) }]])),
    `![x](tau-resource:${'f'.repeat(64)})\n\n:::audio{src="tau-resource:${'f'.repeat(64)}"}\n:::`
  );
  assert.equal(materializeAttachments(markdown, new Map()), markdown);
});

test('refuses to sync when the project tree is at the node limit', async () => {
  const f = setup(Array.from({ length: 4999 }, (_, index) => ({ id: 'd' + index, title: 'D' + index, parentId: null })));
  const tree = treeOf('a.md', 'A');
  await assert.rejects(f.preview(tree), /5000/);
  await assert.rejects(f.run(tree), /5000/);
  assert.equal(f.calls.length, 0);
});
