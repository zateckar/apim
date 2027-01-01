//! The addresses of the names this gateway connects to, with the last known ones for when DNS does not answer.
//!
//! An answer is used for five seconds, so a backend that closes its connections does not cost a lookup for each, and
//! one that moves is followed almost at once. The resolver does not say how long its answer is good for. After that
//! a new connection asks DNS again. But a DNS service that says nothing for three seconds cost 42 calls to a backend
//! that was well: each waited for it until its own deadline (soak, 2026-12-29). An address DNS gave within the last
//! hour is used instead when it does not answer in time or fails.
//! A name DNS says is not there is not reached at its old address: that may be somebody else's by now.
use std::{
    collections::HashMap,
    future::Future,
    io,
    net::SocketAddr,
    pin::Pin,
    sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError},
    task::{Context, Poll},
    time::Duration,
};

use hyper_util::client::legacy::connect::dns::Name;
use tokio::{sync::watch, time::Instant};

/// How long an answer is used without asking again.
const FRESH: Duration = Duration::from_secs(5);
/// How long a lookup is waited for while an earlier answer is at hand.
const PATIENCE: Duration = Duration::from_millis(500);
/// How long an answer may stand in for one DNS does not give.
const KEEP: Duration = Duration::from_secs(3600);
/// A lookup that has run this long is not joined any more: the C library may sit on a lost packet for ten seconds
/// after DNS is well again.
const ASK_AGAIN: Duration = Duration::from_secs(2);
/// Names come from the configuration, so there are few. Past this many the ones too old to be used are dropped.
const MANY: usize = 1024;

type Addresses = Arc<[SocketAddr]>;
type Answer = Result<Addresses, Arc<io::Error>>;
type Lookup = Pin<Box<dyn Future<Output = io::Result<Vec<SocketAddr>>> + Send>>;

#[derive(Default)]
struct Known {
    found: Option<(Addresses, Instant)>,
    /// The lookup under way, for every connection that needs this name meanwhile.
    asking: Option<(Instant, watch::Receiver<Option<Answer>>)>,
    /// The log has said that the last known address is in use.
    told: bool,
}

struct Table {
    known: Mutex<HashMap<String, Known>>,
    ask: Box<dyn Fn(String) -> Lookup + Send + Sync>,
}

/// The resolver of every connector. One table for the process: clients are built anew with each configuration.
#[derive(Clone)]
pub struct Names(Arc<Table>);

impl Names {
    pub fn shared() -> Self {
        static SHARED: LazyLock<Names> = LazyLock::new(|| {
            Names::new(|name| {
                Box::pin(async move {
                    let found = tokio::net::lookup_host((name.as_str(), 0)).await?;
                    Ok(found.collect())
                })
            })
        });
        SHARED.clone()
    }

    fn new(ask: impl Fn(String) -> Lookup + Send + Sync + 'static) -> Self {
        Self(Arc::new(Table {
            known: Mutex::default(),
            ask: Box::new(ask),
        }))
    }

    fn known(&self) -> MutexGuard<'_, HashMap<String, Known>> {
        self.0.known.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn find(self, name: String) -> io::Result<Addresses> {
        let (since, mut asking, last) = {
            let mut known = self.known();
            let entry = known.entry(name.clone()).or_default();
            if let Some((found, at)) = &entry.found
                && at.elapsed() < FRESH
            {
                return Ok(found.clone());
            }
            let under_way = entry
                .asking
                .clone()
                .filter(|(since, _)| since.elapsed() < ASK_AGAIN);
            let (since, asking) = under_way.unwrap_or_else(|| {
                let started = (Instant::now(), self.start(name.clone()));
                entry.asking = Some(started.clone());
                started
            });
            let last = entry
                .found
                .as_ref()
                .filter(|(_, at)| at.elapsed() < KEEP)
                .map(|(found, _)| found.clone());
            (since, asking, last)
        };
        let answer = async {
            match asking.wait_for(Option::is_some).await.as_deref() {
                Ok(Some(answer)) => answer.clone(),
                _ => Err(Arc::new(io::Error::other("the lookup was given up"))),
            }
        };
        let Some(last) = last else {
            return answer.await.map_err(told);
        };
        let failure = match tokio::time::timeout_at(since + PATIENCE, answer).await {
            Ok(Ok(found)) => return Ok(found),
            Ok(Err(error)) if is_gone(&error) => return Err(told(error)),
            Ok(Err(error)) => error.to_string(),
            Err(_) => "no answer yet".to_owned(),
        };
        if let Some(entry) = self.known().get_mut(&name)
            && !std::mem::replace(&mut entry.told, true)
        {
            say!("DNS did not resolve {name} ({failure}); its last known address is used");
        }
        Ok(last)
    }

