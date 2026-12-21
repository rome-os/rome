---
"@rome-os/app-runtime": patch
---

Document that `connections.invoke` no longer deduplicates writes by `requestId`, and mark the `duplicate` result and the `request_id_conflict`, `request_in_progress` and `rate_limited` codes as no longer returned.
