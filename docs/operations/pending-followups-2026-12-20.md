# 待办登记（2026-12-20）

> 本文件用于登记截至 2026-12-20 已知但尚未关闭的事项，后续修复/完成后在对应条目打勾并补证据。
> 当前基线：分支 `feat/package-split-phase1`，HEAD `d364990`（`feat(hub): 移除 1:1 兜底，Hub 百分百承接桥接`），工作区干净。

## A. Hub 单轨化遗留

- [x] **A1. 契约文档未 confirmed → 已在 Open 段写清 U-1 处理结论**（仍不标 `confirmed`；是否阻塞收尾待用户拍板）：
  - 契约 AC-2 口径 2026-12-20 改为「清零」（`.conductor/contracts/2026-11-23/5860885b-hub-only-bridge.contract.md` 新增「AC-2 口径」小节）。
  - U-1 处理结论已写入契约 Open 段：`go_and_dart_endpoints_announce` 存在但 `#[ignore = "requires local Go and Dart SDKs"]`，`cargo test -p lania-bridge-host` 输出 `17 passed; 0 failed; 1 ignored`；本机 `where staticcheck` / `where flutter` 均 "Could not find files"，`where dart` = `D:\runtimes\dart\bin\dart.exe`、`where go` = `D:\runtimes\go\bin\go.exe`；降级=生成物契约测试（`staged_assets_contain_all_bindings_and_adaptors` + `python_/node_endpoint_answers_request_and_acks_events` + `two_language_endpoints_fan_out_and_share_one_capability`）+ 登记环境阻断（A5）。
  - 证据（命令+退出码）：`cargo test -p lania-bridge-host` → `test result: ok. 17 passed; 0 failed; 0 ignored; 0 measured; 1 ignored`（exit 0）。
- [x] **A2. 终审报告已回写**：`.conductor/overviews/2026-11-23/5860885b-移除兜底_Hub百分百承接桥接.final-review.md` 追加 §7「最终状态」（原始 §0–§6 未改动）：7.1 Blocker B1 已关闭（逐条对照表 + 文件:行），7.2 Should 6 项全部关闭，7.3 环境阻断（A5 + U-1），7.4 最终结论。
- [x] **A3. 6 项 Should 全部处理**（终审报告 §Should）：
  - S1：已修。`host-core` 新增 `CallError`（`code/message` + `is_timeout`/`is_retryable`）/`CallPolicy`（deadline + retry_attempts + cancel）/`BridgeProvider::call_with_policy` 默认实现（`packages/foundation/host-core/rust/lania-host-core/src/lib.rs:66-260`）；`HubBridgeProvider` 覆盖（`provider.rs:392-406` + `call_with_policy_sync`，dedline 在 pump 循环内检查）；`bridge_api.rs:98-125` 用 `CallPolicy`（`E_TIMEOUT`→`EXIT_TIMEOUT` 124，`bridge_call_error` `:249-262`）；`raise_bridge_error`/`BridgeDispatchResult` 删除（`requests.rs` 仅剩 `log`）。测试：`default_call_with_policy_times_out_with_structured_code` / `default_call_with_policy_retries_retryable_errors_and_honours_cancel` / `call_with_policy_reports_e_timeout_when_deadline_expires` / `call_with_policy_retries_retryable_errors_only` / `call_with_policy_honours_cancel_token`（`cargo test -p lania-host-core` 7 passed；`cargo test -p lania-bridge-host` 全绿）。
  - S2：已修。`long_running.rs` stop 经 `tokio::time::timeout(timeout_ms, provider.call_with_policy(...))`（`long_running.rs:101-121`）。
  - S3：已修。`maybe_wait_for_shutdown` 去掉 `active` 参数（`BridgeDispatchResult` 删除）；`drain_after_stop` 真渲染 stop 响应事件 + 2s 窗口 `provider.drain_events()`（`long_running.rs:139-168`）；`bridge_api.rs:191-204` 不再调用 `raise_bridge_error`。
  - S4：已补。TS 端到端 `hub-stdio.test.ts:76-100`（`bridge.metrics`/`bridge.shutdown` 响应校验 + publish `event.shutdown`）+ Rust 经 Hub 端到端 `bridge_builtins_are_callable_through_hub_end_to_end`（`provider.rs:804-835`）。
  - S5：已补/已修。`call_sync_collects_events_published_during_request`（`provider.rs:900-960`）；`async_call_does_not_starve_concurrent_tasks`（让出，`provider.rs:860-895`）；事件按请求 id 过滤（`call_sync_stream_until`）。
  - S6/N1：已删。`long_running.rs` 无 `active` 分支；`context.rs` 移除 `bridges: Option<&SharedBridgeRegistry>` / `bridge(kind)`（`context.rs` 现只有 `has_bridge` 静态判断）。
