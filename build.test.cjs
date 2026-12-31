'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync } = require('node:fs');
const { join } = require('node:path');

function readPackage() {
  const archive = execFileSync('python', ['-I', 'build.py'], { cwd: __dirname, encoding: 'utf8' }).trim();
  const members = JSON.parse(execFileSync('python', ['-I', '-c',
    'from zipfile import ZipFile; import json, sys; z = ZipFile(sys.argv[1]); print(json.dumps({name: z.read(name).hex() for name in z.namelist()}))',
    archive,
  ], { encoding: 'utf8' }));
  return Object.fromEntries(Object.entries(members).map(([name, hex]) => [name, Buffer.from(hex, 'hex')]));
}

const files = readPackage();
const prefix = 'obsidian-vault-import/';
const manifest = JSON.parse(files[prefix + 'manifest.json']);
const sha = value => createHash('sha256').update(value).digest('hex');

function activate(context, react = {}) {
  const modules = {
    react,
    '@tau/plugins': { definePlugin: def => ({ apiVersion: 1, ...def }), SIDEBAR_GROUPS: { ai: 'ai' } },
    '@tau/ui': {},
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', '"use strict";\n' + files[prefix + manifest.main])(
    id => {
      assert.ok(Object.hasOwn(modules, id), `Tau renderer does not provide ${id}`);
      return modules[id];
    }, module, module.exports
  );
  const definition = module.exports.default;
  for (const key of ['id', 'name', 'version', 'apiVersion']) assert.equal(definition[key], manifest[key]);
  let page;
  definition.create().activate({
    pages: { register: value => (page = value) },
    sidebar: { registerItem: item => { assert.equal(item.page, page); return item; } },
    register() {},
    ...context,
  });
  assert.equal(page.id, 'vault-scan');
  return page.component;
}

function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined;
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const result = find(child, predicate);
    if (result) return result;
  }
  return undefined;
}

function text(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(text).join(' ');
}

const settled = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise(resolve => setImmediate(resolve));
};

