## ADDED Requirements

### Requirement: Verify retained-window accuracy and reload safety

The qualification SHALL distinguish accelerated replay from live traffic and isolate client socket reuse during graceful reloads.

#### Scenario: The detail window exceeds the historical row limit

- WHEN captured minute reports are repeated across the retention period
- THEN the dashboard check SHALL reconcile requests, minute categories, latency histograms through their displayed percentiles, previous periods and top APIs with the original detail
- AND report elapsed times and incremental summary storage

#### Scenario: Client sockets span graceful reloads

- WHEN repeated TLS POSTs cross confirmed NGINX worker generations
- THEN the test SHALL compare client outcomes with edge and origin receipts using unique identifiers and no application retries
- AND report connection reuse, duplicates and failures separately from the fresh-connection control