    /// Runs on after the connection that began it has given up, so the next one finds the answer.
    fn start(&self, name: String) -> watch::Receiver<Option<Answer>> {
        let (sender, receiver) = watch::channel(None);
        let lookup = (self.0.ask)(name.clone());
        let names = self.clone();
        let own = receiver.clone();
        tokio::spawn(async move {
            let answer = match lookup.await {
                Ok(found) if found.is_empty() => {
                    Err(Arc::new(io::Error::other("DNS gave no address")))
                }
                Ok(found) => Ok(Addresses::from(found)),
                Err(error) => Err(Arc::new(error)),
            };
            names.learn(&name, &answer, &own);
            sender.send_replace(Some(answer));
        });
        receiver
    }

    fn learn(&self, name: &str, answer: &Answer, own: &watch::Receiver<Option<Answer>>) {
        let mut known = self.known();
        let entry = known.entry(name.to_owned()).or_default();
        if entry
            .asking
            .as_ref()
            .is_some_and(|(_, asking)| asking.same_channel(own))
        {
            entry.asking = None;
        }
        match answer {
            Ok(found) => {
                entry.found = Some((found.clone(), Instant::now()));
                if std::mem::take(&mut entry.told) {
                    say!("DNS resolves {name} again");
                }
            }
            Err(error) if is_gone(error) => entry.found = None,
            Err(_) => {}
        }
        if entry.found.is_none() && entry.asking.is_none() {
            known.remove(name);
        }
        if known.len() > MANY {
            known.retain(|_, entry| {
                entry.asking.is_some()
                    || entry
                        .found
                        .as_ref()
                        .is_some_and(|(_, at)| at.elapsed() < KEEP)
            });
        }
    }
}

/// DNS answered, and the answer is that there is no such name or no address for it. The standard library passes on
/// the C library's words (`gai_strerror`) and not its code.
fn is_gone(error: &io::Error) -> bool {
    let words = error.to_string();
    [
        "Name or service not known",
        "No address associated with hostname",
    ]
    .iter()
    .any(|gone| words.contains(gone))
}

fn told(error: Arc<io::Error>) -> io::Error {
    io::Error::new(error.kind(), error.to_string())
}

