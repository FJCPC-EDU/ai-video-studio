use crate::{Error, Result};

#[cfg(not(any(windows, all(target_os = "macos", feature = "macos-keychain"))))]
mod platform {
    use super::*;
    pub const MODE: &str = "env";

    fn valid(name: &str) -> Result<()> {
        if name.starts_with("STUDIO_AI_") && name.len() > 10 && name.len() <= 128
            && name.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_') {
            Ok(())
        } else { Err(Error::bad("请填写 STUDIO_AI_ 开头的环境变量名，仅限大写字母、数字和下划线")) }
    }
    pub fn read(name: &str) -> Result<String> {
        valid(name)?;
        let key = std::env::var(name).ok().filter(|s| !s.trim().is_empty()).or_else(|| {
            let path = std::path::Path::new("/run/secrets").join(name);
            let meta = path.metadata().ok()?;
            if !meta.is_file() || meta.len() > 8192 { return None; }
            std::fs::read_to_string(path).ok()
        }).ok_or_else(|| Error::bad("未找到渠道环境变量或 /run/secrets 文件"))?;
        let key = key.trim();
        if key.is_empty() || key.len() > 8192 || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(Error::bad("渠道环境变量或 secret 内容无效"));
        }
        Ok(key.to_owned())
    }
    pub fn store(name: &str) -> Result<String> {
        read(name)?;
        Ok(name.to_owned())
    }
    pub fn forget(_: &str) -> Result<()> { Ok(()) }
}

#[cfg(all(target_os = "macos", feature = "macos-keychain"))]
mod platform {
    use super::*;
    use keyring::{Entry, Error as KeyringError};

    const SERVICE: &str = "ai.video.studio.channels";
    pub const MODE: &str = "keychain";

    fn entry(id: &str) -> Result<Entry> {
        Entry::new(SERVICE, id).map_err(|_| Error::bad("无法访问 macOS 钥匙串"))
    }

    pub fn store(key: &str) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        entry(&id)?.set_secret(key.as_bytes()).map_err(|_| Error::bad("无法将渠道密钥保存到 macOS 钥匙串"))?;
        Ok(id)
    }

    pub fn read(id: &str) -> Result<String> {
        let bytes = entry(id)?.get_secret().map_err(|error| match error {
            KeyringError::NoEntry => Error::bad("macOS 钥匙串中找不到该渠道密钥"),
            _ => Error::bad("无法读取 macOS 钥匙串中的渠道密钥"),
        })?;
        String::from_utf8(bytes).map_err(|_| Error::bad("macOS 钥匙串中的密钥格式无效"))
    }

    pub fn forget(id: &str) -> Result<()> {
        if id.is_empty() { return Ok(()); }
        match entry(id)?.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(_) => Err(Error::bad("无法从 macOS 钥匙串删除渠道密钥")),
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    }};
    pub const MODE: &str = "dpapi";
    fn crypt(data: &mut [u8], encrypt: bool) -> Result<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_mut_ptr() };
        let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        // SAFETY: DPAPI borrows the live input slice. The returned allocation is
        // owned by the caller and must be copied before LocalFree.
        unsafe {
            let ok = if encrypt {
                CryptProtectData(&input, null(), null(), null_mut(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
            } else {
                CryptUnprotectData(&input, null_mut(), null(), null_mut(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
            };
            if ok == 0 || output.pbData.is_null() { return Err(Error::bad("DPAPI 无法访问密钥，请使用原 Windows 帐户或重新配置")); }
            let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
            LocalFree(output.pbData.cast());
            Ok(bytes)
        }
    }
    pub fn store(key: &str) -> Result<String> {
        Ok(STANDARD.encode(crypt(&mut key.as_bytes().to_vec(), true)?))
    }
    pub fn read(value: &str) -> Result<String> {
        let invalid = || Error::bad("密钥数据无效，请重新配置渠道");
        let mut data = STANDARD.decode(value).map_err(|_| invalid())?;
        String::from_utf8(crypt(&mut data, false)?).map_err(|_| invalid())
    }
    pub fn forget(_: &str) -> Result<()> { Ok(()) }
}

pub use platform::*;
