//! 宿主层的桥接接缝（`package-split-command-atomization.zh-CN.md` §5.1 A.1 / A.5(3)(5)）。
//!
//! 本 crate 是 **host-core 的桥无关部分**：
//! - 不依赖任何语言 bridge crate，也不依赖 bridge-hub 的任何 crate；
//! - 只定义 trait 与 opaque 数据，具体实现由 `lania-bridge-host` 注入；
//! - `HostRuntime` 的桥接字段在过渡期仍持有具体 client，但对外统一经 `BridgeSlot`
//!   暴露 `attach_bridge()` / `bridge()`（`§5.5 E.1` 的接线形状），env / config 不调用即可保持零桥接。

use std::path::Path;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde_json::Value;

/// 语言运行时的启动描述。host-core 只把它当 opaque 数据转发，不解析、不推断语言。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeLaunchSpec {
    pub program: String,
    pub args: Vec<String>,
    pub dir: Option<String>,
}

/// 桥接层单条事件（零依赖，与具体语言的 `BridgeEventMethod` 解耦）。
///
/// `method` 是稳定事件名（如 `event.progress`），`params` 为事件载荷。
/// bridge-host 负责把 node-bridge 的 `BridgeEvent` 转成此类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeProviderEvent {
    pub method: String,
    pub params: Value,
}

impl BridgeProviderEvent {
    pub fn new(method: impl Into<String>, params: Value) -> Self {
        Self {
            method: method.into(),
            params,
        }
    }
}

/// 桥接层调用结果：响应值 + 有序事件流。
///
/// Hub 单轨化后，`BridgeProvider::call` 必须把端点产生的事件一并返回，
/// 否则宿主无法渲染进度/日志（原 1:1 链路的 events 会因此丢失）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeProviderExchange {
    pub result: Value,
    pub events: Vec<BridgeProviderEvent>,
}

impl BridgeProviderExchange {
    pub fn new(result: Value, events: Vec<BridgeProviderEvent>) -> Self {
        Self { result, events }
    }

    /// 无事件的便捷构造（配置加载等纯请求/响应场景）。
    pub fn plain(result: Value) -> Self {
        Self {
            result,
            events: Vec::new(),
        }
    }
}

/// Bridge Bus 协议错误码（与生成物 `protocol/gen/rust/protocol.rs` 的 E_* 常量同值）。
///
/// 这里重复声明是为了让 host-core 保持「不依赖 bridge-hub 任何 crate」（§5.1 A.1）：
/// 错误码是跨语言线协议的一部分，不是语言/运行时知识。
pub const E_METHOD_NOT_FOUND: &str = "E_METHOD_NOT_FOUND";
pub const E_INVALID_PARAMS: &str = "E_INVALID_PARAMS";
pub const E_INTERNAL: &str = "E_INTERNAL";
pub const E_TIMEOUT: &str = "E_TIMEOUT";
pub const E_ENDPOINT_GONE: &str = "E_ENDPOINT_GONE";
pub const E_BAD_FRAME: &str = "E_BAD_FRAME";

/// 结构化桥接错误：`code` 是线协议错误码（`E_TIMEOUT` 等）或宿主自定义码
/// （`E_CANCELLED`），`message` 供人类阅读。
///
/// 这是 `BridgeProvider` 暴露给宿主的唯一错误形态：宿主据 `code` 还原 exit code
/// （`E_TIMEOUT` → `EXIT_TIMEOUT` 124）与重试决策，不再从字符串里猜。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallError {
    pub code: String,
    pub message: String,
}

