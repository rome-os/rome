# Relay

The Rome Cloud relay: it drains the requests Rome Cloud's mailbox holds for this instance and hands each to its owner. A request to a named URL goes to the owner the name gives, a kind of connection or an app (`router.ts`); a request to the mailbox's URL with no name is still routed by its headers. The design is issue #3322.

The drainer asks the mailbox at connect to send requests one at a time per path, and answers each by its id: taken, rejected, not yet or failed (`drainer.ts`). Rome Cloud keeps a request answered not yet or failed and sends it again later, so Rome keeps nothing. A relay that predates this sends events instead, which the drainer acknowledges in order as before.
