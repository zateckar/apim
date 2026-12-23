## Why

One verified hour at 420 calls per second used 604,524,544 bytes of metrics database before WAL. Repeated string keys, indexes and mostly empty histogram arrays dominate.

## What Changes

Compact the independent metrics file, keep dashboard precision, allow older API history separately and verify savings under the same traffic.