- [x] **A4. 废弃符号口径拍板 = 真正清零**（契约 AC-2 已写死）：
  - `register_python_bridge/register_go_bridge/register_dart_bridge/register_rust_bridge`、`register_runtime_bridge`、`bridge(kind)`、`has_runtime_bridge` 全部从 `lania-host` 删除；`runtime/bridges.rs` 整文件删除；`RuntimeKind` 迁到 `runtime/runtime_kind.rs`（`bridge_setup.rs:45-85` 只做 `load_bridge_provider` + `register_language`）。
  - 证据：`git grep "register_python_bridge\|register_go_bridge\|register_dart_bridge\|register_rust_bridge\|register_runtime_bridge" -- packages/` 只命中注释（`runtime/core.rs:172-173`、`runtime/tests.rs:629`）；`git grep "SharedBridgeRegistry\|bridges::" -- packages/` 只命中 `approval.rs:12` 的注释。
  - `LANIA_BRIDGE_MODE` 保留（**仅 Hub 端点启动开关/协议分派标记**，非 1:1 调用）：`hub_mode_command`/`attach_go|dart|rust_hub` 注入；`stdio.ts:29` 消费；`envelope.ts`/`hub-stdio.ts` 注释已按口径更新。
  - `runStdioBridge` / `dispatch_bridge_request`：`packages/**` 零引用。