impl CallError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    /// 取消（宿主 Ctrl-C / 取消令牌），不可重试。
    pub fn cancelled() -> Self {
        Self::new("E_CANCELLED", "bridge call cancelled by host")
    }

    /// 把 provider 返回的 `anyhow::Error` 还原成结构化错误。
    ///
    /// 约定：provider 以 `"<CODE>: <message>"` 形态返回总线错误码（Hub 响应帧的
    /// `BusErrorDetail` 原样带出），无法识别时归为 `E_INTERNAL`（不可重试）。
    pub fn from_anyhow(error: anyhow::Error) -> Self {
        let text = error.to_string();
        let parsed = text
            .split_once(':')
            .map(|(code, _)| code.trim())
            .filter(|code| {
                !code.is_empty()
                    && code
                        .chars()
                        .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
                    && code.starts_with("E_")
            })
            .map(str::to_owned);
        let code = parsed.unwrap_or_else(|| E_INTERNAL.to_string());
        Self::new(code, text)
    }

    pub fn is_timeout(&self) -> bool {
        self.code == E_TIMEOUT
    }

    pub fn is_method_not_found(&self) -> bool {
        self.code == E_METHOD_NOT_FOUND
    }

    /// 可重试：瞬时传输/端点故障（端点不在、帧损坏、内部错误）。超时与
    /// 参数错误、方法不存在（改路由也找不到）不重试——与 1:1 时期的重试矩阵一致。
    pub fn is_retryable(&self) -> bool {
        matches!(
            self.code.as_str(),
            E_ENDPOINT_GONE | E_BAD_FRAME | E_INTERNAL
        )
    }
}

impl std::fmt::Display for CallError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CallError {}

/// 单次桥接调用的宿主策略（`call_bridge` 使用）。
///
/// - `deadline_ms`：整次逻辑调用（含全部重试尝试）的总预算；`None` 表示不做截止。
/// - `retry_attempts`：`E_ENDPOINT_GONE` / `E_BAD_FRAME` / `E_INTERNAL` 的额外重试次数。
/// - `retry_backoff`：重试间隔（测试可调小；生产 250ms）。
/// - `cancel`：宿主取消令牌（Ctrl-C / 自动中断），取消时立即失败为 `E_CANCELLED`。
#[derive(Debug, Clone)]
pub struct CallPolicy {
    pub deadline: Option<tokio::time::Instant>,
    pub deadline_ms: u64,
    pub retry_attempts: usize,
    pub retry_backoff: std::time::Duration,
    pub cancel: Option<tokio_util::sync::CancellationToken>,
}

impl CallPolicy {
    pub fn new(timeout_ms: u64, retry_attempts: usize) -> Self {
        Self {
            deadline: Some(
                tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms),
            ),
            deadline_ms: timeout_ms,
            retry_attempts,
            retry_backoff: std::time::Duration::from_millis(250),
            cancel: None,
        }
    }

    pub fn with_backoff(mut self, backoff: std::time::Duration) -> Self {
        self.retry_backoff = backoff;
        self
    }

    pub fn with_cancel(mut self, cancel: tokio_util::sync::CancellationToken) -> Self {
        self.cancel = Some(cancel);
        self
    }

    pub fn remaining_ms(&self) -> Option<u64> {
        self.deadline.map(|deadline| {
            deadline
                .saturating_duration_since(tokio::time::Instant::now())
                .as_millis() as u64
        })
    }

    pub async fn wait_before_retry(&self) -> Result<(), CallError> {
        let backoff = self.retry_backoff;
        match self.cancel.clone() {
            Some(cancel) => tokio::select! {
                _ = cancel.cancelled() => Err(CallError::cancelled()),
                _ = tokio::time::sleep(backoff) => Ok(()),
            },
            None => {
                tokio::time::sleep(backoff).await;
                Ok(())
            }
        }
    }
}

