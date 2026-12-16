//! Anonymous diagnostics on the immutable activated snapshot. No request dispatch or credentials.
use crate::{config::Snapshot, policies};
use hyper::{HeaderMap, Method};
use serde::Deserialize;
use std::net::IpAddr;

#[derive(Deserialize)]
pub struct Simulation {
    pub id: String,
    resource: String,
    host: String,
    path: String,
    method: String,
    ip: IpAddr,
}

impl Simulation {
    pub fn evaluate(&self, snapshot: &Snapshot) -> &'static str {
        let Some(route) = snapshot.route(&self.host, &self.path) else {
            return "route";
        };
        let Ok(rules) = &route.rules else {
            return "unsupported";
        };
        if rules.resource_id != self.resource {
            return "route";
        }
        let admission = &rules.admission;
        if !admission.allow.is_empty() && !policies::in_networks(self.ip, &admission.allow) {
            return "network";
        }
        if let Some(key) = &rules.subscription_key
            && key.authorize(&HeaderMap::new(), None, snapshot).is_err()
        {
            return "subscription";
        }
        if admission.basic.is_some()
            || admission.mtls.is_some()
            || admission.jwt.is_some()
            || admission.introspection.is_some()
        {
            return "identity";
        }
        if !admission.preconditions.is_empty() {
            return "preconditions";
        }
        let Ok(method) = self.method.parse::<Method>() else {
            return "unsupported";
        };
        let suffix = if route.base == "/" {
            &self.path
        } else {
            &self.path[route.base.len()..]
        };
        let suffix = if suffix.is_empty() { "/" } else { suffix };
        if rules.operation(&method, suffix).is_none() {
            return "operation";
        }
        "partial"
    }
}
