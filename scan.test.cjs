const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

async function loadBackend(fsOverrides = {}) {
  const source = await fs.readFile(path.join(__dirname, 'backend.js'), 'utf8');
  const plugin = { exports: {} };
  runInNewContext(source, {
    module: plugin,
    require(name) {
      if (name === '@tau/plugins/backend') return { defineBackend: value => value };
      if (name === 'node:fs/promises') return { ...fs, ...fsOverrides };
      return require(name);
    },
  });
  const methods = new Map();
  plugin.exports.default.create().activate({
    register() {},
    rpc: {
      register(name, schema, handler) {
        methods.set(name, async input => {
          const result = await handler(schema.input.parse(input));
          return JSON.parse(JSON.stringify(schema.output.parse(result)));
        });
      },
    },
  });
  return (name, input) => {
    assert.ok(methods.has(name), `Backend did not register ${name}`);
    return methods.get(name)(input);
  };
}

async function createVault(t, fixtures) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'tau-vault-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [relative, body] of Object.entries(fixtures)) {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  return root;
}

function assertReplySize(value) {
  const reply = { type: 'result', generation: 'g'.repeat(36), id: 'r'.repeat(128), value };
  const bytes = Buffer.byteLength(JSON.stringify(reply), 'utf8');
  assert.ok(bytes <= 256 * 1024, `reply is ${bytes} serialized UTF-8 bytes`);
}

test('scoped scan keeps Vault-relative identities and excludes sibling notes', async t => {
  const root = await createVault(t, { 'work/a.md': 'a', 'work/sub/b.md': 'b', 'work.md': 'outside', '.hidden/x.md': 'hidden' });
  const call = await loadBackend();
  const scan = await call('vault.scan', { root, folder: 'work' });
  assert.equal(scan.folder, 'work');
  assert.deepEqual((await readPages(call, scan)).map(note => note.path), ['work/a.md', 'work/sub/b.md']);
  await assert.rejects(call('vault.scan', { root, folder: '..' }), /子文件夹/);
  await assert.rejects(call('vault.scan', { root, folder: '.hidden' }), /隐藏/);
  await fs.symlink(path.join(root, 'work'), path.join(root, 'alias'), 'junction');
  await assert.rejects(call('vault.scan', { root, folder: 'alias' }), /链接/);
});

async function readPages(call, scan) {
  assertReplySize(scan);
  const { scanId, pages } = scan;
  const notes = [];
  for (let index = 0; index < pages; index++) {
    const result = await call('vault.page', { scanId, index });
    assert.deepEqual(Object.keys(result), ['notes']);
    assert.ok(result.notes.length > 0, 'a page should not be empty');
    assertReplySize(result);
    notes.push(...result.notes);
  }
  return notes;
}

test('scans nested Markdown under the canonical root and lists visible attachments separately', async t => {
  const root = await createVault(t, {
    '收件箱.md': '# 收件箱',
    '1/1.1.md': '# 阅读计划',
    '1/1.1/摘录.md': '# 读书',
    '2/2.1/摘录.MD': '# 会议',
    '.obsidian/隐藏.md': '# 配置',
    '1/.hidden.md': '# 隐藏',
    '1/附件.txt': 'skip',
    'attachments/notebook.md': 'ordinary Markdown',
    'attachments/picture.png': 'skip',
  });
  const call = await loadBackend();
  const result = await call('vault.scan', { root: root + '/1/..' });
  assert.deepEqual(Object.keys(result).sort(), ['attachments', 'errors', 'pages', 'root', 'scanId']);
  assert.equal(result.root, await fs.realpath(root));
  assert.equal(typeof result.scanId, 'string');
  assert.ok(result.scanId.length);
  assert.equal(result.pages, 1);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.attachments, [
    { path: '1/附件.txt', size: 4 },
    { path: 'attachments/picture.png', size: 4 },
  ]);
  const notes = await readPages(call, result);
  assert.deepEqual(notes, [
    { path: '1/1.1.md', markdown: '# 阅读计划', characters: 6 },
    { path: '1/1.1/摘录.md', markdown: '# 读书', characters: 4 },
    { path: '2/2.1/摘录.MD', markdown: '# 会议', characters: 4 },
    { path: 'attachments/notebook.md', markdown: 'ordinary Markdown', characters: 17 },
    { path: '收件箱.md', markdown: '# 收件箱', characters: 5 },
  ].sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true })));
  await assert.rejects(() => call('vault.scan', { root: 'relative' }), /绝对路径/);
  await assert.rejects(() => call('vault.scan', { root: path.join(root, 'missing') }), /不存在|ENOENT/);
});

