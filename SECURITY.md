# Security

Report vulnerabilities privately to the maintainers; do not open a public issue.
The collector's security model: one outbound host, a single egress choke point that
re-validates and logs every request body before sending, Ed25519-signed snapshots, and
a disclosure policy enforced by both the collector and the server.
