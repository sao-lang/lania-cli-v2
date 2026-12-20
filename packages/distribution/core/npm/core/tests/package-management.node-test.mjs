/**
 * B 区：总包 → 命令子包管理（`lan package`）回归测试。
 *
 * 覆盖（对应 pending-followups-2026-12-20.md 的 B2/B3/B4/B5/B8）：
 * - B2：`lan package update` 显式版本安装 + 校验 node_modules 的 package.json.version；
 * - B3：install/uninstall/update 全部锚定总包目录（`npm --prefix <cliDir>`），
 *       用户项目的 package.json 不被碰；
 * - B4：只装 core 的原子形态下 `lan package install` 后子包可见（launcher 解析到）；
 * - B5：单独安装形态（npm publish 后独立 `npm install <cmd-pkg>` 的 bin wrapper）与
 *       总包形态互不影响；
 * - B8：`<cmd...>` 多目标、`--all`、失败不中断 + 末尾汇总、help 的版本/状态信息、
 *       TUI `--snapshot` 无交互帧。
 *
 * 运行：`node --test packages/distribution/core/npm/core/tests/package-management.node-test.mjs`
 *
 * 环境：夹具自带本地 HTTP registry（`local-registry.mjs`），不访问真实 npm。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { COMMAND_PACKAGES, createPackageFixture, platformPackageOf } from './package-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// tests/ 在 packages/distribution/core/npm/core/tests：上溯 6 级到仓库根。
const repoRoot = path.resolve(here, '..', '..', '..', '..', '..', '..');
const lanMjs = path.join(
  repoRoot,
  'packages',
  'distribution',
  'core',
  'npm',
  'core',
  'bin',
  'lan.mjs',
);

/**
 * 跑夹具里的 launcher（cwd=用户项目，HOME=夹具 home，LANIA 环境变量清零）。
 *
 * 必须**异步** spawn：launcher 调 `npm install` 时会访问夹具的本地 registry，
 * 后者跑在本进程的 event loop 上；`spawnSync` 会阻塞 event loop 导致 npm 挂起。
 */
function runLan(fixture, args, options = {}) {
  const env = {
    ...process.env,
    HOME: fixture.homeDir,
    USERPROFILE: fixture.homeDir,
    npm_config_registry: fixture.registryUrl,
    npm_config_update_notifier: 'false',
    ...(options.env ?? {}),
  };
  // 去掉可能从仓库环境泄漏进来的 LANIA_* 变量，避免开发态回退干扰夹具断言。
  for (const key of Object.keys(env)) {
    if (key.startsWith('LANIA_')) delete env[key];
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fixture.launcher, ...args], {
      cwd: options.cwd ?? fixture.userProject,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      resolve({ status: 1, signal: null, stdout, stderr, error });
    });
    child.on('close', (status, signal) => {
      resolve({ status, signal, stdout, stderr });
    });
  });
}

/** 通用异步子进程（经本地 registry 的 npm 调用/独立 bin 执行都必须异步，原因见 runLan）。 */
function runProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: options.shell ?? false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => resolve({ status: 1, signal: null, stdout, stderr, error }));
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function installedVersion(fixture, packageName) {
  const file = path.join(fixture.cliDir, 'node_modules', packageName, 'package.json');
  if (!fs.existsSync(file)) return null;
  return readJson(file).version;
}

test('B3: install/uninstall operate on the total package anchor, not the user project', async (t) => {
  const fixture = await createPackageFixture({ lanMjs, withPackages: [] });
  t.after(() => fixture.cleanup());
  const userBefore = fs.readFileSync(path.join(fixture.userProject, 'package.json'), 'utf8');

  const install = await runLan(fixture, ['package', 'install', 'env']);
  assert.equal(install.status, 0, `install 应成功：${install.stdout}\n${install.stderr}`);
  const envVersion = installedVersion(fixture, '@lania-cli-v2/cmd-env');
  assert.equal(envVersion, '0.0.3', '子包必须装到总包锚点目录（cli/node_modules）');

  // 用户项目零改动（package.json / node_modules 都不该出现）
  assert.equal(
    fs.readFileSync(path.join(fixture.userProject, 'package.json'), 'utf8'),
    userBefore,
    '用户项目 package.json 不得被改写',
  );
  assert.equal(
    fs.existsSync(path.join(fixture.userProject, 'node_modules')),
    false,
    '用户项目不得出现 node_modules（管理面必须锚定总包目录）',
  );

  // 卸载同样锚定总包目录
  const uninstall = await runLan(fixture, ['package', 'uninstall', 'env']);
  assert.equal(uninstall.status, 0, `uninstall 应成功：${uninstall.stderr}`);
  assert.equal(installedVersion(fixture, '@lania-cli-v2/cmd-env'), null, '卸载后子包应消失');
  assert.equal(
    fs.readFileSync(path.join(fixture.userProject, 'package.json'), 'utf8'),
    userBefore,
    '卸载也不得触碰用户项目',
  );
});