test('serializes a large Vault across bounded pages without dropping short notes', async t => {
  const fixtures = {};
  for (let n = 1; n <= 24; n++) fixtures[`目录/${n}.md`] = `# ${n}\n${'中\u0000"\\'.repeat(7000)}`;
  assert.ok(Buffer.byteLength(JSON.stringify(fixtures)) > 1024 * 1024);
  const root = await createVault(t, fixtures);
  const call = await loadBackend();
  const scan = await call('vault.scan', { root });
  assert.ok(scan.pages > 1);
  const notes = await readPages(call, scan);
  assert.deepEqual(notes, Object.entries(fixtures).map(([path, markdown]) => ({ path, markdown, characters: markdown.length })));
});

test('reassembles a two-million-character note from bounded, ordered, surrogate-safe parts', async t => {
  const markdown = '😀中\u0000"\\\n🙂x'.repeat(200_000);
  assert.equal(markdown.length, 2_000_000);
  const root = await createVault(t, { '长笔记.md': markdown });
  const call = await loadBackend();
  const scan = await call('vault.scan', { root });
  const parts = await readPages(call, scan);
  assert.ok(parts.length > 1);
  for (const [index, part] of parts.entries()) {
    assert.equal(part.path, '长笔记.md');
    assert.equal(part.characters, markdown.length);
    assert.equal(part.part, index);
    assert.equal(part.last, index === parts.length - 1);
    assert.ok(part.markdown.length > 0);
    assert.doesNotMatch(part.markdown, /[\uD800-\uDFFF]/u);
  }
  assert.equal(parts.map(part => part.markdown).join(''), markdown);
});

test('returns size and read failures as note errors without dropping readable siblings', async t => {
  const root = await createVault(t, {
    'bad.md': 'unreadable in the test',
    'good.md': 'working',
    'too-big.md': 'a'.repeat(2_000_001),
  });
  const call = await loadBackend({
    async readFile(file, ...options) {
      if (path.basename(file) === 'bad.md') throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
      return fs.readFile(file, ...options);
    },
  });
  const scan = await call('vault.scan', { root });
  assert.deepEqual(scan.errors, []);
  const [bad, good, tooBig] = await readPages(call, scan);
  assert.equal(bad.path, 'bad.md');
  assert.match(bad.error, /Access denied|EACCES/);
  assert.ok(!Object.hasOwn(bad, 'markdown'));
  assert.deepEqual(good, { path: 'good.md', markdown: 'working', characters: 7 });
  assert.equal(tooBig.path, 'too-big.md');
  assert.match(tooBig.error, /2[,.]?000[,.]?000/);
  assert.ok(!Object.hasOwn(tooBig, 'markdown'));
});

test('rejects a file too large to fit the character limit before loading its contents', async t => {
  const root = await createVault(t, { 'large.md': '', 'good.md': 'working' });
  await fs.truncate(path.join(root, 'large.md'), 6_000_001);
  const call = await loadBackend({
    async readFile(file, ...options) {
      if (path.basename(file) === 'large.md') throw new Error('should not load this file');
      return fs.readFile(file, ...options);
    },
  });
  const scan = await call('vault.scan', { root });
  const [good, large] = await readPages(call, scan);
  assert.deepEqual(good, { path: 'good.md', markdown: 'working', characters: 7 });
  assert.equal(large.path, 'large.md');
  assert.match(large.error, /2[,.]?000[,.]?000/);
  assert.ok(!Object.hasOwn(large, 'markdown'));
});