function createWorld({ files: initialFiles = {}, docs: initialDocs = {}, projects: initialProjects = [{ id: '8', title: '第一页' }, { id: '9', title: '第二页' }], saved: initialSaved = [] } = {}) {
  const files = new Map(Object.entries(initialFiles));
  const folders = new Set(['/']);
  for (const path of files.keys()) {
    for (let at = path.indexOf('/', 1); at > 0; at = path.indexOf('/', at + 1)) folders.add(path.slice(0, at));
    folders.add(path.slice(0, path.lastIndexOf('/')) || '/');
  }
  const docs = new Map(Object.entries(initialDocs));
  const projectList = initialProjects.map(project => ({ ...project }));
  const saved = new Map(initialSaved);
  const writes = [];
  const uploads = [];
  const permissionRequests = [];
  const pick = [];
  let allowWrite = true;
  let scanSequence = 0;
  let scanNotes = [];
  let scanRoot = '';
  let currentScanId = '';
  let documentSequence = 0;
  let projectSequence = 100;
  let pauseTarget = null;
  let pauseGate = null;
  let signalPaused = () => {};

  function locate(id) {
    for (const [projectId, nodes] of docs) {
      const stack = [...nodes];
      while (stack.length) {
        const doc = stack.pop();
        if (doc.documentId === id) return { projectId, doc };
        stack.push(...(doc.children ?? []));
      }
    }
  }

  const context = {
    app: {
      async pickLocalPaths(options) {
        assert.deepEqual(options, { type: 'directory' });
        return pick.shift() ?? [];
      },
    },
    backend: {
      async call(method, input) {
        if (method === 'vault.resolve') {
          const root = String(input.root ?? '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
          if (!root.startsWith('/')) throw new Error('请输入文件夹的绝对路径。');
          if (!folders.has(root)) throw new Error('来源文件夹不存在。');
          return { root };
        }
        if (method === 'vault.scan') {
          assert.equal(input.folder, '');
          if (!folders.has(input.root)) throw new Error('来源文件夹不存在。');
          const base = input.root === '/' ? '/' : input.root + '/';
          const scanId = 'scan-' + (++scanSequence);
          currentScanId = scanId;
          scanRoot = input.root;
          scanNotes = [];
          const attachments = [];
          for (const [path, body] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
            if (!path.startsWith(base)) continue;
            if (path.toLowerCase().endsWith('.md')) {
              const markdown = String(body);
              if (markdown.length > 300000) {
                scanNotes.push({ path: path.slice(base.length), markdown: markdown.slice(0, 300000), part: 0 });
                scanNotes.push({ path: path.slice(base.length), markdown: markdown.slice(300000), part: 1, last: true });
              } else {
                scanNotes.push({ path: path.slice(base.length), markdown });
              }
            } else {
              attachments.push({ path: path.slice(base.length), size: body.length });
            }
          }
          return { root: input.root, scanId, pages: scanNotes.length, errors: [], attachments };
        }
        if (method === 'vault.page') {
          if (input.scanId !== currentScanId) throw new Error('Vault 扫描已失效，请重新扫描。');
          return { notes: [scanNotes[input.index]] };
        }
        if (method === 'vault.attachment') {
          if (input.scanId !== currentScanId) throw new Error('Vault 扫描已失效，请重新扫描。');
          const body = files.get((scanRoot === '/' ? '' : scanRoot) + '/' + input.path);
          if (!body) throw new Error('附件不在本次扫描范围内，请重新扫描。');
          const chunkSize = 180 * 1024;
          const total = Math.max(1, Math.ceil(body.length / chunkSize));
          if (input.index < 0 || input.index >= total) throw new Error('附件分片不存在。');
          const start = input.index * chunkSize;
          const end = Math.min(body.length, start + chunkSize);
          return {
            path: input.path, size: body.length, index: input.index, total, last: end >= body.length,
            data: body.subarray(start, end).toString('base64'),
          };
        }
        throw new Error(`unexpected backend call ${method}`);
      },
    },
    storage: {
      async get(key) { return structuredClone(saved.get(key)); },
      async set(key, value) {
        assert.match(key, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
        saved.set(key, structuredClone(value));
      },
      async delete(key) { saved.delete(key); },
    },
    data: {
      projects: {
        async query() { return { items: projectList.map(project => ({ ...project })) }; },
        async tree(id) { return docs.has(id) ? structuredClone(docs.get(id)) : null; },
        async create(input) {
          assert.equal(input.content, undefined);
          assert.equal(typeof input.title, 'string');
          const project = { id: String(++projectSequence), title: input.title };
          projectList.push(project);
          docs.set(project.id, []);
          return { ...project, revision: 'r1', archived: false, pinned: false, documentCount: 0, createdAt: 0, updatedAt: 0 };
        },
      },
      documents: {
        async create(input) {
          assert.equal(input.content, undefined);
          const id = 'doc-' + (++documentSequence);
          const parent = input.parentId ? locate(input.parentId) : null;
          if (input.parentId) assert.ok(parent, 'parent document exists');
          const nodes = parent ? parent.doc.children : docs.get(input.projectId);
          assert.ok(Array.isArray(nodes), 'target project exists');
          nodes.push({ documentId: id, title: input.title, children: [], revision: 'blank' });
          return { id, contentRef: id };
        },
        async get(id) {
          const found = locate(id);
          return found ? { id, contentRef: id, projectIds: [found.projectId] } : null;
        },
      },
    },
    content: {
      async read(id, { format }) {
        assert.equal(format, 'nodes');
        const { doc } = locate(id);
        return { revision: doc.revision, nodes: [{
          type: 'paragraph', tauContract: 'builtin-paragraph', collabId: id,
          children: [{ type: 'formatted', text: doc.revision === 'blank' ? '' : 'normalized' }],
        }] };
      },
      async edit(id, edit, { expectedRevision }) {
        const { doc } = locate(id);
        assert.equal(doc.revision, expectedRevision);
        if (pauseTarget && pauseTarget(doc) && doc.revision === 'blank') {
          signalPaused();
          await pauseGate;
        }
        writes.push({ id, title: doc.title, edit });
        doc.revision = 'imported';
        return { revision: 'imported' };
      },
    },
    upload: {
      async save(file) {
        assert.ok(file.content instanceof Uint8Array, 'upload content is a Uint8Array');
        assert.equal(typeof file.name, 'string');
        assert.equal(typeof file.mimeType, 'string');
        const ref = 'tau-resource:' + sha(Buffer.from(file.content));
        uploads.push({ name: file.name, mimeType: file.mimeType, size: file.content.length, ref });
        return ref;
      },
    },
    permissions: {
      async request(scopes) {
        permissionRequests.push([...scopes]);
        return allowWrite;
      },
    },
  };

  function mount() {
    let cursor = 0;
    let mounted = false;
    const state = [];
    const effects = [];
    const Page = activate(context, {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
      useState(initial) {
        const index = cursor++;
        if (!mounted) state[index] = initial;
        return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
      },
      useEffect(fn) { if (!mounted) effects.push(fn); },
    });
    const render = () => { cursor = 0; const ui = Page(); mounted = true; return ui; };
    render();
    for (const effect of effects) effect();
    return render;
  }

  function pauseWhen(predicate) {
    let enter;
    const entered = new Promise(resolve => { enter = resolve; });
    let leave;
    pauseGate = new Promise(resolve => { leave = resolve; });
    pauseTarget = predicate;
    signalPaused = enter;
    return {
      entered,
      release() { pauseTarget = null; leave(); },
    };
  }

  return {
    context, files, docs, saved, writes, uploads, permissionRequests, pick,
    projects: projectList,
    mount, pauseWhen,
    setAllowWrite(value) { allowWrite = value; },
  };
}

function uiHelpers(render) {
  const byId = id => find(render(), node => node.props?.id === id);
  const button = (label, scope = render()) => find(scope, node => node.props?.onClick && node.children?.includes(label));
  const row = name => find(render(), node => node.type === 'article' && node.props?.['aria-label'] === name);
  const form = () => find(render(), node => node.type === 'section' && node.props?.['aria-labelledby'] === 'mapping-form-title');
  const click = async (label, scope) => {
    const control = button(label, scope);
    assert.ok(control, `button ${label}`);
    assert.ok(!control.props.disabled, `button ${label} is disabled`);
    return control.props.onClick();
  };
  const field = (id, value) => byId(id).props.onChange({ target: { value } });
  const select = async (id, value) => byId(id).props.onValueChange(value);
  return { byId, button, row, form, click, field, select };
}

test('the packaged renderer activates with only Tau host modules available', () => {
  assert.equal(typeof activate({}), 'function');
});

test('the packaged page shows the unified mapping list before any mapping exists', () => {
  const effects = [];
  const Page = activate({
    storage: { async get() { return undefined; } },
    data: { projects: { async query() { return { items: [] }; } } },
  }, {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: value => [value, () => {}],
    useEffect: effect => effects.push(effect),
  });
  const body = text(Page());
  assert.match(body, /同步映射/);
  assert.match(body, /添加映射/);
  assert.match(body, /还没有同步映射/);
  assert.doesNotMatch(body, /添加知识库/);
  assert.doesNotMatch(body, /知识库设置/);
});

test('maps Obsidian folders to Tau projects, previews, syncs attachments and keeps progress visible', async () => {
  const huge = '中文😀'.repeat(150000);
  const source = '---\ntags: [测试]\n---\n- [ ] 文字待办\n\n> - [x] 引用待办\n\n![[img/pic.png|封面]]\n\n[论文](paper.pdf)\n\n' + huge;
  const pic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const pdf = Buffer.from('%PDF-1.4\nhello\n');
  const world = createWorld({
    files: {
      '/vault/Work/A.md': source,
      '/vault/Work/B.md': 'second',
      '/vault/Work/Existing.md': 'Existing',
      '/vault/Work/img/note.md': '图片笔记',
      '/vault/Work/img/pic.png': pic,
      '/vault/Work/paper.pdf': pdf,
      '/vault/Reference/R.md': 'reference',
      '/vault/NewFolder/N.md': 'new',
    },
    docs: {
      '8': [
        { documentId: 'work', title: 'Work', children: [{ documentId: 'legacy', title: 'Existing', revision: 'original', children: [] }] },
        { documentId: 'other', title: 'Elsewhere', children: [] },
      ],
      '9': [],
    },
    saved: [[
      'map.' + sha(JSON.stringify(['/vault/Work', '8', 'Existing'])),
      { documentId: 'legacy', contentRef: 'legacy', contentRevision: 'original', obsidianHash: sha('Existing'), hadNote: true },
    ]],
  });
  const render = world.mount();
  const { byId, button, row, form, click, field, select } = uiHelpers(render);
  await settled();

  assert.match(text(render()), /还没有同步映射/);
  await click('＋ 添加映射');
  assert.ok(form());
  assert.equal(byId('obsidian-mapping-folder').props.value, '');
  assert.equal(byId('obsidian-mapping-project').props.value, '8');
  assert.deepEqual(byId('obsidian-mapping-target').props.options.map(option => option.value), ['', 'work', 'legacy', 'other']);
  assert.equal(button('保存映射').props.disabled, true);
  world.pick.push(['/vault/Work']);
  await click('浏览…');
  assert.equal(byId('obsidian-mapping-folder').props.value, '/vault/Work');
  assert.equal(button('保存映射').props.disabled, false);
  await select('obsidian-mapping-target', 'work');
  await click('保存映射');
  assert.equal(form(), undefined);
  let mappings = world.saved.get('mappings.v1');
  assert.equal(mappings.length, 1);
  assert.match(mappings[0].id, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...mappings[0], id: 'x' }, { id: 'x', name: 'Work', folder: '/vault/Work', projectId: '8', parentId: 'work' });
  assert.ok(row('Work'));
  assert.match(text(row('Work')), /\/vault\/Work/);
  assert.match(text(row('Work')), /第一页/);
  assert.equal(button('同步', row('Work')).props.disabled, true);

  await find(row('Work'), node => node.type === 'button' && node.props?.['aria-label'] === '重命名').props.onClick();
  assert.equal(byId('obsidian-rename-input').props.value, 'Work');
  field('obsidian-rename-input', '论文素材');
  await click('保存', row('Work'));
  mappings = world.saved.get('mappings.v1');
  assert.equal(mappings[0].name, '论文素材');
  assert.ok(row('论文素材'));

  const beforePreview = JSON.stringify([...world.saved]);
  await click('预览', row('论文素材'));
  assert.equal(JSON.stringify([...world.saved]), beforePreview);
  assert.equal(world.uploads.length, 0);
  assert.equal(world.writes.length, 0);
  const previewRow = row('论文素材');
  assert.match(text(previewRow), /变更预览/);
  assert.match(text(previewRow), /新增 4/);
  assert.match(text(previewRow), /无变化 1/);
  assert.match(text(previewRow), /冲突／跳过 0/);
  assert.equal(button('同步', previewRow).props.disabled, false);

  world.setAllowWrite(false);
  await click('同步', row('论文素材'));
  assert.match(text(render()), /未获得 Tau 文档读写权限/);
  assert.equal(world.writes.length, 0);
  assert.equal(world.uploads.length, 0);
  assert.match(text(row('论文素材')), /已处理的结果/);
  assert.equal(button('同步', row('论文素材')).props.disabled, true);
  world.setAllowWrite(true);

  await click('预览', row('论文素材'));
  const gate = world.pauseWhen(doc => doc.title === 'B' && doc.revision === 'blank');
  const running = click('同步', row('论文素材'));
  await gate.entered;
  const runningRow = row('论文素材');
  assert.match(text(runningRow), /正在同步/);
  assert.match(text(runningRow), /已处理 1 \/ 5/);
  const progress = find(runningRow, node => node.type === 'progress');
  assert.ok(progress);
  assert.equal(progress.props.value, 1);
  assert.equal(progress.props.max, 5);
  assert.match(text(runningRow), /新增 1/);
  assert.match(text(runningRow), /正在处理 B\.md/);
  gate.release();
  await running;

  assert.deepEqual(world.docs.get('8')[0].children.map(doc => doc.title), ['Existing', 'A', 'B', 'img']);
  assert.deepEqual(world.docs.get('8')[0].children.find(doc => doc.title === 'img').children.map(doc => doc.title), ['note']);
  assert.equal(world.writes.length, 3);
  const aWrite = world.writes.find(write => write.title === 'A');
  assert.equal(aWrite.edit.op, 'replaceAll');
  const markdown = aWrite.edit.content.markdown;
  assert.ok(markdown.startsWith('---\ntags: [测试]\n---\n- \\[ ] 文字待办\n\n> - \\[x] 引用待办\n\n'));
  assert.ok(markdown.includes('![封面](tau-resource:' + sha(pic) + ')'));
  assert.ok(markdown.includes(':::file-attachment{fileName="paper.pdf" filePath="tau-resource:' + sha(pdf) + '" localFilePath="" isLocal=false fileSize=' + pdf.length + ' uuid="'));
  assert.ok(markdown.endsWith(huge));
  assert.deepEqual(world.uploads.map(item => [item.name, item.mimeType, item.size]), [
    ['pic.png', 'image/png', pic.length],
    ['paper.pdf', 'application/pdf', pdf.length],
  ]);
  assert.deepEqual(world.saved.get('attachment.v1.' + sha(pic)), { ref: 'tau-resource:' + sha(pic), name: 'pic.png', size: pic.length });
  assert.deepEqual(world.saved.get('attachment.v1.' + sha(pdf)), { ref: 'tau-resource:' + sha(pdf), name: 'paper.pdf', size: pdf.length });
  const entry = world.saved.get('map.' + sha(JSON.stringify(['/vault/Work', '8', 'A'])));
  assert.equal(entry.documentId, aWrite.id);
  assert.equal(entry.contentRevision, 'imported');
  assert.equal(entry.hadNote, true);
  assert.match(text(row('论文素材')), /同步结果/);
  assert.match(text(row('论文素材')), /新增 4/);
  assert.match(text(row('论文素材')), /无变化 1/);

  await click('预览', row('论文素材'));
  assert.match(text(row('论文素材')), /无变化 5/);
  assert.equal(button('同步', row('论文素材')).props.disabled, false);
  const uploadCount = world.uploads.length;
  const pic2 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 9, 9, 9]);
  world.files.set('/vault/Work/img/pic.png', pic2);
  await click('预览', row('论文素材'));
  assert.match(text(row('论文素材')), /更新 1/);
  await click('同步', row('论文素材'));
  assert.equal(world.uploads.length, uploadCount + 1);
  assert.equal(world.uploads.at(-1).name, 'pic.png');
  assert.ok(world.writes.at(-1).edit.content.markdown.includes('![封面](tau-resource:' + sha(pic2) + ')'));

  await click('＋ 添加映射');
  world.pick.push(['/vault/Reference']);
  await click('浏览…');
  await click('保存映射');
  assert.equal(world.saved.get('mappings.v1').length, 2);
  assert.ok(row('Reference'));
  await click('＋ 添加映射');
  world.pick.push(['/vault']);
  await click('浏览…');
  await click('保存映射');
  assert.match(text(render()), /互相包含/);
  assert.equal(world.saved.get('mappings.v1').length, 2);
  world.pick.push(['/vault/Work/img']);
  await click('浏览…');
  await click('保存映射');
  assert.match(text(render()), /互相包含/);
  assert.equal(world.saved.get('mappings.v1').length, 2);
  await click('取消', form());
  assert.equal(form(), undefined);

  const slot = find(row('论文素材'), node => node.type === 'button' && node.props?.['aria-label'] === 'Tau 项目');
  assert.ok(slot);
  await slot.props.onClick();
  assert.equal(byId('obsidian-mapping-name').props.value, '论文素材');
  assert.equal(byId('obsidian-mapping-folder').props.value, '/vault/Work');
  assert.equal(byId('obsidian-mapping-project').props.value, '8');
  assert.equal(byId('obsidian-mapping-target').props.value, 'work');
  await select('obsidian-mapping-project', '9');
  assert.equal(byId('obsidian-mapping-target').props.value, '');
  assert.deepEqual(byId('obsidian-mapping-target').props.options.map(option => option.value), ['']);
  await click('保存映射');
  const edited = world.saved.get('mappings.v1').find(item => item.name === '论文素材');
  assert.equal(edited.projectId, '9');
  assert.equal(edited.parentId, null);
  await click('预览', row('论文素材'));
  assert.match(text(row('论文素材')), /冲突／跳过 5/);
  const writesBefore = world.writes.length;
  await click('同步', row('论文素材'));
  assert.equal(world.writes.length, writesBefore);

  await click('＋ 添加映射');
  await click('＋ 新建项目');
  field('obsidian-new-project-title', '新项目');
  await click('创建项目');
  assert.deepEqual(world.permissionRequests.at(-1), ['projects:write']);
  const created = world.projects.find(project => project.title === '新项目');
  assert.ok(created);
  assert.equal(byId('obsidian-mapping-project').props.value, created.id);
  assert.ok(byId('obsidian-mapping-project').props.options.some(option => option.value === created.id));
  world.pick.push(['/vault/NewFolder']);
  await click('浏览…');
  await click('保存映射');
  const newMapping = world.saved.get('mappings.v1').find(item => item.folder === '/vault/NewFolder');
  assert.equal(newMapping.projectId, created.id);
  assert.equal(newMapping.name, 'NewFolder');
  assert.equal(newMapping.parentId, null);
  assert.ok(row('NewFolder'));
  await click('删除', row('NewFolder'));
  assert.equal(world.saved.get('mappings.v1').some(item => item.folder === '/vault/NewFolder'), false);
  assert.equal(row('NewFolder'), undefined);
});