test('B2: update installs the explicit latest version and verifies package.json.version', async (t) => {
  const fixture = await createPackageFixture({ lanMjs, withPackages: ['@lania-cli-v2/cmd-env'] });
  t.after(() => fixture.cleanup());
  // 本地 registry 上 cmd-env 的 latest 是 0.0.4，本地装的是 0.0.3。
  const first = await runLan(fixture, ['package', 'update', 'env']);
  assert.equal(first.status, 0, `update 应成功：${first.stdout}\n${first.stderr}`);
  assert.equal(
    installedVersion(fixture, '@lania-cli-v2/cmd-env'),
    '0.0.4',
    'update 后版本必须变为 0.0.4',
  );
  assert.match(first.stdout, /0\.0\.3 -> 0\.0\.4/, 'output 应报告版本变化（显式校验）');

  // 第二次 update：已最新，不应再装（幂等）
  const second = await runLan(fixture, ['package', 'update', 'env']);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /已是最新版本 0\.0\.4/);
  assert.equal(installedVersion(fixture, '@lania-cli-v2/cmd-env'), '0.0.4');
});

test('B8: multi-target and --all with failure summary (failure does not abort)', async (t) => {
  const fixture = await createPackageFixture({ lanMjs, withPackages: [] });
  t.after(() => fixture.cleanup());

  // 多目标：两个一起装（初始总包未装任何子包）
  const multi = await runLan(fixture, ['package', 'install', 'env', 'git']);
  assert.equal(multi.status, 0, `${multi.stdout}\n${multi.stderr}`);
  assert.equal(installedVersion(fixture, '@lania-cli-v2/cmd-env'), '0.0.3');
  assert.equal(installedVersion(fixture, '@lania-cli-v2/cmd-git'), '0.0.3');
  // 多目标只处理点名的 2 个：汇总行是「2 成功」（而不是 7）。
  // （npm 首次安装会把 package.json 声明的依赖一并补齐，所以「未点名子包」的断言
  // 只看 launcher 自己的处理计数，不看 node_modules 的最终状态。）
  assert.match(multi.stdout, /完成：2 成功/, '多目标只处理点名的 2 个');

  // --all：7 个全部装（含 product）
  const all = await runLan(fixture, ['package', 'install', '--all']);
  assert.equal(all.status, 0, `${all.stdout}\n${all.stderr}`);
  for (const item of COMMAND_PACKAGES) {
    assert.equal(installedVersion(fixture, item.pkg), '0.0.3', `--all 应装上 ${item.pkg}`);
  }
  assert.match(all.stdout, /完成：7 成功/, '7 个命令子包（含 product）都要被 --all 覆盖');

  // --all 与具体名字互斥
  const conflict = await runLan(fixture, ['package', 'install', '--all', 'env']);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /--all 不能与具体子包名同时使用/);

  // 失败不中断：update --all 时 7 个里只有 cmd-env 有 0.0.4（其余 6 个最新即 0.0.3，
  // 属于「已是最新」而非失败）。要覆盖「失败不中断 + 末尾失败清单」，把 cmd-git 的
  // 本地 registry 元数据改成 0.0.5 但**不发布 tarball** → npm install 必然 404 失败，
  // 其余 6 个照常成功/已最新，末尾汇总失败清单 1 项（git）。
  const metadataFile = path.join(
    fixture.root,
    'registry',
    'packages',
    '@lania-cli-v2__cmd-git',
    'metadata.json',
  );
  const brokenMetadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
  brokenMetadata['dist-tags'].latest = '0.0.5';
  brokenMetadata.versions['0.0.5'] = {
    ...brokenMetadata.versions['0.0.3'],
    version: '0.0.5',
    dist: { tarball: `${fixture.registryUrl}@lania-cli-v2/cmd-git/-/cmd-git-0.0.5.tgz` },
  };
  fs.writeFileSync(metadataFile, JSON.stringify(brokenMetadata, null, 2));

  const updateAll = await runLan(fixture, ['package', 'update', '--all']);
  assert.notEqual(updateAll.status, 0, '存在失败时退出码应非 0');
  assert.match(updateAll.stderr, /失败清单：/, '末尾应给出失败清单');
  assert.match(
    updateAll.stdout,
    /cmd-env.*0\.0\.3 -> 0\.0\.4/,
    'cmd-env 应成功更新到 0.0.4（不被 git 失败中断）',
  );
  const failedLines = updateAll.stderr.split('\n').filter((line) => line.trim().startsWith('- '));
  assert.equal(failedLines.length, 1, `失败清单应只列 git（不中断），实际：\n${updateAll.stderr}`);
  assert.ok(
    updateAll.stderr.includes('- git (@lania-cli-v2/cmd-git)'),
    `失败清单应列出 git，实际：\n${updateAll.stderr}`,
  );
});

