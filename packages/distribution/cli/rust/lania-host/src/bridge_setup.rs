//! 命令二进制的桥接装配统一入口（消除 11 份重复，§5.5 E.1）。
//!
//! 放在 `lania-host` 而不是 `lania-bridge-host`：`lania-bridge-host` 已被宿主依赖，
//! 若它再反向依赖 `HostRuntime` 会形成依赖环；而 `lania-host` 已经同时依赖
//! `lania-bridge-host`（rust_bridge / load_bridge_provider）与 `lania-host-core`
//! （BridgeLaunchSpec / BridgeProvider），是唯一无环的收口位置。
//!
//! 所有命令二进制（`lan-*` 与总包 `lan`）改用这两个入口，避免 B11 短路块与
//! 语言桥登记逻辑在每个 bin 里各写一遍。

use std::env;
use std::path::Path;

use anyhow::Result;
use lania_host_core::BridgeLaunchSpec;

use crate::runtime::HostRuntime;

/// B11：把「判定 bridge 调用 → 跑 stdio 协议循环 → 以 exit code 结束」收口到一处。
///
/// 正常命令返回 `Ok(false)`（未短路，调用方继续装配宿主）；当 argv 命中
/// `__lania_rs_bridge` 时，stdio 循环跑完后由本函数按协议返回的 exit code
/// `std::process::exit`，与原先每个 bin 里的行为一致。
/// 调用方保持 `if lania_host::maybe_run_rust_bridge()? { return Ok(()); }` 即可。
pub fn maybe_run_rust_bridge() -> Result<bool> {
    if !lania_bridge_host::rust_bridge::is_bridge_invocation(env::args_os()) {
        return Ok(false);
    }
    let code = lania_bridge_host::rust_bridge::run_stdio_bridge()?;
    std::process::exit(code);
}

/// 统一装配命令二进制的桥接层（Hub 单轨，A4 清零后只剩 Hub provider 一件事）：
/// 1. `load_bridge_provider()` 装配 Hub provider（真实 Node/Python 端点 + Go/Dart/Rust
///    惰性端点），并 `register_language` 让 Hub 不再是空的；
/// 2. `host.attach_bridge(provider)` 注入 `bridge_slot`。
///
/// 旧实现里的「1:1 语言 bridge 描述符登记」（`register_{python,go,dart,rust}_bridge`）
/// 已删除：它们只服务 1:1 回落链路，Hub 单轨后无调用方。
///
/// `include_rust_bridge`：仍保留参数形状（命令 bin 调用方不变），决定是否 `register_language`
/// 登记 opaque 的 rust 端点描述；不再有任何 1:1 登记差异。
///
/// Hub provider 装配失败会向上返回 Err（由各 bin 的 `?` 传播），不再静默降级：
/// Hub 是本框架唯一执行路径，装配失败必须让命令失败，不存在 1:1 回落。
pub async fn configure_command_bridges(
    host: &mut HostRuntime,
    cwd: &Path,
    include_rust_bridge: bool,
) -> Result<()> {
    let _ = cwd;
    let host_rpc_handler = host.host_rpc_handler();
    let provider = lania_bridge_host::load_bridge_provider(host_rpc_handler)
        .map_err(|err| anyhow::anyhow!("failed to initialize hub bridge provider: {err}"))?;
    for id in command_language_ids(include_rust_bridge) {
        let _ = provider.register_language(
            id,
            BridgeLaunchSpec {
                program: (*id).to_string(),
                args: Vec::new(),
                dir: None,
            },
        );
    }
    host.attach_bridge(provider).await;
    Ok(())
}

/// 与 `configure_command_bridges` 登记顺序一致的语言 id（opaque 字符串）。
fn command_language_ids(include_rust_bridge: bool) -> &'static [&'static str] {
    if include_rust_bridge {
        &["python", "go", "dart", "rust"]
    } else {
        &["python", "go", "dart"]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 回归（A4）：`configure_command_bridges` 只装配 Hub provider，不再登记任何 1:1
    /// 语言 bridge；`register_*_bridge` 已从 `HostRuntime` 删除，编译即证。
    #[tokio::test]
    async fn configuring_attaches_only_the_hub_provider() {
        let cwd = std::env::temp_dir();
        let mut host = HostRuntime::new();
        assert!(host.bridge_provider().is_none(), "默认未注入");

        configure_command_bridges(&mut host, &cwd, false)
            .await
            .expect("configure bridges");

        assert!(
            host.bridge_provider().is_some(),
            "命令 bin 配置后 bridge_slot 不再是 None"
        );
        // Hub provider 内嵌 Node 子进程；shutdown 必须能清理（S2/S6 清理路径）。
        host.shutdown_async().await.expect("shutdown");
    }
}