test('stops a sync when the source or mapping changed after preview', async () => {
  const world = createWorld({
    files: { '/vault/Work/A.md': 'A' },
    docs: { '8': [], '9': [] },
    saved: [['mappings.v1', [{ id: 'm1', name: 'Work', folder: '/vault/Work', projectId: '8', parentId: null }]]],
  });
  const render = world.mount();
  const { row, click } = uiHelpers(render);
  await settled();
  assert.ok(row('Work'));
  await click('预览', row('Work'));
  assert.match(text(row('Work')), /新增 1/);
  world.files.set('/vault/Work/A.md', 'changed');
  await click('同步', row('Work'));
  assert.match(text(render()), /来源内容已变化/);
  assert.equal(world.docs.get('8').length, 0);
  assert.equal(world.writes.length, 0);
  await click('预览', row('Work'));
  const renamed = [{ ...world.saved.get('mappings.v1')[0], name: 'Renamed' }];
  world.saved.set('mappings.v1', renamed);
  await click('同步', row('Work'));
  assert.match(text(render()), /映射已修改/);
  assert.equal(world.docs.get('8').length, 0);
  world.saved.set('mappings.v1', [{ ...renamed[0], name: 'Work' }]);
  await click('预览', row('Work'));
  await click('同步', row('Work'));
  assert.deepEqual(world.docs.get('8').map(doc => doc.title), ['A']);
  assert.equal(world.writes.length, 1);
  assert.equal(world.writes[0].edit.content.markdown, 'changed');
});