test('keeps scanning after a nested directory becomes unreadable', async t => {
  const root = await createVault(t, { 'denied/secret.md': 'hidden by the read failure', 'good.md': 'working' });
  const call = await loadBackend({
    async readdir(dir, ...options) {
      if (path.basename(dir) === 'denied') throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
      return fs.readdir(dir, ...options);
    },
  });
  const scan = await call('vault.scan', { root });
  assert.equal(scan.errors.length, 1);
  assert.match(scan.errors[0], /denied/);
  assert.deepEqual(await readPages(call, scan), [{ path: 'good.md', markdown: 'working', characters: 7 }]);
});

test('serves only the current scan snapshot by ID and valid page index', async t => {
  const root = await createVault(t, { 'note.md': 'before' });
  const outside = await createVault(t, { 'outside.md': 'not scanned' });
  const call = await loadBackend();
  const first = await call('vault.scan', { root });
  await fs.writeFile(path.join(root, 'note.md'), 'after');
  const firstPage = await call('vault.page', { scanId: first.scanId, index: 0, path: path.join(outside, 'outside.md') });
  assert.deepEqual(firstPage.notes, [{ path: 'note.md', markdown: 'before', characters: 6 }]);
  for (const index of [-1, 0.25, '0', first.pages]) {
    await assert.rejects(() => call('vault.page', { scanId: first.scanId, index }));
  }
  const second = await call('vault.scan', { root });
  assert.notEqual(first.scanId, second.scanId);
  await assert.rejects(() => call('vault.page', { scanId: first.scanId, index: 0 }));
  await assert.rejects(() => call('vault.page', { scanId: 'not-a-scan', index: 0 }));
  assert.deepEqual(await readPages(call, second), [{ path: 'note.md', markdown: 'after', characters: 5 }]);
});

test('does not replace a newer snapshot when an older scan finishes late', async t => {
  const firstRoot = await createVault(t, { 'slow.md': 'older' });
  const secondRoot = await createVault(t, { 'fast.md': 'newer' });
  let enteredSlowRead;
  const slowReadEntered = new Promise(resolve => { enteredSlowRead = resolve; });
  let finishSlowRead;
  const slowReadAllowed = new Promise(resolve => { finishSlowRead = resolve; });
  const call = await loadBackend({
    async readFile(file, ...options) {
      if (path.basename(file) === 'slow.md') {
        enteredSlowRead();
        await slowReadAllowed;
      }
      return fs.readFile(file, ...options);
    },
  });
  const first = call('vault.scan', { root: firstRoot });
  await slowReadEntered;
  const second = await call('vault.scan', { root: secondRoot });
  finishSlowRead();
  await assert.rejects(first);
  assert.deepEqual(await readPages(call, second), [{ path: 'fast.md', markdown: 'newer', characters: 5 }]);
});

test('bounds scan metadata even when many directories fail', async t => {
  const fixtures = { 'good.md': 'working' };
  for (let index = 0; index < 180; index++) fixtures[`denied${index}/note.md`] = 'unused';
  const root = await createVault(t, fixtures);
  const call = await loadBackend({
    async readdir(dir, ...options) {
      if (path.basename(dir).startsWith('denied')) throw new Error('\u0000'.repeat(1000));
      return fs.readdir(dir, ...options);
    },
  });
  const scan = await call('vault.scan', { root });
  assert.ok(scan.errors.length > 0);
  assert.deepEqual(await readPages(call, scan), [{ path: 'good.md', markdown: 'working', characters: 7 }]);
});

