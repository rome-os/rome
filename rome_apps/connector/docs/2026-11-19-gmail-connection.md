# Rome-managed Gmail

Gmail runs only on Rome's own connection, held by core: its Settings card is
named Gmail, while the connection kind stays `google`. Composio's Gmail toolkit
is removed, so there is no fallback mailbox, and no Gmail drafts, labels,
attachments, Composio tools or Composio event triggers. A grant without Gmail
read permission answers `gmail_not_connected`, and a broken grant
`gmail_connection_broken`; neither switches accounts. New inbox mail reaches
the bus as `provider:event:google.gmail_new_message`, which core publishes
([mail watch](../../../docs/architecture/mail-watch.md)).

Core keeps the Google credential inside its connection Actor, not a shared token
file. It allows only profile, message, thread and history reads. Its separate send action
requires guardian approval for every exact message and uses the existing card.
The card shows From, To, Subject, and Body. Raw MIME, hidden recipients, uploads,
mailbox mutations, and arbitrary Google endpoints are not exposed.

Worker actions share the same approval contract and reach the main process over
the existing IPC service boundary. Tests cover reads and nested approved sends
across that boundary without mocking runAction.

Tests use fake credentials and provider replies. They cover routing, restricted
reads, approval/rejection, duplicate approval handling, and credential renewal.
No real Google consent or mailbox is used. Google stays hidden by default under
SHOW_GOOGLE_OAUTH until verification. Publish the Cloud policy before or with the
scope change, after the core approval implementation is deployed.
