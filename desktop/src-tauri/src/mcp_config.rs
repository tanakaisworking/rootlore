//! Persist the local MCP bearer token without exposing it to other users.
//! Settings shows where this file is (localMcpConfigPath in
//! silverbullet/client/components/vault_web_mcp_section.tsx). Change both together.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;

use tauri::Manager;

pub fn prepare(app: &tauri::AppHandle) -> Result<String, Box<dyn std::error::Error>> {
    #[cfg(windows)]
    let dir = app.path().app_local_data_dir()?;
    #[cfg(not(windows))]
    let dir = app.path().app_data_dir()?;

    let path = dir.join("mcp.json");
    let saved = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|v| v.pointer("/headers/Authorization")?.as_str()?.strip_prefix("Bearer ").map(str::to_owned))
        .filter(|t| t.len() >= 32 && t.chars().all(|c| c.is_ascii_alphanumeric()));
    let token = saved.clone().unwrap_or_else(|| crate::random_state() + &crate::random_state());
    let body = serde_json::json!({
        "url": format!("http://127.0.0.1:{}/mcp", crate::mcp::PORT),
        "headers": { "Authorization": format!("Bearer {token}") }
    });
    let body = serde_json::to_vec_pretty(&body)?;
    if let Err(error) = fs::create_dir_all(&dir).and_then(|_| write_private(&path, &body)) {
        // macOS already has a usable config if it provided the saved token.
        if cfg!(windows) || saved.is_none() {
            return Err(error.into());
        }
        crate::log(&serde_json::json!({ "stage": "mcp-config-error", "error": error.to_string() }).to_string());
    }
    crate::log(&serde_json::json!({ "stage": "mcp-ready", "config": path.display().to_string() }).to_string());
    Ok(token)
}

fn write_private(path: &Path, body: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut file = create_private(&temporary)?;
    let result = file.write_all(body);
    drop(file);
    let result = result.and_then(|_| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[cfg(unix)]
fn create_private(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;

    fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
}

#[cfg(windows)]
fn create_private(path: &Path) -> io::Result<File> {
    use std::mem::size_of;
    use std::os::windows::{ffi::OsStrExt, io::FromRawHandle};
    use std::ptr::null_mut;

    use windows_sys::Win32::Foundation::{LocalFree, GENERIC_WRITE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::{
        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        SECURITY_ATTRIBUTES,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetVolumeInformationByHandleW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL,
        FILE_READ_ATTRIBUTES,
    };
    use windows_sys::Win32::System::SystemServices::FILE_PERSISTENT_ACLS;

    let name: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut descriptor = null_mut();
    // Protect the DACL from inheritance. Only the file owner and SYSTEM can access it.
    // SAFETY: The SDDL is NUL-terminated and the descriptor out-pointer is writable.
    let converted = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            windows_sys::w!("D:P(A;;FA;;;OW)(A;;FA;;;SY)"),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        )
    };
    if converted == 0 {
        return Err(io::Error::last_os_error());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    // SAFETY: Both inputs live through CreateFileW. The OS copies the descriptor.
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE | FILE_READ_ATTRIBUTES,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    };
    let result = if handle == INVALID_HANDLE_VALUE {
        Err(io::Error::last_os_error())
    } else {
        // SAFETY: The handle is valid and uniquely owned.
        Ok(unsafe { File::from_raw_handle(handle) })
    };
    // SAFETY: Conversion succeeded and transferred this LocalAlloc allocation to us.
    unsafe { LocalFree(descriptor) };
    let file = result?;

    let mut flags = 0;
    // SAFETY: The file handle is still live and only the flags out-pointer is requested.
    let supported = unsafe {
        GetVolumeInformationByHandleW(handle, null_mut(), 0, null_mut(), null_mut(), &mut flags, null_mut(), 0)
    };
    if supported == 0 || flags & FILE_PERSISTENT_ACLS == 0 {
        let error = if supported == 0 {
            io::Error::last_os_error()
        } else {
            io::Error::new(io::ErrorKind::Unsupported, "MCP config requires filesystem ACLs")
        };
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_the_config_and_keeps_it_readable_by_the_owner() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().simple().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("mcp.json");
        fs::write(&path, b"old").unwrap();
        write_private(&path, b"new").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
        }
        #[cfg(windows)]
        assert_protected_dacl(&path);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    fn assert_protected_dacl(path: &Path) {
        use std::os::windows::io::AsRawHandle;
        use std::ptr::null_mut;

        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::{
            Authorization::{
                ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo,
                SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            DACL_SECURITY_INFORMATION,
        };

        let file = File::open(path).unwrap();
        let mut descriptor = null_mut();
        let mut sddl = null_mut();
        let mut len = 0;
        // SAFETY: The file handle remains live and the out-pointers are writable.
        let dacl = unsafe {
            let result = GetSecurityInfo(
                file.as_raw_handle(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                null_mut(), null_mut(), null_mut(), null_mut(), &mut descriptor,
            );
            assert_eq!(result, 0);
            let result = ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor, SDDL_REVISION_1, DACL_SECURITY_INFORMATION, &mut sddl, &mut len,
            );
            LocalFree(descriptor);
            assert_ne!(result, 0);
            let wide = std::slice::from_raw_parts(sddl, len as usize);
            let text = String::from_utf16_lossy(wide);
            LocalFree(sddl.cast());
            text
        };
        assert!(dacl.starts_with("D:P"), "{dacl}");
        assert!(dacl.contains("(A;;FA;;;OW)"), "{dacl}");
        assert!(dacl.contains("(A;;FA;;;SY)"), "{dacl}");
        assert_eq!(dacl.matches('(').count(), 2, "{dacl}");
    }
}
