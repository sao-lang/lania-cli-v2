//! `HostRuntime` 的基础构造与只读访问器。
//!
//! 这一层只处理“宿主本身怎么被装配出来”，不掺杂生命周期或命令执行流程，
//! 方便在阅读时先把运行时有哪些组件看清楚。

use std::{env, sync::Arc};

use anyhow::Result;
use lania_bridge_host::node_bridge::NodeBridgeClient;
use lania_exec::ExecService;
use lania_fs::FsService;
use lania_git::GitService;
use lania_hooks::HookBusImpl;
use lania_logger::{LogLevel, LoggerService};
use lania_pm::PackageManagerService;
use lania_progress::ProgressService;
use lania_prompt::PromptService;
use lania_runtime::RuntimeService;
use lania_task::TaskService;

use crate::{
    plugin::Plugin,
    registry::{
        CommandHandlerRegistryImpl, CommandRegistryImpl, PluginRegistry, PluginRegistryImpl,
    },
};

use super::{
    host_rpc::{HostRpcAdapter, HostRpcAdapterDeps},
    HostRuntime, HostRuntimeRegistries, HostRuntimeServices, HostRuntimeState,
};

impl HostRuntime {
    pub fn new() -> Self {
        let locale = lania_preferences::load_preferences().locale;
        let tasks = TaskService::default();
        let progress = ProgressService::default();
        // TaskService 和 ProgressService 通过 sink 连接：
        // - task 执行会产生事件
        // - progress 负责把这些事件转成终端可见的进度/状态
        tasks.add_sink(progress.task_sink());
        let logger = configured_logger();
        let exec = ExecService::new(false);
        let fs = FsService;
        let git = GitService::default();
        let package_manager = PackageManagerService;
        let runtime = RuntimeService::new();
        let prompt = PromptService::default();
        // Hub 单轨化（S6/A4）：宿主不再发起 1:1 node bridge 调用。这里只保留
        // 「请求构造工厂」（`request_factory()`）与 Hub provider 需要的 host RPC handler；
        // `prefer_process_transport: false` 意味着即使误调 `call_async` 也不会拉起 1:1 进程。
        let node_bridge = lania_bridge_host::node_bridge::request_factory_only()
            .with_host_rpc_handler(HostRpcAdapter::new(HostRpcAdapterDeps {
                exec: exec.clone(),
                git: git.clone(),
                package_manager: package_manager.clone(),
                runtime: runtime.clone(),
                fs: fs.clone(),
                logger: logger.clone(),
                tasks: tasks.clone(),
                progress: progress.clone(),
                prompt: prompt.clone(),
            }));
        Self {
            registries: HostRuntimeRegistries {
                plugin_registry: PluginRegistryImpl::new(),
                commands: CommandRegistryImpl::new(),
                handlers: CommandHandlerRegistryImpl::new(),
            },
            services: HostRuntimeServices {
                logger,
                exec,
                fs,
                tasks,
                progress,
                prompt,
                git,
                package_manager,
                runtime,
                node_bridge,
            },
            state: HostRuntimeState {
                hooks: Arc::new(HookBusImpl::new()),
                capabilities: crate::capability::CapabilityContainer::new(),
                phase_history: vec![],
                locale,
            },
            bridge_slot: lania_host_core::BridgeSlot::default(),
        }
    }

    /// 注入桥接层（§5.5 E.1）。命令二进制按需调用；总包保持现有链路不变。
    pub async fn attach_bridge(&mut self, provider: Arc<dyn lania_host_core::BridgeProvider>) {
        self.bridge_slot.attach(provider);
    }

    /// 当前注入的桥接 provider；未注入时为 `None`（走 `lania-config` 纯 Rust 回退）。
    /// 不叫 `bridge()` 是为了与既有「按 RuntimeKind 取 client」的过渡方法区分。
    pub fn bridge_provider(&self) -> Option<Arc<dyn lania_host_core::BridgeProvider>> {
        self.bridge_slot.get()
    }

    pub fn set_locale(&mut self, locale: impl Into<String>) {
        self.state.locale = lania_preferences::normalize_locale(&locale.into());
    }