test('returns zero pages for a Vault with no Markdown and still lists its attachments', async t => {
  const root = await createVault(t, { 'image.png': 'asset' });
  const call = await loadBackend();
  const scan = await call('vault.scan', { root });
  assert.equal(scan.pages, 0);
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.attachments, [{ path: 'image.png', size: 5 }]);
  await assert.rejects(() => call('vault.page', { scanId: scan.scanId, index: 0 }));
});

test('serves scanned attachments in bounded base64 chunks and rejects stale or unknown requests', async t => {
  const payload = Buffer.alloc(900_000);
  for (let index = 0; index < payload.length; index++) payload[index] = (index * 31 + 7) & 0xff;
  const root = await createVault(t, { 'note.md': '![pic](big.png)', 'big.png': payload });
  const call = await loadBackend();
  const scan = await call('vault.scan', { root });
  assert.deepEqual(scan.attachments, [{ path: 'big.png', size: payload.length }]);
  const expectedChunks = Math.ceil(payload.length / (180 * 1024));
  assert.ok(expectedChunks > 1);
  const parts = [];
  let total = 0;
  for (let index = 0; ; index++) {
    const chunk = await call('vault.attachment', { scanId: scan.scanId, path: 'big.png', index });
    assertReplySize(chunk);
    assert.equal(chunk.path, 'big.png');
    assert.equal(chunk.size, payload.length);
    assert.equal(chunk.total, expectedChunks);
    assert.equal(chunk.index, index);
    assert.equal(chunk.last, index === expectedChunks - 1);
    parts.push(Buffer.from(chunk.data, 'base64'));
    total++;
    if (chunk.last) break;
  }
  assert.equal(total, expectedChunks);
  assert.deepEqual(Buffer.concat(parts), payload);
  await assert.rejects(() => call('vault.attachment', { scanId: scan.scanId, path: 'missing.png', index: 0 }), /不在本次扫描范围/);
  await assert.rejects(() => call('vault.attachment', { scanId: scan.scanId, path: 'big.png', index: expectedChunks }), /分片不存在/);
  await assert.rejects(() => call('vault.attachment', { scanId: scan.scanId, path: 'note.md', index: 0 }), /不在本次扫描范围/);
  await assert.rejects(() => call('vault.attachment', { scanId: 'stale', path: 'big.png', index: 0 }), /扫描已失效/);
  await assert.rejects(() => call('vault.attachment', { scanId: scan.scanId, path: 'big.png', index: -1 }), /附件读取参数无效/);
  const next = await call('vault.scan', { root });
  await assert.rejects(() => call('vault.attachment', { scanId: scan.scanId, path: 'big.png', index: 0 }), /扫描已失效/);
  assert.equal(next.scanId === scan.scanId, false);
});

test('rejects attachments over the size limit without loading them', async t => {
  const root = await createVault(t, { 'huge.pdf': 'x' });
  await fs.truncate(path.join(root, 'huge.pdf'), 50 * 1024 * 1024 + 1);
  const call = await loadBackend();
  const scan = await call('vault.scan', { root });
  assert.deepEqual(scan.attachments, [{ path: 'huge.pdf', size: 50 * 1024 * 1024 + 1 }]);
  await assert.rejects(() => call('vault.attachment', { scanId: scan.scanId, path: 'huge.pdf', index: 0 }), /50 MB/);
});

if (process.env.TAU_TEST_VAULT) {
  test('reads all six Markdown samples from the Windows test vault', async () => {
    const call = await loadBackend();
    const root = process.env.TAU_TEST_VAULT;
    const scan = await call('vault.scan', { root });
    assert.equal(scan.root, await fs.realpath(root));
    assert.deepEqual(scan.errors, []);
    const notes = await readPages(call, scan);
    assert.deepEqual(notes.map(note => note.path).sort(), [
      '1/1.1.md',
      '1/1.1/摘录.md',
      '1/1.2/观察.md',
      '10/10.3/待办.md',
      '2/2.1/摘录.md',
      '收件箱.md',
    ]);
    assert.ok(notes.every(note => note.characters > 0));
  });
}
