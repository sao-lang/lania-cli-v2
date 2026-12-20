#!/usr/bin/env node
/**
 * `@lania-cli-v2/core` 的唯一 `lan` 入口（文档 §5.3 C.1~C.7）。
 *
 * 两种运行模式：
 *   1. 总包模式（monolith）——检测到已安装的全量二进制即**直接 spawn**，零调度、零额外跳转；
 *   2. 调度模式（atomic）——只装 core + 若干 cmd-* 时，按构建期静态表 `known-commands.json`
 *      路由到对应的 `lan-<cmd>[.exe]`。
 *
 * 关键约束（§5.3 C.6）：
 * - `spawn(..., { stdio: 'inherit' })`：子进程继承真实 TTY，launcher 不插在 stdio 中间；
 * - 退出码原样透传；被信号杀死时把信号转发给自身；
 * - 全局参数（--json/--locale/--output-profile/--no-progress）不属于 core，由各命令二进制解析；
 * - launcher 只剥掉命令名，不改写其余 argv。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
// `lan package ui`（B8 TUI）：交互式终端按键事件（`readline.emitKeypressEvents`）。
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const corePackageDir = path.resolve(scriptDir, '..');
// 开发模式下的仓库根（core 包在 packages/distribution/core/npm/core 下，需上溯 5 级）。
const fallbackRepoRoot = path.resolve(corePackageDir, '..', '..', '..', '..', '..');
const argv = process.argv.slice(2);

/** 当前平台对应的二进制包后缀（与总包 cli-<platform> 一致）。 */
function platformSuffix() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'win32' && arch === 'x64') return 'win32-x64';
  return null;
}

/** Windows 上二进制必须带 `.exe` 后缀，否则 spawn 直接 ENOENT。 */
function binaryFileName(base) {
  return process.platform === 'win32' ? `${base}.exe` : base;
}

/**
 * 解析某个平台包下的二进制绝对路径。
 *
 * `req` 决定解析上下文：平台包是**命令包/总包自己的 optionalDependencies**，
 * 因此必须从那个包的目录解析，而不是从 core 包解析。
 */
function resolveBinaryFromPlatformPackage(packageName, base, req = require) {
  try {
    const pkgDir = path.dirname(req.resolve(`${packageName}/package.json`));
    const bin = path.join(pkgDir, 'bin', binaryFileName(base));
    return fs.existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

/**
 * 从某个包目录构造 require（用于解析它的 optionalDependencies）。
 */
function requireFrom(packageDir) {
  return createRequire(path.join(packageDir, 'package.json'));
}

/**
 * 在候选目录里查找某个 npm 包（逐个尝试）。
 *
 * pnpm 的严格 node_modules 布局下，包只能被「声明了它」的包解析到：
 * - `core` 直接依赖的 `cmd-*`（原子安装形态）；
 * - `cli`（总包）依赖的 `cmd-*`（总包安装形态）。
 * 因此候选目录必须覆盖这两种来源。
 */
function resolvePackageIn(candidates, packageName) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return path.dirname(requireFrom(candidate).resolve(`${packageName}/package.json`));
    } catch {
      continue;
    }
  }
  return null;
}

/** 候选解析目录：core 自身 + 已安装的总包。 */
function packageResolutionRoots() {
  const roots = [corePackageDir];
  try {
    roots.push(path.dirname(require.resolve('@lania-cli-v2/cli/package.json')));
  } catch {
    // 总包未安装：只有 core 自身这一处来源。
  }
  return roots;
}

/** Unix 上补可执行位（沿用旧 lan.mjs 的 ensureExecutable）。 */
function ensureExecutable(binaryPath) {
  try {
    fs.accessSync(binaryPath, fs.constants.X_OK);
  } catch {
    const stat = fs.statSync(binaryPath);
    if (!stat.isFile()) {
      throw new Error(`Platform binary is not a file: ${binaryPath}`);
    }
    fs.chmodSync(binaryPath, stat.mode | 0o755);
  }
}