    pub fn register_plugin(&mut self, plugin: Box<dyn Plugin>) -> Result<()> {
        self.registries.plugin_registry.register(plugin)
    }

    /// 握手预览：由请求工厂按协议版本/能力构造（纯数据，不发起任何 1:1 调用）。
    ///
    /// 原实现 `self.services.node_bridge.handshake_request()` 读的是 1:1 `NodeBridgeClient`
    /// 的协议版本字段；Hub 单轨（A4）下 node bridge 句柄退化为纯请求工厂，
    /// 这里改为直接按默认协议版本构造 `HandshakeRequest`。
    pub fn handshake_preview(&self) -> lania_bridge_host::node_bridge::HandshakeRequest {
        self.services.node_bridge.handshake_request()
    }

    pub fn logger(&self) -> &LoggerService {
        &self.services.logger
    }

    pub fn exec(&self) -> &ExecService {
        &self.services.exec
    }

    pub fn tasks(&self) -> &TaskService {
        &self.services.tasks
    }

    pub fn fs(&self) -> &FsService {
        &self.services.fs
    }

    pub fn progress(&self) -> &ProgressService {
        &self.services.progress
    }

    pub fn prompt(&self) -> &PromptService {
        &self.services.prompt
    }

    pub fn git(&self) -> &GitService {
        &self.services.git
    }

    pub fn package_manager(&self) -> &PackageManagerService {
        &self.services.package_manager
    }

    pub fn runtime(&self) -> &RuntimeService {
        &self.services.runtime
    }

    pub fn node_bridge(&self) -> &NodeBridgeClient {
        &self.services.node_bridge
    }

    /// Hub provider 复用的 host RPC handler：Node 经 Hub 反向调用宿主 fs/git/exec 时
    /// 走同一份实现。
    pub fn host_rpc_handler(&self) -> Option<lania_bridge_host::node_bridge::HostRpcHandlerRef> {
        self.services.node_bridge.host_rpc_handler()
    }

    /// 纯请求构造器（`BridgeRequest` 对象），不做任何 1:1 调用。
    pub fn request_factory(&self) -> &lania_bridge_host::node_bridge::RequestFactory {
        &self.services.node_bridge
    }

    // ── A4（2026-12-20）：1:1 语言 bridge 登记整体清零 ─────────────────────
    // 原 `bridge(kind)` / `register_runtime_bridge` / `register_{python,go,dart,rust}_bridge`
    // / `has_runtime_bridge` 已删除：它们只服务 1:1 回落链路（`call_runtime_bridge`
    // 的 `&NodeBridgeClient` 参数），Hub 单轨后无任何调用方。各语言网关能力由
    // `lania-bridge-host` 以 Hub 端点身份 attach（provider.rs 的 ensure_language_endpoint），
    // 不再需要宿主侧登记表。契约 AC-2 已改为「清零」口径（见 contract.md）。
}

fn configured_logger() -> LoggerService {
    let level = match env::var("LANIA_LOG_LEVEL")
        .ok()
        .map(|value| value.to_lowercase())
        .as_deref()
    {
        // 显式的 `LANIA_LOG_LEVEL` 优先级最高，因为它表达的是“我要哪个精确等级”。
        Some("trace") => LogLevel::Trace,
        Some("debug") => LogLevel::Debug,
        Some("warn") => LogLevel::Warn,
        Some("error") => LogLevel::Error,
        Some("info") => LogLevel::Info,
        // 兼容旧环境变量：
        // - `LANIA_TRACE=1` / `LANIA_DEBUG=1` 更像快捷开关
        // - 只有在没设置 `LANIA_LOG_LEVEL` 时才生效
        _ if env::var("LANIA_TRACE").ok().as_deref() == Some("1") => LogLevel::Trace,
        _ if env::var("LANIA_DEBUG").ok().as_deref() == Some("1") => LogLevel::Debug,
        _ => LogLevel::Info,
    };
    LoggerService::default().with_min_level(level)
}

impl Default for HostRuntime {
    fn default() -> Self {
        Self::new()
    }
}
