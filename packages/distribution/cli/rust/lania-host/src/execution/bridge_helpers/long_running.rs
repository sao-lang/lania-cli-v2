//! 长任务等待与中断收尾逻辑（Hub 单轨版）。
//!
//! 与旧 1:1 版的差别（S2/S3/S6）：
//! - 不再有 `BridgeActiveCall` 句柄：运行期事件统一经 `provider.drain_events()` 泵出
//!   （`active` 分支在 Hub 路径恒不可达，已删除，不再保留 1:1 死代码）；
//! - `compiler.stop` 经 Hub provider 发送，带 `tokio::time::timeout`（S2）——
//!   Hub 卡住时不会让 Ctrl-C 后的 `shutdown_async` 永久挂起；
//! - stop 之后把剩余事件排空并渲染（S3）：把 stop 响应里携带的事件与
//!   `provider.drain_events()` 的事件都交给 `apply_bridge_event`，
//!   确保最后的编译/退出日志可见。

use std::time::Duration;

use anyhow::{anyhow, Result};
use lania_bridge_host::node_bridge::{BridgeEvent, BridgeExchange, BridgeRequest, BridgeResponse};
use lania_host_core::CallPolicy;
use lania_logger::LogLevel;
use tokio_util::sync::CancellationToken;

use super::super::context::CommandExecutionContext;

/// stop 响应之后的排空窗口：真实 dev 端点在 stop 后通常立即给出
/// `event.shutdown` / `compiler.done`，2 秒足够且不拖慢 Ctrl-C 退出。
const STOP_DRAIN_WINDOW: Duration = Duration::from_secs(2);
/// 排空轮询间隔（与运行期泵一致）。
const DRAIN_POLL_INTERVAL: Duration = Duration::from_millis(25);

impl<'a> CommandExecutionContext<'a> {
    pub(in crate::execution) async fn maybe_wait_for_shutdown(
        &self,
        request: &BridgeRequest,
        exchange: &BridgeExchange,
    ) -> Result<(Option<BridgeExchange>, bool)> {
        if !self.is_long_running(request, exchange) {
            return Ok((None, false));
        }

        // 这里用一个 `CancellationToken` 同时承载两种“停止条件”：
        // - 用户主动按 Ctrl-C
        // - 测试/调试场景下通过策略触发自动中断
        let cancellation = CancellationToken::new();
        let signal_token = cancellation.clone();
        let signal_task = tokio::spawn(async move {
            if let Err(error) = tokio::signal::ctrl_c().await {
                return Err(anyhow!("failed to wait for interrupt: {error}"));
            }
            signal_token.cancel();
            Ok::<(), anyhow::Error>(())
        });
        let auto_interrupt_task = self.policy.auto_interrupt_after_ms.map(|delay_ms| {
            let auto_interrupt_token = cancellation.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                auto_interrupt_token.cancel();
            })
        });

        // 长任务运行期日志：Ctrl-C 与事件流并行消费，边到边打印。
        // Hub 路径：每 25ms 泵一次 provider 事件，Ctrl-C 随时可中断（等价于 1:1 的 next_event）。
        let provider = self.bridge_provider();
        if let Some(provider) = provider.as_ref() {
            loop {
                tokio::select! {
                    _ = cancellation.cancelled() => break,
                    _ = tokio::time::sleep(DRAIN_POLL_INTERVAL) => {
                        for provider_event in provider.drain_events() {
                            if let Some(event) = self.hub_event_to_bridge_event(&provider_event) {
                                self.apply_bridge_event(request, &event);
                            }
                        }
                    }
                }
            }
        } else {
            cancellation.cancelled().await;
        }

        signal_task.abort();
        if let Some(task) = auto_interrupt_task {
            task.abort();
        }
        match signal_task.await {
            Ok(Ok(())) | Err(_) => {}
            Ok(Err(error)) => return Err(error),
        }

        self.log(
            LogLevel::Info,
            "command_execute",
            Some(request.method.clone()),
            "stopping long-running bridge task",
        );

        // 长任务统一走 compiler.stop 作为“温和停止”信号。
        // Hub 单轨下必须经同一个 Hub provider 发 stop，才能停掉真正的 dev 端点；
        // 若误用 1:1 node_bridge 会 spawn 全新进程（activeCompiler=null），停不掉。
        let provider = self
            .bridge_provider()
            .ok_or_else(|| anyhow!("hub bridge provider is not attached; cannot stop long task"))?;
        let stop = self.node_bridge.compiler_stop_request();
        // S2：stop 必须有超时包裹 —— Hub 若卡住，Ctrl-C 后的 shutdown_async 不能永久挂起。
        // 超时后按 Err 上抛（Hub 单轨不掩盖错误），由命令入口以 EXIT_RUNTIME_ERROR 结束。
        let policy = CallPolicy::new(self.policy.timeout_ms, self.policy.retry_attempts);
        let stop_exchange = tokio::time::timeout(
            Duration::from_millis(self.policy.timeout_ms),
            provider.call_with_policy(&stop.method, stop.params, &policy),
        )
        .await
        .map_err(|_| {
            anyhow!(
                "compiler.stop via hub timed out after {}ms",
                self.policy.timeout_ms
            )
        })?
        .map_err(|err| anyhow!("compiler.stop via hub failed: {err}"))?;
        let stop_events = self.hub_events_to_bridge_events(&stop.method, stop_exchange.events);
        let shutdown = BridgeExchange {
            response: BridgeResponse {
                id: stop.id,
                result: Some(stop_exchange.result),
                error: None,
            },
            events: stop_events,
        };
        // S3：stop 之后把剩余事件排空并渲染，确保最后的编译/退出日志可见。
        // stop 响应里携带的事件（如 `event.shutdown`）在此渲染；随后在 2 秒窗口内
        // 继续泵 `provider.drain_events()`（dev 端点异步 publish 的尾部事件）。
        self.apply_bridge_events(request, &shutdown);
        let drained = self
            .drain_after_stop(request, Some(provider.as_ref()))
            .await;
        let mut events = shutdown.events;
        events.extend(drained);
        let shutdown = BridgeExchange {
            response: shutdown.response,
            events,
        };
        Ok((Some(shutdown), true))
    }

    /// S3：stop 之后的排空窗口。返回排空到并已渲染的事件（供跟随输出层查看）。
    async fn drain_after_stop(
        &self,
        request: &BridgeRequest,
        provider: Option<&dyn lania_host_core::BridgeProvider>,
    ) -> Vec<BridgeEvent> {
        let Some(provider) = provider else {
            return Vec::new();
        };
        let deadline = tokio::time::Instant::now() + STOP_DRAIN_WINDOW;
        let mut drained = Vec::new();
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            tokio::time::sleep(DRAIN_POLL_INTERVAL.min(remaining)).await;
            let batch = provider.drain_events();
            if batch.is_empty() {
                continue;
            }
            for provider_event in batch {
                if let Some(event) = self.hub_event_to_bridge_event(&provider_event) {
                    self.apply_bridge_event(request, &event);
                    drained.push(event);
                }
            }
        }
        drained
    }

    /// Provider 事件 → `BridgeEvent`（解码失败记 Warn，不静默）。
    fn hub_event_to_bridge_event(
        &self,
        event: &lania_host_core::BridgeProviderEvent,
    ) -> Option<BridgeEvent> {
        match serde_json::from_value::<BridgeEvent>(serde_json::json!({
            "method": event.method,
            "params": event.params,
        })) {
            Ok(event) => Some(event),
            Err(_) => {
                self.log(
                    LogLevel::Warn,
                    "command_execute",
                    None,
                    format!("drop undecodable hub event: {}", event.method),
                );
                None
            }
        }
    }

    fn is_long_running(&self, request: &BridgeRequest, exchange: &BridgeExchange) -> bool {
        is_long_running_request(request, exchange)
    }
}

