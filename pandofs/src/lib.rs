//! Store selection is private to the supervisor. Never accept ambient
//! cloud credentials or a network endpoint from a file tool or workload.
pub mod catalog;
pub mod conflicts;
pub mod copies;
pub mod paths;

use std::net::Ipv4Addr;
use std::net::SocketAddr;
use std::path::Path;

use anyhow::Result;
use anyhow::ensure;
use pandofs::replica::Repository;
use pandofs::store::Local;
use pandofs::store::LoopbackS3;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    moto: SocketAddr,
    bucket: String,
}

pub fn connect(spec: &str) -> Result<Box<Repository>> {
    if Path::new(spec).is_absolute() {
        return Ok(Box::new(Local::open_unencrypted(Path::new(spec))?));
    }
    let Fixture { moto, bucket } = serde_json::from_str(spec)?;
    ensure!(
        moto.ip() == Ipv4Addr::LOCALHOST && moto.port() != 0,
        "expected loopback fixture"
    );
    Ok(Box::new(LoopbackS3::unencrypted(
        moto,
        &bucket,
        "us-east-1",
        "test",
        "test",
    )?))
}

#[cfg(test)]
mod tests {
    use super::connect;

    #[test]
    fn development_store_never_accepts_a_cloud_endpoint_or_credentials() {
        for spec in [
            "relative",
            r#"{"moto":"192.0.2.1:8000","bucket":"fixture"}"#,
            r#"{"moto":"127.0.0.1:80","bucket":"fixture","secret":"fixture"}"#,
            r#"{"moto":"127.0.0.1:0","bucket":"fixture"}"#,
            r#"{"moto":"127.0.0.1:8080","bucket":"../other"}"#,
        ] {
            assert!(connect(spec).is_err());
        }
    }
}
