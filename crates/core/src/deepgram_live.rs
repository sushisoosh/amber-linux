//! One Nova-3 WebSocket per dictation. No redirects, retries or alternate destinations.
//! https://developers.deepgram.com/reference/speech-to-text/listen-streaming

use std::{future::Future, time::Duration};

use futures_util::{SinkExt, StreamExt};
use reqwest::header::{HeaderValue, AUTHORIZATION};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::{self, Instant};
use tokio_websockets::{upgrade, ClientBuilder, CloseCode, Error, Limits, Message, WebSocketStream};

use crate::engine::{self, CancellationToken, ErrorKind, SttError, TranscribeOptions, MAX_RESPONSE_BYTES};

const POLL: Duration = Duration::from_millis(20);
const KEEP_ALIVE: Duration = Duration::from_secs(3);
const IO_TIMEOUT: Duration = Duration::from_secs(8);

/// Call on a dedicated thread. `audio` must not block: return fresh mono samples at `rate`,
/// an empty vector while waiting for more, and `None` only after draining the recording.
/// Auto and multiple languages use Nova-3 multilingual; hints do not limit detection.
pub fn stream(
    key: &str,
    model: &str,
    language: &str,
    rate: u32,
    cancel: &CancellationToken,
    audio: impl FnMut() -> Option<Vec<f32>>,
) -> Result<String, SttError> {
    cancel.check()?;
    let client = client(key, model, language, rate)?;
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()
        .map_err(|_| SttError::new(ErrorKind::Server, "Could not start live transcription.", "runtime initialization"))?;
    let result = runtime.block_on(session(client.connect(), cancel, audio));
    // Dropping the connection future stops all network I/O. Don't join a blocking OS
    // DNS lookup on cancellation; it only holds the hostname, not the request or audio.
    runtime.shutdown_background();
    cancel.check()?;
    result
}

fn client(key: &str, model: &str, language: &str, rate: u32) -> Result<ClientBuilder<'static>, SttError> {
    let invalid = || SttError::new(ErrorKind::Server, "Check the Deepgram live transcription settings.", "invalid Nova-3 request");
    let options = TranscribeOptions::new(language, "");
    let codes = options.among();
    if model != "nova-3" || rate == 0 || rate > i32::MAX as u32
        || codes.iter().any(|c| c.len() != 2 || !c.bytes().all(|b| b.is_ascii_lowercase())) {
        return Err(invalid());
    }
    let key = key.trim();
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(SttError::new(ErrorKind::Unauthorized, "Check the Deepgram API key in settings.", "invalid API key format"));
    }
    let mut auth = HeaderValue::from_str(&format!("Token {key}")).map_err(|_| invalid())?;
    auth.set_sensitive(true);

    let mut url = reqwest::Url::parse("wss://api.deepgram.com/v1/listen").map_err(|_| invalid())?;
    url.query_pairs_mut().extend_pairs([
        ("model", model), ("encoding", "linear16"), ("channels", "1"), ("sample_rate", &rate.to_string()),
        ("punctuate", "true"), ("filler_words", "true"), ("redact_usage", "true"),
        ("interim_results", "false"), ("language", options.fixed().unwrap_or("multi")),
    ]);
    if options.fixed().is_none() {
        // https://developers.deepgram.com/docs/multilingual-code-switching
        url.query_pairs_mut().append_pair("endpointing", "100")
            .extend_pairs(codes.iter().map(|code| ("language_hint", code)));
    }
    ClientBuilder::new().uri(url.as_str()).map_err(|_| invalid())?
        .limits(Limits::default().max_payload_len(Some(MAX_RESPONSE_BYTES)))
        .add_header(AUTHORIZATION, auth).map_err(|_| invalid())
}

