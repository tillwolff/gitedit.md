//! GitEdit.md's TLS client for the browser (D-60).
//!
//! The web app cannot reach git hosts directly (github.com's git endpoints send no CORS headers), so it talks to them
//! through our relay, which only forwards bytes. TLS runs here, in the browser, so the relay sees nothing but
//! ciphertext: neither documents nor tokens. This crate is a thin, synchronous wrapper around rustls's
//! `ClientConnection` with ring as the crypto provider and the Mozilla root list (webpki-roots). The JavaScript side
//! (`packages/tls/src/tls-stream.ts`) moves ciphertext between this state machine and the relay's WebSocket.
//!
//! Time and randomness come from the browser (`Date.now()`, `crypto.getRandomValues()`). Revocation is not checked,
//! like most TLS clients outside browsers; a distrusted root or a RustSec advisory means an app update.

use std::io::{ErrorKind, Read, Write};
use std::sync::Arc;
use std::time::Duration;

use rustls::client::ClientConnection;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::time_provider::TimeProvider;
use rustls::{ClientConfig, RootCertStore};
use rustls_pki_types::pem::PemObject;
use wasm_bindgen::prelude::*;

/// Reads the clock from JavaScript: `std::time` panics on wasm32-unknown-unknown.
#[derive(Debug)]
struct JsTime;

impl TimeProvider for JsTime {
    fn current_time(&self) -> Option<UnixTime> {
        let ms = js_sys::Date::now();
        if !ms.is_finite() || ms < 0.0 {
            return None;
        }
        Some(UnixTime::since_unix_epoch(Duration::from_millis(ms as u64)))
    }
}

fn js_error(prefix: &str, e: impl std::fmt::Display) -> JsError {
    JsError::new(&format!("{prefix}: {e}"))
}

fn roots(extra_pem: Option<String>, mozilla: bool) -> Result<RootCertStore, JsError> {
    let mut store = RootCertStore::empty();
    if mozilla {
        store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    }
    if let Some(pem) = extra_pem {
        for cert in CertificateDer::pem_slice_iter(pem.as_bytes()) {
            let cert = cert.map_err(|e| js_error("tls-roots", format!("{e:?}")))?;
            store.add(cert).map_err(|e| js_error("tls-roots", e))?;
        }
    }
    if store.is_empty() {
        return Err(JsError::new("tls-roots: no trusted roots"));
    }
    Ok(store)
}

/// One TLS client connection. Feed it the bytes that arrive from the relay with [`TlsClient::push_ciphertext`], send
/// what [`TlsClient::take_ciphertext`] returns, write the request with [`TlsClient::write_plaintext`] and read the
/// answer with [`TlsClient::take_plaintext`].
#[wasm_bindgen]
pub struct TlsClient {
    conn: ClientConnection,
    plaintext: Vec<u8>,
    peer_closed: bool,
}

#[wasm_bindgen]
impl TlsClient {
    /// A client for `host` (also the SNI name and the name the certificate must match). `extra_roots_pem` adds
    /// trusted roots (tests, and later a company's own CA for a self-hosted relay); `mozilla_roots` trusts the
    /// Mozilla root list, which production always does.
    #[wasm_bindgen(constructor)]
    pub fn new(host: &str, extra_roots_pem: Option<String>, mozilla_roots: bool) -> Result<TlsClient, JsError> {
        // rustls deprecates ring's provider because it lacks post-quantum key exchange; aws-lc-rs has it but does not
        // build for wasm32-unknown-unknown yet (D-60, follow-up: X25519MLKEM768 on ring with RustCrypto's ml-kem).
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = ClientConfig::builder_with_details(provider, Arc::new(JsTime))
            .with_safe_default_protocol_versions()
            .map_err(|e| js_error("tls-config", e))?
            .with_root_certificates(roots(extra_roots_pem, mozilla_roots)?)
            .with_no_client_auth();
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let name = ServerName::try_from(host.to_string()).map_err(|e| js_error("tls-host", e))?;
        let mut conn = ClientConnection::new(Arc::new(config), name).map_err(|e| js_error("tls", e))?;
        // The JavaScript side applies backpressure on the WebSocket; rustls must not drop or refuse plaintext.
        conn.set_buffer_limit(None);
        Ok(TlsClient { conn, plaintext: Vec::new(), peer_closed: false })
    }