test('B4: atomic shape (core only) — install makes the subpackage visible to the launcher', async (t) => {
  const fixture = await createPackageFixture({
    lanMjs,
    withPackages: [],
    atomicPackages: ['@lania-cli-v2/cmd-env'],
    withCliInCore: false,
  });
  t.after(() => fixture.cleanup());

  // 没有总包可解析时，锚点 = core 自身目录（`packageRoot()` 回退）。
  const listBefore = await runLan(fixture, ['package', 'list']);
  assert.equal(listBefore.status, 0, listBefore.stderr);
  assert.match(listBefore.stdout, /env\s+已安装/, '原子形态下 env 通过 core/node_modules 可见');
  assert.match(listBefore.stdout, /workspace\s+未安装/, '未安装的子包显示未安装');

  const install = await runLan(fixture, ['package', 'install', 'git']);
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
  const gitFile = path.join(
    fixture.coreDir,
    'node_modules',
    '@lania-cli-v2',
    'cmd-git',
    'package.json',
  );
  assert.ok(fs.existsSync(gitFile), '原子形态（无总包）应装到 core 目录并被 launcher 解析到');
  assert.equal(readJson(gitFile).version, '0.0.3');

  const listAfter = await runLan(fixture, ['package', 'list']);
  assert.match(listAfter.stdout, /git\s+已安装/, '安装后 launcher 必须能看到 cmd-git');
});