/** 共用的 spawn 实现：两种模式行为一致（§5.3 C.6）。 */
function execDirect(binary, env, args) {
  ensureExecutable(binary);
  const child = spawn(binary, args, {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  child.on('error', (err) => {
    console.error(`Failed to launch ${binary}: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

// ── 1) 总包直启 ───────────────────────────────────────────────────────

/** 开发模式：仓库内直接跑本地编译的 Rust 二进制。 */
function resolveSourceBinary() {
  const name = binaryFileName('lania-cli');
  const candidates = [
    path.join(fallbackRepoRoot, 'target', 'debug', name),
    path.join(fallbackRepoRoot, 'target', 'release', name),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/**
 * 旧单体二进制的探测（仅用于 `LANIA_MONOLITH_BINARY` 未显式指定时的开发态回退）。
 *
 * 总包已不再静态链接全部命令，正常路径一律走调度模式；这里保留是为了
 * 开发者在仓库内直接跑 `cargo build` 出来的单体二进制做对照调试。
 */
function resolveMonolithBinary() {
  if (process.env.LANIA_MONOLITH_BINARY) return process.env.LANIA_MONOLITH_BINARY;
  return resolveSourceBinary();
}

/**
 * 总包模式注入的环境变量（与旧 lan.mjs 逐行等价）。
 *
 * 注：总包已不再自带 bridge payload（切片由各命令子包自备），
 * 故 NODE_BRIDGE_DIR 只在显式指定时透传；否则由调度模式按子包注入。
 */
function monolithEnv(cliDir) {
  const sourceMode = !cliDir;
  const env = {
    LANIA_PRODUCT_ROOT: process.env.LANIA_PRODUCT_ROOT ?? process.cwd(),
    LANIA_RUNTIME_MODE:
      process.env.LANIA_RUNTIME_MODE ?? (sourceMode ? 'development' : 'installed'),
  };
  if (process.env.LANIA_NODE_BRIDGE_DIR) {
    env.LANIA_NODE_BRIDGE_DIR = process.env.LANIA_NODE_BRIDGE_DIR;
  }
  return env;
}

// ── 2) 调度模式 ──────────────────────────────────────────────────────

/** 构建期生成的静态表（§5.3 C.7）：只读，不扫描目录。 */
function loadKnownCommands() {
  const file = path.join(corePackageDir, 'lib', 'known-commands.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { protocol: 1, coreVersion: '0.0.0', commands: [] };
  }
}

/**
 * 已安装的命令包目录（未安装返回 null）。
 *
 * 解析上下文有两处：
 * 1. core 包自身（用户直接装 `core` + 若干 `cmd-*` 的「原子安装」形态）；
 * 2. 总包 `@lania-cli-v2/cli` 目录（用户装总包形态——子包是**总包**的依赖，
 *    不是 core 的依赖，故必须从总包目录解析）。
 */
function resolveCommandPackageDir(packageName) {
  return resolvePackageIn(packageResolutionRoots(), packageName);
}

/**
 * 命令包的平台二进制（cmd-<cmd>-<platform>）。
 * 平台包是命令包自己的 optionalDependencies，因此从命令包目录解析。
 *
 * 开发态回退：仓库内 `cargo build` 产出的二进制在 `target/debug/`，
 * 未经 pack 流程 staging 时平台包里没有二进制，此时直接用本地构建产物。
 */
function resolveCommandBinary(entry, cmdDir) {
  const suffix = platformSuffix();
  if (!suffix) return null;
  const platformPackage = `@lania-cli-v2/cmd-${entry.command}-${suffix}`;
  const listed = Array.isArray(entry.platformPackages) ? entry.platformPackages : [];
  if (listed.length > 0 && !listed.includes(platformPackage)) return null;
  const staged = resolveBinaryFromPlatformPackage(platformPackage, entry.bin, requireFrom(cmdDir));
  if (staged) return staged;
  // 开发态回退：仓库内本地构建产物。
  const local = path.join(fallbackRepoRoot, 'target', 'debug', binaryFileName(entry.bin));
  return fs.existsSync(local) ? local : null;
}

/**
 * 调度模式的帮助聚合。
 *
 * 契约（用户期望 §3，2026-12-20 B8 更新）：**只有已安装命令子包才出现在命令清单里**，
 * 但每行带「命令 · 版本 · 状态」（版本读已安装子包的 package.json）；
 * 未安装子包不逐条列出，只在末尾给计数 + 指向 `lan package list`。
 * 已禁用的子包也不出现在命令清单里，单独计数提示。
 */
function printAggregatedHelp(known) {
  const states = loadPackageStates();
  const rows = [];
  let missingCount = 0;
  let disabledCount = 0;
  for (const entry of known.commands) {
    const version = installedPackageVersion(entry.package);
    if (version === null) {
      missingCount += 1;
      continue;
    }
    if (isPackageDisabled(entry.command, states)) {
      disabledCount += 1;
      continue;
    }
    rows.push({ entry, version });
  }
  console.log('Lania CLI v2 — 可用命令');
  console.log('');
  // config 是主包内建命令（不在子包表），固定追加在清单末尾。
  const builtinRows = [
    {
      command: 'config',
      version: '-',
      about: tr('Manage global CLI preferences', '管理全局 CLI 配置与项目 lan.config'),
    },
  ];
  for (const { entry, version } of rows) {
    const about = tr(entry.about ?? '', entry.aboutZh ?? entry.about ?? '');
    console.log(`  ${entry.command.padEnd(10)} ${version.padEnd(9)} 已安装  ${about}`.trimEnd());
  }
  for (const row of builtinRows) {
    console.log(
      `  ${row.command.padEnd(10)} ${row.version.padEnd(9)} 内建    ${row.about}`.trimEnd(),
    );
  }
  console.log('');
  if (rows.length === 0) {
    console.log('  （尚未安装任何命令子包）');
    console.log('');
  }
  console.log('用法：lan <命令> [参数]');
  console.log('查看单个命令帮助：lan <命令> --help');
  console.log('管理命令子包：lan package list（安装/更新/卸载/启用/禁用/UI）');
  if (missingCount > 0) {
    console.log(
      `另有 ${missingCount} 个命令子包未安装${disabledCount > 0 ? `、${disabledCount} 个已禁用` : ''}，运行 lan package list 查看并按需安装。`,
    );
  } else if (disabledCount > 0) {
    console.log(`另有 ${disabledCount} 个命令子包已禁用，运行 lan package list 查看并启用。`);
  }
}

function printVersion(known) {
  console.log(`Lania CLI v2 core ${known.coreVersion ?? '0.0.0'}`);
}

/** 校验协议版本（§9.11：运行时协议校验）。 */
function assertSupportedProtocol(protocol) {
  if (typeof protocol === 'number' && protocol > 1) {
    console.error(
      `当前 core 只支持 api.protocol <= 1，命令包声明 ${protocol}。请升级 @lania-cli-v2/core。`,
    );
    process.exit(1);
  }
}

// ── Phase 2：动态回退（文档 §5.6 F.2）───────────────────────────────

/** runtime 设施是否已安装（core 的 optional/peer 依赖，缺失即提示）。 */
function resolveRuntimeDir() {
  try {
    return path.dirname(require.resolve('@lania-cli-v2/runtime/package.json'));
  } catch {
    // 开发态回退：仓库工作区内的 runtime 包（与 bridge 的 dev 回退同思路）。
    const devRuntimeDir = path.join(fallbackRepoRoot, 'packages', 'runtime', 'npm', 'runtime');
    return fs.existsSync(path.join(devRuntimeDir, 'package.json')) ? devRuntimeDir : null;
  }
}

/** runtime 设施的平台二进制（runtime-<platform>）。 */
function resolveRuntimeBinary(runtimeDir) {
  const suffix = platformSuffix();
  if (!suffix) return null;
  return resolveBinaryFromPlatformPackage(
    `@lania-cli-v2/runtime-${suffix}`,
    'lan-runtime',
    requireFrom(runtimeDir),
  );
}

/**
 * 询问 runtime 设施：项目里是否挂了这条动态命令。
 * 返回 { found, handlerId }；设施不可用时返回 null（调用方据此给安装提示）。
 */
function askRuntime(runtimeBinary, command, cwd) {
  try {
    const result = spawnSync(runtimeBinary, ['--resolve', command, '--cwd', cwd], {
      encoding: 'utf8',
      env: { ...process.env, LANIA_COMMAND_NAME: command },
    });
    if (result.status !== 0 || !result.stdout) return { found: false };
    const payload = JSON.parse(result.stdout);
    return { found: payload.found === true, handlerId: payload.handlerId ?? null };
  } catch {
    return { found: false };
  }
}

/** Phase 2：把动态命令交给 runtime 设施执行。 */
function dispatchDynamic(command, args) {
  const runtimeDir = resolveRuntimeDir();
  if (!runtimeDir) {
    console.error(
      `命令 "${command}" 既不是内置命令，也未安装 runtime 设施。\n` +
        '  项目级动态命令需要：npm i @lania-cli-v2/runtime',
    );
    process.exit(127);
  }
  const runtimeBinary = resolveRuntimeBinary(runtimeDir);
  if (!runtimeBinary) {
    console.error(
      `runtime 设施的平台二进制缺失（${process.platform}-${process.arch}）。` +
        '  请重新安装 @lania-cli-v2/runtime。',
    );
    process.exit(1);
  }
  const cwd = process.cwd();
  const verdict = askRuntime(runtimeBinary, command, cwd);
  if (!verdict.found) {
    console.error(`未知命令 "${command}"。运行 lan --help 查看可用命令。`);
    process.exit(127);
  }
  // runtime 设施执行动态命令时需要 Host RPC（ctx.tools.* 回调宿主能力），
  // 因此必须注入 bridge 目录：开发态回退到工作区 bridge-runtime（与子包分发同思路）。
  const env = {
    LANIA_COMMAND_NAME: command,
    LANIA_PRODUCT_ROOT: process.env.LANIA_PRODUCT_ROOT ?? cwd,
    LANIA_RUNTIME_MODE: process.env.LANIA_RUNTIME_MODE ?? 'installed',
  };
  const devBridgeDir = path.join(
    fallbackRepoRoot,
    'packages',
    'foundation',
    'bridge-runtime',
    'ts',
  );
  if (process.env.LANIA_NODE_BRIDGE_DIR) {
    env.LANIA_NODE_BRIDGE_DIR = process.env.LANIA_NODE_BRIDGE_DIR;
  } else if (fs.existsSync(devBridgeDir)) {
    env.LANIA_NODE_BRIDGE_DIR = devBridgeDir;
  }
  // 动态命令由 runtime 设施执行（同一份 node-bridge + host-core）。
  execDirect(runtimeBinary, env, [command, ...args]);
}

function dispatch(known) {
  if (argv.length === 0 || ['--help', '-h', 'help'].includes(argv[0])) {
    printAggregatedHelp(known);
    return;
  }
  if (['--version', '-V'].includes(argv[0])) {
    printVersion(known);
    return;
  }

  const command = argv[0];

  // `package` 是 launcher 内建的子包管理命令（不来自任何子包）。
  if (command === 'package') {
    packageCommand(known, argv.slice(1));
    return;
  }

  // `config packages` / `config apply` 是 launcher 内建的跨包配置管理命令。
  // 其余 `config` 子命令（get/set/init/doctor/sync）由 config 子包提供。
  if (command === 'config') {
    const subcommand = argv[1];
    if (subcommand === 'packages') {
      configPackagesCommand(known, argv.slice(2));
      return;
    }
    if (subcommand === 'apply') {
      configApplyCommand(known, argv.slice(2));
      return;
    }
    // `--package` 允许 npm 全名 / bin 名 / crate 名；转发给 config 子包的 Rust
    // 二进制前统一成短命名空间，保证主包写入的正是子包真正读取的那份文件。
    const flag = argv.findIndex((item) => item === '--package' || item === '-p');
    const rawPackage = flag >= 0 ? argv[flag + 1] : null;
    if (rawPackage && !rawPackage.startsWith('-')) {
      const normalized = normalizePackageName(rawPackage, known);
      if (!normalized) {
        console.error(tr(`Unknown package: ${rawPackage}`, `未知子包：${rawPackage}`));
        process.exit(1);
      }
      argv[flag + 1] = normalized;
    }
  }

  // 二级命名空间路由：`lan product <sub>` 这类命令不在 known-commands 顶级表里，
  // 由 NESTED_ROUTES 指明承载子包；argv **完整保留**（含顶级名）——子包内已挂载
  // 对应命名空间 root（如 workspace 包内同时有 workspace.build 与 product.build，
  // 保留 'product' 才能与 `lan workspace build` 区分开）。
  const nestedTarget = NESTED_ROUTES[command];
  if (Array.isArray(nestedTarget)) {
    const nestedEntry = known.commands.find((item) => item.command === nestedTarget[0]);
    if (nestedEntry && nestedTarget.includes(argv[1])) {
      const nestedDir = resolveCommandPackageDir(nestedEntry.package);
      if (!nestedDir) {
        console.error(`命令 "${command}" 的承载子包未安装。安装：npm i ${nestedEntry.package}`);
        process.exit(1);
      }
      assertSupportedProtocol(nestedEntry.protocol ?? 1);
      const nestedBinary = resolveCommandBinary(nestedEntry, nestedDir);
      if (!nestedBinary) {
        console.error(
          `命令 "${command}" 的平台二进制缺失（${process.platform}-${process.arch}）。` +
            `请重新安装 ${nestedEntry.package}。`,
        );
        process.exit(1);
      }
      const nestedEnv = {
        LANIA_COMMAND_NAME: nestedEntry.command,
        LANIA_PRODUCT_ROOT: process.env.LANIA_PRODUCT_ROOT ?? process.cwd(),
        LANIA_RUNTIME_MODE: process.env.LANIA_RUNTIME_MODE ?? 'installed',
      };
      if (nestedEntry.needsNodeBridge) {
        // 仅当子包 payload 真实存在时才注入 LANIA_NODE_BRIDGE_DIR：
        // 开发态 staging 只有二进制、没有 lib/bridge；注入缺失路径会让 Rust 侧
        // 判定 bridge 不可用并静默降级到 mock transport（返回写死的假数据）。
        // 此时留空让 Rust 走工作区 dev bridge 回退（packages/foundation/bridge-runtime/ts）。
        const nestedBridgeDir = path.join(nestedDir, 'lib', 'bridge');
        if (fs.existsSync(nestedBridgeDir)) {
          nestedEnv.LANIA_NODE_BRIDGE_DIR = nestedBridgeDir;
        }
        nestedEnv.LANIA_BRIDGE_SLICES = Array.isArray(nestedEntry.slices)
          ? nestedEntry.slices.join(',')
          : '';
      }
      execDirect(nestedBinary, nestedEnv, argv.slice(1));
      return;
    }
  }

  // `config` 是主包内建命令（总包二进制承载）：packages/apply 已由 launcher
  // 内建处理，其余子命令整体转发总包二进制（argv 完整保留）。
  // 注意：总包二进制的命令树根部是 `lan`，`config` 是它的一级命令，
  // 因此这里必须保留 `config` token（argv 原样转发，不做 slice）。
  if (command === 'config') {
    const mainBinary = resolveMainCliBinary();
    if (mainBinary) {
      execDirect(mainBinary, {}, argv);
      return;
    }
    console.error(
      'config 由总包二进制承载，但未找到 lania-cli 平台二进制。请安装 @lania-cli-v2/cli。',
    );
    process.exit(1);
  }

  const entry = known.commands.find((item) => item.command === command);
  if (!entry) {
    // Phase 1 未命中 → Phase 2 动态回退（§5.6 F.2）：项目级动态命令由 runtime 设施承载。
    dispatchDynamic(command, argv.slice(1));
    return;
  }

  // 被显式禁用的子包：不执行（等同于未安装）。
  if (isPackageDisabled(command, loadPackageStates())) {
    console.error(`命令 "${command}" 已被禁用（lan package enable ${command} 可重新启用）。`);
    process.exit(127);
  }

  const cmdDir = resolveCommandPackageDir(entry.package);
  if (!cmdDir) {
    // builtin 未安装：先问 runtime 设施（项目可能挂了同名动态命令），再给安装提示。
    const runtimeDir = resolveRuntimeDir();
    if (runtimeDir) {
      const runtimeBinary = resolveRuntimeBinary(runtimeDir);
      if (runtimeBinary) {
        const verdict = askRuntime(runtimeBinary, command, process.cwd());
        if (verdict.found) {
          dispatchDynamic(command, argv.slice(1));
          return;
        }
      }
    }
    console.error(`命令 "${command}" 未安装。安装：npm i ${entry.package}`);
    process.exit(127);
  }

  assertSupportedProtocol(entry.protocol ?? 1);

  const binary = resolveCommandBinary(entry, cmdDir);
  if (!binary) {
    console.error(
      `命令 "${command}" 的平台二进制缺失（${process.platform}-${process.arch}）。` +
        `请重新安装 ${entry.package}，或确认 optionalDependencies 已启用。`,
    );
    process.exit(1);
  }

  const env = {
    LANIA_COMMAND_NAME: entry.command,
    LANIA_PRODUCT_ROOT: process.env.LANIA_PRODUCT_ROOT ?? process.cwd(),
    LANIA_RUNTIME_MODE: process.env.LANIA_RUNTIME_MODE ?? 'installed',
  };
  if (entry.needsNodeBridge) {
    // 同 nested 分支：payload 缺失时留空，避免 Rust 静默降级 mock transport。
    const bridgeDir = path.join(cmdDir, 'lib', 'bridge');
    if (fs.existsSync(bridgeDir)) {
      env.LANIA_NODE_BRIDGE_DIR = bridgeDir;
    }
    env.LANIA_BRIDGE_SLICES = Array.isArray(entry.slices) ? entry.slices.join(',') : '';
  }

  // argv 契约：剥掉命令名后转发（§5.3 C.4）。
  execDirect(binary, env, argv.slice(1));
}

/** 主包内建 config 的承载二进制：开发态 source 二进制优先，其次总包平台包。 */
function resolveMainCliBinary() {
  const source = resolveSourceBinary();
  if (source) return source;
  try {
    const cliDir = path.dirname(require.resolve('@lania-cli-v2/cli/package.json'));
    const suffix = `${process.platform}-${process.arch}`;
    const platformDir = path.join(path.dirname(cliDir), `cli-${suffix}`);
    const platformPkg = JSON.parse(fs.readFileSync(path.join(platformDir, 'package.json'), 'utf8'));
    const bin = Object.keys(platformPkg.bin ?? {})[0] ?? 'lania-cli';
    const candidate = path.join(
      platformDir,
      'bin',
      process.platform === 'win32' ? `${bin}.exe` : bin,
    );
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

// ── 二级命名空间路由表 ────────────────────────────────────────────────
// `lan product <sub>` / `lan workspace <sub>` 的二级命令由承载子包提供。
// 值数组为允许的子命令集合（防止把未知二级命令误路由）。
const NESTED_ROUTES = {
  product: ['dev', 'build', 'pack', 'publish', 'inspect', 'doctor'],
  workspace: ['dev', 'build', 'lint', 'create', 'add', 'config'],
};

// ── 3) 命令子包管理（lan package）────────────────────────────────────
//
// 总包的角色是「管理命令子包」：命令能力全部由子包提供，
// 未安装子包的命令不可用。本命令是子包增删改查的**唯一入口**：
//   lan package list                         列出全部子包及安装状态
//   lan package install <cmd...> | --all     安装一个或多个子包
//   lan package uninstall <cmd...> | --all   卸载一个或多个子包
//   lan package update <cmd...> | --all      更新一个或多个子包（显式版本 + 校验）
//   lan package enable/disable <cmd...>      启用/禁用（写配置，不动 node_modules）
//   lan package ui [--snapshot]              交互式 TUI 管理界面（按键安装/更新/卸载）
//
// 子包清单来自构建期静态表 known-commands.json（不扫描目录）。
//
// 作用域（B3）：总包管理面统一锚定到「总包安装目录」（`@lania-cli-v2/cli` 所在目录）；
// 没有总包时（只装 core 的原子形态）锚定到 core 自身目录。`npm` 调用一律带
// `--prefix <anchor>`，绝不改动用户项目目录的 package.json。（见 `packageRoot()`）

/**
 * 子包管理面的锚点目录（B3/B4）：总包目录优先，其次 core 自身目录。
 *
 * 注意用 `fs.realpathSync` 展开 junction/symlink：pnpm/工作区里 `node_modules/@lania-cli-v2/cli`
 * 是指向总包实体目录的链接，若直接拿链接路径当 `--prefix`，npm 会在**链接目标**的
 * node_modules 里安装（子包会被装进 `targets/pkgs` 之类的实体目录而不是用户看到的
 * 总包目录，导致 launcher 解析结果与「已安装」判定不一致）。
 */
function packageRoot() {
  try {
    const resolved = path.dirname(require.resolve('@lania-cli-v2/cli/package.json'));
    return fs.realpathSync(resolved);
  } catch {
    // 原子形态（只有 core，没有总包）：退到 core 包自身目录。
  }
  try {
    return fs.realpathSync(corePackageDir);
  } catch {
    return corePackageDir;
  }
}

/** 子包的启用/禁用状态文件（与 lania-package-config 的 per-pkg 存储一致）。 */
function packageStatePath() {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home) return null;
  return path.join(home, '.lania', 'packages.json');
}

function loadPackageStates() {
  const file = packageStatePath();
  if (!file) return {};
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePackageStates(states) {
  const file = packageStatePath();
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(states, null, 2)}\n`, 'utf8');
}

/** 子包是否被显式禁用。 */
function isPackageDisabled(command, states) {
  return states[command]?.disabled === true;
}

/**
 * 读取某个已安装子包的版本（读它自己的 package.json）。
 *
 * 未安装 / 读不到时返回 null。B8：`lan --help`、`lan package list`、TUI 都用它。
 */
function installedPackageVersion(packageName) {
  // 版本读取必须与「管理面锚点」一致：直接读锚点目录 node_modules 下的 package.json。
  // 不能用 `resolveCommandPackageDir`（按候选顺序解析）：pnpm workspace 里
  // `node_modules/@lania-cli-v2/cmd-env` 是指向实体目录的 junction，读到的是实体里的
  // 版本（可能已被 npm install 覆盖）或 core/node_modules 里的旧版本，与「总包安装目录」
  // 的实际状态不一致 —— update 的版本校验会读到旧值。
  const dir = path.join(packageRoot(), 'node_modules', ...packageName.split('/'));
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

/** 一次子包管理动作的结果：`{ command, package, ok, message }`。 */
function packageOpResult(entry, ok, message) {
  return { command: entry.command, package: entry.package, ok, message };
}

/** 执行一次 npm，返回 `{ status, signal, error, stdout, stderr }`（保留真实退出码）。 */
function runNpm(args, options = {}) {
  // Windows 上 npm 是 .cmd 批处理，`spawnSync('npm.cmd', ...)` 在 shell:false 下
  // 会因「找不到可执行文件」直接 EINVAL/ENOENT，所以仍经 cmd 启动，但只传 argv 数组。
  // `--prefix` 由调用方放进 args（`npmPackageArgs`）；同时把 cwd 也设成同一个锚点目录
  // （`npm --prefix` 的语义就是「在指定目录运行」，cwd 兜底避免某些 npm 版本忽略 argv 位置）。
  const result = spawnSync('npm', args, {
    cwd: options.cwd,
    stdio: options.stdio ?? 'pipe',
    shell: process.platform === 'win32',
    env: { ...process.env, npm_config_yes: 'true', npm_config_prefix: options.prefix },
    encoding: 'utf8',
  });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/**
 * 为一次子包操作准备 npm 调用参数与作用域（B3/B4）。
 *
 * - `--prefix <anchor>`：安装/卸载/查询都落在总包锚点目录（总包形态）或 core 目录
 *   （原子形态），**绝不**碰用户项目的 package.json。
 * - `--no-audit --no-fund`：管理面不需要审计/募捐输出。
 */
function npmPackageArgs(args) {
  const anchor = packageRoot();
  return ['--prefix', anchor, ...args, '--no-audit', '--no-fund'];
}

/** 找到命令子包条目；未找到时给出可安装清单提示并退出。 */
function requireCommandEntry(known, command) {
  const entry = known.commands.find((item) => item.command === command);
  if (!entry) {
    console.error(`未知命令子包 "${command}"。`);
    const names = known.commands.map((item) => item.command).join(', ');
    console.error(`可用子包：${names}`);
    process.exit(1);
  }
  return entry;
}

/** 解析 `<cmd...>` 与 `--all` 两种选择器，返回选中的条目数组。 */
function selectCommandEntries(known, rest, usage) {
  const all = rest.includes('--all');
  const named = rest.filter((item) => !item.startsWith('-'));
  if (all && named.length > 0) {
    console.error('--all 不能与具体子包名同时使用。');
    process.exit(1);
  }
  if (all) return [...known.commands];
  if (named.length === 0) {
    console.error(`用法：${usage}`);
    process.exit(1);
  }
  const seen = new Set();
  const entries = [];
  for (const command of named) {
    const entry = requireCommandEntry(known, command);
    if (seen.has(entry.command)) continue;
    seen.add(entry.command);
    entries.push(entry);
  }
  return entries;
}

/**
 * 查询 registry 上某个包的最新版本（`npm view <pkg> version --json`）。
 *
 * 失败（网络、404、超时）返回 `{ ok: false, reason }`，由调用方汇总为失败项。
 */
function npmViewLatestVersion(packageName) {
  const result = runNpm(['view', packageName, 'version', '--json', '--prefix', packageRoot()], {
    stdio: 'pipe',
    prefix: packageRoot(),
    cwd: packageRoot(),
  });
  if (result.error || result.status !== 0) {
    return {
      ok: false,
      reason: (result.error?.message ?? `npm view exit ${result.status}`).trim(),
    };
  }
  const raw = String(result.stdout ?? '').trim();
  if (!raw) return { ok: false, reason: 'empty version response' };
  let latest;
  try {
    const parsed = JSON.parse(raw);
    latest = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
  } catch {
    latest = raw.split(/\s+/).pop();
  }
  return typeof latest === 'string' && latest.trim()
    ? { ok: true, version: latest.trim() }
    : { ok: false, reason: 'unparseable version response' };
}

/** 执行一个子包操作并收集结果（失败不中断其余目标，B8）。 */
function runPackageOperation(known, entry, action, options = {}) {
  const before = installedPackageVersion(entry.package);
  if (action === 'install') {
    const result = runNpm(npmPackageArgs(['install', entry.package]), {
      stdio: 'inherit',
      prefix: packageRoot(),
      cwd: packageRoot(),
    });
    if (result.error || result.status !== 0) {
      return packageOpResult(entry, false, npmFailureMessage('install', result));
    }
    const after = installedPackageVersion(entry.package);
    if (after === null) {
      return packageOpResult(entry, false, `安装后仍未找到 ${entry.package}（期望 0.0.3）`);
    }
    const states = loadPackageStates();
    if (states[entry.command]) {
      delete states[entry.command].disabled;
      savePackageStates(states);
    }
    return packageOpResult(entry, true, `${before ?? '未安装'} -> ${after}`);
  }
  if (action === 'uninstall') {
    const result = runNpm(npmPackageArgs(['uninstall', entry.package]), {
      stdio: 'inherit',
      prefix: packageRoot(),
      cwd: packageRoot(),
    });
    if (result.error || result.status !== 0) {
      return packageOpResult(entry, false, npmFailureMessage('uninstall', result));
    }
    const states = loadPackageStates();
    delete states[entry.command];
    savePackageStates(states);
    return packageOpResult(entry, true, '已卸载');
  }
  if (action === 'update') {
    const latest = options.latest ?? npmViewLatestVersion(entry.package);
    if (!latest.ok) return packageOpResult(entry, false, `npm view 失败：${latest.reason}`);
    if (before === latest.version) {
      return packageOpResult(entry, true, `已是最新版本 ${latest.version}`);
    }
    const spec = `${entry.package}@${latest.version}`;
    const result = runNpm(npmPackageArgs(['install', spec]), {
      stdio: 'inherit',
      prefix: packageRoot(),
      cwd: packageRoot(),
    });
    if (result.error || result.status !== 0) {
      return packageOpResult(entry, false, npmFailureMessage('install', result));
    }
    const after = installedPackageVersion(entry.package);
    if (after === null) {
      return packageOpResult(
        entry,
        false,
        `安装后仍未找到 ${entry.package}（期望 ${latest.version}）`,
      );
    }
    if (after !== latest.version) {
      return packageOpResult(entry, false, `版本校验失败：期望 ${latest.version}，实际 ${after}`);
    }
    return packageOpResult(entry, true, `${before ?? '未安装'} -> ${after}`);
  }
  return packageOpResult(entry, false, `未知操作 ${action}`);
}

/** npm 失败的简短原因（error / 退出码 / stderr 最后一行），供汇总清单使用。 */
function npmFailureMessage(verb, result) {
  if (result.error) return result.error.message;
  const tail = String(result.stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-1)[0];
  return `npm ${verb} 退出码 ${result.status}${tail ? `（${tail}）` : ''}`;
}

function printPackageList(known) {
  const states = loadPackageStates();
  const rows = known.commands.map((entry) => {
    const version = installedPackageVersion(entry.package);
    const installed = version !== null; // 同时提供版本号，供列表/TUI/help 复用
    const disabled = isPackageDisabled(entry.command, states);
    let status;
    if (!installed) status = '未安装';
    else if (disabled) status = '已禁用';
    else status = '已安装';
    return {
      command: entry.command,
      package: entry.package,
      version,
      status,
      about: tr(entry.about ?? '', entry.aboutZh ?? entry.about ?? ''),
    };
  });
  console.log('命令子包：');
  console.log('');
  for (const row of rows) {
    const version = row.version ?? '-';
    console.log(
      `  ${row.command.padEnd(10)} ${row.status.padEnd(8)} ${version.padEnd(10)} ${row.package}`,
    );
    if (row.about) console.log(`  ${' '.repeat(10)} ${row.about}`);
  }
  console.log('');
  const installedCount = rows.filter((row) => row.status === '已安装').length;
  console.log(`共 ${rows.length} 个子包，已启用 ${installedCount} 个。`);
}

// ── 4) 配置管理（lan config packages / apply）─────────────────────────
//
// 总包视角的配置管理：跨包查看各命令子包的包级偏好，并把全局配置
// 一键覆盖下发到全部已安装子包。子包偏好存放在
// `~/.lania/config/<pkg>.json`（与 Rust 侧 lania-package-config 引擎同路径）。

/** launcher 侧的文案按全局偏好 locale 选择语言。 */
function tr(en, zh) {
  return loadGlobalPreferences().locale === 'zh' ? zh : en;
}

/**
 * 把用户可能写出的多种包名形态统一成 config 文件的短命名空间。
 *
 * 支持短命令名（env）、npm 包名（@lania-cli-v2/cmd-env / cmd-env）、
 * 二进制名（lan-env）、crate 名（lania-plugins-command-env）与平台包名。
 * 未命中静态表时返回 null，由调用方报错——避免把任意字符串写成配置文件。
 */
function normalizePackageName(input, known) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  if (known.commands.some((item) => item.command === raw)) return raw;

  const candidates = known.commands.filter((item) => {
    const short = item.command;
    const aliases = [
      item.package,
      typeof item.package === 'string' ? item.package.replace(/^@[^/]+\//, '') : null,
      `lan-${short}`,
      `lania-plugins-command-${short}`,
      ...(item.platformPackages ?? []),
      ...(item.platformPackages ?? []).map((name) =>
        typeof name === 'string' ? name.replace(/^@[^/]+\//, '') : null,
      ),
    ];
    return aliases.includes(raw);
  });
  return candidates.length === 1 ? candidates[0].command : null;
}

/** 子包偏好文件路径（与 Rust 侧 lania-package-config 引擎一致）。 */
function packageConfigPath(pkg) {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home) return null;
  return path.join(home, '.lania', 'config', `${pkg}.json`);
}

function loadPackageConfig(pkg) {
  const file = packageConfigPath(pkg);
  if (!file) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePackageConfig(pkg, config) {
  const file = packageConfigPath(pkg);
  if (!file) throw new Error('无法确定 HOME 目录，子包偏好未写入');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return file;
}

/** 点分 key 读写（与 Rust 侧 set_value / get_value 同语义）。 */
function setDottedValue(target, dottedKey, value) {
  const segments = dottedKey.split('.');
  if (segments.some((segment) => segment.trim() === '')) {
    throw new Error(`invalid config key \`${dottedKey}\``);
  }
  let current = target;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (index + 1 === segments.length) {
      current[segment] = value;
      return;
    }
    if (typeof current[segment] !== 'object' || current[segment] === null) {
      current[segment] = {};
    }
    current = current[segment];
  }
}

/**
 * 全局配置 → 子包偏好的覆盖映射。
 *
 * 只覆盖「子包确实声明了该键」的情况：子包的键集合由各自 manifest 的
 * `configSchema.keys[].key` 给出。这里从子包清单读取该声明，
 * 避免把全局键无差别灌进每个子包（那会污染子包的配置语义）。
 */
function globalOverridesFor(globalConfig, schemaKeys, explicit = {}) {
  const overrides = {};
  // 子包 configSchema 用点分键（output.mode），全局偏好落盘是 camelCase
  // （outputMode）。这里做一次显式映射，否则 apply 永远匹配不到这两个键。
  const aliases = {
    'output.mode': ['outputMode', 'output.mode', 'output'],
    'log.timestamps': ['logTimestamps', 'log.timestamps', 'log.timestamp'],
    locale: ['locale'],
  };
  for (const key of schemaKeys) {
    const names = aliases[key] ?? [key];
    const hit = names.find((name) => globalConfig[name] !== undefined);
    if (hit) overrides[key] = globalConfig[hit];
    if (explicit[key] !== undefined) overrides[key] = explicit[key];
  }
  return overrides;
}

/**
 * 从命令包读取 configSchema 的键列表。
 *
 * `configSchema` 声明在包的 `lania.package.json`（仓库内的清单）里，
 * 发布后的 npm 包不一定带它，故先找 npm 包自身的 manifest，
 * 再向上找同级的 `lania.package.json`；两者都没有则返回空数组
 * （此时 apply 会跳过该子包，不做无差别覆盖）。
 */
function readPackageConfigSchema(entry, cmdDir) {
  // 构建期静态表是唯一事实源：同时装了主包与子包时，launcher 无需再解析磁盘上的
  // npm manifest 就知道每个子包声明了哪些键。
  if (Array.isArray(entry?.configSchema?.keys)) return entry.configSchema.keys;
  const candidates = cmdDir
    ? [path.join(cmdDir, 'package.json'), path.join(cmdDir, '..', '..', 'lania.package.json')]
    : [];
  for (const candidate of candidates) {
    try {
      const manifest = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      const schema = manifest.configSchema ?? manifest.lania?.configSchema;
      if (Array.isArray(schema?.keys)) return schema.keys;
    } catch {
      continue;
    }
  }
  return [];
}

function schemaKeyNames(keys) {
  return keys.map((item) => (typeof item === 'string' ? item : item?.key)).filter(Boolean);
}

/** 点分 key 读取（与 setDottedValue 对称）。 */
function getDottedValue(source, dottedKey) {
  let current = source;
  for (const segment of dottedKey.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[segment];
  }
  return current;
}

/**
 * 跨包配置视图。`config` 自身是管理面，不作为被管理的子包出现。
 * 展示的是「子包声明了哪些键 + 当前值 + 默认值」，而不只是已落盘的键。
 */
function configPackagesCommand(known, args) {
  const states = loadPackageStates();
  const rows = [];
  for (const entry of known.commands) {
    if (entry.command === 'config') continue;
    const cmdDir = resolveCommandPackageDir(entry.package);
    if (!cmdDir) continue;
    if (isPackageDisabled(entry.command, states)) continue;
    const schema = readPackageConfigSchema(entry, cmdDir);
    const config = loadPackageConfig(entry.command);
    rows.push({
      command: entry.command,
      package: entry.package,
      path: packageConfigPath(entry.command),
      keys: schemaKeyNames(schema).map((key) => {
        const declared = schema.find((item) => (item?.key ?? item) === key) ?? {};
        return {
          key,
          kind: declared.kind ?? null,
          default: declared.default ?? null,
          value: getDottedValue(config, key) ?? null,
        };
      }),
    });
  }

  if (args.includes('--json')) {
    console.log(JSON.stringify({ scope: 'packages', packages: rows }, null, 2));
    return;
  }
  console.log(tr('Command package configuration:', '命令子包配置：'));
  console.log('');
  if (rows.length === 0) {
    console.log(tr('  (no installed command subpackages)', '  （没有已安装的命令子包）'));
    return;
  }
  for (const row of rows) {
    console.log(`  ${row.command}  (${row.package})`);
    if (row.keys.length === 0) {
      console.log(tr('    (no configSchema declared)', '    （未声明 configSchema）'));
    } else {
      for (const item of row.keys) {
        const current = item.value === null ? (item.default ?? '-') : JSON.stringify(item.value);
        console.log(`    ${item.key.padEnd(18)} = ${current}`);
      }
    }
    console.log(`    ${row.path}`);
  }
  console.log('');
  console.log(tr(`Total: ${rows.length} subpackages.`, `共 ${rows.length} 个子包。`));
  console.log(
    tr('Read:  lan config get <key> --package <pkg>', '读取：lan config get <key> --package <pkg>'),
  );
  console.log(
    tr(
      'Write: lan config set <key> <value> --package <pkg>',
      '写入：lan config set <key> <value> --package <pkg>',
    ),
  );
}

/**
 * 一键覆盖：把全局配置下发到全部已安装命令子包。
 *
 * 只覆盖子包 manifest 声明过的键；未声明的键不动。
 */
function configApplyCommand(known, args) {
  const states = loadPackageStates();
  const globalConfig = loadGlobalPreferences();
  const explicit = {};
  let onlyPackage = null;

  // `lan config apply [--package <pkg>] [--set <dotted.key>=<value>]...`
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--package' || arg === '-p') {
      const raw = args[++index];
      onlyPackage = normalizePackageName(raw, known);
      if (!onlyPackage) {
        console.error(tr(`Unknown package: ${raw ?? ''}`, `未知子包：${raw ?? ''}`));
        process.exit(1);
      }
    } else if (arg === '--set' || arg === '-s') {
      const pair = args[++index] ?? '';
      const at = pair.indexOf('=');
      if (at <= 0) {
        console.error(tr('--set expects <key>=<value>', '--set 需要 <key>=<value> 格式'));
        process.exit(1);
      }
      const rawValue = pair.slice(at + 1);
      let value = rawValue;
      try {
        value = JSON.parse(rawValue);
      } catch {
        // 不是 JSON 就按字符串处理。
      }
      explicit[pair.slice(0, at)] = value;
    }
  }

  const sourceKeys = Object.keys({ ...globalConfig, ...explicit });
  if (sourceKeys.length === 0) {
    console.log(
      tr('No global config or --set values to apply.', '全局配置与 --set 均为空，无需覆盖。'),
    );
    return;
  }

  const applied = [];
  const skipped = [];
  for (const entry of known.commands) {
    if (entry.command === 'config') continue;
    if (onlyPackage && entry.command !== onlyPackage) continue;
    const cmdDir = resolveCommandPackageDir(entry.package);
    if (!cmdDir) continue;
    if (isPackageDisabled(entry.command, states)) continue;
    const schemaKeys = schemaKeyNames(readPackageConfigSchema(entry, cmdDir));
    const overrides = globalOverridesFor(globalConfig, schemaKeys, explicit);
    if (Object.keys(overrides).length === 0) {
      skipped.push(entry.command);
      continue;
    }
    const config = loadPackageConfig(entry.command);
    for (const [key, value] of Object.entries(overrides)) {
      setDottedValue(config, key, value);
    }
    savePackageConfig(entry.command, config);
    applied.push({ command: entry.command, keys: Object.keys(overrides) });
  }
  for (const item of applied) {
    console.log(
      tr(
        `  ${item.command.padEnd(10)} applied: ${item.keys.join(', ')}`,
        `  ${item.command.padEnd(10)} 已覆盖：${item.keys.join(', ')}`,
      ),
    );
  }
  if (applied.length === 0) {
    console.log(
      tr(
        `No subpackage declares an overridable key (source keys: ${sourceKeys.join(', ')}).`,
        `没有子包声明可覆盖的配置键（可用键：${sourceKeys.join(', ')}）。`,
      ),
    );
  } else {
    console.log('');
    console.log(
      tr(`Applied to ${applied.length} subpackage(s).`, `已覆盖 ${applied.length} 个子包。`),
    );
  }
  if (skipped.length > 0) {
    console.log(
      tr(
        `Skipped ${skipped.length} subpackage(s) without matching keys: ${skipped.join(', ')}`,
        `跳过 ${skipped.length} 个未声明相关配置键的子包：${skipped.join(', ')}`,
      ),
    );
  }
}

/** 全局用户偏好（~/.lania/preferences.json）。 */
function loadGlobalPreferences() {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home) return {};
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(home, '.lania', 'preferences.json'), 'utf8'),
    );
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function packageCommand(known, args) {
  const [subcommand, ...rest] = args;

  if (!subcommand || ['--help', '-h', 'help'].includes(subcommand)) {
    console.log('lan package — 管理命令子包');
    console.log('');
    console.log('用法：');
    console.log('  lan package list                         列出全部子包及安装状态');
    console.log('  lan package install <cmd...> | --all     安装一个或多个子包');
    console.log('  lan package uninstall <cmd...> | --all   卸载一个或多个子包');
    console.log('  lan package update <cmd...> | --all      更新一个或多个子包（显式版本并校验）');
    console.log('  lan package enable <cmd...>              启用子包');
    console.log('  lan package disable <cmd...>             禁用子包（不卸载）');
    console.log('  lan package ui [--snapshot]              TUI 管理界面（按键安装/更新/卸载）');
    console.log('');
    console.log(`管理面锚点：${packageRoot()}`);
    console.log('子包管理只有 lan package 一个入口；子包自身不提供包管理子命令。');
    return;
  }

  switch (subcommand) {
    case 'list':
    case 'ls':
      printPackageList(known);
      return;

    case 'install':
    case 'add':
      runPackageCommand(known, 'install', rest, 'lan package install <cmd...> | --all');
      return;

    case 'uninstall':
    case 'remove':
    case 'rm':
      runPackageCommand(known, 'uninstall', rest, 'lan package uninstall <cmd...> | --all');
      return;

    case 'update':
    case 'upgrade':
      runPackageCommand(known, 'update', rest, 'lan package update <cmd...> | --all');
      return;

    case 'enable':
    case 'disable': {
      const entries = selectCommandEntries(known, rest, `lan package ${subcommand} <cmd...>`);
      const states = loadPackageStates();
      for (const entry of entries) {
        states[entry.command] = {
          ...(states[entry.command] ?? {}),
          disabled: subcommand === 'disable',
        };
      }
      savePackageStates(states);
      console.log(
        `[lan package] ${entries.map((entry) => entry.command).join(', ')} 已${subcommand === 'disable' ? '禁用' : '启用'}。`,
      );
      return;
    }

    case 'ui': {
      runPackageTmux(known, rest);
      return;
    }

    default:
      console.error(`未知子命令 "lan package ${subcommand}"。`);
      console.error(
        '用法：lan package list | install | uninstall | update | enable | disable | ui',
      );
      process.exit(1);
  }
}

/**
 * 执行一个子包管理操作（install/uninstall/update）：
 * - 支持 `<cmd...>` 多目标与 `--all`（known-commands.json 的 7 个命令子包）；
 * - 单个失败不中断，末尾汇总失败清单；任一失败则整体退出码非 0。
 */
function runPackageCommand(known, action, rest, usage) {
  const entries = selectCommandEntries(known, rest, usage);
  const labels = { install: '安装', uninstall: '卸载', update: '更新' };
  const results = [];
  for (const entry of entries) {
    console.log(`[lan package] ${labels[action]} ${entry.package} …`);
    const result = runPackageOperation(known, entry, action);
    results.push(result);
    if (result.ok) {
      console.log(`[lan package] ${entry.package} ${labels[action]}完成（${result.message}）。`);
    } else {
      console.error(`[lan package] ${entry.package} ${labels[action]}失败：${result.message}`);
    }
  }
  const failed = results.filter((item) => !item.ok);
  console.log('');
  console.log(
    `[lan package] 完成：${results.length - failed.length} 成功，${failed.length} 失败（操作：${labels[action]}）。`,
  );
  if (failed.length > 0) {
    console.error('失败清单：');
    for (const item of failed) {
      console.error(`  - ${item.command} (${item.package}): ${item.message}`);
    }
    process.exit(1);
  }
}

/**
 * `lan package ui`：交互式 TUI（纯 Node，无原生依赖）。
 *
 * 列表展示 7 个子包 + 版本 + 状态（已安装/未安装/已禁用）；按键：
 *   i 安装   u 更新   x 卸载   Enter 执行确认   q/Esc 退出   方向键/数字选中
 * 每次执行动作前都要确认（Enter 执行 / 其它键取消），确认后调用与之相同的
 * `runPackageOperation`（作用域一致：总包锚点目录）。
 *
 * `--snapshot`：输出一帧无交互文本（对齐 `lan env ui --snapshot` / `lan pi --snapshot`），
 * 用于 CI/非 TTY 环境验证布局（不含颜色；可加 `--cols N`）。
 */
function runPackageTmux(known, rest) {
  const snapshot = rest.includes('--snapshot');
  const state = packageUiState(known);
  if (snapshot) {
    console.log(renderPackageUiSnapshot(known, state, { selected: 0 }));
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      'lan package ui 需要交互式终端（TTY）。在 CI/非交互环境请使用 lan package ui --snapshot 或 lan package list。',
    );
    process.exit(1);
  }
  runPackageUiInteractive(known);
}

/** TUI 的数据快照：7 个子包 + 版本 + 状态。 */
function packageUiState(known) {
  const states = loadPackageStates();
  return known.commands.map((entry) => {
    const version = installedPackageVersion(entry.package);
    const installed = version !== null;
    const disabled = isPackageDisabled(entry.command, states);
    return {
      command: entry.command,
      package: entry.package,
      version,
      installed,
      disabled,
      status: !installed ? '未安装' : disabled ? '已禁用' : '已安装',
      about: tr(entry.about ?? '', entry.aboutZh ?? entry.about ?? ''),
    };
  });
}

/** 无交互帧：固定宽度文本，便于断言。 */
function renderPackageUiSnapshot(known, rows, options = {}) {
  const selected = options.selected ?? 0;
  const width = 88;
  const line = (text, fill = ' ') => `│ ${String(text).padEnd(width - 3)}${fill}│`;
  const rule = (left, right) => `${left}${'─'.repeat(width - 2)}${right}`;
  const out = [];
  out.push(rule('╭', '╮'));
  out.push(line('lan package — 命令子包管理'));
  out.push(line(`锚点：${packageRoot()}`));
  out.push(rule('├', '┤'));
  out.push(line('    #  命令        状态        版本       包'));
  rows.forEach((row, index) => {
    const marker = index === selected ? '❯' : ' ';
    out.push(
      line(
        `${marker} ${String(index + 1).padStart(2)}  ${row.command.padEnd(10)}  ${row.status.padEnd(10)} ${(row.version ?? '-').padEnd(8)} ${row.package}`,
      ),
    );
  });
  out.push(rule('├', '┤'));
  out.push(line('  i 安装   u 更新   x 卸载   Enter 确认   q 退出'));
  const installedCount = rows.filter((row) => row.installed).length;
  out.push(line(`  共 ${rows.length} 个子包，已安装 ${installedCount} 个`));
  out.push(rule('╰', '╯'));
  return out.join('\n');
}

/** 交互式事件循环：读取按键、移动光标、确认后执行。 */
function runPackageUiInteractive(known) {
  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  const rows = packageUiState(known);
  let selected = 0;
  let pending = null; // { command, action }

  const draw = () => {
    const frame = renderPackageUiSnapshot(known, rows, { selected });
    process.stdout.write(`\u001b[2J\u001b[H${frame}\n`);
    if (pending) {
      process.stdout.write(
        `\n确认 ${pending.action === 'install' ? '安装' : pending.action === 'update' ? '更新' : '卸载'} ${pending.command}？按 Enter 执行，Esc 取消\n`,
      );
    } else {
      process.stdout.write('\n');
    }
  };

  const finish = (code = 0) => {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // 非 TTY 退化：忽略。
    }
    process.stdin.pause();
    process.stdout.write('\u001b[?25h');
    process.exit(code);
  };

  const executePending = () => {
    const entry = requireCommandEntry(known, pending.command);
    const action = pending.action;
    pending = null;
    const result = runPackageOperation(known, entry, action);
    const label = action === 'install' ? '安装' : action === 'update' ? '更新' : '卸载';
    process.stdout.write(
      `\n${result.ok ? '✓' : '✗'} ${result.command} ${label}${result.ok ? '完成' : '失败'}：${result.message}\n`,
    );
    const fresh = packageUiState(known);
    rows.length = 0;
    rows.push(...fresh);
    const index = rows.findIndex((row) => row.command === result.command);
    if (index >= 0) selected = index;
    draw();
  };

  process.stdin.on('keypress', (str, key) => {
    if (pending) {
      if (key?.name === 'return' || key?.name === 'enter') {
        executePending();
      } else if (key?.name === 'escape') {
        pending = null;
        draw();
      }
      return;
    }
    if (key?.name === 'q' || key?.name === 'escape' || (key?.ctrl && key?.name === 'c')) {
      finish(0);
      return;
    }
    if (key?.name === 'up' || key?.name === 'k') {
      selected = (selected + rows.length - 1) % rows.length;
      draw();
      return;
    }
    if (key?.name === 'down' || key?.name === 'j') {
      selected = (selected + 1) % rows.length;
      draw();
      return;
    }
    if (str >= '1' && str <= '9') {
      const index = Number(str) - 1;
      if (index < rows.length) {
        selected = index;
        draw();
      }
      return;
    }
    if (str === 'i' || str === 'u' || str === 'x') {
      pending = {
        command: rows[selected].command,
        action: str === 'i' ? 'install' : str === 'u' ? 'update' : 'uninstall',
      };
      draw();
    }
  });

  draw();
}

