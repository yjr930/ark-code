import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MARKDOWN_IMAGE_MAX_SOURCE, workspaceImagePath } from '../src/markdown-image-paths.ts';

const workspace = '/Users/someone/work/project';
const home = '/Users/someone';

test('relative sources stay relative', () => {
  assert.equal(workspaceImagePath('assets/a.png', workspace), 'assets/a.png');
  assert.equal(workspaceImagePath('./assets/../assets/a.png', workspace), 'assets/a.png');
});

test('absolute sources map only inside the workspace', () => {
  assert.equal(workspaceImagePath('/Users/someone/work/project/assets/a.png', workspace), 'assets/a.png');
  assert.equal(workspaceImagePath('/Users/someone/other/a.png', workspace), undefined);
  assert.equal(workspaceImagePath('/Users/someone/work/project', workspace), undefined);
});

test('URL sources are rejected', () => {
  assert.equal(workspaceImagePath('https://example.com/a.png', workspace), undefined);
  assert.equal(workspaceImagePath('//example.com/a.png', workspace), undefined);
  assert.equal(workspaceImagePath('data:image/png;base64,AAAA', workspace), undefined);
  assert.equal(MARKDOWN_IMAGE_MAX_SOURCE, 2048);
});

test('tilde sources expand through the home directory', () => {
  assert.equal(workspaceImagePath('~/work/project/assets/a.png', workspace, home), 'assets/a.png');
  assert.equal(workspaceImagePath('~/other/a.png', workspace, home), undefined);
  assert.equal(workspaceImagePath('~/work/project/assets/a.png', workspace), undefined);
  assert.equal(workspaceImagePath('~user/x.png', workspace, home), undefined);
  assert.equal(workspaceImagePath('~', workspace, home), undefined);
});

test('root home sources map inside the workspace with a single leading slash', () => {
  const rootWorkspace = '/work/project';
  assert.equal(workspaceImagePath('~/work/project/a.png', rootWorkspace, '/'), 'a.png');
  assert.equal(workspaceImagePath('~/work/project/assets/a.png', rootWorkspace, '/'), 'assets/a.png');
  assert.equal(workspaceImagePath('~user/x.png', rootWorkspace, '/'), undefined);
  assert.equal(workspaceImagePath('~', rootWorkspace, '/'), undefined);
});

test('Windows workspaces normalize tilde sources and keep outside sources unmapped', () => {
  const windowsWorkspace = 'C:\\work\\project';
  const windowsHome = 'C:\\Users\\someone';
  assert.equal(workspaceImagePath('C:\\work\\project\\assets\\a.png', windowsWorkspace), 'assets/a.png');
  assert.equal(workspaceImagePath('~/other.png', windowsWorkspace, windowsHome), undefined);
  assert.equal(workspaceImagePath('~/../../work/project/a.png', windowsWorkspace, windowsHome), undefined);
  assert.equal(workspaceImagePath('~', windowsWorkspace, windowsHome), undefined);
});
