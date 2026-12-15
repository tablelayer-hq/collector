# Security

Report vulnerabilities privately to the maintainers; do not open a public issue.
The collector's security model: one outbound host, a single egress choke point that
re-validates and logs every request body before sending, Ed25519-signed snapshots, and
a disclosure policy enforced by both the collector and the server. Metric pipelines
compute values in a locked, in-memory DuckDB; the egress choke point refuses any body
that carries a pipeline result, so only the counts-only ledger reaches the server.
Results go only to destinations an admin configured in the install (each kind off by
default), each writer may reach only its configured hosts and never the control plane's,
and Microsoft-cloud destinations must sign in to the licence's tenant (rule R12).
