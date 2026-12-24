//! The HTTP client under a board's MCP session.
//!
//! rmcp parses an answer into serde_json's `Value`, which does not keep every
//! object as it was sent ([`crate::json`]). So the answer to a tool call,
//! which may carry what other agents wrote, is read here from its bytes.
//! Every other message goes through rmcp's own client.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Arc;

use futures::stream::BoxStream;
use reqwest::StatusCode;
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderName, HeaderValue, WWW_AUTHENTICATE};
use rmcp::model::{ClientJsonRpcMessage, ClientRequest, ServerJsonRpcMessage, ServerResult};
use rmcp::transport::streamable_http_client::{
    AuthRequiredError, SseError, StreamableHttpClient, StreamableHttpError,
    StreamableHttpPostResponse, StreamableHttpResponseLimits,
};
use serde_json::Value;
use sse_stream::Sse;

use crate::adapter::proxy::{Scan, is_sse};
use crate::json;

type Error = StreamableHttpError<reqwest::Error>;

/// rmcp's client, but for the answers to tool calls.
#[derive(Debug, Clone)]
pub(super) struct ToolClient(pub reqwest::Client);

fn unexpected(why: String) -> Error {
    StreamableHttpError::UnexpectedServerResponse(Cow::Owned(why))
}

/// One message of an answer.
fn message(bytes: &[u8]) -> Result<ServerJsonRpcMessage, Error> {
    let mut v = json::plain(bytes).ok_or_else(|| unexpected("it is not plain JSON".into()))?;
    // Put in afterwards: reading rmcp's types reads a `Value` too.
    let output = v
        .pointer_mut("/result/structuredContent")
        .map(Value::take)
        .filter(|o| !o.is_null());
    let mut m: ServerJsonRpcMessage = serde_json::from_value(v)?;
    if let ServerJsonRpcMessage::Response(r) = &mut m
        && let ServerResult::CallToolResult(result) = &mut r.result
    {
        result.structured_content = output;
    }
    Ok(m)
}

impl ToolClient {
    async fn call_tool(
        &self,
        uri: &str,
        message_out: &ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth: Option<String>,
        headers: HashMap<HeaderName, HeaderValue>,
        limits: StreamableHttpResponseLimits,
    ) -> Result<StreamableHttpPostResponse, Error> {
        let mut request = self
            .0
            .post(uri)
            .header(ACCEPT, "text/event-stream, application/json")
            .header(CONTENT_TYPE, "application/json")
            .body(serde_json::to_vec(message_out)?);
        if let Some(auth) = auth {
            request = request.bearer_auth(auth);
        }
        for (name, value) in headers {
            request = request.header(name, value);
        }
        if let Some(id) = &session_id {
            request = request.header("mcp-session-id", id.as_ref());
        }
        let mut response = request.send().await?;
        let status = response.status();
        if !status.is_success() {
            return Err(refused(response, session_id.is_some(), &limits).await);
        }
        let sse = is_sse(response.headers());
        let limit = if sse {
            limits.max_sse_event_size
        } else {
            limits.max_json_response_size
        };
        let mut scan = Scan::new(sse);
        while let Some(chunk) = response.chunk().await? {
            let mut values = Vec::new();
            scan.feed(&chunk, &mut values);
            for v in values.iter().filter(|v| !v.is_empty()) {
                if v.len() > limit {
                    return Err(StreamableHttpError::ResponseBodyTooLarge { max_size: limit });
                }
                // A stream may carry notifications before the answer.
                if let m @ (ServerJsonRpcMessage::Response(_) | ServerJsonRpcMessage::Error(_)) =
                    message(v)?
                {
                    return Ok(StreamableHttpPostResponse::Json(m, None));
                }
            }
            if scan.held() > limit {
                return Err(StreamableHttpError::ResponseBodyTooLarge { max_size: limit });
            }
        }
        Err(StreamableHttpError::UnexpectedEndOfStream)
    }
}

/// Why the home refused the call, told as rmcp's client tells it.
async fn refused(
    mut response: reqwest::Response,
    in_session: bool,
    limits: &StreamableHttpResponseLimits,
) -> Error {
    let status = response.status();
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
        && let Some(challenge) = response.headers().get(WWW_AUTHENTICATE)
    {
        let challenge = String::from_utf8_lossy(challenge.as_bytes()).into_owned();
        return StreamableHttpError::AuthRequired(AuthRequiredError::new(challenge));
    }
    if status == StatusCode::NOT_FOUND && in_session {
        return StreamableHttpError::SessionExpired;
    }
    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
        return unexpected(format!("HTTP {status}"));
    }
    let mut body = Vec::new();
    while body.len() < limits.max_error_response_size {
        match response.chunk().await {
            Ok(Some(chunk)) => body.extend_from_slice(&chunk),
            _ => break,
        }
    }
    body.truncate(limits.max_error_response_size);
    unexpected(format!("HTTP {status}: {}", String::from_utf8_lossy(&body)))
}

impl StreamableHttpClient for ToolClient {
    type Error = reqwest::Error;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth: Option<String>,
        headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, Error> {
        let limits = StreamableHttpResponseLimits::default();
        self.post_message_with_response_limits(uri, message, session_id, auth, headers, limits)
            .await
    }

    async fn post_message_with_response_limits(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth: Option<String>,
        headers: HashMap<HeaderName, HeaderValue>,
        limits: StreamableHttpResponseLimits,
    ) -> Result<StreamableHttpPostResponse, Error> {
        if let ClientJsonRpcMessage::Request(r) = &message
            && matches!(r.request, ClientRequest::CallToolRequest(_))
        {
            return self
                .call_tool(&uri, &message, session_id, auth, headers, limits)
                .await;
        }
        self.0
            .post_message_with_response_limits(uri, message, session_id, auth, headers, limits)
            .await
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        auth: Option<String>,
        headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), Error> {
        self.0.delete_session(uri, session_id, auth, headers).await
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth: Option<String>,
        headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, Error> {
        self.0
            .get_stream(uri, session_id, last_event_id, auth, headers)
            .await
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    /// A home that answers one request with `body`, all of it at once.
    async fn home_answering(kind: &str, body: &str) -> String {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let answer = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        );
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = stream.read(&mut request).await.unwrap();
            stream.write_all(answer.as_bytes()).await.unwrap();
        });
        format!("http://{addr}/mcp")
    }

    /// The limit holds for an answer that comes whole, in one chunk.
    #[tokio::test]
    async fn an_answer_over_the_limit_is_refused_however_it_arrives() {
        crate::install_crypto();
        let call = serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "ready" }
        });
        let call: ClientJsonRpcMessage = serde_json::from_value(call).unwrap();
        let answer = serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "result": { "content": [], "isError": false }
        })
        .to_string();
        let event = format!("data: {answer}\n\n");
        for (kind, body) in [("application/json", &answer), ("text/event-stream", &event)] {
            for (limit, fits) in [(answer.len(), true), (answer.len() - 1, false)] {
                let mut limits = StreamableHttpResponseLimits::default();
                limits.max_json_response_size = limit;
                limits.max_sse_event_size = limit;
                let uri = home_answering(kind, body).await;
                let got = ToolClient(reqwest::Client::new())
                    .call_tool(&uri, &call, None, None, HashMap::new(), limits)
                    .await;
                match got {
                    Ok(_) => assert!(fits, "{kind}"),
                    Err(StreamableHttpError::ResponseBodyTooLarge { max_size }) => {
                        assert!(!fits, "{kind}");
                        assert_eq!(max_size, limit);
                    }
                    Err(e) => panic!("{kind}: {e}"),
                }
            }
        }
    }
}
