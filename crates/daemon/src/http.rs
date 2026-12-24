//! HTTP clients that keep loopback calls on this machine.
//!
//! reqwest reads `HTTP_PROXY` and `ALL_PROXY` and sends a loopback `http://`
//! request to them too, bearer token and all, in plain text. The daemon
//! speaks `http://` to loopback addresses only (threat model A1), so those
//! calls never use a proxy. Neither does an `https://` call to a loopback
//! address, which on the proxy's side is the proxy's own machine. Any other
//! `https://` call may: a proxy sees only the host name of the tunnel it
//! opens.

use std::net::IpAddr;

use reqwest::{Client, ClientBuilder, Url};

/// One configuration as two clients: one that never uses a proxy, and one
/// that follows the environment's proxy settings.
#[derive(Debug, Clone)]
pub struct Clients {
    direct: Client,
    proxied: Client,
}

impl Clients {
    /// Build both clients with the settings `configure` adds.
    pub fn new(configure: impl Fn(ClientBuilder) -> ClientBuilder) -> Result<Self, String> {
        crate::install_crypto();
        let build = |b: ClientBuilder| {
            configure(b)
                .build()
                .map_err(|e| format!("http client: {e}"))
        };
        Ok(Clients {
            direct: build(Client::builder().no_proxy())?,
            proxied: build(Client::builder())?,
        })
    }

    /// The client for `url`. Everything but `https://` to another machine
    /// goes direct.
    pub fn for_url(&self, url: &str) -> &Client {
        let elsewhere = Url::parse(url).is_ok_and(|u| u.scheme() == "https" && !on_loopback(&u));
        if elsewhere {
            &self.proxied
        } else {
            &self.direct
        }
    }
}

/// Whether the host of `url` is `localhost` or a loopback address.
fn on_loopback(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.to_canonical().is_loopback())
}