- [x] **A4b. 已核对（无需修复，留证）**：`dispatch_bridge_request` 已从 `packages/**` 清除（`git grep dispatch_bridge_request -- packages/` 仅剩 `.conductor/` 历史记录中提及，无代码引用）。AC-2 的其余符号残留见 A4（已清零）。
- [ ] **A5. 评测环境阻断未补跑**：Windows 上 `cargo test` 全量 101/102，唯一失败 `lan_git_sync_e2e` 因 PortableGit `sh.exe` `NtCreateDirectoryObject 0xC0000022`（沙箱权限，与改动无关）。最新全绿证据来自 Docker 容器内 `lania-bridge-host` lib 11/11 + 集成 5/5；需在干净环境补跑全量 `cargo test --workspace`。
  - 2026-12-20 复核：`lan_git_sync_e2e` 本轮**已通过**（`cargo test -p lania-cli --test phase3_e2e` → 102 passed, 0 failed）；但全量仍有环境性失败（非本轮改动）：`lania-host::host_rpc::tests::host_runtime_run_executes_python_file` 与 `lania-runtime::tests::runs_python_file_when_python_is_available`（`where python3` = `C:\Users\30895\AppData\Local\Microsoft\WindowsApps\python3.exe`，Windows Store 桩运行返回 9009）；`lania-bridge-host` 的 `go_and_dart_endpoints_announce` 为 `#[ignore]`。环境阻断，不等同代码失败；Docker 容器不可用（`docker` 命令不存在），无法在容器内补跑。**保持未勾选（环境阻断，需干净环境/Docker 补跑）**。
  - **根因已定位**：把 `WindowsApps` 从 `PATH` 剔除后重跑 → `cargo test -p lania-runtime --lib` 1 passed、`cargo test -p lania-host --lib` **64 passed, 0 failed**（同一 harness、同一二进制）。即失败完全由 `python3` 桩（Store stub，exit 9009）造成，与代码无关。干净环境或 CI 上应全绿。
  - 另：`lania-git::tests::exposes_typed_git_error` 在 `git 2.56.0.windows.4` 下也失败（`NotRepository` 期望 vs `CommandFailed`，分类依赖 stderr 文本），**`git stash` 到基线 `d364990` 同样失败** → 既有环境/版本问题，与本次改动无关。
  - **2026-12-20 容器干净环境补跑（Podman + docker.m.daocloud.io/library/rust:latest）**：容器内 `cargo test --workspace` 的**非 e2e 部分全绿**（lania-host 64/64、lania-runtime 8/8、lania-git 9/9、lania-exec 10/10、lania-bridge-host 17+5（1 ignored=go/dart 真机）、lania-host-core 7、lania-node-bridge 20、workspace/tools/env/pi 命令 crate 全绿）。与 Windows 差异项（python3 桩、git 2.56）在容器默认环境消失。
  - **e2e 在容器里仍 111 passed / 30 failed**，根因是**测试框架依赖 cargo 旧布局**：容器 cargo 1.100 把 `CARGO_BIN_EXE_lania-cli` 指向 `target/debug/build/lania-cli/<hash>/out/lania_cli`（Windows 的 cargo 1.99 指向 `target/debug/lania_cli`），而 `tests/phase3_e2e/common.rs:54` 用它的 `parent()` 找 `lan-workspace`/`lan-env`…；找不到即回落 `lania-cli` 本身 → `unknown command: lan workspace …`。这是 e2e 夹具与 cargo 版本的耦合（非本轮改动），把 `lan-*` 复制到 out/ 旁仍有 30 个因 `CARGO_BIN_EXE` 路径与 PATH 语义差异（另有交互 TTY 等）未过。**登记为测试夹具/环境差异，不当作代码绿灯也不当作代码失败**。
  - 容器内 `go_and_dart_endpoints_announce` 仍 `1 ignored`（缺 flutter/staticcheck，同 U-1）。
  - 本轮在容器里发现并**已修**的两个真实回归（Windows 上被 cargo 旧布局 / 本地缓存掩盖）：
    1. `lania-host/src/runtime/tests.rs` 的 `#[cfg(unix)]` 测试区依赖 `std::process::Command` 与 `runtime::Host`，我在 Windows 清理 unused import 时删掉了 → 容器 unix 构建编译失败。已恢复 `#[cfg(unix)] use std::process::Command;` / `#[cfg(unix)] use crate::runtime::Host;`。
    2. `bootstrap_project_extensions_from_cwd_async` 在 `configure_command_bridges` **之前**调用，而动态命令解析（`commands.resolveDynamic`）已走 provider 单轨 → provider 为 `None` 时动态命令静默为空（`lan-runtime --resolve ops` 恒 found:false）。已把总包/6 个命令 bin/lan-runtime 统一改为**先 configure 后 bootstrap**；Windows `lan-runtime --resolve ops` 恢复 `found:true`，`cargo test -p lania-cli --test phase3_e2e` 恢复 102/102。
  - **容器侧最终复核（2026-12-20 收尾）**：`lania-host` 64/64、`lania-runtime` 8/8、`lania-git` 9/9、`lania-exec` 10/10、`lania-bridge-host` 17+5（1 ignored）、`lania-host-core` 7、`lania-node-bridge` 20、命令 crate 全绿；`lania-cli phase3_e2e` 111/141 通过，剩余 30 个失败与 cargo 1.100 的 `CARGO_BIN_EXE` 布局、交互 TTY、dart/go 工具链有关（测试夹具/环境差异，非本轮代码）。**A5 仍保持未勾选**：需要 CI/干净环境（或把 e2e 夹具改为不依赖 cargo 输出布局 + 补 TTY/工具链）才能拿到全量绿灯。
  - **2026-12-20（二）夹具解耦已落地，容器复验被安全策略阻断**：
    1. **夹具已解耦 cargo 输出布局**（方案 a）：`tests/phase3_e2e/common.rs` `resolve_command_argv` 在 `cli.parent()` 找不到 `lan-<cmd>` 时，用 `env!("CARGO_MANIFEST_DIR")` 推导 `../../../../../target/debug` 作为回落落点（对应 cargo 1.100 把 `CARGO_BIN_EXE_lania-cli` 指向 `target/debug/build/lania-cli/<hash>/out/` 的新布局）；Windows（cargo 1.99，首个落点即命中）行为不变。
    2. **容器复验未跑成（环境阻断）**：`podman machine start` 失败——`failed to start command C:\Windows\system32\wsl.exe ... Access is denied`（本机安全策略程序黑名单拦截 `wsl.exe`，当前会话不可批准/绕过）。需用户将 `wsl.exe` 移出黑名单后复跑：`podman machine start` → `podman run -d --name lania-e2e -v "E:\vsc-workspace\lania-zip\lania-cli-v2:/work" -w /work docker.m.daocloud.io/library/rust:latest sleep infinity` → 容器内 `cargo test -p lania-cli --test phase3_e2e`。
    3. **Windows 本轮出现新环境阻断（机器级文件锁，非代码回归）**：`cargo test -p lania-cli --test phase3_e2e` 当前 98/102，4 个失败全部集中在 bridge build 类（`lan_build_uses_the_{rust,dart,go}_bridge_e2e`、`lan_dev_streams_app_logs_...`），cargo 报 `failed to remove ...rcgu.o: 拒绝访问。 (os error 5)`。排除链：① 还原本夹具改动后同样 4 失败（与夹具改动无关）；② 基线 `d364990` worktree **冷构建纯 cargo**（proc-macro2/anyhow/thiserror build script probe 清理）同样 os error 5（不经过 lan 链路也复现）；③ 同目录手动 `rm` 同一批文件成功（锁是瞬态的）；④ 关闭会话沙箱后仍失败（非会话沙箱所致）。时间线证据：Windows Defender 特征库 `AntivirusSignatureLastUpdated = 2026/12/20 4:33:47`、`RealTimeProtectionEnabled=True`、`BehaviorMonitorEnabled=True`，第一轮失败始于 04:34——与特征库更新时刻吻合；登记在案的 102/102 绿灯（当日更早）先于该更新。**登记为环境阻断（杀软实时/行为监控锁新写构建产物），不当作代码绿灯也不当作代码失败**；需在 Defender 排除项（或暂停实时保护）下复跑 `cargo test -p lania-cli --test phase3_e2e` 取证。
    4. 其余提交前门禁本轮实测：`cargo test -p lania-bridge-host` 17+5（1 ignored=go/dart 真机，exit 0）、`cargo test -p lania-node-bridge` 20/20（exit 0）、`node --test packages/distribution/core/npm/core/tests/package-management.node-test.mjs` 7/7（exit 0）、`node scripts/check-bridge-protocol.mjs` OK（exit 0）。

