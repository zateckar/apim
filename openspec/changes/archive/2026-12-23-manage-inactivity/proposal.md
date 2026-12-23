# Change: Manage API and subscription inactivity

## Why

Short-lived traffic charts cannot establish that an API or a consumer relationship has gone unused for months.

## What Changes

Journal admissions in the gateway and acknowledge dedicated usage in the control plane. Retain use evidence, expose an inventory, warn and suspend with opt-in enforcement, and require explicit administrator action after final notice. Preserve independent recovery for publishers and consumers. Require a fresh post-grace round on every replica and reverse suspensions on verified late use when safe.

## Impact

Gateway poll ingestion, control storage, configuration projection, Mail, portal and formal lifecycle checks. No change to the gateway document format.
