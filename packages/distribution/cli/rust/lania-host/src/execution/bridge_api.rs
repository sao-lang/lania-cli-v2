//! Host 执行层与 Node bridge 的高层 API 胶水。
//!
//! 这一层站在“命令执行”的角度包装 bridge：
//! - 发请求前后触发 hooks
//! - 把 bridge events 映射成日志/进度/用户可见输出
//! - 把协议错误整理成 host 统一的 `ExecutionError`
//! - 对长任务补上“等待 Ctrl-C -> 发 shutdown”的交互语义
//!
//! 真正的 transport、超时与重试细节在 `bridge_helpers.rs`，这里更关注“对命令来说一次 bridge 调用意味着什么”。

use anyhow::Result;
use lania_bridge_host::node_bridge::{BridgeEvent, BridgeExchange, BridgeRequest, BridgeResponse};
use lania_hooks::hook_keys;
use lania_host_core::{BridgeProviderEvent, CallError, CallPolicy};
use lania_logger::LogLevel;
use lania_workflows::WorkflowExecution;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::context::{CommandExecutionContext, ExecutionError};
use super::types::{BridgeCommandRun, CommandExecution, EXIT_CANCELLED, EXIT_RUNTIME_ERROR};
use crate::RuntimeKind;

impl<'a> CommandExecutionContext<'a> {
    pub async fn call_bridge(&self, mut request: BridgeRequest) -> Result<BridgeCommandRun> {
        // Bridge 调用生命周期：
        // 1) dispatch 请求并收集 exchange（response + events）。
        // 2) 先消费 events（日志/进度等副作用），再决定是否把 response.error 上抛。
        // 3) 如果是长任务（dev/watch/longRunning），等待 Ctrl-C 并发送 follow-up shutdown。
        self.log(
            LogLevel::Debug,
            "command_execute",
            Some(request.method.clone()),
            format!(
                "dispatch bridge request {} with retry {} and timeout {}ms",
                request.method, self.policy.retry_attempts, self.policy.timeout_ms
            ),
        );

        // before hook（waterfall）允许插件“改写 params”：
        // - 用于注入默认值、做参数归一化、或加上审计字段
        // - 注意：这里改写的是 request.params，不应改写 request.id/method（否则无法路由）
        let before_payload = self
            .hooks
            .call_waterfall(
                "host-runtime".to_string(),
                hook_keys::ON_PLUGIN_API_CALL.to_string(),
                json!({
                    "cwd": self.command.cwd,
                    "traceId": self.command.trace_id,
                    "command": { "name": self.command.handler_id, "handlerId": self.command.handler_id },
                    "call": {
                        "stage": "before",
                        "plugin": request.method.split('.').next().unwrap_or("bridge"),
                        "method": request.method,
                        "params": request.params
                    }
                }),
            )
            .await
            .unwrap_or_else(|_| {
                // before hook 失败时回退到原始 payload：
                // 插件增强可以失效，但不应该阻断真实 bridge 调用本身。
                json!({
                    "cwd": self.command.cwd,
                    "traceId": self.command.trace_id,
                    "command": { "name": self.command.handler_id, "handlerId": self.command.handler_id },
                    "call": {
                        "stage": "before",
                        "plugin": request.method.split('.').next().unwrap_or("bridge"),
                        "method": request.method,
                        "params": request.params
                    }
                })
            });
        if let Some(params) = before_payload
            .get("call")
            .and_then(|call| call.get("params"))
            .cloned()
        {
            // 这里只接收 params 回写，等于显式限制了 waterfall hook 的改写边界。
            // 即使插件返回了别的字段，也不会影响真正发出去的 request.id / request.method。
            request.params = params;
        }

        // 真正发起 bridge 调用（§5.5 E.1）：Hub 是唯一桥接路径，无 1:1 回落。
        // provider 未注入、调用失败或超时都直接报错；成功时把响应值与事件流组装成
        // exchange，统一经过 after-hook / 错误映射 / 长任务收尾。
        let provider = self.bridge_provider().ok_or_else(|| ExecutionError {
            exit_code: EXIT_RUNTIME_ERROR,
            message: format!(
                "hub bridge provider is not attached; cannot execute {} (no 1:1 fallback)",
                request.method
            ),
        })?;
        // 取消令牌：Ctrl-C 时立即打断 provider 的等待（S1：不再只能等满 timeout）。
        // 注意：`auto_interrupt_after_ms`（测试/调试用的自动中断）**不**在调用阶段生效——
        // 它只属于长任务等待阶段（`maybe_wait_for_shutdown`）：在那里中断才会产生
        // `interrupted=true` → EXIT_CANCELLED(130)。若调用阶段也响应它，`lan dev` 这类
        // 长任务在请求还没返回时就被取消，返回的是 E_CANCELLED(2)，与 e2e 期望的 130 不符。
        let cancel = CancellationToken::new();
        let signal_cancel = cancel.clone();
        let signal_task = tokio::spawn(async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                signal_cancel.cancel();
            }
        });
        let policy = CallPolicy::new(self.policy.timeout_ms, self.policy.retry_attempts)
            .with_cancel(cancel.clone());
        let outcome = provider
            .call_with_policy(&request.method, request.params.clone(), &policy)
            .await;
        self.cancel_abort_handles(&cancel, signal_task, None);

        let provider_exchange = match outcome {
            Ok(exchange) => exchange,
            Err(error) => return Err(self.bridge_call_error(&request.method, error)),
        };
        // Hub 单轨：把端点事件流转换回 node-bridge 的 BridgeEvent，
        // 复用现有 apply_bridge_events 渲染链，保证进度/日志不退化。
        let events = self.hub_events_to_bridge_events(&request.method, provider_exchange.events);
        // 事件副作用必须在 response 错误上抛前消费（与 1:1 链路一致）。
        // Hub 路径下协议级失败已经以 `CallError` 返回（见上），这里构造的 `error`
        // 恒为 `None`：保留 `BridgeResponse` 结构，供 after-hook 与下游输出层使用。
        let exchange = BridgeExchange {
            response: BridgeResponse {
                id: request.id.clone(),
                result: Some(provider_exchange.result),
                error: None,
            },
            events,
        };
        self.apply_bridge_events(&request, &exchange);
        if let Some(error) = exchange.response.error.as_ref() {
            // after hook 使用 parallel：不影响主流程（仅用于观测/上报）。
            // 失败和成功都发 after hook，说明 hook 的职责是“记录这次调用发生了什么”，
            // 不是“只有成功时才有意义”。
            self.hooks
                .call_parallel(
                    "host-runtime".to_string(),
                    hook_keys::ON_PLUGIN_API_CALL.to_string(),
                    json!({
                        "cwd": self.command.cwd,
                        "traceId": self.command.trace_id,
                        "command": { "name": self.command.handler_id, "handlerId": self.command.handler_id },
                        "call": {
                            "stage": "after",
                            "plugin": request.method.split('.').next().unwrap_or("bridge"),
                            "method": request.method,
                            "params": request.params,
                            "ok": false,
                            "error": { "code": error.code, "message": error.message }
                        }
                    }),
                )
                .await
                .ok();
        } else {
            self.hooks
                .call_parallel(
                    "host-runtime".to_string(),
                    hook_keys::ON_PLUGIN_API_CALL.to_string(),
                    json!({
                        "cwd": self.command.cwd,
                        "traceId": self.command.trace_id,
                        "command": { "name": self.command.handler_id, "handlerId": self.command.handler_id },
                        "call": {
                            "stage": "after",
                            "plugin": request.method.split('.').next().unwrap_or("bridge"),
                            "method": request.method,
                            "params": request.params,
                            "ok": true
                        }
                    }),
                )
                .await
                .ok();
        }
        // 协议级错误已在 `call_with_policy` 处统一映射为 `bridge_call_error`
        // （S1：`E_TIMEOUT` → `EXIT_TIMEOUT` 124，其余 → `EXIT_RUNTIME_ERROR`），
        // 这里的 `exchange.response.error` 恒为 None（Hub 路径），不再需要 1:1 的
        // `raise_bridge_error` 二次提升（A3 S1/S6 清理）。

        // 对“长任务”做特殊处理：等待用户 Ctrl-C，然后发送 follow-up shutdown 请求。
        // 这让 dev/watch 场景不会“命令立刻返回”，而是保持与用户交互一致。
        // （S3/S6：Hub 路径没有 1:1 active 句柄，运行期事件由 provider.drain_events() 泵出。）
        let (follow_up, interrupted) = self.maybe_wait_for_shutdown(&request, &exchange).await?;
        if let Some(shutdown) = follow_up.as_ref() {
            // 长任务停止的 `compiler.stop` 失败（含超时）已在 `maybe_wait_for_shutdown`
            // 内以 Err 上抛并带足够上下文；`shutdown.response.error` 恒为 None。
            debug_assert!(shutdown.response.error.is_none());
        }

        Ok(BridgeCommandRun {
            request,
            exchange,
            follow_up,
            interrupted,
        })
    }

    /// 独立运行时 bridge 调用（§5.3 首选路径，Hub 单轨）。
    ///
    /// 各语言 bridge（Python/Go/Dart/Rust）的真实 endpoint 已以 Hub 端点身份接入，
    /// 声明各自 lint.*/build.* 能力。这里经 Hub provider 按 method 精确路由，
    /// 与 call_bridge 走同一条单轨 —— 不再直接 spawn 1:1 NodeBridgeClient。
    /// 请求对象由 `ctx.request_factory()` 构造后直接传入（A4 清零后不再有 1:1 客户端参数）。
    /// 返回 `Err` 表示对应能力不可用 —— 调用方据此回落到 Rust 侧 CLI spawn。
    pub async fn call_runtime_bridge(&self, request: BridgeRequest) -> Result<BridgeExchange> {
        self.log(
            LogLevel::Debug,
            "command_execute",
            Some(request.method.clone()),
            format!("dispatch runtime bridge request {} via hub", request.method),
        );
        let provider = self.bridge_provider().ok_or_else(|| ExecutionError {
            exit_code: EXIT_RUNTIME_ERROR,
            message: format!(
                "hub bridge provider is not attached; cannot execute {} (no 1:1 fallback)",
                request.method
            ),
        })?;
        // 与 call_bridge 同一套宿主策略（deadline + 重试 + 取消，S1）。
        let policy = CallPolicy::new(self.policy.timeout_ms, self.policy.retry_attempts);
        let provider_exchange = provider
            .call_with_policy(&request.method, request.params.clone(), &policy)
            .await
            .map_err(|error| self.bridge_call_error(&request.method, error))?;
        let events = self.hub_events_to_bridge_events(&request.method, provider_exchange.events);
        let exchange = BridgeExchange {
            response: BridgeResponse {
                id: request.id.clone(),
                result: Some(provider_exchange.result),
                error: None,
            },
            events,
        };
        // Hub 单轨：边到边渲染 lint/build 的工具日志与进度（event.diag/lint_start/…）。
        // 与 call_bridge 一致；不调用会让这些事件静默丢弃。
        self.apply_bridge_events(&request, &exchange);
        Ok(exchange)
    }

    /// 把 `CallError` 映射成宿主的 `ExecutionError`（S1：超时保留 124）。
    fn bridge_call_error(&self, method: &str, error: CallError) -> anyhow::Error {
        let exit_code = if error.is_timeout() {
            crate::EXIT_TIMEOUT
        } else {
            EXIT_RUNTIME_ERROR
        };
        ExecutionError {
            exit_code,
            message: format!(
                "hub bridge call {} failed: {} (no 1:1 fallback)",
                method, error
            ),
        }
        .into()
    }

    /// 把 Hub 事件转回 `BridgeEvent` 并交给统一渲染链；无法解码的事件记 Warn（不静默吞）。
    pub(super) fn hub_events_to_bridge_events(
        &self,
        method: &str,
        provider_events: Vec<BridgeProviderEvent>,
    ) -> Vec<BridgeEvent> {
        provider_events
            .into_iter()
            .filter_map(|event: BridgeProviderEvent| {
                match serde_json::from_value::<BridgeEvent>(json!({
                    "method": event.method,
                    "params": event.params,
                })) {
                    Ok(event) => Some(event),
                    Err(_) => {
                        self.log(
                            LogLevel::Warn,
                            "command_execute",
                            Some(method.to_string()),
                            format!("drop undecodable hub event: {}", event.method),
                        );
                        None
                    }
                }
            })
            .collect()
    }

    /// 结束 Ctrl-C / 自动中断的监听任务（取消令牌已消费）。
    fn cancel_abort_handles(
        &self,
        cancel: &CancellationToken,
        signal_task: tokio::task::JoinHandle<()>,
        auto_cancel_task: Option<tokio::task::JoinHandle<()>>,
    ) {
        signal_task.abort();
        if let Some(task) = auto_cancel_task {
            task.abort();
        }
        let _ = cancel;
    }

    /// 运行时判定（§5.1）并在有歧义时给一条 warning，返回最终生效的运行时。
    ///
    /// 只做「提示」不做决策：`--runtime` 与 `lan.config.runtime` 仍然优先。
    /// 放在 `execution` 层是因为 `lint` / `build` / `dev` 三个 handler 都要用同一套提示。
    pub fn log_runtime_decision(&self, cli_runtime: Option<&str>) -> RuntimeKind {
        let cwd = std::path::PathBuf::from(&self.command.cwd);
        if self.command.cwd.is_empty() {
            return RuntimeKind::Node;
        }
        let decision = crate::runtime::decide_runtime(&cwd, self.project_config(), cli_runtime);
        if let Some(notice) = decision.notice {
            self.log(
                LogLevel::Warn,
                "command_execute",
                Some(self.command.handler_id.clone()),
                notice,
            );
        }
        decision.kind
    }

    /// 解析「某运行时的某个动作」应当执行什么命令（`build` / `dev`）。
    ///
    /// 优先级（§5.2：语言知识只允许一处定义）：
    /// 1. `lan.config.runtimes.<id>.<action>` —— 用户在配置里显式覆盖；
    /// 2. JS 簇 bridge 的 `toolchain.describe` —— `toolchain.ts` 是唯一权威来源，
    ///    Rust 不维护第二份「默认 build 命令」表；
    /// 3. `None` —— 调用方据此**不路由**到语言 bridge（回落 JS 簇路径）。
    ///
    /// `output` 会替换命令里的 `{output}` 占位符（Go 的 `go build -o {output}`）。
    pub async fn resolve_runtime_command(
        &self,
        kind: RuntimeKind,
        action: &str,
        output: Option<&str>,
    ) -> Option<Vec<String>> {
        let configured = self
            .project_config()
            .and_then(|config| config.runtimes.get(kind.id()))
            .and_then(|override_| match action {
                "build" => override_.build.clone(),
                "dev" => override_.dev.clone(),
                _ => None,
            })
            .filter(|command| !command.is_empty());

        let raw = match configured {
            Some(command) => command,
            None => {
                let fallback = self.toolchain_command(kind, action).await?;
                if fallback.is_empty() {
                    return None;
                }
                fallback
            }
        };

        let output = output.unwrap_or("bin/app");
        Some(
            raw.into_iter()
                .map(|arg| arg.replace("{output}", output))
                .collect(),
        )
    }

    /// 从 `toolchain.describe` 里取某个运行时的 `buildCommand` / `devCommand`。
    ///
    /// 只做一次请求、不做进程内缓存：`build` / `lint` 每条命令最多问一次，
    /// 而缓存会让「改了 toolchain.ts 但没重启 CLI」的场景读到旧值。
    async fn toolchain_command(&self, kind: RuntimeKind, action: &str) -> Option<Vec<String>> {
        // Hub 单轨：toolchain.describe 由 Node 端点实现并 announce，经 Hub 精确路由。
        // 不再直接 spawn 1:1 NodeBridgeClient。
        // 终审 §1.3 指出旧 `.ok()?.ok()?` 会把超时/失败/缺结果全部静默吞成 None；
        // 这里把失败（带结构化错误码）记 Warn 后再返回 None（"不路由"仍是调用方语义）。
        let provider = self.bridge_provider()?;
        let policy = CallPolicy::new(self.policy.timeout_ms, self.policy.retry_attempts);
        let exchange = match provider
            .call_with_policy("toolchain.describe", serde_json::json!({}), &policy)
            .await
        {
            Ok(exchange) => exchange,
            Err(error) => {
                self.log(
                    LogLevel::Warn,
                    "command_execute",
                    Some("toolchain.describe".to_string()),
                    format!(
                        "toolchain.describe failed for runtime {} ({}): {}",
                        kind.id(),
                        action,
                        error
                    ),
                );
                return None;
            }
        };
        let result = exchange.result;
        let runtimes = result.get("runtimes")?.as_array()?;
        let entry = runtimes
            .iter()
            .find(|entry| entry.get("id").and_then(|id| id.as_str()) == Some(kind.id()))?;
        let key = if action == "dev" {
            "devCommand"
        } else {
            "buildCommand"
        };
        Some(
            entry
                .get(key)?
                .as_array()?
                .iter()
                .filter_map(|value| value.as_str().map(ToOwned::to_owned))
                .collect(),
        )
    }

    /// 把运行时 bridge 的交换结果包装成命令执行结果。
    pub fn complete_runtime_bridge(
        &self,
        request: BridgeRequest,
        exchange: BridgeExchange,
        exit_code: i32,
    ) -> CommandExecution {
        CommandExecution::RuntimeBridge {
            context: self.command.clone(),
            request,
            exchange,
            host_state: self.host_state(),
            exit_code,
        }
    }

    pub fn complete_bridge(&self, run: BridgeCommandRun, exit_code: i32) -> CommandExecution {
        CommandExecution::Bridge {
            context: self.command.clone(),
            request: run.request,
            exchange: run.exchange,
            follow_up: run.follow_up,
            host_state: self.host_state(),
            // 用户手动中断长任务时，最终 exit code 以“已取消”为准，
            // 不再沿用原本业务命令的 exit code。
            exit_code: if run.interrupted {
                EXIT_CANCELLED
            } else {
                exit_code
            },
        }
    }

    pub fn complete_workflow(
        &self,
        execution: WorkflowExecution,
        exit_code: i32,
    ) -> CommandExecution {
        CommandExecution::Workflow {
            context: self.command.clone(),
            execution,
            host_state: self.host_state(),
            exit_code,
        }
    }

    pub fn complete_template_info(
        &self,
        output: serde_json::Value,
        exit_code: i32,
    ) -> CommandExecution {
        CommandExecution::TemplateInfo {
            context: self.command.clone(),
            output,
            host_state: self.host_state(),
            exit_code,
        }
    }

    pub async fn emit_workflow_start(&self, workflow: &str) {
        self.hooks
            .call_parallel(
                "host-runtime".to_string(),
                hook_keys::ON_WORKFLOW_START.to_string(),
                json!({
                    "cwd": self.command.cwd,
                    "traceId": self.command.trace_id,
                    "command": { "name": self.command.handler_id, "handlerId": self.command.handler_id },
                    "workflow": { "name": workflow }
                }),
            )
        .await
        .ok();
    }

    pub async fn emit_workflow_complete(&self, workflow: &str) {
        self.hooks
            .call_parallel(
                "host-runtime".to_string(),
                hook_keys::ON_WORKFLOW_COMPLETE.to_string(),
                json!({
                    "cwd": self.command.cwd,
                    "traceId": self.command.trace_id,
                    "command": { "name": self.command.handler_id, "handlerId": self.command.handler_id },
                    "workflow": { "name": workflow, "state": "completed" }
                }),
            )
            .await
            .ok();
    }
}
