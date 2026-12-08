//! Key-exchange policy for every TLS leg: direct ingress, backend origins and the control plane.
//!
//! `APIM_RUST_TLS_KEY_EXCHANGE` chooses the groups a leg offers (as a client) or accepts (as a
//! server). One variable covers all three legs so that one answer describes the whole gateway.
//! X25519MLKEM768 is a hybrid of X25519 and ML-KEM-768 (FIPS 203): a recorded handshake stays
//! confidential against a future quantum computer, and the X25519 half keeps it as strong as
//! X25519 is today. It exists only in TLS 1.3.
//!
//! Every provider is built here and passed to rustls explicitly. Nothing falls back to a
//! process-wide default, so a leg cannot quietly negotiate a group the policy excludes.

use crate::BoxError;
use rustls::{
    NamedGroup,
    crypto::{CryptoProvider, SupportedKxGroup, aws_lc_rs, aws_lc_rs::kx_group},
};
use serde_json::{Value, json};
use std::{
    env,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
};

pub const VARIABLE: &str = "APIM_RUST_TLS_KEY_EXCHANGE";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    /// X25519MLKEM768 first, then the classical groups for peers that do not speak it. The default.
    HybridPreferred,
    /// The classical groups only. For a peer or a build that cannot take the larger hybrid share.
    Classical,
    /// X25519MLKEM768 only. A peer without it fails the handshake instead of being downgraded.
    HybridOnly,
}

impl Policy {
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
            Self::HybridPreferred => vec![
                kx_group::X25519MLKEM768,
                kx_group::X25519,
                kx_group::SECP256R1,
                kx_group::SECP384R1,
            ],
            Self::Classical => vec![kx_group::X25519, kx_group::SECP256R1, kx_group::SECP384R1],
            Self::HybridOnly => vec![kx_group::X25519MLKEM768],
        }
    }

    /// The aws-lc-rs provider with this policy's key-exchange groups in preference order. Its
    /// cipher suites and signature algorithms are unchanged from rustls' default.
    pub fn provider(self) -> Arc<CryptoProvider> {
        let mut provider = aws_lc_rs::default_provider();
        provider.kx_groups = self.groups();
        Arc::new(provider)
    }
}

static ACTIVE: OnceLock<Policy> = OnceLock::new();

/// Reads `APIM_RUST_TLS_KEY_EXCHANGE`. An unset variable is the default; an unknown value or one
/// that is not UTF-8 fails startup rather than falling back.
pub fn from_env() -> Result<Policy, BoxError> {
    // The name is spelled out here, not taken from `VARIABLE`, so the compose contract test can
    // find the read; it checks the literal in the source.
    match env::var("APIM_RUST_TLS_KEY_EXCHANGE") {
        Ok(value) => Ok(Policy::parse(&value)?),
        Err(env::VarError::NotPresent) => Ok(Policy::HybridPreferred),
        Err(env::VarError::NotUnicode(_)) => {
            Err(format!("{VARIABLE} must be valid UTF-8 and name a key-exchange policy").into())
        }
    }
}

/// Fixes the policy for the process. Called once at startup, before any TLS leg is built.
pub fn activate(policy: Policy) {
    ACTIVE
        .set(policy)
        .expect("the key-exchange policy is set once, at startup");
}

/// The policy in force: the startup value, or the default when nothing was activated (tests).
pub fn active() -> Policy {
    ACTIVE.get().copied().unwrap_or(Policy::HybridPreferred)
}

/// Labels for the groups the gateway reports, in the order the counters are kept. `other` holds
/// any group the policy could not have offered, so the set of keys stays fixed.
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
/// complete. A fixed set of counters, so a client cannot grow it.
pub struct Handshakes {
    policy: Policy,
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
            policy: active(),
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

    pub fn to_json(&self) -> Value {
        let completed: serde_json::Map<String, Value> = GROUP_LABELS
            .iter()
            .zip(&self.completed)
            .map(|(label, count)| ((*label).to_owned(), json!(count.load(Relaxed))))
            .collect();
        json!({
            "policy": self.policy.name(),
            "handshakes": {"completed": completed, "failed": self.failed.load(Relaxed)},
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
    fn counts_each_group_and_failures_with_a_fixed_key_set() {
        let handshakes = Handshakes::new();
        handshakes.record(Some(NamedGroup::X25519MLKEM768));
        handshakes.record(Some(NamedGroup::X25519));
        handshakes.record(Some(NamedGroup::X25519));
        handshakes.record(None);
        handshakes.fail();
        let json = handshakes.to_json();
        let completed = &json["handshakes"]["completed"];
        assert_eq!(completed["X25519MLKEM768"], 1);
        assert_eq!(completed["X25519"], 2);
        assert_eq!(completed["secp256r1"], 0);
        assert_eq!(completed["other"], 1);
        assert_eq!(completed.as_object().unwrap().len(), GROUP_LABELS.len());
        assert_eq!(json["handshakes"]["failed"], 1);
    }
}