// ── 主入口 ────────────────────────────────────────────────────────────

function main() {
  const suffix = platformSuffix();
  if (!suffix) {
    console.error(
      `Unsupported platform: ${process.platform} ${process.arch}. ` +
        'Supported packaged platforms: darwin arm64, linux x64, win32 x64.',
    );
    process.exit(1);
  }

  // 总包（@lania-cli-v2/cli）不再是「静态链接全部命令的单体」：
  // 它是**管理面** —— 提供 `lan package`（子包增删改查）与 `lan config`
  // （全局/项目/跨子包配置），命令能力完全由各命令子包提供。
  // 因此 launcher **总是走调度模式**：命令是否可用只取决于对应子包是否安装。
  //
  // 兼容：`LANIA_MONOLITH_BINARY` 仍可显式指向旧单体二进制（开发调试用）。
  const explicitMonolith = process.env.LANIA_MONOLITH_BINARY;
  if (explicitMonolith && fs.existsSync(explicitMonolith)) {
    let cliDir = null;
    try {
      cliDir = path.dirname(require.resolve('@lania-cli-v2/cli/package.json'));
    } catch {
      cliDir = null;
    }
    execDirect(explicitMonolith, monolithEnv(cliDir), argv);
    return;
  }

  dispatch(loadKnownCommands());
}

main();
