//! The wake channel (spec/v1.md section 9.3) and the socket it runs on.
//!
//! A board serves one partyline log channel per agent, `wake`, at
//! `{home}/partyline/wake/{agent}`. partyline-client builds that URL from
//! the home as its base URL. Its native socket sends no headers, so
//! [`BearerSocket`] is the same socket with an `Authorization: Bearer`
//! header, the token read fresh on every connect.

use std::pin::Pin;
use std::task::{Context, Poll, ready};

use caravanserai_core::{WakeEvent, jcs};
use futures::{Sink, Stream};
use partyline_client::partyline::{Message, Mode, close};
use partyline_client::{Channel, Transport, TransportError};
use serde_json::value::RawValue;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{
    self, protocol::CloseFrame, protocol::frame::coding::CloseCode,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::config::TokenSource;

/// The `wake` channel. Events stay raw JSON until [`read_event`] checks them.
pub struct Wake;

impl Channel for Wake {
    const NAME: &'static str = "wake";
    const MODE: Mode = Mode::Log;
    type Event = Box<RawValue>;
}

/// Check a wake event: it must parse as plain JSON, match the wake event
/// schema, and name this board and this agent. Anything else is dropped.
pub fn read_event(raw: &RawValue, board: &str, agent: &str) -> Option<WakeEvent> {
    let value = jcs::parse_plain(raw.get().as_bytes()).ok()?;
    let (b, event) = WakeEvent::from_value(&value)?;
    (b == board && event.recipient == agent).then_some(event)
}

/// A WebSocket transport that sends the agent's token as a bearer token.
#[derive(Debug, Clone)]
pub struct BearerSocket {
    token: TokenSource,
}

impl BearerSocket {
    pub fn new(token: TokenSource) -> Self {
        BearerSocket { token }
    }
}

impl Transport for BearerSocket {
    type Conn = BearerConn;

    async fn connect(&self, url: &str) -> Result<BearerConn, TransportError> {
        crate::install_crypto();
        // Read the token again on every connect, so a rotated token is used
        // after a 4401.
        let token = self.token.read().map_err(TransportError::Connect)?;
        let mut request = url
            .into_client_request()
            .map_err(|e| TransportError::Connect(e.to_string()))?;
        let mut value = HeaderValue::from_str(&format!("Bearer {}", token.secret()))
            .map_err(|_| TransportError::Connect("the token is not a valid header value".into()))?;
        value.set_sensitive(true);
        request.headers_mut().insert("authorization", value);
        let (inner, _response) = tokio_tungstenite::connect_async(request)
            .await
            .map_err(|e| TransportError::Connect(e.to_string()))?;
        Ok(BearerConn {
            inner,
            close_sent: false,
        })
    }
}

/// An open connection. The same as partyline-client's native connection.
#[derive(Debug)]
pub struct BearerConn {
    inner: WebSocketStream<MaybeTlsStream<TcpStream>>,
    close_sent: bool,
}

impl Stream for BearerConn {
    type Item = Result<Message, TransportError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        // Control frames are skipped: tungstenite answers protocol pings
        // itself. Anything else ends this poll.
        loop {
            match ready!(Pin::new(&mut self.inner).poll_next(cx)) {
                Some(Ok(
                    tungstenite::Message::Ping(_)
                    | tungstenite::Message::Pong(_)
                    | tungstenite::Message::Frame(_),
                )) => {}
                item => return Poll::Ready(translate(item)),
            }
        }
    }
}

/// One tungstenite item as partyline-client's transport item.
fn translate(
    item: Option<Result<tungstenite::Message, tungstenite::Error>>,
) -> Option<Result<Message, TransportError>> {
    match item {
        None
        | Some(Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed)) => {
            None
        }
        Some(Ok(tungstenite::Message::Text(text))) => {
            Some(Ok(Message::Text(text.as_str().to_owned())))
        }
        Some(Ok(tungstenite::Message::Binary(bytes))) => Some(Ok(Message::Binary(bytes.to_vec()))),
        Some(Ok(tungstenite::Message::Close(frame))) => Some(Err(TransportError::Closed {
            code: frame.map(|f| u16::from(f.code)),
        })),
        // Never reached: poll_next skips control frames before translating.
        Some(Ok(
            tungstenite::Message::Ping(_)
            | tungstenite::Message::Pong(_)
            | tungstenite::Message::Frame(_),
        )) => None,
        Some(Err(e)) => Some(Err(TransportError::Io(e.to_string()))),
    }
}

impl Sink<Message> for BearerConn {
    type Error = TransportError;

    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.inner).poll_ready(cx).map_err(io)
    }

    fn start_send(mut self: Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
        let message = match item {
            Message::Text(text) => tungstenite::Message::text(text),
            Message::Binary(bytes) => tungstenite::Message::binary(bytes),
        };
        Pin::new(&mut self.inner).start_send(message).map_err(io)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.inner).poll_flush(cx).map_err(io)
    }

    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        if !self.close_sent {
            ready!(Pin::new(&mut self.inner).poll_ready(cx)).map_err(io)?;
            let frame = CloseFrame {
                code: CloseCode::from(close::NORMAL),
                reason: "".into(),
            };
            Pin::new(&mut self.inner)
                .start_send(tungstenite::Message::Close(Some(frame)))
                .map_err(io)?;
            self.close_sent = true;
        }
        match ready!(Pin::new(&mut self.inner).poll_close(cx)) {
            Ok(())
            | Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                Poll::Ready(Ok(()))
            }
            Err(e) => Poll::Ready(Err(io(e))),
        }
    }
}

fn io(e: tungstenite::Error) -> TransportError {
    match e {
        tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed => {
            TransportError::Closed { code: None }
        }
        e => TransportError::Io(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const B: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    const E: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";

    fn raw(s: &str) -> Box<RawValue> {
        RawValue::from_string(s.to_owned()).unwrap()
    }

    #[test]
    fn only_this_boards_events_for_this_agent_are_read() {
        let event = format!(
            r#"{{"v":1,"board":"{B}","recipient":"codex@cave","epoch":"{E}","dseq":4,"seq":9,"kind":"assign","card":"THE-1"}}"#
        );
        let e = read_event(&raw(&event), B, "codex@cave").unwrap();
        assert_eq!((e.dseq, e.seq, e.card.as_deref()), (4, 9, Some("THE-1")));
        assert!(read_event(&raw(&event), B, "claude@cave").is_none());
        assert!(read_event(&raw(&event), E, "codex@cave").is_none());
        assert!(read_event(&raw(&event.replace("\"v\":1", "\"v\":2")), B, "codex@cave").is_none());
        assert!(read_event(&raw(r#"{"x":1}"#), B, "codex@cave").is_none());
        assert!(read_event(&raw("[1]"), B, "codex@cave").is_none());
    }
}