impl tower_service::Service<Name> for Names {
    type Response = std::vec::IntoIter<SocketAddr>;
    type Error = io::Error;
    type Future = Pin<Box<dyn Future<Output = io::Result<Self::Response>> + Send>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, name: Name) -> Self::Future {
        let finding = self.clone().find(name.as_str().to_owned());
        Box::pin(async move { Ok(finding.await?.to_vec().into_iter()) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

    /// What DNS does next, and how often it was asked.
    #[derive(Clone)]
    enum Dns {
        Gives(u8),
        Fails(&'static str),
        Hangs,
    }

    fn table() -> (Names, Arc<Mutex<Dns>>, Arc<AtomicUsize>) {
        let (dns, asked) = (Arc::new(Mutex::new(Dns::Gives(1))), Arc::default());
        let (state, count): (_, Arc<AtomicUsize>) = (dns.clone(), Arc::clone(&asked));
        let names = Names::new(move |_| {
            count.fetch_add(1, Relaxed);
            let now = state.lock().unwrap().clone();
            Box::pin(async move {
                match now {
                    Dns::Gives(last) => Ok(vec![SocketAddr::from(([10, 0, 0, last], 0))]),
                    Dns::Fails(words) => Err(io::Error::other(words)),
                    Dns::Hangs => std::future::pending().await,
                }
            })
        });
        (names, dns, asked)
    }

    async fn find(names: &Names) -> Result<u8, String> {
        match names.clone().find("backend.test".into()).await {
            Ok(found) => match found[0].ip() {
                std::net::IpAddr::V4(ip) => Ok(ip.octets()[3]),
                std::net::IpAddr::V6(_) => unreachable!(),
            },
            Err(error) => Err(error.to_string()),
        }
    }

    const FAILS: Dns =
        Dns::Fails("failed to lookup address information: Temporary failure in name resolution");
    const GONE: Dns = Dns::Fails("failed to lookup address information: Name or service not known");

    #[tokio::test(start_paused = true)]
    async fn an_answer_is_used_for_five_seconds_and_then_a_name_that_moved_is_followed() {
        let (names, dns, asked) = table();
        assert_eq!(find(&names).await, Ok(1));
        *dns.lock().unwrap() = Dns::Gives(2);
        tokio::time::sleep(FRESH - Duration::from_millis(1)).await;
        assert_eq!(find(&names).await, Ok(1));
        assert_eq!(asked.load(Relaxed), 1);
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert_eq!(find(&names).await, Ok(2));
        assert_eq!(asked.load(Relaxed), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn the_last_address_stands_in_while_dns_fails_or_is_silent() {
        let (names, dns, _) = table();
        assert_eq!(find(&names).await, Ok(1));
        tokio::time::sleep(FRESH).await;
        *dns.lock().unwrap() = FAILS;
        assert_eq!(find(&names).await, Ok(1));
        *dns.lock().unwrap() = Dns::Hangs;
        let started = Instant::now();
        assert_eq!(find(&names).await, Ok(1));
        assert_eq!(started.elapsed().as_millis() / 10, 50);
        // Nobody waits for the same silence twice.
        let started = Instant::now();
        assert_eq!(find(&names).await, Ok(1));
        assert!(started.elapsed() < Duration::from_millis(10));
        // And one that hangs is not waited for after DNS is well.
        tokio::time::sleep(ASK_AGAIN).await;
        *dns.lock().unwrap() = Dns::Gives(3);
        assert_eq!(find(&names).await, Ok(3));
    }

    #[tokio::test(start_paused = true)]
    async fn a_name_that_is_gone_is_not_reached_at_its_old_address() {
        let (names, dns, _) = table();
        assert_eq!(find(&names).await, Ok(1));
        tokio::time::sleep(FRESH).await;
        *dns.lock().unwrap() = GONE;
        assert!(find(&names).await.unwrap_err().contains("not known"));
        *dns.lock().unwrap() = FAILS;
        assert!(find(&names).await.unwrap_err().contains("Temporary"));
        assert!(names.known().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_address_stands_in_for_an_hour_and_no_longer() {
        let (names, dns, _) = table();
        assert_eq!(find(&names).await, Ok(1));
        *dns.lock().unwrap() = FAILS;
        tokio::time::sleep(KEEP - Duration::from_secs(1)).await;
        assert_eq!(find(&names).await, Ok(1));
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(find(&names).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn connections_at_the_same_time_share_one_lookup() {
        let (names, _, asked) = table();
        let found = tokio::join!(find(&names), find(&names), find(&names));
        assert_eq!(found, (Ok(1), Ok(1), Ok(1)));
        assert_eq!(asked.load(Relaxed), 1);
    }

    /// The words `is_gone` looks for are the C library's own: `.invalid` never exists (RFC 6761).
    #[tokio::test]
    async fn the_c_library_words_for_a_missing_name_are_known() {
        let error = Names::shared().find("missing.invalid".into()).await;
        let error = error.unwrap_err();
        // Without any DNS service the lookup fails for another reason, and there is nothing to compare.
        assert!(is_gone(&error) || error.to_string().contains("Temporary failure"));
    }
}
