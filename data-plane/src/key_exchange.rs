//! Key-exchange policy for every TLS leg: direct ingress, backend origins and the control plane.
//!
//! A policy chooses the groups a leg offers (as a client) or accepts (as a server).
//! X25519MLKEM768 is a hybrid of X25519 and ML-KEM-768 (FIPS 203): a recorded handshake stays
//! confidential against a future quantum computer, and the X25519 half keeps it as strong as
//! X25519 is today. It exists only in TLS 1.3.
//!
//! What is offered is what NIST accepts through 2028 (SP 800-131A Rev. 3, crypto-status.csv), and first what it
//! accepts after 2032: AES-GCM, and ML-KEM in a hybrid. X25519 and P-256 alone and ChaCha20-Poly1305 are not on
//! that list, so the one classical group is P-384. In TLS 1.2 the groups also say which ECDSA certificates are
//! understood, so an origin with TLS 1.2 alone and a P-256 certificate is not reached either.
//!
//! Two sources, split by what each leg can depend on (gateway-settings, "A candidate value must be
//! known before the first poll"). The listener and the origins follow the `tlsKeyExchange` setting
//! of the active document, so the control plane decides it for the fleet and a change needs no
//! restart. The control-plane connection follows `GATEWAY_CP_TLS_KEY_EXCHANGE`: the setting arrives
//! over that connection, and a `hybrid-only` mistake there would cut off the poll that corrects it.
//! Both used to be the one variable `APIM_RUST_TLS_KEY_EXCHANGE`, which is retired.
//!
//! Every provider is built here and passed to rustls explicitly. Nothing falls back to a
//! process-wide default, so a leg cannot quietly negotiate a group the policy excludes.

use crate::BoxError;
use rustls::{
    CipherSuite, NamedGroup,
    crypto::{CryptoProvider, SupportedKxGroup, aws_lc_rs, aws_lc_rs::kx_group},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
};

/// The control-plane connection's policy. The listener's and the origins' is a gateway setting.
pub const VARIABLE: &str = "GATEWAY_CP_TLS_KEY_EXCHANGE";

/// As the settings table names the three (`shared/gateway-settings.ts` `TlsKeyExchange`). A document
/// naming any other is refused whole, like any document that does not parse.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Policy {
    /// X25519MLKEM768 first, then P-384 for peers that do not speak it. The default.
    #[default]
    HybridPreferred,
    /// P-384 only. For a peer or a build that cannot take the larger hybrid share.
    Classical,
    /// X25519MLKEM768 only. A peer without it fails the handshake instead of being downgraded.
    HybridOnly,
}

impl Policy {
    /// Every policy, in the order the direct-TLS listener builds an acceptor for each.
    pub const ALL: [Self; 3] = [Self::HybridPreferred, Self::Classical, Self::HybridOnly];

    pub fn index(self) -> usize {
        match self {
            Self::HybridPreferred => 0,
            Self::Classical => 1,
            Self::HybridOnly => 2,
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "hybrid-preferred" => Ok(Self::HybridPreferred),
            "classical" => Ok(Self::Classical),
            "hybrid-only" => Ok(Self::HybridOnly),
            other => Err(format!(
                "{VARIABLE} must be hybrid-preferred, classical or hybrid-only, not {other:?}"
            )),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::HybridPreferred => "hybrid-preferred",
            Self::Classical => "classical",
            Self::HybridOnly => "hybrid-only",
        }
    }

    fn groups(self) -> Vec<&'static dyn SupportedKxGroup> {
        match self {
            Self::HybridPreferred => vec![kx_group::X25519MLKEM768, kx_group::SECP384R1],
            Self::Classical => vec![kx_group::SECP384R1],
            Self::HybridOnly => vec![kx_group::X25519MLKEM768],
        }
    }

    /// The aws-lc-rs provider with this policy's key-exchange groups in preference order, and of rustls'
    /// default cipher suites those with AES-GCM. Its signature algorithms are unchanged.
    pub fn provider(self) -> Arc<CryptoProvider> {
        use CipherSuite::*;
        let mut provider = aws_lc_rs::default_provider();
        provider.kx_groups = self.groups();
        provider.cipher_suites.retain(|suite| {
            matches!(
                suite.suite(),
                TLS13_AES_256_GCM_SHA384
                    | TLS13_AES_128_GCM_SHA256
                    | TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384
                    | TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256
                    | TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384
                    | TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256
            )
        });
        Arc::new(provider)
    }
}

