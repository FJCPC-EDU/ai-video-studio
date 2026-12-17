# Rust 中读写 macOS Keychain

## 建议

本项目的渠道密钥读写目前由根 crate `src/ai/secrets.rs` 提供，因此在根 crate 以可选、macOS 专用依赖实现；`desktop/Cargo.toml` 仅对桌面目标启用 `macos-keychain` feature，headless 服务继续用环境变量/secret 文件。建议使用 `keyring` 4.2 的 `v1` API；该版本默认启用 `v1`，macOS 后端使用 `apple-native-keyring-store` 的 Keychain Services 实现。`keyring` 4.2.0 要求 Rust 1.88.0 或更新版本（crate edition 2024）。

在 `desktop/Cargo.toml` 添加：

```toml
[target.'cfg(target_os = "macos")'.dependencies]
keyring = { version = "=4.2.0", optional = true }

[features]
macos-keychain = ["dep:keyring"]
```

`desktop/Cargo.toml` 的依赖启用该 feature：`studio = { path = "..", features = ["macos-keychain"] }`。

API 最小封装示例（`service` 和 `account`/username 必须稳定、非空；按应用/秘密用途给每个秘密选唯一组合）：

```rust
#[cfg(target_os = "macos")]
mod macos_keychain {
    use keyring::{Entry, Error};

    const SERVICE: &str = "com.example.studio";

    fn entry(account: &str) -> Result<Entry, Error> {
        Entry::new(SERVICE, account)
    }

    pub fn get(account: &str) -> Result<Option<String>, Error> {
        match entry(account)?.get_secret() {
            Ok(value) => String::from_utf8(value.clone()).map(Some).map_err(|_| Error::BadEncoding(value)),
            Err(Error::NoEntry) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn set(account: &str, value: &str) -> Result<(), Error> {
        entry(account)?.set_secret(value.as_bytes())
    }

    pub fn delete(account: &str) -> Result<(), Error> {
        entry(account)?.delete_credential()
    }
}
```

需要字节秘密而不是 UTF-8 字符串时，等价接口是 `set_secret(&[u8])` 与 `get_secret() -> Result<Vec<u8>, Error>`。

## API 与行为

- `Entry::new(service, username) -> Result<Entry, Error>` 创建指向平台凭据条目的句柄；它本身不写入秘密。Keyring 的 `v1` API 会按平台选择安全存储；macOS 对应 Keychain Services。
- `set_secret(&[u8])` 若条目已存在则更新，否则创建；成功返回 `Ok(())`。
- `get_secret() -> Result<Vec<u8>, Error>` 读取秘密字节；需要 UTF-8 时由调用方转换。条目不存在时是 `Error::NoEntry`，适合在应用边界转换成 `Ok(None)`；不要把所有错误都当作缺失。
- `delete_credential() -> Result<(), Error>` 删除条目；不存在时可能返回 `Error::NoEntry`，按接口语义决定是否将其视为幂等删除成功。
- `Error` 是 `#[non_exhaustive]`。匹配错误时保留兜底分支；`NoStorageAccess` 表示系统存储不可访问（例如访问规则或锁定），`PlatformFailure` 携带底层平台错误，`NoDefaultStore` 表示默认存储未初始化。不要将这些情况折叠为“未找到”。
- 此后端将 `(service, username)` 映射到通用密码条目的 service/account 属性；匹配区分大小写，且两者不可为空。Keychain 的其他属性/访问组控制不在该简单 API 范围内。

## 平台与访问边界

用 `#[cfg(target_os = "macos")]` 限定依赖与模块；调用端也应按目标平台编译，避免其他平台引用不存在的模块。若共享 API 必须跨平台，定义共享接口并分别提供各目标平台实现；不要假设 `keyring` 后端在任意目标上都可用。

Apple 文档指出，默认情况下应用的 Keychain 项目相互隔离；跨应用共享需要配置 Keychain Access Groups entitlement，并且访问应用必须属于相应 access group。macOS Keychain 访问还受条目 ACL/用户授权约束，存储操作失败应保留并呈现底层错误。未配置共享 entitlement 时，不应依赖其他应用读取本应用写入的项目。

## 一手来源

- [`keyring` 4.2 `v1` API 与平台映射](https://docs.rs/keyring/4.2.0/keyring/v1/index.html)
- [`Entry` 方法签名](https://docs.rs/keyring/4.2.0/keyring/v1/struct.Entry.html)
- [`Error` 变体与说明](https://docs.rs/keyring/4.2.0/keyring/v1/enum.Error.html)
- [`keyring` 4.2 feature flags](https://docs.rs/crate/keyring/4.2.0/features)（`v1` 默认；macOS 启用 Keychain store）
- [`keyring` 4.2 Cargo manifest](https://docs.rs/crate/keyring/4.2.0/source/Cargo.toml.orig)（版本、edition、Rust 最低版本）
- [`apple-native-keyring-store` Keychain 后端说明](https://docs.rs/apple-native-keyring-store/latest/apple_native_keyring_store/keychain/index.html)（generic password 的 service/account 映射、空属性限制）
- [Apple：Searching for keychain items](https://developer.apple.com/documentation/security/searching-for-keychain-items)（`errSecItemNotFound` 与其他状态应区分）
- [Apple：Sharing access to keychain items among a collection of apps](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps)（默认隔离与 access group entitlement）
- [Apple：Access Control Lists](https://developer.apple.com/documentation/security/access-control-lists)（macOS Keychain 条目的 ACL 与授权）
