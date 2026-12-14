# Cache evidence

`describeCacheEvidence(describeUsageReceipt(receipt), receipt.inputComparison)` returns two fields, `provider` and `local`.

## Provider

`input`, `cacheRead` and `cacheMiss` sum each available normalized measurement across physical attempts. A number can represent only part of a retry series. `null` represents an unavailable or unrepresentable count. Reported zeros retain their value. Cache writes are part of normalized misses where the provider accounting supports it.

| `status` | Meaning |
| --- | --- |
| `unknown` | No observations of normalized input, reads or misses. |
| `invalid` | An invalid attempt, an overflowing cache count or inconsistent cache accounting. Available observations are retained. |
| `partial` | At least one cache measurement is available, with incomplete coverage across attempts. |
| `no-input` | Complete cache measurements with zero input. |
| `no-hit` | Positive input with complete cache measurements and zero reads. |
| `partial-hit` | Positive input with complete cache measurements and both reads and misses. |
| `all-hit` | Positive input with complete cache measurements and zero misses. |

`hitRate` is a ratio from 0 to 1 for `no-hit`, `partial-hit` and `all-hit`. It is `null` for the other statuses. The ratio uses summed reads over summed normalized input, including all attempts.

## Local

`prefix` is `unknown` when a valid previous input comparison is unavailable, `same` when the compared inputs are equal, `append` when messages extend the previous sequence, or `shorter` when messages are removed from its end. A known change to instructions or tools, or a message mismatch within the shared message range, produces `diverged` and lists the affected components in `changed`. `route` reports `same`, `changed` or `unknown` independently. A route-only change is included in `changed` and preserves the observed input prefix status. An unknown route can accompany a known local message and input comparison.

When a baseline is available, `stableEqualParts` counts matching leading messages and `previousMessages` gives the previous message count. A validated `checkpoint.state` is `first`, `unconfirmed`, `out-of-order`, `unavailable`, `continued` or `restored`. For `continued` and `restored`, optional `checkpoint.elapsedMs` gives the recorded gap in milliseconds. The local comparison covers selected Neo input fields. The provider fields describe measured token usage.