static CONTROL_PLANE: OnceLock<Policy> = OnceLock::new();

/// Reads `GATEWAY_CP_TLS_KEY_EXCHANGE`. An unset variable is the default; an unknown value or one
/// that is not UTF-8 fails startup rather than falling back.
pub fn from_env() -> Result<Policy, BoxError> {
    // The name is spelled out here, not taken from `VARIABLE`, so the compose contract test can
    // find the read; it checks the literal in the source.
    match env::var("GATEWAY_CP_TLS_KEY_EXCHANGE") {
        Ok(value) => Ok(Policy::parse(&value)?),
        Err(env::VarError::NotPresent) => Ok(Policy::HybridPreferred),
        Err(env::VarError::NotUnicode(_)) => {
            Err(format!("{VARIABLE} must be valid UTF-8 and name a key-exchange policy").into())
        }
    }
}

/// Fixes the control-plane connection's policy for the process. Called once at startup, before
/// that connection is built.
pub fn activate_control_plane(policy: Policy) {
    CONTROL_PLANE
        .set(policy)
        .expect("the control plane's key-exchange policy is set once, at startup");
}

/// The control-plane connection's policy: the startup value, or the default when nothing was
/// activated (tests).
pub fn control_plane() -> Policy {
    CONTROL_PLANE
        .get()
        .copied()
        .unwrap_or(Policy::HybridPreferred)
}

/// The direct-TLS listener's counters, when this process has one, for the poll's process block.
static REPORTED: OnceLock<Arc<Handshakes>> = OnceLock::new();

/// Puts the listener's counters on every poll from now on (`instance.process.tlsHandshakes`), so
/// the fleet view can show which groups a replica's clients use. Called once, when the listener is
/// built; a process without direct TLS has nothing to report.
pub fn report(handshakes: Arc<Handshakes>) {
    let _ = REPORTED.set(handshakes);
}

/// The counters as the poll carries them, or `None` without a direct-TLS listener.
pub fn reported() -> Option<Value> {
    REPORTED.get().map(|handshakes| handshakes.counts())
}

/// Labels for the groups the gateway reports, in the order the counters are kept. `other` holds
/// any group the policy could not have offered, so the set of keys stays fixed. X25519 and secp256r1
/// are not offered any more; their keys stay for whoever reads the counts of several versions.
pub const GROUP_LABELS: [&str; 5] = [
    "X25519MLKEM768",
    "X25519",
    "secp256r1",
    "secp384r1",
    "other",
];

fn slot(group: Option<NamedGroup>) -> usize {
    match group {
        Some(NamedGroup::X25519MLKEM768) => 0,
        Some(NamedGroup::X25519) => 1,
        Some(NamedGroup::secp256r1) => 2,
        Some(NamedGroup::secp384r1) => 3,
        _ => 4,
    }
}

/// The label a completed handshake reports in the access log and on `/healthz`.
pub fn label(group: Option<NamedGroup>) -> &'static str {
    GROUP_LABELS[slot(group)]
}

/// Completed direct-TLS handshakes by the group they used, and the handshakes that did not
/// complete. A fixed set of counters, so a client cannot grow it. Counted since the process
/// started, across every policy it served under: a policy change does not reset them.
pub struct Handshakes {
    completed: [AtomicUsize; GROUP_LABELS.len()],
    failed: AtomicUsize,
}

impl Default for Handshakes {
    fn default() -> Self {
        Self::new()
    }
}

