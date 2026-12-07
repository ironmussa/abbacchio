//! Per-client rate limit. Mirrors `packages/api/src/middleware/rate-limiter.ts`:
//! each client gets `max_requests` tokens, refilled in whole windows.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

struct Bucket {
    tokens: i64,
    last_refill: i64,
}

#[derive(Default)]
struct Buckets {
    by_key: HashMap<String, Bucket>,
    /// Keys in the order they were first seen, to evict the oldest at the cap.
    order: VecDeque<String>,
    last_cleanup: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Allowed { remaining: i64 },
    Limited { retry_after_secs: i64 },
}

pub struct RateLimiter {
    window_ms: i64,
    pub max_requests: i64,
    /// Distinct clients tracked at most, so varying the identity cannot grow memory without bound.
    max_buckets: usize,
    buckets: Mutex<Buckets>,
}

impl RateLimiter {
    pub fn new(window_ms: i64, max_requests: i64, max_buckets: usize) -> Self {
        RateLimiter {
            window_ms: window_ms.max(1),
            max_requests,
            max_buckets: max_buckets.max(1),
            buckets: Mutex::new(Buckets::default()),
        }
    }

    /// Take one token for `key` at time `now` (milliseconds).
    pub fn check(&self, key: &str, now: i64) -> Decision {
        let mut buckets = self.buckets.lock().unwrap();

        if now - buckets.last_cleanup >= self.window_ms {
            self.forget_idle(&mut buckets, now);
        }

        if !buckets.by_key.contains_key(key) {
            while buckets.by_key.len() >= self.max_buckets {
                match buckets.order.pop_front() {
                    Some(oldest) => buckets.by_key.remove(&oldest),
                    None => break,
                };
            }

            let remaining = self.max_requests - 1;

            buckets.by_key.insert(
                key.to_owned(),
                Bucket {
                    tokens: remaining,
                    last_refill: now,
                },
            );
            buckets.order.push_back(key.to_owned());

            return Decision::Allowed { remaining };
        }

        let bucket = buckets.by_key.get_mut(key).expect("bucket exists");
        let refill = (now - bucket.last_refill) / self.window_ms * self.max_requests;

        if refill > 0 {
            bucket.tokens = self.max_requests.min(bucket.tokens + refill);
            bucket.last_refill = now;
        }

        if bucket.tokens > 0 {
            bucket.tokens -= 1;

            return Decision::Allowed {
                remaining: bucket.tokens,
            };
        }

        let wait_ms = (self.window_ms - (now - bucket.last_refill)).max(0);

        Decision::Limited {
            retry_after_secs: (wait_ms + 999) / 1000,
        }
    }

    /// Drop the clients not seen for two windows.
    fn forget_idle(&self, buckets: &mut Buckets, now: i64) {
        let cutoff = now - self.window_ms * 2;
        let Buckets {
            by_key,
            order,
            last_cleanup,
        } = buckets;

        by_key.retain(|_, bucket| bucket.last_refill >= cutoff);
        order.retain(|key| by_key.contains_key(key));
        *last_cleanup = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_max_requests_per_window_then_limits_until_it_refills() {
        let limiter = RateLimiter::new(60_000, 3, 100);

        assert_eq!(limiter.check("a", 0), Decision::Allowed { remaining: 2 });
        assert_eq!(limiter.check("a", 10), Decision::Allowed { remaining: 1 });
        assert_eq!(limiter.check("a", 20), Decision::Allowed { remaining: 0 });
        assert_eq!(limiter.check("a", 30_000), Decision::Limited { retry_after_secs: 30 });
        assert_eq!(limiter.check("b", 30_000), Decision::Allowed { remaining: 2 });
        assert_eq!(limiter.check("a", 60_000), Decision::Allowed { remaining: 2 });
    }

    #[test]
    fn evicts_the_oldest_client_at_the_bucket_cap() {
        let limiter = RateLimiter::new(60_000, 1, 2);

        limiter.check("a", 0);
        limiter.check("b", 1);
        limiter.check("c", 2);

        // "a" was evicted, so it starts a fresh bucket; "c" is still out of tokens.
        assert_eq!(limiter.check("a", 3), Decision::Allowed { remaining: 0 });
        assert!(matches!(limiter.check("c", 4), Decision::Limited { .. }));
    }

    #[test]
    fn forgets_clients_idle_for_two_windows() {
        let limiter = RateLimiter::new(1_000, 1, 100);

        limiter.check("a", 0);
        limiter.check("b", 2_500);

        assert_eq!(limiter.buckets.lock().unwrap().by_key.len(), 1);
    }
}