test('confirmed reset makes deleted documents importable while preserving live and uncertain records', async () => {
  const origin = name => 'origin.' + sha(JSON.stringify(['/vault/Work', name]));
  const record = (project, name) => 'map.' + sha(JSON.stringify(['/vault/Work', project, name]));
  const mapping = { id: 'm1', name: 'Work', folder: '/vault/Work', projectId: '9', parentId: null };
  const world = createWorld({
    files: Object.fromEntries(['Deleted', 'Local', 'Live', 'Pending'].map(name => [`/vault/Work/${name}.md`, name])),
    docs: { '8': [{ documentId: 'live', title: 'Moved', children: [] }], '9': [] },
    saved: [
      ['mappings.v1', [mapping]],
      [origin('Deleted'), '8'], [record('8', 'Deleted'), { documentId: 'gone' }],
      [origin('Local'), '9'], [record('9', 'Local'), { documentId: 'missing' }],
      [origin('Live'), '8'], [record('8', 'Live'), { documentId: 'live' }],
      [origin('Pending'), '8'], [record('8', 'Pending'), { pending: true }],
    ],
  });
  const render = world.mount();
  const { row, click, button } = uiHelpers(render);
  await settled();
  await click('预览', row('Work'));
  assert.match(text(row('Work')), /冲突／跳过 4/);
  await click('重置同步记录', row('Work'));
  assert.equal(world.saved.has(record('8', 'Deleted')), true);
  await click('取消', row('Work'));
  assert.equal(world.saved.has(origin('Deleted')), true);
  await click('重置同步记录', row('Work'));
  await click('确认重置', row('Work'));
  assert.equal(button('同步', row('Work')).props.disabled, true);
  assert.deepEqual(world.saved.get('mappings.v1'), [mapping]);
  assert.equal(world.saved.get(origin('Live')), '8');
  assert.deepEqual(world.saved.get(record('8', 'Pending')), { pending: true });
  assert.equal(world.docs.get('9').length, 0);
  assert.equal(world.writes.length, 0);
  await click('预览', row('Work'));
  assert.match(text(row('Work')), /新增 2/);
  assert.match(text(row('Work')), /冲突／跳过 2/);
  await click('同步', row('Work'));
  assert.deepEqual(world.docs.get('9').map(doc => doc.title), ['Deleted', 'Local']);
});

