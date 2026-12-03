//! Check a desktop updater asset before it reaches the public manifest.
use std::{env, error::Error, fs};

use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1);
    let asset = args.next().ok_or("Usage: verify_desktop_update ASSET [SIGNED_VERSION]")?;
    let version = args.next();
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../desktop/src-tauri/tauri.conf.json"))?;
    let key = config["plugins"]["updater"]["pubkey"].as_str().ok_or("Missing updater public key")?;
    let signature = fs::read_to_string(format!("{asset}.sig"))?;
    let key = PublicKey::decode(&String::from_utf8(STANDARD.decode(key.trim())?)?)?;
    let signature = Signature::decode(&String::from_utf8(STANDARD.decode(signature.trim())?)?)?;
    key.verify(&fs::read(&asset)?, &signature, true)?;
    if let Some(version) = version {
        let verified_version = signature.trusted_comment().split('\t')
            .find_map(|field| field.strip_prefix("version:"));
        if verified_version != Some(version.as_str()) {
            return Err(format!("{asset} is not signed for version {version}").into());
        }
    }
    println!("Verified updater signature for {asset}");
    Ok(())
}