/// 桥接层视图（host-core 定义，bridge-host 实现）。
///
/// `call` 只发「方法名 + JSON 参数」，与 `RuntimeKind` / 具体语言无关；
/// `register_language` 的语言 id 是字符串，host-core 不引用语言枚举。
#[async_trait]
pub trait BridgeProvider: Send + Sync + 'static {
    /// 发起调用并返回响应值 + 有序事件流。
    ///
    /// 事件按端点产生顺序返回；宿主须在最终 response 之前消费它们，
    /// 以保持与 1:1 链路「events 先于 response」一致的顺序语义。
    async fn call(&self, method: &str, params: Value) -> anyhow::Result<BridgeProviderExchange>;

    /// 带宿主策略的调用（超时 + 重试 + 取消），供 `CommandExecutionContext::call_bridge`
    /// 使用（Hub 单轨化 S1：重试与超时语义不能因换通道而丢失）。
    ///
    /// 默认实现退化为「按 deadline 轮询 `call`」，对同步 provider 同样保证截止时间，
    /// 并显式标注该方法默认不支持重试（`retry_attempts` 仅对覆盖了本方法的 provider 生效）；
    /// 有同步泵实现（如 Hub provider）应覆盖它，在泵的等待循环里同时响应
    /// deadline、重试与取消，避免一个 30s 的同步泵把 tokio worker 钉死。
    async fn call_with_policy(
        &self,
        method: &str,
        params: Value,
        policy: &CallPolicy,
    ) -> Result<BridgeProviderExchange, CallError> {
        let mut attempts = 0usize;
        loop {
            attempts += 1;
            let outcome = match policy.deadline {
                Some(deadline) => {
                    tokio::time::timeout_at(deadline, self.call(method, params.clone()))
                        .await
                        .unwrap_or_else(|_| {
                            Err(anyhow::anyhow!(
                            "{}: no response for capability {method} before host deadline ({}ms)",
                            E_TIMEOUT,
                            policy.deadline_ms
                        ))
                        })
                }
                None => self.call(method, params.clone()).await,
            };
            match outcome {
                Ok(exchange) => return Ok(exchange),
                Err(error) => {
                    let call_error = CallError::from_anyhow(error);
                    if attempts > policy.retry_attempts || !call_error.is_retryable() {
                        return Err(call_error);
                    }
                    if let Err(cancelled) = policy.wait_before_retry().await {
                        return Err(cancelled);
                    }
                    // 重试受同一个总 deadline 约束（S1/N5：单次逻辑调用一个预算）。
                    if let Some(deadline) = policy.deadline {
                        if tokio::time::Instant::now() >= deadline {
                            return Err(call_error);
                        }
                    }
                }
            }
        }
    }

    /// 流式调用：每条事件到达时立即回调（agent.prompt 的逐 token 渲染）。
    /// 默认实现退化为先收集再回放；有实时通道的 provider 应覆盖以保序保真。
    async fn call_stream(
        &self,
        method: &str,
        params: Value,
        on_event: &mut (dyn FnMut(BridgeProviderEvent) + Send),
    ) -> anyhow::Result<Value> {
        let exchange = self.call(method, params).await?;
        for event in exchange.events {
            on_event(event);
        }
        Ok(exchange.result)
    }

    fn register_language(&self, id: &str, spec: BridgeLaunchSpec) -> anyhow::Result<()>;

    /// 释放 provider 持有的资源（如 spawn 的语言子进程）。
    ///
    /// 默认 no-op 兼容无进程的实现（如配置加载 Stub）；持有子进程的 provider
    /// 必须覆盖此方法，让宿主 `shutdown_async` 能在 `process::exit` 前显式清理。
    fn shutdown(&self) {}

    /// 排空 provider 侧新到达的事件（长任务运行期日志/进度）。
    ///
    /// 默认空集兼容一次性请求/响应实现。Hub 单轨下，长任务（dev/watch）的
    /// response 先返回，运行期事件随后经 Hub 到达；宿主在等待 Ctrl-C 期间
    /// 反复调用本方法把这些事件泵到渲染链，等价于 1:1 的 BridgeActiveCall。
    fn drain_events(&self) -> Vec<BridgeProviderEvent> {
        Vec::new()
    }
}

/// 项目配置读取接缝（§5.1 A.5(5)）。
/// 纯 `.yaml/.json` 由 `lania-config`（纯 Rust、零 bridge）实现并注入；
/// `.ts` 配置才经 `BridgeProvider::call("config.loadLan", ...)`。
#[async_trait]
pub trait ConfigSource: Send + Sync + 'static {
    async fn load(&self, cwd: &Path) -> Option<Value>;
}

/// 无桥接 / 无配置源时的回落实现（env、config 命令保持零语言运行时）。
pub struct NullConfigSource;

