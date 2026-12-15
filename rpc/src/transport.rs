//! Socket framing is separate from JSON-RPC. WebSockets already have message boundaries.
use std::io;
use std::pin::Pin;

use futures::Sink;
use futures::SinkExt;
use futures::Stream;
use futures::StreamExt;
use futures::stream::BoxStream;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio_util::codec::FramedRead;
use tokio_util::codec::FramedWrite;
use tokio_util::codec::LinesCodec;

pub struct Transport {
    pub(crate) writer: Pin<Box<dyn Sink<String, Error = io::Error> + Send>>,
    pub(crate) reader: BoxStream<'static, io::Result<String>>,
}

impl Transport {
    pub async fn read_frame(&mut self) -> Option<io::Result<String>> {
        self.reader.next().await
    }
    pub fn messages(
        writer: impl Sink<String, Error = io::Error> + Send + 'static,
        reader: impl Stream<Item = io::Result<String>> + Send + 'static,
    ) -> Self {
        Self {
            writer: Box::pin(writer),
            reader: reader.boxed(),
        }
    }
    pub fn lines(
        writer: impl AsyncWrite + Send + 'static,
        reader: impl AsyncRead + Send + 'static,
    ) -> Self {
        let writer = SinkExt::<String>::sink_map_err(
            FramedWrite::new(writer, LinesCodec::new()),
            io::Error::other,
        );
        let reader = FramedRead::new(reader, LinesCodec::new_with_max_length(64 * 1024 * 1024))
            .map(|line| line.map_err(io::Error::other));
        Self::messages(writer, reader)
    }
    pub fn pair() -> (Self, Self) {
        let (a, b) = tokio::io::duplex(64 * 1024);
        let end = |stream| {
            let (read, write) = tokio::io::split(stream);
            Self::lines(write, read)
        };
        (end(a), end(b))
    }
}