    /// Processes ciphertext from the server. Fails on any TLS error, including every certificate problem
    /// (expired, wrong host, unknown issuer): the message starts with `tls:` and names the rustls error.
    pub fn push_ciphertext(&mut self, data: &[u8]) -> Result<(), JsError> {
        let mut rest = data;
        while !rest.is_empty() {
            let n = self.conn.read_tls(&mut rest).map_err(|e| js_error("tls", e))?;
            if n == 0 {
                break;
            }
            self.conn.process_new_packets().map_err(|e| js_error("tls", e))?;
            self.drain_plaintext()?;
        }
        Ok(())
    }

    fn drain_plaintext(&mut self) -> Result<(), JsError> {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match self.conn.reader().read(&mut buf) {
                Ok(0) => {
                    self.peer_closed = true;
                    return Ok(());
                }
                Ok(n) => self.plaintext.extend_from_slice(&buf[..n]),
                Err(e) if e.kind() == ErrorKind::WouldBlock => return Ok(()),
                // The server closed the TCP connection without close_notify: a truncation attack or a sloppy
                // server. The HTTP layer decides (a body with a known length is complete or not).
                Err(e) if e.kind() == ErrorKind::UnexpectedEof => {
                    self.peer_closed = true;
                    return Ok(());
                }
                Err(e) => return Err(js_error("tls", e)),
            }
        }
    }

    /// The plaintext received so far (and forgets it).
    pub fn take_plaintext(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.plaintext)
    }

    /// Queues plaintext; it is encrypted once the handshake is done.
    pub fn write_plaintext(&mut self, data: &[u8]) -> Result<(), JsError> {
        self.conn.writer().write_all(data).map_err(|e| js_error("tls", e))
    }

    /// The ciphertext to send to the server (and forgets it).
    pub fn take_ciphertext(&mut self) -> Result<Vec<u8>, JsError> {
        let mut out = Vec::new();
        while self.conn.wants_write() {
            self.conn.write_tls(&mut out).map_err(|e| js_error("tls", e))?;
        }
        Ok(out)
    }

    /// Sends close_notify (take the ciphertext afterwards).
    pub fn close(&mut self) {
        self.conn.send_close_notify();
    }

    #[wasm_bindgen(getter)]
    pub fn handshaking(&self) -> bool {
        self.conn.is_handshaking()
    }

    /// The server sent close_notify (or closed the connection).
    #[wasm_bindgen(getter)]
    pub fn peer_closed(&self) -> bool {
        self.peer_closed
    }

    /// Mark the connection as closed by the transport (the relay closed the socket without close_notify).
    pub fn transport_closed(&mut self) {
        self.peer_closed = true;
    }

    /// `TLSv1_3` or `TLSv1_2` once the handshake is done.
    #[wasm_bindgen(getter)]
    pub fn protocol(&self) -> Option<String> {
        self.conn.protocol_version().map(|v| format!("{v:?}"))
    }

    #[wasm_bindgen(getter)]
    pub fn cipher_suite(&self) -> Option<String> {
        self.conn.negotiated_cipher_suite().map(|s| format!("{:?}", s.suite()))
    }

    /// The key exchange group (`X25519` with ring; post-quantum hybrids are not available yet, D-60).
    #[wasm_bindgen(getter)]
    pub fn key_exchange(&self) -> Option<String> {
        self.conn.negotiated_key_exchange_group().map(|g| format!("{:?}", g.name()))
    }

    #[wasm_bindgen(getter)]
    pub fn alpn(&self) -> Option<String> {
        self.conn.alpn_protocol().map(|p| String::from_utf8_lossy(p).into_owned())
    }
}

/// This client's build, sent to the relay so it can refuse builds with known TLS bugs.
#[wasm_bindgen]
pub fn build_id() -> String {
    format!("gitedit-tls/{} rustls/0.23 ring/0.17", env!("CARGO_PKG_VERSION"))
}