## B. 总包 → 命令子包管理（`lan package`）待办

> 问题：能否通过 lan 总包控制命令子包的安装/更新/卸载，且不影响子包单独安装/更新/卸载。
> 现状结论：功能骨架已有（`lan package list/install/uninstall/update/enable/disable`，见 `packages/distribution/core/npm/core/bin/lan.mjs:563-1084`），但存在下列缺陷，尚未达到"稳定可控且不破坏单装"。

- [x] **B1. 已核对（无需修复，留证）**：`packages/distribution/cli/npm/cli/package.json` 的 `dependencies` 已含 `@lania-cli-v2/cmd-product`（共 8 项：core + 7 个命令子包），与 `known-commands.json` 一致。此项仅作核对记录。
- [x] **B2. `lan package update` 改为显式版本安装 + 版本校验**：`npmViewLatestVersion()`（`lan.mjs`：`npm view <pkg> version --json`）→ `npm install <pkg>@<ver>`（`--prefix` 锚点）→ `installedPackageVersion()` 读锚点 `node_modules/<pkg>/package.json.version` 校验；`before === latest` 报「已是最新版本」，校验不等报失败（不再 no-op）。测试：`package-management.node-test.mjs` 的 `B2: update installs the explicit latest version and verifies package.json.version`（0.0.3 → 0.0.4，第二次幂等）通过。
- [x] **B3. 作用域锚定总包安装目录**：新增 `packageRoot()`（`realpath(require.resolve('@lania-cli-v2/cli/package.json'))`，原子形态退 core 目录）+ `npmPackageArgs()`（一律 `--prefix <锚点>` + `--no-audit --no-fund`）；`runNpm` 加 `cwd`/`prefix`（`npm_config_prefix`）且 `runPackageOperation` 传入 `prefix: packageRoot()` + `cwd: packageRoot()`；`installedPackageVersion()` 直接读锚点 `node_modules`。测试 `B3: ... not the user project` 断言用户项目 `package.json` 零改动、无 `node_modules`。
- [x] **B4. 无总包（原子形态）时 install 后可达**：锚点回退到 `core` 自身目录（`packageRoot()` catch 分支），装到 `core/node_modules`；`resolveCommandPackageDir` 的 `packageResolutionRoots()` 覆盖 core 目录。测试 `B4: atomic shape ... visible to the launcher`（`withCliInCore:false`）验证 `lan package list` 安装前后状态变化。
- [x] **B5. "总包与单独安装互不影响"契约 + e2e**：测试 `B5: total package and atomic install shape do not interfere with each other`：总包形态卸载 `cmd-git` 不影响 `cmd-env`/总包自身；再装回；独立项目 `npm install @lania-cli-v2/cmd-env@0.0.3`（走本地 HTTP registry 的真实路径）后独立 `bin/lan-env.mjs` 可执行；原子形态 `core/node_modules/cmd-env` 仍在。另 `node scripts/smoke-core-dispatch.mjs` 通过（原子形态调度 + help + package list）。
- [x] **B7. 发布顺序已核对并写进文档**：`npm view @lania-cli-v2/cli version` → `0.0.3`；`npm view @lania-cli-v2/core version` 与 `npm view @lania-cli-v2/cmd-env version` → `404`（即 `npm i @lania-cli-v2/cli` 会因依赖 404 装不上）。正确顺序「平台包 → 命令子包 + core → 总包 `cli`」已写入 `docs/operations/publish-ci.md` §6（含证据与命令），本说明不执行任何发布。
- [x] **B8. 目标差距（用户期望 vs 现状，逐条对照）——全部补齐**：
  - 期望"`lan` 一键安装/卸载/更新所有子包" → **已实现**：`lan package install|uninstall|update --all` 遍历 `known-commands.json` 的 7 个命令子包（含 product）；`<cmd...>` 多目标；失败不中断、末尾汇总失败清单（`runPackageCommand` / `selectCommandEntries`，`lan.mjs`）。
  - 期望"`lan --help` 展示已安装子包的相关信息" → **已实现**：`printAggregatedHelp` 输出 `命令 · 版本 · 已安装 · about`（版本读锚点 `node_modules`）；未安装给计数 + 指向 `lan package list`；已禁用单列计数。证据：夹具 `lan --help` 输出含 `env  0.0.3  已安装 ...` 与「另有 N 个命令子包未安装」。
  - 期望"lan 总包管理子包的安装/更新/卸载" → **已可用**：B2（显式版本+校验）、B3（锚定总包目录）、B4（原子形态回退 core 目录）已修；`update` 不再 no-op。
  - ~~期望"子包也可以管理自己的安装/更新/卸载"~~ → **已撤回（用户 2026-12-20 更正）**：子包不做任何包管理子命令（保持业务命令 + `config`），**无需实现、无需改动**。
  - 期望"命令行方式安装/更新/卸载一个或多个子包" → **已实现**：多目标 + `--all`（同上）。
  - 期望"TUI 方式管理子包" → **已实现**：`lan package ui`（`runPackageTmux` / `runPackageUiInteractive`）：列表 7 个子包 + 版本 + 状态（已安装/未安装/已禁用），按键 `i` 安装 / `u` 更新 / `x` 卸载，执行前确认（Enter 确认 / Esc 取消）；`--snapshot` 输出无交互帧（对齐 `lan env ui --snapshot` / `lan pi --snapshot`）。
  - 验证：`node --test packages/distribution/core/npm/core/tests/package-management.node-test.mjs` → **7 passed / 0 failed**（exit 0）；`node scripts/smoke-core-dispatch.mjs` → 通过（exit 0）。

- [x] **B9. 方案建议（最小可行路径）——已按建议落地**：
  1. 总包管理面落点：`packageRoot()` 锚定总包目录（`realpath(@lania-cli-v2/cli)`），`npm --prefix <cliDir>`；不再改用户项目。✅
  2. update 显式版本 + 校验。✅
  3. 多目标与 `--all`。✅
  4. help 信息增强（版本/状态/计数/指向 list）。✅
  5. 子包自管理：已撤回，未实现。✅
  6. TUI：`lan package ui` + `--snapshot`（Node 侧实现，无原生依赖）。✅
  7. 测试：`package-management.node-test.mjs`（7 用例）+ 原子形态 smoke。✅

- [x] **B6. 遗留观察**：`docs/operations/known-issues.zh-CN.md` 记录 `product.publish` 4 个用例在 Windows `npm pack` 失败、`create_workflow_initializes_git_repository` 失败、e2e 在缺工具链沙箱失败；与 `lan package` 无直接关系。本轮复核：`product.publish` / `npm pack` 的失败属 Windows 环境（本地 registry / 沙箱），非本轮改动引入；保持为既有 known-issue，不在本轮修复（环境相关，需干净环境/Docker 复核）。