impl Handshakes {
    pub fn new() -> Self {
        Self {
            completed: std::array::from_fn(|_| AtomicUsize::new(0)),
            failed: AtomicUsize::new(0),
        }
    }

    pub fn record(&self, group: Option<NamedGroup>) {
        self.completed[slot(group)].fetch_add(1, Relaxed);
    }

    pub fn fail(&self) {
        self.failed.fetch_add(1, Relaxed);
    }

    /// `{completed: {<group>: n, …}, failed: n}`, the shape `/healthz` and the poll share.
    pub fn counts(&self) -> Value {
        let completed: serde_json::Map<String, Value> = GROUP_LABELS
            .iter()
            .zip(&self.completed)
            .map(|(label, count)| ((*label).to_owned(), json!(count.load(Relaxed))))
            .collect();
        json!({"completed": completed, "failed": self.failed.load(Relaxed)})
    }

    /// `/healthz`'s `tlsKeyExchange`: the listener's and origins' policy (the active document's),
    /// the control-plane connection's, and the counts.
    pub fn to_json(&self, policy: Policy) -> Value {
        json!({
            "policy": policy.name(),
            "controlPlane": control_plane().name(),
            "handshakes": self.counts(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_three_policies_and_refuses_anything_else() {
        assert_eq!(
            Policy::parse("hybrid-preferred"),
            Ok(Policy::HybridPreferred)
        );
        assert_eq!(Policy::parse("classical"), Ok(Policy::Classical));
        assert_eq!(Policy::parse("hybrid-only"), Ok(Policy::HybridOnly));
        for bad in ["", "Hybrid-Preferred", "x25519", " classical"] {
            let error = Policy::parse(bad).unwrap_err();
            assert!(error.contains(VARIABLE), "{error}");
            assert!(
                error.contains("hybrid-preferred, classical or hybrid-only"),
                "{error}"
            );
        }
    }

    #[test]
    fn nothing_is_offered_that_nist_does_not_accept_through_2028() {
        for policy in Policy::ALL {
            let provider = policy.provider();
            assert_eq!(provider.cipher_suites.len(), 6);
            for suite in &provider.cipher_suites {
                let name = format!("{:?}", suite.suite());
                assert!(name.contains("_GCM_"), "{name}");
            }
            for group in &provider.kx_groups {
                assert!(
                    matches!(
                        group.name(),
                        NamedGroup::X25519MLKEM768 | NamedGroup::secp384r1
                    ),
                    "{:?}",
                    group.name()
                );
            }
        }
    }

    #[test]
    fn counts_each_group_and_failures_with_a_fixed_key_set() {
        let handshakes = Handshakes::new();
        handshakes.record(Some(NamedGroup::X25519MLKEM768));
        handshakes.record(Some(NamedGroup::X25519));
        handshakes.record(Some(NamedGroup::X25519));
        handshakes.record(None);
        handshakes.fail();
        let json = handshakes.to_json(Policy::HybridOnly);
        assert_eq!(json["policy"], "hybrid-only");
        assert_eq!(json["controlPlane"], "hybrid-preferred");
        let completed = &json["handshakes"]["completed"];
        assert_eq!(completed["X25519MLKEM768"], 1);
        assert_eq!(completed["X25519"], 2);
        assert_eq!(completed["secp256r1"], 0);
        assert_eq!(completed["other"], 1);
        assert_eq!(completed.as_object().unwrap().len(), GROUP_LABELS.len());
        assert_eq!(json["handshakes"]["failed"], 1);
        assert_eq!(handshakes.counts(), json["handshakes"]);
    }

    #[test]
    fn a_document_names_the_policy_as_the_settings_table_does() {
        for policy in Policy::ALL {
            let parsed: Policy = serde_json::from_value(json!(policy.name())).unwrap();
            assert_eq!(parsed, policy);
            assert_eq!(Policy::ALL[policy.index()], policy);
        }
        assert!(serde_json::from_value::<Policy>(json!("Hybrid-Only")).is_err());
        assert_eq!(Policy::default(), Policy::HybridPreferred);
    }
}