pub(in crate::execution) fn is_long_running_request(
    request: &BridgeRequest,
    exchange: &BridgeExchange,
) -> bool {
    // 失败结果（success=false）不是长任务：否则非 web dev 启动失败会一直等 Ctrl-C。
    let result = exchange.response.result.as_ref();
    let failed = result
        .and_then(|value| value.get("success"))
        .and_then(|value| value.as_bool())
        == Some(false);
    if failed {
        return false;
    }
    matches!(request.method.as_str(), "compiler.dev")
        || (request.method == "compiler.build"
            && result
                .and_then(|value| value.get("watch"))
                .and_then(|value| value.as_bool())
                .unwrap_or(false))
        || result
            .and_then(|value| value.get("longRunning"))
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use lania_bridge_host::node_bridge::{BridgeExchange, BridgeRequest, BridgeResponse};
    use serde_json::json;

    use super::is_long_running_request;

    fn request(method: &str) -> BridgeRequest {
        BridgeRequest {
            id: "req-1".into(),
            method: method.into(),
            params: json!({}),
        }
    }

    fn exchange(result: serde_json::Value) -> BridgeExchange {
        BridgeExchange {
            response: BridgeResponse {
                id: "req-1".into(),
                result: Some(result),
                error: None,
            },
            events: vec![],
        }
    }

    #[test]
    fn failed_dev_result_is_not_long_running() {
        assert!(!is_long_running_request(
            &request("compiler.dev"),
            &exchange(json!({ "success": false }))
        ));
    }

    #[test]
    fn successful_dev_result_is_long_running() {
        assert!(is_long_running_request(
            &request("compiler.dev"),
            &exchange(json!({ "success": true, "longRunning": true }))
        ));
        assert!(is_long_running_request(
            &request("compiler.dev"),
            &exchange(json!({}))
        ));
    }

    #[test]
    fn build_watch_is_long_running_but_plain_build_is_not() {
        assert!(is_long_running_request(
            &request("compiler.build"),
            &exchange(json!({ "watch": true }))
        ));
        assert!(!is_long_running_request(
            &request("compiler.build"),
            &exchange(json!({ "watch": false }))
        ));
    }

    #[test]
    fn explicit_long_running_flag_wins() {
        assert!(is_long_running_request(
            &request("something.else"),
            &exchange(json!({ "longRunning": true }))
        ));
    }
}
