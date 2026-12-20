/**
 * 子包管理测试夹具：在临时目录里搭一套**开发形态**的总包目录 + 本地 HTTP registry。
 *
 * 目的：在不触碰真实 npm registry、不触碰用户项目的情况下，端到端验证
 * `lan package install/uninstall/update` 的「作用域锚定总包目录」（B3）、
 * 「显式版本 + 版本校验」（B2）、「只装 core 的原子形态」（B4）与
 * 「总包形态 + 单独安装互不影响」（B5，含 npm publish/install 的真实 HTTP 路径）。
 *
 * 目录布局（与 pnpm workspace 的 junction 布局等价）：
 * ```text
 * <root>/cli/                       ← 总包锚点（B3：npm --prefix 指向这里）
 *   package.json                    @lania-cli-v2/cli, dependencies: core + 7 个 cmd-*
 *   node_modules/@lania-cli-v2/     各依赖的 junction 指向 <root>/targets/pkgs
 * <root>/core/                      ← 原子形态：仓库 core 包的真实拷贝 + node_modules
 *   node_modules/@lania-cli-v2/cli  → ../../../targets/pkgs/@lania-cli-v2/cli（默认）
 *   node_modules/@lania-cli-v2/cmd-env → ../../../targets/pkgs/@lania-cli-v2/cmd-env
 * <root>/targets/pkgs/@lania-cli-v2/cmd-*   子包实体（带平台包二进制）
 * <root>/user-project/              ← 用户项目（必须零改动：package.json 不被碰）
 * <root>/home/                      ← 独立 HOME（package state 落在 ~/.lania/packages.json）
 * <root>/registry/                  ← 本地 HTTP registry 的存储目录
 * ```
 *
 * 本夹具**不复制**仓库里的 launcher：调用方传入 `lan.mjs` 的绝对路径，测试直接
 * `node <lan.mjs>` 跑（保证测的就是仓库里被改的那个文件）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { startLocalRegistry } from './local-registry.mjs';

/** 已知 7 个命令子包（与 known-commands.json 的 commands 顺序一致）。 */
export const COMMAND_PACKAGES = [
  { command: 'workspace', pkg: '@lania-cli-v2/cmd-workspace', bin: 'lan-workspace' },
  { command: 'release', pkg: '@lania-cli-v2/cmd-release', bin: 'lan-release' },
  { command: 'git', pkg: '@lania-cli-v2/cmd-git', bin: 'lan-git' },
  { command: 'tools', pkg: '@lania-cli-v2/cmd-tools', bin: 'lan-tools' },
  { command: 'env', pkg: '@lania-cli-v2/cmd-env', bin: 'lan-env' },
  { command: 'pi', pkg: '@lania-cli-v2/cmd-pi', bin: 'lan-pi' },
  { command: 'product', pkg: '@lania-cli-v2/cmd-product', bin: 'lan-product' },
];

const isWindows = process.platform === 'win32';
const platformSuffix = isWindows
  ? 'win32-x64'
  : process.platform === 'darwin'
    ? 'darwin-arm64'
    : 'linux-x64';

/** 平台包名。 */
export function platformPackageOf(pkg) {
  return `${pkg}-${platformSuffix}`;
}

/** 在 dir 下确保 node_modules/<scope>/<name> 指向 target（junction on win）。 */
function linkPackage(dir, packageName, target) {
  const scope = packageName.split('/')[0];
  const name = packageName.split('/')[1];
  const scopeDir = path.join(dir, 'node_modules', scope);
  fs.mkdirSync(scopeDir, { recursive: true });
  const link = path.join(scopeDir, name);
  if (fs.existsSync(link)) return link;
  if (isWindows) {
    fs.symlinkSync(target, link, 'junction');
  } else {
    fs.symlinkSync(target, link, 'dir');
  }
  return link;
}

function writePackage(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
}

