# Security policy

## Supported versions

Mediarr is pre-1.0. Security fixes are made on the current development line; older snapshots do not
receive separate backports unless a release note says otherwise.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability and do not include real credentials,
private library data or production logs in a report. Use the private security-reporting channel
published by the repository owner. If no private channel is visible, contact a maintainer privately
through the forge profile and ask for the current security address before sharing details.

Include the affected revision, deployment shape, impact, reproduction steps using synthetic data and
any suggested mitigation. We will acknowledge a usable report, coordinate validation and agree on a
responsible disclosure timeline. Never test against systems you do not own or have permission to test.

## Deployment expectations

Keep Mediarr behind an HTTPS reverse proxy for non-loopback access, protect `/config`, use a unique
bootstrap token for first setup, keep private-host exceptions narrow, and never expose deployment
runners or a Docker socket to untrusted pull requests.
