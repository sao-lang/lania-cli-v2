//! bridge 错误提升与日志辅助。
//!
//! Hub 单轨化（S1）后：
//! - 协议级失败由 `BridgeProvider::call_with_policy` 以结构化 `CallError`
//!   （`code` + `message`）返回，`call_bridge` 在 `bridge_api.rs` 的 `bridge_call_error`
//!   里统一映射 exit code（`E_TIMEOUT` → `EXIT_TIMEOUT` 124，其余 → `EXIT_RUNTIME_ERROR`）；
//! - 旧的 `raise_bridge_error` / `BridgeDispatchResult` 只服务 1:1 `BridgeResponse.error`
//!   与 1:1 `BridgeActiveCall` 句柄，两者在 Hub 路径恒为空，已删除（A3 S1/S3/S6）。
//!
//! 这里保留 `CommandExecutionContext::log`：request / event / 长任务各阶段共用。

use lania_logger::LogLevel;

use super::super::context::CommandExecutionContext;

impl<'a> CommandExecutionContext<'a> {
    pub(in crate::execution) fn log(
        &self,
        level: LogLevel,
        phase: &str,
        operation: Option<String>,
        message: impl Into<String>,
    ) {
        self.logger.log_with_context(
            level,
            self.logger.scope().to_string(),
            message,
            Some(self.command.trace_id.clone()),
            Some(phase.to_string()),
            operation,
        );
    }
}