/** 一个带版本号的子包实体（含平台包二进制，用于验证「可见性」与「单独安装形态」）。 */
function createCommandTarget(targetsRoot, { pkg, bin, version = '0.0.3' }) {
  const platformName = `${pkg}-${platformSuffix}`;
  const dir = path.join(targetsRoot, pkg);
  writePackage(dir, {
    name: pkg,
    version,
    type: 'module',
    // npm 要求 bin 路径相对包根（不能以 ./ 开头，也不能是绝对路径）且不能含扩展名外的
    // 子目录引用错误；真实仓库的 `./bin/lan-env.mjs` 在 npm 10 上会被 auto-correct 掉，
    // 夹具统一写 `bin/<bin>.mjs`（与 npm 规范化后的形态一致）。
    bin: { [bin]: `bin/${bin}.mjs` },
    optionalDependencies: { [platformName]: version },
  });
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, `${bin}.mjs`),
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ name: '${pkg}', version: '${version}' }));\n`,
    'utf8',
  );
  const platformDir = path.join(targetsRoot, platformName);
  writePackage(platformDir, {
    name: platformName,
    version,
    os: [isWindows ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'],
    cpu: [process.arch === 'arm64' ? 'arm64' : 'x64'],
  });
  const pbin = path.join(platformDir, 'bin');
  fs.mkdirSync(pbin, { recursive: true });
  const binFile = path.join(pbin, isWindows ? `${bin}.exe` : bin);
  if (isWindows) {
    fs.writeFileSync(binFile, 'stub', 'utf8');
  } else {
    fs.writeFileSync(binFile, `#!/bin/sh\necho '{"name":"${pkg}"}'\n`, { mode: 0o755 });
  }
  return { dir, platformName };
}

/**
 * 写入 npm 的隐藏 lock（`node_modules/.package-lock.json`）：声明哪些子包「已链接」。
 *
 * npm install 的 reify 依赖这份文件计算「已安装」集合：没有它，npm 会把
 * package.json 里缺失的依赖当成需要新装的包（连 file: 依赖也会被 npm 去读 registry
 * 的 404），从而在首次 `--prefix` 安装时把 7 个子包全拉一遍。
 */
function writeHiddenLock(packageDir, targetsRoot, linkedPackages) {
  const lockFile = path.join(packageDir, 'node_modules', '.package-lock.json');
  const packages = {};
  // 已链接的包（npm 的 junction/symlink 形态，与 pnpm workspace 链接一致）。
  const linked = ['@lania-cli-v2/core', ...COMMAND_PACKAGES.map((item) => item.pkg)];
  for (const pkg of linked) {
    if (pkg !== '@lania-cli-v2/core' && !linkedPackages.includes(pkg)) continue;
    packages[`node_modules/${pkg}`] = {
      version: '0.0.3',
      resolved: path
        .relative(path.join(packageDir, 'node_modules'), path.join(targetsRoot, pkg))
        .split(path.sep)
        .join('/'),
      link: true,
    };
  }
  fs.writeFileSync(
    lockFile,
    `${JSON.stringify({ name: '@lania-cli-v2/cli', version: '0.0.3', lockfileVersion: 3, requires: true, packages }, null, 2)}\n`,
    'utf8',
  );
}

/**
 * 用 `npm publish` 把一个包实体发布到本地 registry（走真实 HTTP 路径，不是手写 metadata）。
 *
 * 必须用**异步** `spawn`：本地 registry 跑在当前进程的 event loop 里，`spawnSync`
 * 会阻塞 event loop，导致 npm 的 HTTP 请求永远等不到响应。
 */
export function publishPackageToRegistry(registryUrl, targetDir, options = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
  // `npm publish` 需要凭证入口（本地 registry 不校验 token）。凭证必须按 `//host/path/`
  // 前缀（nerfDart）写入，且给 `--registry` 的 URL 带尾部 `/` 才会被 npm 认到；
  // 临时 userconfig 放在**包目录之外**，避免被打进 tarball。
  const normalized = registryUrl.endsWith('/') ? registryUrl : `${registryUrl}/`;
  // npm 的 nerfDart：`//host:port/`（不带协议前缀的重复斜杠），本地 registry 必须精确匹配。
  const nerfed = `//${new URL(normalized).host}${new URL(normalized).pathname}`;
  const npmrc = path.join(targetDir, '..', `.publish-npmrc-${pkg.version}.tmp`);
  fs.writeFileSync(npmrc, [`registry=${normalized}`, `${nerfed}:_authToken=test-token`].join('\n'));
  const env = {
    ...process.env,
    HOME: path.dirname(targetDir),
    USERPROFILE: path.dirname(targetDir),
    npm_config_userconfig: npmrc,
    npm_config_registry: normalized,
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
  };
  // 显式 `--userconfig`：npm 的 env 覆盖在某些场景不生效（实测 npm 11），
  // 传命令行参数最稳；`--registry` 也显式给带尾斜杠的 URL。
  return new Promise((resolve, reject) => {
    const child = spawn(
      'npm',
      [
        'publish',
        '--ignore-scripts',
        '--tag',
        options.tag ?? 'latest',
        '--access',
        'public',
        '--registry',
        normalized,
        '--userconfig',
        npmrc,
      ],
      { cwd: targetDir, env, shell: isWindows, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      fs.rmSync(npmrc, { force: true });
      reject(error);
    });
    child.on('close', (code) => {
      fs.rmSync(npmrc, { force: true });
      if (code !== 0) {
        reject(
          new Error(
            `npm publish ${pkg.name}@${pkg.version} failed (exit ${code}):\n${stderr}\n${stdout}`,
          ),
        );
        return;
      }
      resolve();
    });
  });
}

