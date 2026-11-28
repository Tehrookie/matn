# Security and contributions

The Web UI can start an Owner session for a caller who can reach it. Use this release on a trusted single-owner host with the published ports bound to loopback. Use an SSH tunnel for remote access. Generate distinct database, client and token secrets before starting the services. Keep provider keys and backups private.

To report a vulnerability, use **Security → Report a vulnerability** on this repository. If the form is unavailable, open an issue requesting a private contact channel and wait for the maintainer before sharing details.

Use synthetic inputs for issues and pull requests. Keep real documents, recordings, transcripts, tokens, credentials, database dumps, Docker images and raw acceptance reports out of submissions.

The frozen runtime contains older document, media and image parsers with published security advisories. For a server trial, use synthetic inputs or files you trust and keep network access restricted. Updating the runtime requires a new digest and an independent acceptance run.