test('B5: total package and atomic install shape do not interfere with each other', async (t) => {
  const fixture = await createPackageFixture({
    lanMjs,
    withPackages: ['@lania-cli-v2/cmd-env', '@lania-cli-v2/cmd-git'],
    atomicPackages: ['@lania-cli-v2/cmd-env'],
  });
  t.after(() => fixture.cleanup());

  // 总包形态：卸载 git 不影响 env 与其它已装子包、不影响总包自身。
  const uninstall = await runLan(fixture, ['package', 'uninstall', 'git']);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.equal(
    installedVersion(fixture, '@lania-cli-v2/cmd-env'),
    '0.0.3',
    '卸载 git 不应影响 cmd-env',
  );
  assert.ok(fs.existsSync(path.join(fixture.cliDir, 'package.json')), '不得破坏总包自身');
  assert.equal(installedVersion(fixture, '@lania-cli-v2/cmd-git'), null, 'git 已卸载');
  // 再装回来
  const reinstall = await runLan(fixture, ['package', 'install', 'git']);
  assert.equal(reinstall.status, 0, reinstall.stderr);
  assert.equal(installedVersion(fixture, '@lania-cli-v2/cmd-git'), '0.0.3');

  // 单独安装形态（B5 核心）：在独立用户项目里 `npm install @lania-cli-v2/cmd-env`
  // （走本地 registry 的真实 HTTP 路径），独立的 bin wrapper 必须可执行。
  const standaloneProject = path.join(fixture.root, 'standalone-project');
  fs.mkdirSync(standaloneProject, { recursive: true });
  fs.writeFileSync(
    path.join(standaloneProject, 'package.json'),
    JSON.stringify({ name: 'standalone-project', version: '1.0.0' }),
  );
  const npmrc = path.join(standaloneProject, '.npmrc');
  fs.writeFileSync(npmrc, `registry=${fixture.registryUrl}\n`);
  const npmInstall = await runProcess(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['install', '@lania-cli-v2/cmd-env@0.0.3', '--no-audit', '--no-fund'],
    {
      cwd: standaloneProject,
      shell: process.platform === 'win32',
      env: { ...process.env, npm_config_update_notifier: 'false' },
    },
  );
  assert.equal(npmInstall.status, 0, `独立 npm install 应成功：${npmInstall.stderr}`);
  const wrapper = path.join(
    standaloneProject,
    'node_modules',
    '@lania-cli-v2',
    'cmd-env',
    'bin',
    'lan-env.mjs',
  );
  assert.ok(fs.existsSync(wrapper), '独立安装后 cmd-env 的 bin wrapper 必须存在');
  const standalone = await runProcess(process.execPath, [wrapper], { cwd: standaloneProject });
  assert.equal(standalone.status, 0, `独立 bin 必须可执行：${standalone.stderr}`);
  assert.match(standalone.stdout, /"name":"@lania-cli-v2\/cmd-env"/);
  // 互不影响：总包形态的 cmd-env 仍在、原子形态的 core/node_modules/cmd-env 仍在。
  assert.equal(installedVersion(fixture, '@lania-cli-v2/cmd-env'), '0.0.3');
  assert.ok(
    fs.existsSync(
      path.join(fixture.coreDir, 'node_modules', '@lania-cli-v2', 'cmd-env', 'package.json'),
    ),
    '原子形态的 cmd-env 必须仍在',
  );
});

test('B8: --help shows installed subpackage versions and status, uninstalled counts', async (t) => {
  const fixture = await createPackageFixture({
    lanMjs,
    withPackages: ['@lania-cli-v2/cmd-env', '@lania-cli-v2/cmd-git'],
  });
  t.after(() => fixture.cleanup());

  const help = await runLan(fixture, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /env\s+0\.0\.3\s+已安装/, '已安装子包应展示版本与状态');
  assert.match(help.stdout, /git\s+0\.0\.3\s+已安装/);
  assert.match(help.stdout, /另有 5 个命令子包未安装/, '未安装子包给计数');
  assert.match(help.stdout, /lan package list/, '并指向 lan package list');
  assert.ok(!help.stdout.includes('workspace  0.0.3'), '未安装命令不逐条列出');

  // 禁用后从命令清单消失并计入禁用数
  const disable = await runLan(fixture, ['package', 'disable', 'env']);
  assert.equal(disable.status, 0, disable.stderr);
  const help2 = await runLan(fixture, ['--help']);
  assert.ok(!/env\s+0\.0\.3\s+已安装/.test(help2.stdout), '禁用子包不应在命令清单里');
  assert.match(help2.stdout, /1 个已禁用/);
});

test('B8: lan package ui --snapshot renders 7 subpackages with versions and status', async (t) => {
  const fixture = await createPackageFixture({
    lanMjs,
    withPackages: ['@lania-cli-v2/cmd-env'],
  });
  t.after(() => fixture.cleanup());

  const snapshot = await runLan(fixture, ['package', 'ui', '--snapshot']);
  assert.equal(snapshot.status, 0, snapshot.stderr);
  assert.match(snapshot.stdout, /lan package — 命令子包管理/);
  assert.match(snapshot.stdout, /i 安装\s+u 更新\s+x 卸载/, 'TUI 应展示按键说明');
  for (const item of COMMAND_PACKAGES) {
    assert.match(snapshot.stdout, new RegExp(item.command), `快照必须列出 ${item.command}`);
  }
  assert.match(snapshot.stdout, /env\s+已安装\s+0\.0\.3/, '已安装子包展示版本+状态');
  assert.match(snapshot.stdout, /workspace\s+未安装\s+-/, '未安装子包展示未安装');
  assert.match(snapshot.stdout, /共 7 个子包，已安装 1 个/);
});
