## Why

With 420 requests per second, the first 200,000 series cover only part of an hour. An earlier direct client also saw a socket close while a gateway left the load balancer.

## What Changes

Serve exact retained traffic through bounded aggregation, verify the real 48-hour replay and isolate keep-alive reuse during graceful NGINX replacement.