test('migrates legacy vault rules into the unified mapping list', async () => {
  const world = createWorld({
    docs: { '8': [], '9': [] },
    saved: [['vaults.v1', [
      {
        root: '/vault', projectId: '8', rules: [
          { id: 'r1', folder: 'Work', parentId: null, enabled: true },
          { id: 'r2', folder: 'Off', parentId: null, enabled: false },
        ],
      },
      { root: '/second', projectId: '9', rules: [] },
    ]]],
  });
  const render = world.mount();
  const { row } = uiHelpers(render);
  await settled();
  const mappings = world.saved.get('mappings.v1');
  assert.equal(mappings.length, 2);
  assert.deepEqual(mappings[0], { id: 'r1', name: 'Work', folder: '/vault/Work', projectId: '8', parentId: null });
  assert.equal(mappings[1].name, 'second');
  assert.equal(mappings[1].folder, '/second');
  assert.equal(mappings[1].projectId, '9');
  assert.equal(mappings[1].parentId, null);
  assert.match(mappings[1].id, /^[0-9a-f-]{36}$/);
  assert.equal(world.saved.has('vaults.v1'), false);
  assert.ok(row('Work'));
  assert.ok(row('second'));
});

test('the ZIP ships exactly the declared executable entries and verifies both digests', () => {
  assert.deepEqual(Object.keys(files).sort(), ['README.md', 'backend.js', 'main.js', 'manifest.json'].map(name => prefix + name));
  assert.deepEqual(manifest.integrity, Object.fromEntries([manifest.main, manifest.backend.entry].map(name => [
    name, createHash('sha256').update(files[prefix + name]).digest('hex'),
  ])));
  assert.ok(existsSync(join(__dirname, 'dist', `${manifest.id}-${manifest.version}.zip`)));
  new Function('require', 'module', 'exports', files[prefix + manifest.backend.entry].toString('utf8'));
});
