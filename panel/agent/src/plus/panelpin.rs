//! Reporting to a panel that signed its own certificate.
//!
//! The command that added this node named the panel's public key
//! (`DOCKPANEL_PANEL_PIN` in agent.env). With it, that key is the only one this
//! node reports to; without it the certificate is checked the ordinary way.

use std::sync::Arc;

use base64::Engine;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{aws_lc_rs, verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error, SignatureScheme};
use sha2::{Digest, Sha256};

#[derive(Debug)]
struct Pinned {
    want: String,
    provider: Arc<CryptoProvider>,
}

/// `sha256//…` over the certificate's public key, as `curl --pinnedpubkey` has it.
fn pin_of(cert: &[u8]) -> Option<String> {
    let (_, c) = x509_parser::parse_x509_certificate(cert).ok()?;
    Some(format!("sha256//{}", base64::engine::general_purpose::STANDARD.encode(Sha256::digest(c.public_key().raw))))
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(&self, cert: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, Error> {
        if pin_of(cert).is_some_and(|p| p == self.want) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(Error::General("this is not the panel this node was added to (its key changed); get this node's join command from the panel again and run it here".into()))
        }
    }
    fn verify_tls12_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(m, c, d, &self.provider.signature_verification_algorithms)
    }
    fn verify_tls13_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(m, c, d, &self.provider.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

fn pinned(want: &str) -> reqwest::Result<reqwest::Client> {
    let provider = Arc::new(aws_lc_rs::default_provider());
    let tls = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions().expect("the provider has TLS 1.2 and 1.3")
        .dangerous().with_custom_certificate_verifier(Arc::new(Pinned { want: want.into(), provider }))
        .with_no_client_auth();
    reqwest::Client::builder().use_preconfigured_tls(tls).build()
}

/// The client every request to the panel goes through.
pub fn client() -> reqwest::Client {
    match std::env::var("DOCKPANEL_PANEL_PIN") {
        Ok(p) if !p.trim().is_empty() => pinned(p.trim()).unwrap_or_else(|e| {
            tracing::error!("plus: cannot check the panel by its key, checking it the ordinary way: {e}");
            reqwest::Client::new()
        }),
        _ => reqwest::Client::new(),
    }
}

/// What went wrong all the way down; reqwest's own message stops at "error sending request".
pub fn why(e: &reqwest::Error) -> String {
    let mut s = e.to_string();
    let mut at = std::error::Error::source(e);
    while let Some(x) = at {
        s = format!("{s}: {x}");
        at = x.source();
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A TLS server with a certificate it signed itself, answering every request with "hi".
    async fn panel() -> (String, String) {
        let key = rcgen::KeyPair::generate().unwrap();
        let cert = rcgen::CertificateParams::new(vec!["192.0.2.1".to_string()]).unwrap().self_signed(&key).unwrap();
        let pin = pin_of(cert.der()).unwrap();
        let tls = axum_server::tls_rustls::RustlsConfig::from_der(vec![cert.der().to_vec()], key.serialize_der()).await.unwrap();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        let url = format!("https://{}/", l.local_addr().unwrap());
        let app = axum::Router::new().route("/", axum::routing::get(|| async { "hi" }));
        tokio::spawn(axum_server::from_tcp_rustls(l, tls).unwrap().serve(app.into_make_service()));
        (url, pin)
    }

    #[tokio::test]
    async fn the_named_panel_is_reported_to_and_nobody_else() {
        let _ = aws_lc_rs::default_provider().install_default();
        let (url, pin) = panel().await;
        let (other, _) = panel().await;
        let c = pinned(&pin).unwrap();
        assert_eq!(c.get(&url).send().await.unwrap().text().await.unwrap(), "hi");
        let e = c.get(&other).send().await.unwrap_err();
        assert!(why(&e).contains("not the panel this node was added to"), "{}", why(&e));
        assert!(reqwest::Client::new().get(&url).send().await.is_err(), "unnamed, it is not trusted");
    }
}