/**
 * 生成测试环境。返回各路径与清理函数。
 *
 * @param {object} options
 * @param {string} options.lanMjs  仓库里的 launcher 绝对路径
 * @param {string[]} [options.withPackages]    总包形态里初始就链接的子包（默认全 7 个）
 * @param {string[]} [options.atomicPackages]  原子形态（core/node_modules）里初始链接的子包（默认 ['@lania-cli-v2/cmd-env']）
 * @param {boolean} [options.withCliInCore]    原子形态里 core 能否解析到 cli（默认 true）
 * @param {boolean} [options.startRegistry]    是否启动本地 HTTP registry（默认 true）
 * @param {boolean} [options.publishBase]      把 0.0.3 全部实体发布到 registry（默认 true）
 * @param {boolean} [options.publishNextEnv]   把 cmd-env 0.0.4 发布到 registry（默认 true）
 */
export async function createPackageFixture(options) {
  const {
    lanMjs,
    withPackages = COMMAND_PACKAGES.map((p) => p.pkg),
    atomicPackages = ['@lania-cli-v2/cmd-env'],
    withCliInCore = true,
    startRegistry = true,
    publishBase = true,
    publishNextEnv = true,
  } = options;
  const root = fs.mkdtempSync(
    path.join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'lania-pkg-'),
  );
  const cliDir = path.join(root, 'cli');
  const coreDir = path.join(root, 'core');
  const targetsRoot = path.join(root, 'targets', 'pkgs');
  const userProject = path.join(root, 'user-project');
  const homeDir = path.join(root, 'home');
  const registryStorage = path.join(root, 'registry');
  fs.mkdirSync(targetsRoot, { recursive: true });
  fs.mkdirSync(userProject, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(registryStorage, { recursive: true });

  // 用户项目：带 package.json，管理面绝不能改写它。
  writePackage(userProject, {
    name: 'user-project',
    version: '1.0.0',
    dependencies: { leftpad: '^1.0.0' },
  });

  // 子包实体（每个子包一个独立的实体目录）。
  for (const item of COMMAND_PACKAGES) {
    createCommandTarget(targetsRoot, item);
  }
  writePackage(path.join(targetsRoot, '@lania-cli-v2/core'), {
    name: '@lania-cli-v2/core',
    version: '0.0.3',
  });

  // 总包实体：就是 `cli/` 目录本身（与真实 pnpm 布局一致：`node_modules/@lania-cli-v2/cli`
  // 是指向 `packages/distribution/cli/npm/cli` 的 junction，**不是**另一个实体目录）。
  // 依赖用 registry 精确版本（与仓库 cli/package.json 的 `"0.0.3"` 同构）：npm 只依据
  // `node_modules/.package-lock.json` 判断「已安装」，已链接的包会被保留，缺失的才会去
  // registry 拉（夹具的本地 registry 有 0.0.3 全部实体，所以不会 404）。
  writePackage(cliDir, {
    name: '@lania-cli-v2/cli',
    version: '0.0.3',
    type: 'module',
    dependencies: {
      '@lania-cli-v2/core': '0.0.3',
      ...Object.fromEntries(COMMAND_PACKAGES.map((item) => [item.pkg, '0.0.3'])),
    },
  });

  linkPackage(cliDir, '@lania-cli-v2/core', path.join(targetsRoot, '@lania-cli-v2/core'));
  for (const item of COMMAND_PACKAGES) {
    if (withPackages.includes(item.pkg)) {
      linkPackage(cliDir, item.pkg, path.join(targetsRoot, item.pkg));
    }
  }
  // 首次 `npm install` 时的「已存在」状态：写入 package-lock 式的 .package-lock.json，
  // npm 只依据 node_modules/.package-lock.json 判断「已安装什么」，缺它会把缺失依赖当全新安装。
  // （夹具的 withPackages 场景 = 「用户已用 pnpm 链接装过总包」的真实形态。）
  writeHiddenLock(cliDir, targetsRoot, withPackages);

  // core 包实体目录：用仓库真实的 core 包（含 bin/lan.mjs 与 lib/known-commands.json）。
  const repoCoreDir = path.dirname(path.dirname(lanMjs)); // packages/.../core/npm/core
  fs.cpSync(repoCoreDir, coreDir, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`),
  });
  // 仓库 core/package.json 的 devDependencies 带 `workspace:*`（pnpm 协议，npm 不认识）：
  // 原子形态下 `lan package` 的 `--prefix` 会落到 core 实体目录，npm 会因 `workspace:` 协议
  // 直接失败（EUNSUPPORTEDPROTOCOL）。夹具按发布形态剥掉这些只在仓库内部用的字段。
  const coreManifestPath = path.join(coreDir, 'package.json');
  const coreManifest = JSON.parse(fs.readFileSync(coreManifestPath, 'utf8'));
  for (const field of ['devDependencies']) {
    for (const [name, spec] of Object.entries(coreManifest[field] ?? {})) {
      if (String(spec).startsWith('workspace:')) delete coreManifest[field][name];
    }
  }
  fs.writeFileSync(coreManifestPath, `${JSON.stringify(coreManifest, null, 2)}\n`, 'utf8');

  // 原子形态：core 的 node_modules 可见若干子包（单独安装形态）+ 可选总包（junction 指向 cli/ 实体）。
  // 注：`lan package` 的锚点统一是 `packageRoot()`（总包优先）——原子形态（无总包）时才落到
  // core 自身目录；有总包时子包装进总包目录。
  for (const pkg of atomicPackages) {
    linkPackage(coreDir, pkg, path.join(targetsRoot, pkg));
  }
  if (withCliInCore) {
    linkPackage(coreDir, '@lania-cli-v2/cli', cliDir);
  }

  // 本地 registry。
  let registryUrl = null;
  let registry = null;
  if (startRegistry) {
    registry = await startLocalRegistry(registryStorage);
    registryUrl = registry.url;
    if (publishBase) {
      for (const item of COMMAND_PACKAGES) {
        await publishPackageToRegistry(registryUrl, path.join(targetsRoot, item.pkg));
        await publishPackageToRegistry(
          registryUrl,
          path.join(targetsRoot, platformPackageOf(item.pkg)),
        );
      }
    }
    if (publishNextEnv) {
      const nextRoot = path.join(root, 'next-0.0.4');
      createCommandTarget(nextRoot, {
        pkg: '@lania-cli-v2/cmd-env',
        bin: 'lan-env',
        version: '0.0.4',
      });
      await publishPackageToRegistry(registryUrl, path.join(nextRoot, '@lania-cli-v2/cmd-env'));
      await publishPackageToRegistry(
        registryUrl,
        path.join(nextRoot, platformPackageOf('@lania-cli-v2/cmd-env')),
      );
    }
  }

  return {
    root,
    cliDir,
    coreDir,
    targetsRoot,
    userProject,
    homeDir,
    registryUrl,
    registry,
    platformSuffix,
    launcher: path.join(coreDir, 'bin', 'lan.mjs'),
    async cleanup() {
      await registry?.close();
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Windows 上 junction 句柄偶尔晚释放：清理失败不影响断言结论。
      }
    },
  };
}

/** 包实体在夹具里的安装根（`<root>/targets/pkgs/@lania-cli-v2/cmd-env`）。 */
export function targetDirOf(fixture, pkg) {
  return path.join(fixture.targetsRoot, pkg);
}
