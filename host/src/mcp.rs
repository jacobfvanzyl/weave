//! MCP stdio relay for an explicitly supplied socket and token.
use std::path::Path;

use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;

pub const SOCKET_VARIABLE: &str = "WEAVE_MCP_SOCKET";
/// The bridge's environment: the token naming the declaration it serves.
pub const TOKEN_VARIABLE: &str = "WEAVE_MCP_TOKEN";
/// `weave mcp-bridge`: relay an agent's MCP messages between its stdio (`input`, `output`)
/// and the Host's MCP socket, after the token that names the server's declaration. Returns
/// when either side closes.
pub async fn relay(
    socket: &Path,
    token: &str,
    mut input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
) -> std::io::Result<()> {
    let stream = UnixStream::connect(socket).await?;
    let (mut from_host, mut to_host) = stream.into_split();
    to_host.write_all(token.as_bytes()).await?;
    to_host.write_all(b"\n").await?;
    tokio::select! {
        sent = tokio::io::copy(&mut input, &mut to_host) => sent.map(drop),
        received = tokio::io::copy(&mut from_host, &mut output) => {
            output.flush().await?;
            received.map(drop)
        }
    }
}