#[async_trait]
impl ConfigSource for NullConfigSource {
    async fn load(&self, _cwd: &Path) -> Option<Value> {
        None
    }
}

/// 命令未在 manifest 声明 hostDependencies 时由 ctx 能力访问器返回。
pub fn capability_not_linked(name: &str) -> anyhow::Error {
    anyhow::anyhow!("CapabilityNotLinked: {name}")
}

/// 可选的桥接注入槽（§5.1 A.5(3) 的 `Option<Arc<dyn BridgeProvider>>`）。
/// 用 `RwLock` 而非 `Rc<RefCell<...>>`，保证 `HostRuntime` 可跨线程共享。
#[derive(Clone, Default)]
pub struct BridgeSlot {
    inner: Arc<RwLock<Option<Arc<dyn BridgeProvider>>>>,
}

impl BridgeSlot {
    pub fn attach(&self, provider: Arc<dyn BridgeProvider>) {
        let mut guard = self.inner.write().expect("bridge slot poisoned");
        *guard = Some(provider);
    }

    pub fn get(&self) -> Option<Arc<dyn BridgeProvider>> {
        self.inner.read().expect("bridge slot poisoned").clone()
    }

    pub fn is_attached(&self) -> bool {
        self.inner.read().expect("bridge slot poisoned").is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Stub;

    #[async_trait]
    impl BridgeProvider for Stub {
        async fn call(
            &self,
            method: &str,
            params: Value,
        ) -> anyhow::Result<BridgeProviderExchange> {
            Ok(BridgeProviderExchange::plain(Value::Object(
                [
                    ("method".to_string(), Value::from(method)),
                    ("params".to_string(), params),
                ]
                .into_iter()
                .collect(),
            )))
        }

        fn register_language(&self, _id: &str, _spec: BridgeLaunchSpec) -> anyhow::Result<()> {
            Ok(())
        }
    }

    /// 事件承载契约：provider 必须能把有序事件流连同响应一起返回，
    /// 否则 Hub 单轨化后 dev/build/lint 的进度与日志会丢失。
    #[tokio::test]
    async fn provider_exchange_carries_ordered_events() {
        let exchange = BridgeProviderExchange::new(
            Value::from("ok"),
            vec![
                BridgeProviderEvent::new("event.progress", serde_json::json!({"current": 1})),
                BridgeProviderEvent::new("event.log", serde_json::json!({"message": "done"})),
            ],
        );
        assert_eq!(exchange.events.len(), 2);
        assert_eq!(exchange.events[0].method, "event.progress");
        assert_eq!(exchange.events[1].method, "event.log");
        assert_eq!(exchange.events[0].params["current"], 1);
    }

    #[tokio::test]
    async fn slot_is_optional_and_injectable() {
        let slot = BridgeSlot::default();
        assert!(!slot.is_attached());
        assert!(slot.get().is_none());
        slot.attach(Arc::new(Stub));
        assert!(slot.is_attached());
        let provider = slot.get().unwrap();
        let exchange = provider.call("config.loadLan", Value::Null).await.unwrap();
        assert_eq!(exchange.result["method"], "config.loadLan");
        assert!(exchange.events.is_empty());
    }

    #[test]
    fn capability_error_is_explicit() {
        assert!(capability_not_linked("lania-exec")
            .to_string()
            .contains("lania-exec"));
    }

    /// S1 回归（host-core 侧）：默认 `call_with_policy` 必须按 deadline 截止，
    /// 并把超时还原为 `E_TIMEOUT`（宿主据此映射 `EXIT_TIMEOUT` 124）。
    #[tokio::test]
    async fn default_call_with_policy_times_out_with_structured_code() {
        use std::time::Duration;

        struct Slow;

        #[async_trait]
        impl BridgeProvider for Slow {
            async fn call(
                &self,
                _method: &str,
                _params: Value,
            ) -> anyhow::Result<BridgeProviderExchange> {
                tokio::time::sleep(Duration::from_secs(5)).await;
                Ok(BridgeProviderExchange::plain(Value::Null))
            }

            fn register_language(&self, _id: &str, _spec: BridgeLaunchSpec) -> anyhow::Result<()> {
                Ok(())
            }
        }

        let policy = CallPolicy::new(50, 0);
        let error = Slow
            .call_with_policy("slow.method", Value::Null, &policy)
            .await
            .unwrap_err();
        assert_eq!(error.code, E_TIMEOUT, "{error}");
        assert!(error.is_timeout());
        assert!(
            !error.is_retryable(),
            "超时不重试（总预算是单次逻辑调用的上限）"
        );
    }

    /// S1 回归：可重试错误（`E_ENDPOINT_GONE` 等）必须按 `retry_attempts` 重试，
    /// 并能被取消令牌立即打断（不会睡满 backoff）。
    #[tokio::test]
    async fn default_call_with_policy_retries_retryable_errors_and_honours_cancel() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;

        struct Flaky {
            calls: Arc<AtomicUsize>,
        }

        #[async_trait]
        impl BridgeProvider for Flaky {
            async fn call(
                &self,
                _method: &str,
                _params: Value,
            ) -> anyhow::Result<BridgeProviderExchange> {
                let call = self.calls.fetch_add(1, Ordering::SeqCst);
                if call < 2 {
                    Err(anyhow::anyhow!("E_ENDPOINT_GONE: endpoint vanished"))
                } else {
                    Ok(BridgeProviderExchange::plain(
                        serde_json::json!({"ok": true}),
                    ))
                }
            }

            fn register_language(&self, _id: &str, _spec: BridgeLaunchSpec) -> anyhow::Result<()> {
                Ok(())
            }
        }

        let calls = Arc::new(AtomicUsize::new(0));
        let provider = Flaky {
            calls: calls.clone(),
        };
        let policy = CallPolicy::new(2_000, 3).with_backoff(Duration::from_millis(1));
        let exchange = provider
            .call_with_policy("flaky.method", Value::Null, &policy)
            .await
            .expect("第三次尝试成功");
        assert_eq!(exchange.result["ok"], true);
        assert_eq!(calls.load(Ordering::SeqCst), 3);

        // 取消：backoff 很长，但取消令牌必须让等待立即结束。
        let cancel = tokio_util::sync::CancellationToken::new();
        let cancel_child = cancel.clone();
        let policy = CallPolicy::new(5_000, 3)
            .with_backoff(Duration::from_secs(30))
            .with_cancel(cancel);
        let always_fails = Flaky {
            calls: Arc::new(AtomicUsize::new(0)),
        };
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            cancel_child.cancel();
        });
        let started = std::time::Instant::now();
        let error = always_fails
            .call_with_policy("flaky.method", Value::Null, &policy)
            .await
            .unwrap_err();
        assert_eq!(error.code, "E_CANCELLED", "{error}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "取消必须打断重试等待，实际耗时 {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn bridge_error_codes_match_generated_protocol_constants() {
        let generated = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../products/bridge-hub/protocol/gen/rust/protocol.rs"
        ))
        .expect("生成物 protocol.rs 必须可读");
        for code in [
            E_METHOD_NOT_FOUND,
            E_INVALID_PARAMS,
            E_INTERNAL,
            E_TIMEOUT,
            E_ENDPOINT_GONE,
            E_BAD_FRAME,
        ] {
            assert!(
                generated.contains(&format!("{code}\"")),
                "host-core 错误码 {code} 未出现在生成的协议常量里"
            );
        }
    }

    #[test]
    fn call_error_parses_codes_and_retry_matrix() {
        let error = CallError::from_anyhow(anyhow::anyhow!("E_TIMEOUT: no response"));
        assert_eq!(error.code, E_TIMEOUT);
        assert!(!error.is_retryable());
        let error = CallError::from_anyhow(anyhow::anyhow!("E_METHOD_NOT_FOUND: nope"));
        assert!(error.is_method_not_found());
        assert!(!error.is_retryable());
        let error = CallError::from_anyhow(anyhow::anyhow!("something exploded"));
        assert_eq!(error.code, E_INTERNAL);
        assert!(error.is_retryable());
    }
}
