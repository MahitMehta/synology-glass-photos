//! Limits how hard the app leans on the NAS, by watching how it copes.
//!
//! Concurrency creeps up while answers are quick, halves when they turn slow, and stops
//! altogether for a while after a timeout. A small NAS that is swapping gets worse with every
//! extra request, so waiting is the fastest way to get it back.

use crate::Error;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::future::Future;
use std::rc::Rc;
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::task::spawn_local;
use tokio::time::Instant;

const MAX: f64 = 5.0;
/// Answers slower than this mean the NAS is struggling.
const SLOW: Duration = Duration::from_millis(800);
/// First pause after a timeout. Doubles up to `MAX_PAUSE`.
const PAUSE: Duration = Duration::from_secs(5);
const MAX_PAUSE: Duration = Duration::from_secs(60);

type Waiter = oneshot::Sender<Result<Permit, Error>>;

struct State {
    limit: f64,
    active: usize,
    urgent: VecDeque<Waiter>,
    normal: VecDeque<Waiter>,
    paused_until: Instant,
    failures: u32,
    last_cut: Option<Instant>,
}

#[derive(Clone)]
pub struct Gate(Rc<RefCell<State>>);

/// The right to one request. Frees its place when dropped.
struct Permit(Gate);

impl Drop for Permit {
    fn drop(&mut self) {
        self.0.0.borrow_mut().active -= 1;
        self.0.next();
    }
}

impl Gate {
    pub fn new() -> Self {
        Gate(Rc::new(RefCell::new(State {
            limit: 2.0,
            active: 0,
            urgent: VecDeque::new(),
            normal: VecDeque::new(),
            paused_until: Instant::now(),
            failures: 0,
            last_cut: None,
        })))
    }

