//! 运行时种类 `RuntimeKind`（原 `runtime::bridges` 的存续部分，A4 清零后迁移）。
//!
//! `runtime::bridges` 的 1:1 语言 bridge 注册表（按运行时 spawn 独立 bridge 进程、
//! 持有 `NodeBridgeClient`）已随 Hub 单轨化清零删除；运行时判定（detect / lint 工具
//! 表 / 路由）仍需要 `RuntimeKind` 这个纯枚举，因此单独留在这里。

/// 本文覆盖的七个运行时。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum RuntimeKind {
    Node,
    Bun,
    Deno,
    Python,
    Go,
    Rust,
    Dart,
}

impl RuntimeKind {
    pub const ALL: [RuntimeKind; 7] = [
        RuntimeKind::Node,
        RuntimeKind::Bun,
        RuntimeKind::Deno,
        RuntimeKind::Python,
        RuntimeKind::Go,
        RuntimeKind::Rust,
        RuntimeKind::Dart,
    ];

    /// 运行时 id，与 `runex-core` / `lan.config` 中的写法一致。
    pub fn id(self) -> &'static str {
        match self {
            RuntimeKind::Node => "node",
            RuntimeKind::Bun => "bun",
            RuntimeKind::Deno => "deno",
            RuntimeKind::Python => "python",
            RuntimeKind::Go => "go",
            RuntimeKind::Rust => "rust",
            RuntimeKind::Dart => "dart",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        let normalized = value.trim().to_ascii_lowercase();
        Self::ALL.into_iter().find(|kind| kind.id() == normalized)
    }

    /// node / bun / deno 共用 JS 簇路径。
    pub fn is_js_cluster(self) -> bool {
        matches!(
            self,
            RuntimeKind::Node | RuntimeKind::Bun | RuntimeKind::Deno
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_kind_round_trips_through_ids() {
        for kind in RuntimeKind::ALL {
            assert_eq!(RuntimeKind::parse(kind.id()), Some(kind));
        }
        assert_eq!(RuntimeKind::parse("GO"), Some(RuntimeKind::Go));
        assert_eq!(RuntimeKind::parse("cobol"), None);
    }

    #[test]
    fn js_cluster_is_node_bun_deno_only() {
        for kind in RuntimeKind::ALL {
            assert_eq!(
                kind.is_js_cluster(),
                matches!(
                    kind,
                    RuntimeKind::Node | RuntimeKind::Bun | RuntimeKind::Deno
                )
            );
        }
    }
}