async fn session<S: AsyncRead + AsyncWrite + Unpin>(
    connect: impl Future<Output = Result<(WebSocketStream<S>, upgrade::Response), Error>>,
    cancel: &CancellationToken,
    audio: impl FnMut() -> Option<Vec<f32>>,
) -> Result<String, SttError> {
    let cancelled = async {
        loop {
            if let Err(error) = cancel.check() { break error; }
            time::sleep(POLL).await;
        }
    };
    tokio::select! {
        biased;
        error = cancelled => Err(error),
        result = async {
            let (socket, _) = bounded(connect).await?;
            exchange(socket, cancel, audio).await
        } => result,
    }
}

async fn exchange<S: AsyncRead + AsyncWrite + Unpin>(
    mut socket: WebSocketStream<S>,
    cancel: &CancellationToken,
    mut audio: impl FnMut() -> Option<Vec<f32>>,
) -> Result<String, SttError> {
    let mut text = String::new();
    let mut last_sent = Instant::now();
    let mut next_poll = last_sent;
    let mut stopping = false;
    let mut summary = false;
    loop {
        cancel.check()?;
        let frame = tokio::select! {
            biased;
            _ = time::sleep_until(next_poll) => {
                if stopping { return Err(timed_out()); }
                let samples = audio();
                cancel.check()?;
                let Some(samples) = samples else {
                    // CloseStream flushes the tail, then yields Metadata and a WebSocket close.
                    // https://developers.deepgram.com/docs/close-stream
                    bounded(socket.send(Message::text(r#"{"type":"CloseStream"}"#))).await?;
                    stopping = true;
                    next_poll = Instant::now() + IO_TIMEOUT;
                    continue;
                };
                if samples.is_empty() {
                    next_poll = Instant::now() + POLL;
                    if last_sent.elapsed() < KEEP_ALIVE { continue; }
                    bounded(socket.send(Message::text(r#"{"type":"KeepAlive"}"#))).await?;
                } else {
                    // A backlog can accumulate during connect. Bound each conversion and write.
                    for chunk in samples.chunks(8192) {
                        cancel.check()?;
                        let pcm: Vec<u8> = chunk.iter().flat_map(|s| {
                            let v = (s.clamp(-1.0, 1.0) * i16::MAX as f32).round() as i16;
                            v.to_le_bytes()
                        }).collect();
                        bounded(socket.send(Message::binary(pcm))).await?;
                    }
                }
                last_sent = Instant::now();
                next_poll = last_sent + POLL;
                continue;
            }
            incoming = socket.next() => incoming.ok_or_else(disconnected)?.map_err(socket_error)?,
        };
        // The WebSocket implementation queues pong and close replies automatically.
        if frame.is_ping() || frame.is_pong() { continue; }
        if let Some((code, _)) = frame.as_close() {
            return match code {
                CloseCode::NORMAL_CLOSURE | CloseCode::NO_STATUS_RECEIVED if summary => {
                    bounded(socket.flush()).await?;
                    Ok(text)
                }
                CloseCode::NORMAL_CLOSURE | CloseCode::NO_STATUS_RECEIVED => Err(disconnected()),
                CloseCode::GOING_AWAY | CloseCode::INTERNAL_SERVER_ERROR | CloseCode::SERVICE_RESTART
                | CloseCode::SERVICE_OVERLOAD | CloseCode::BAD_GATEWAY => Err(SttError::new(
                    ErrorKind::Unavailable, "Deepgram stopped the live transcription.", "WebSocket service failure")),
                _ => Err(SttError::new(ErrorKind::Server, "Deepgram rejected the live transcription.", "WebSocket rejected")),
            };
        }
        if summary { return Err(invalid_response()); }
        summary = append_result(frame.as_text().ok_or_else(invalid_response)?, &mut text)?;
        if summary && !stopping { return Err(disconnected()); }
    }
}

/// A final segment is not the end of the stream. Only the separate Metadata event is.
fn append_result(frame: &str, text: &mut String) -> Result<bool, SttError> {
    let value: serde_json::Value = serde_json::from_str(frame).map_err(|_| invalid_response())?;
    if value["type"] == "Error" || !value["error"].is_null() || !value["err_code"].is_null() {
        return Err(SttError::new(ErrorKind::Server, "Deepgram reported a transcription error.", "Deepgram error event"));
    }
    match value["type"].as_str() {
        Some("Metadata") => return Ok(true),
        Some("SpeechStarted" | "UtteranceEnd") => return Ok(false),
        Some("Results") => (),
        _ => return Err(invalid_response()),
    }
    if value["is_final"].as_bool().ok_or_else(invalid_response)? {
        let segment = value["channel"]["alternatives"][0]["transcript"].as_str().ok_or_else(invalid_response)?.trim();
        if !segment.is_empty() {
            if !text.is_empty() { text.push(' '); }
            if text.len() + segment.len() > MAX_RESPONSE_BYTES { return Err(invalid_response()); }
            text.push_str(segment);
        }
    }
    Ok(false)
}

async fn bounded<T>(operation: impl Future<Output = Result<T, Error>>) -> Result<T, SttError> {
    time::timeout(IO_TIMEOUT, operation).await.map_err(|_| timed_out())?.map_err(socket_error)
}

// Never format a transport error, header, close reason or response body into logs.
fn socket_error(error: Error) -> SttError {
    match error {
        Error::Upgrade(upgrade::Error::DidNotSwitchProtocols(status)) => engine::status_error(status, ""),
        Error::Io(e) if e.kind() == std::io::ErrorKind::TimedOut => timed_out(),
        Error::Io(_) | Error::Rustls(_) | Error::CannotResolveHost | Error::AlreadyClosed => disconnected(),
        _ => invalid_response(),
    }
}

fn disconnected() -> SttError {
    SttError::new(ErrorKind::Unreachable, "The connection to Deepgram failed.", "WebSocket disconnected")
}

fn timed_out() -> SttError {
    SttError::new(ErrorKind::Timeout, "Deepgram took too long to answer.", "WebSocket timeout")
}

fn invalid_response() -> SttError {
    SttError::new(ErrorKind::BadResponse, "Deepgram sent an invalid live response.", "invalid WebSocket response")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_websockets::ServerBuilder;

    const FINAL: &str = r#"{"type":"Results","is_final":true,"speech_final":false,"channel":{"alternatives":[{"transcript":" First "},{"transcript":"other"}]}}"#;
    const SUMMARY: &str = r#"{"type":"Metadata","duration":1.0,"channels":1}"#;
    const STOP: &str = r#"{"type":"CloseStream"}"#;

    #[test]
    fn invalid_inputs_and_cancellation_stop_before_connect() {
        assert!(client("", "nova-3", "de", 16000).is_err());
        assert!(client("key\r\nX: value", "nova-3", "de", 16000).is_err());
        assert!(client("key", "nova-3&callback=elsewhere", "de", 16000).is_err());
        assert!(client("key", "nova-3", "de&callback=elsewhere", 16000).is_err());
        assert!(client("key", "nova-3", "de", 0).is_err());
        let cancel = CancellationToken::default();
        cancel.cancel();
        let error = stream("key", "nova-3", "de", 16000, &cancel, || panic!()).unwrap_err();
        assert_eq!(error.kind, ErrorKind::Cancelled);
    }

    // Test only: connect_on performs the real upgrade on an already connected loopback
    // stream. No DNS, TLS override or paid request is needed for these tests.
    #[tokio::test]
    async fn loopback_streams_original_rate_pcm_and_collects_only_final_segments() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let (remote, _) = listener.accept().await.unwrap();
        let client = client(" test-secret ", "nova-3", " DE-de, en_US,de ", 44100).unwrap();
        let cancel = CancellationToken::default();
        let mut chunks = [vec![], vec![-2.0, 0.0, 0.5, 2.0], vec![0.0]].into_iter();
        let run = session(client.connect_on(local), &cancel, || chunks.next());
        let server = async {
            let (request, mut ws) = ServerBuilder::new().accept(remote).await.unwrap();
            assert_eq!(request.headers()["host"], "api.deepgram.com");
            assert_eq!(request.headers()[AUTHORIZATION], "Token test-secret");
            assert_eq!(request.uri().path(), "/v1/listen");
            let query = request.uri().query().unwrap();
            for expected in ["model=nova-3", "language=multi", "language_hint=de", "language_hint=en",
                "encoding=linear16", "channels=1", "sample_rate=44100", "interim_results=false", "redact_usage=true"] {
                assert!(query.split('&').any(|p| p == expected));
            }
            assert_eq!(query.matches("language_hint=").count(), 2);
            assert!(!query.contains("test-secret") && !query.contains("detect_language") && !query.contains("keyterm"));

            let frame = ws.next().await.unwrap().unwrap();
            assert!(frame.is_binary());
            assert_eq!(&**frame.as_payload(), &[1, 128, 0, 0, 0, 64, 255, 127]);
            ws.send(Message::text(r#"{"type":"Results","is_final":false,"speech_final":true,"channel":{"alternatives":[{"transcript":"draft"}]}}"#)).await.unwrap();
            ws.send(Message::text(FINAL)).await.unwrap();
            assert_eq!(&**ws.next().await.unwrap().unwrap().as_payload(), &[0, 0]);
            assert_eq!(ws.next().await.unwrap().unwrap().as_text(), Some(STOP));
            ws.send(Message::text(FINAL.replace("First", "tail."))).await.unwrap();
            ws.send(Message::text(SUMMARY)).await.unwrap();
            ws.send(Message::close(Some(CloseCode::NORMAL_CLOSURE), "")).await.unwrap();
            assert!(ws.next().await.unwrap().unwrap().is_close());
        };
        let (result, ()) = tokio::join!(run, server);
        assert_eq!(result.unwrap(), "First tail.");
    }

    #[tokio::test(start_paused = true)]
    async fn idle_audio_waits_and_keeps_alive_but_finalization_has_a_deadline() {
        let (local, remote) = duplex(1024);
        let client = client("key", "nova-3", "auto", 48000).unwrap();
        let cancel = CancellationToken::default();
        let start = Instant::now();
        let mut calls = 0;
        let run = session(client.connect_on(local), &cancel, || {
            calls += 1;
            assert!(calls < 300, "audio poll spun");
            (start.elapsed() < Duration::from_secs(4)).then(Vec::new)
        });
        let server = async {
            let (request, mut ws) = ServerBuilder::new().accept(remote).await.unwrap();
            let query = request.uri().query().unwrap();
            assert!(query.contains("language=multi") && !query.contains("language_hint"));
            assert_eq!(ws.next().await.unwrap().unwrap().as_text(), Some(r#"{"type":"KeepAlive"}"#));
            assert_eq!(ws.next().await.unwrap().unwrap().as_text(), Some(STOP));
            ws.send(Message::text(FINAL)).await.unwrap();
            assert!(ws.next().await.is_none());
        };
        let (result, ()) = tokio::join!(run, server);
        assert_eq!(result.unwrap_err().kind, ErrorKind::Timeout);
    }

    #[tokio::test(start_paused = true)]
    async fn a_summary_and_normal_close_during_recording_cannot_finish_the_dictation() {
        let (local, remote) = duplex(1024);
        let client = client("key", "nova-3", "de", 16000).unwrap();
        let cancel = CancellationToken::default();
        let run = session(client.connect_on(local), &cancel, || Some(vec![0.1]));
        let server = async {
            let (_, mut ws) = ServerBuilder::new().accept(remote).await.unwrap();
            assert!(ws.next().await.unwrap().unwrap().is_binary());
            ws.send(Message::text(FINAL)).await.unwrap();
            ws.send(Message::text(SUMMARY)).await.unwrap();
            ws.send(Message::close(Some(CloseCode::NORMAL_CLOSURE), "")).await.unwrap();
            assert!(ws.next().await.is_none());
        };
        let (result, ()) = tokio::join!(run, server);
        assert_eq!(result.unwrap_err().kind, ErrorKind::Unreachable);
    }

    #[tokio::test(start_paused = true)]
    async fn a_partial_transcript_is_never_returned_on_failure() {
        let normal = || Message::close(Some(CloseCode::NORMAL_CLOSURE), "");
        for (tail, expected) in [
            (vec![], ErrorKind::Unreachable),
            (vec![normal()], ErrorKind::Unreachable),
            (vec![Message::text(SUMMARY)], ErrorKind::Unreachable),
            (vec![Message::text(SUMMARY), Message::close(Some(CloseCode::INTERNAL_SERVER_ERROR), "private")], ErrorKind::Unavailable),
            (vec![Message::close(Some(CloseCode::POLICY_VIOLATION), "private")], ErrorKind::Server),
            (vec![Message::text(r#"{"type":"Error","description":"private"}"#)], ErrorKind::Server),
            (vec![Message::text(r#"{"type":"Results","is_final":true}"#)], ErrorKind::BadResponse),
            (vec![Message::text("private invalid JSON")], ErrorKind::BadResponse),
        ] {
            let (local, remote) = duplex(1024);
            let client = client("key", "nova-3", "de", 16000).unwrap();
            let cancel = CancellationToken::default();
            let run = session(client.connect_on(local), &cancel, || None);
            let server = async {
                let (request, mut ws) = ServerBuilder::new().accept(remote).await.unwrap();
                let query = request.uri().query().unwrap();
                assert!(query.contains("language=de") && !query.contains("language_hint"));
                assert_eq!(ws.next().await.unwrap().unwrap().as_text(), Some(STOP));
                ws.send(Message::text(FINAL)).await.unwrap();
                for message in tail { ws.send(message).await.unwrap(); }
            };
            let (result, ()) = tokio::join!(run, server);
            let error = result.unwrap_err();
            assert_eq!(error.kind, expected);
            assert!(!error.to_string().contains("private") && !error.to_string().contains("First"));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_interrupts_upgrade_blocked_audio_write_and_final_read() {
        for phase in ["upgrade", "write", "finalize"] {
            let (local, mut remote) = duplex(1024);
            let client = client("key", "nova-3", "en", 16000).unwrap();
            let cancel = CancellationToken::default();
            let run = session(client.connect_on(local), &cancel, || match phase {
                "write" => Some(vec![0.1; 8192]),
                "finalize" => None,
                _ => panic!("audio requested before upgrade"),
            });
            let server = async {
                if phase != "upgrade" {
                    let (_, ws) = ServerBuilder::new().accept(remote).await.unwrap();
                    remote = ws.into_inner();
                }
                remote.read_u8().await.unwrap();
                cancel.cancel();
                remote // Keep the peer open without draining the blocked write.
            };
            let start = Instant::now();
            let (result, mut remote) = tokio::join!(run, server);
            assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
            assert!(start.elapsed() < Duration::from_millis(100));
            // Only the bytes already in the pipe can remain, followed by EOF.
            let mut rest = Vec::new();
            remote.read_to_end(&mut rest).await.unwrap();
            assert!(rest.len() <= 1024);
        }
    }

    #[tokio::test]
    async fn rejected_upgrades_do_not_redirect_or_expose_headers() {
        for (status, kind) in [(307, ErrorKind::Server), (401, ErrorKind::Unauthorized),
            (429, ErrorKind::RateLimited), (503, ErrorKind::Unavailable)] {
            let (local, mut peer) = duplex(1024);
            let reply = format!("HTTP/1.1 {status} Error\r\nLocation: ws://127.0.0.1:1/secret\r\ndg-error: secret\r\n\r\n");
            peer.write_all(reply.as_bytes()).await.unwrap();
            let client = client("secret", "nova-3", "en", 16000).unwrap();
            let error = session(client.connect_on(local), &CancellationToken::default(), || panic!()).await.unwrap_err();
            assert_eq!(error.kind, kind);
            assert_eq!(error.kind.service_unavailable(), status == 503);
            assert!(!error.to_string().contains("secret"));
        }
    }
}