    /// Run `work` when there's room. Dropping the returned future only withdraws work that
    /// hasn't started: cancelling a running request would cost the NAS a new connection and
    /// save it nothing.
    pub async fn run<T: 'static>(
        &self,
        urgent: bool,
        work: impl Future<Output = Result<T, Error>> + 'static,
    ) -> Result<T, Error> {
        let permit = self.enter(urgent).await?;
        spawn_local(async move {
            let began = Instant::now();
            let result = work.await;
            match &result {
                // An error from the NAS is still an answer. This means there was none.
                Err(Error::Unreachable(_)) => permit.0.tripped(began),
                _ => permit.0.answered(began),
            }
            result
        })
        .await
        .unwrap_or_else(|e| Err(Error::Unreachable(e.to_string())))
    }

    async fn enter(&self, urgent: bool) -> Result<Permit, Error> {
        let place = {
            let mut s = self.0.borrow_mut();
            if Instant::now() < s.paused_until {
                return Err(Error::Busy);
            }
            if s.active < s.limit as usize {
                s.active += 1;
                None
            } else {
                let (tx, rx) = oneshot::channel();
                if urgent { &mut s.urgent } else { &mut s.normal }.push_back(tx);
                Some(rx)
            }
        };
        match place {
            None => Ok(Permit(self.clone())),
            Some(rx) => rx.await.unwrap_or(Err(Error::Busy)),
        }
    }

    fn answered(&self, began: Instant) {
        let mut s = self.0.borrow_mut();
        let took = began.elapsed();
        s.failures = 0;
        if took > SLOW {
            // One cut per slow spell: ignore requests that began before the last cut.
            if s.last_cut.is_some_and(|t| began < t) {
                return;
            }
            s.last_cut = Some(Instant::now());
            s.limit = (s.limit / 2.0).max(1.0);
        } else if took < SLOW / 2 {
            s.limit = (s.limit + 0.25 / s.limit).min(MAX);
        }
    }

    fn tripped(&self, began: Instant) {
        let dropped: Vec<Waiter> = {
            let mut s = self.0.borrow_mut();
            s.limit = 1.0;
            // Requests that failed together count as one failure.
            if s.last_cut.is_some_and(|t| began < t) {
                return;
            }
            let now = Instant::now();
            s.last_cut = Some(now);
            s.paused_until = now + (PAUSE * 2u32.pow(s.failures.min(8))).min(MAX_PAUSE);
            s.failures += 1;
            let s = &mut *s;
            s.urgent.drain(..).chain(s.normal.drain(..)).collect()
        };
        for w in dropped {
            let _ = w.send(Err(Error::Busy));
        }
    }

    fn next(&self) {
        loop {
            let waiter = {
                let mut s = self.0.borrow_mut();
                if s.active >= s.limit as usize {
                    return;
                }
                let Some(w) = s.urgent.pop_front().or_else(|| s.normal.pop_front()) else {
                    return;
                };
                if w.is_closed() {
                    continue;
                }
                s.active += 1;
                w
            };
            // If the waiter leaves before using it, the permit frees its own place.
            let _ = waiter.send(Ok(Permit(self.clone())));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::task::{LocalSet, yield_now};
    use tokio::time::{advance, sleep};

    async fn take(g: &Gate, ms: u64) -> Result<(), Error> {
        g.run(false, async move {
            sleep(Duration::from_millis(ms)).await;
            Ok(())
        })
        .await
    }

    async fn fail(g: &Gate) {
        let r: Result<(), _> = g.run(false, async { Err(Error::Unreachable("timeout".into())) }).await;
        assert!(r.is_err());
    }

    async fn settle() {
        for _ in 0..20 {
            yield_now().await;
        }
    }

    fn limit(g: &Gate) -> f64 {
        g.0.borrow().limit
    }

    #[tokio::test(start_paused = true)]
    async fn speeds_up_then_backs_off() {
        LocalSet::new()
            .run_until(async {
                let g = Gate::new();
                for _ in 0..300 {
                    take(&g, 50).await.unwrap();
                }
                assert_eq!(limit(&g), 5.0);
                for _ in 0..4 {
                    take(&g, 2000).await.unwrap();
                }
                assert_eq!(limit(&g), 1.0);
            })
            .await
    }

    #[tokio::test(start_paused = true)]
    async fn pauses_longer_each_time_then_recovers() {
        LocalSet::new()
            .run_until(async {
                let g = Gate::new();
                fail(&g).await;
                assert!(matches!(take(&g, 1).await, Err(Error::Busy)));
                advance(Duration::from_millis(5001)).await;
                fail(&g).await;
                advance(Duration::from_millis(5001)).await;
                assert!(matches!(take(&g, 1).await, Err(Error::Busy)));
                advance(Duration::from_millis(5000)).await;
                take(&g, 50).await.unwrap();
            })
            .await
    }

    #[tokio::test(start_paused = true)]
    async fn urgent_goes_first_and_abandoned_work_never_runs() {
        LocalSet::new()
            .run_until(async {
                let g = Gate::new();
                let order = Rc::new(RefCell::new(Vec::new()));
                let job = |name: &'static str, urgent| {
                    let (g, order) = (g.clone(), order.clone());
                    spawn_local(async move {
                        g.run(urgent, async move {
                            order.borrow_mut().push(name);
                            sleep(Duration::from_millis(100)).await;
                            Ok(())
                        })
                        .await
                    })
                };
                let jobs = [job("a", false), job("b", false)];
                settle().await;
                let stale = job("stale", false);
                let rest = [job("c", false), job("view", true)];
                settle().await;
                assert_eq!(*order.borrow(), ["a", "b"]);
                stale.abort();
                for j in jobs.into_iter().chain(rest) {
                    j.await.unwrap().unwrap();
                }
                assert_eq!(order.borrow()[2], "view");
                assert!(!order.borrow().contains(&"stale"));
                assert_eq!(g.0.borrow().active, 0);
            })
            .await
    }

    #[tokio::test(start_paused = true)]
    async fn started_work_finishes_and_frees_its_place() {
        LocalSet::new()
            .run_until(async {
                let g = Gate::new();
                let done = Rc::new(RefCell::new(false));
                let (g2, d2) = (g.clone(), done.clone());
                let caller = spawn_local(async move {
                    g2.run(false, async move {
                        sleep(Duration::from_millis(100)).await;
                        *d2.borrow_mut() = true;
                        Ok(())
                    })
                    .await
                });
                settle().await;
                caller.abort();
                sleep(Duration::from_millis(200)).await;
                assert!(*done.borrow());
                assert_eq!(g.0.borrow().active, 0);
            })
            .await
    }
}
