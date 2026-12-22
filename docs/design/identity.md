# Identity

## Purpose

Identity keeps a record of the identities that Rome knows, such as people, and it associates external identities with them.

## Concepts

Rome knows a **person** by a record of its own: an id that Rome gave, a name and a picture. Outside Rome, the same person is an **account** on each platform that they use, such as a Telegram account, a Slack account or an email address. Identity records which account **belongs to** which person, so that Rome can ask who is behind an account.

An account that Identity has no record for belongs to **nobody**. To prove that an account belongs to a person, Rome uses an **account code**. Rome shows a unique account code to the person while they are signed in, and the person sends it to Rome from the account. Identity then records that the account belongs to the person. An account on Rome's own Discord bot or Slack app, or a GitHub account, needs no code: the signed-in person approves on the platform's own page that Rome may read which account is theirs, and Identity records the account the platform names.

| Word | What it is |
| --- | --- |
| Person | Someone Rome knows, such as the guardian or a person the guardian invited. Rome names a person by an id of its own, and the person has a name and a picture when Rome has them. |
| Account | One identity on one platform, named by the platform and the platform's own id for it, such as a Telegram account. The same id on two platforms is two accounts. |
| Belongs to | An account belongs to a person when Identity has recorded that this person is behind it. It is the person's own account, or an account that acts for them, such as a Discord webhook that posts for them. A person can have many accounts. |
| Nobody | What Identity answers for an account that it has no record for, such as a stranger who writes to Rome's Telegram bot. |
| Account code | A short code that Rome shows to a signed-in person. When the person sends it to Rome from an account, that account becomes theirs. A member sends their code to Rome's Telegram bot, and from then on their Telegram account belongs to them. |

## Constraints

- **An account belongs to at most one person.** A person can have many accounts, and an account never has two persons. Case: a Telegram account belongs to Mei. Recording it as Lin's is refused, and it still belongs to Mei.
- **Identity records an account as a person's only when someone Rome trusts has shown that it is theirs.** The person proved it with an account code, Discord, Slack or GitHub named it after the person approved on its page, Rome Cloud verified it at sign-in, or the guardian said so. Case: a Telegram account with the same name and picture as a member belongs to nobody until the member sends a code from it.

## Behavior at the edges

1. **It answers which person an account belongs to, and which accounts belong to a person.** For an account that it has no record for, it answers nobody. That is an answer and not an error, and it makes no person for the account.
2. **It refuses to record an account as a person's when the account already belongs to another person.** The refusal says which account it was. Nothing is written. When a new person is made with several accounts and one of them belongs to someone, the person is not made. Recording an account again for the person it belongs to changes nothing.
3. **A person's id never changes.** It stays when the name, the picture or the accounts change, and no other person gets it later. No test checks it.
4. **Capital letters and spaces do not make an email address another account.** Case: "Mei@Example.com " and "mei@example.com" are the same account.
5. **When a person is deleted, their accounts belong to nobody.** The person's account code stops working too.
6. **An account code works once, for a short time, and only for the person it was shown to.** A new code replaces the person's earlier one. The first try to use a code uses it up, also when that try is refused. A code can also be used up on purpose, without adding an account. Case: a member posts their code in a group chat by mistake. The code is used up, so nobody who read it there can add an account with it.
7. **An account code adds only an account on a platform that a connection hears.** It never adds an address that a person signs in with. Case: a code sent in a mail from mei@example.com adds nothing, and the code is used up.

## What it uses

Identity uses no other part of Rome. The common layer that every part uses, such as storage, is not listed.

## Design decisions

### Chosen

- **Two accounts exist for one email address: one for signing in, and one as the sender of a mail.** Rome Cloud verified the first. The second is what a mail says about itself, and anyone can write any address there, so it must never count as a sign-in. Case: Mei signs in with mei@example.com. A mail whose sender line says mei@example.com is another account, and it signs nobody in.

### Decided against

- **A role on a person.** Identity would then answer two questions, and every part that only asks who is behind an account would depend on roles.
- **Rome Cloud's own id for a user as the account of a sign-in, in place of the email address.** A person can be invited by email address before that person has signed in, and Rome Cloud's id is known only at sign-in. Rome would need one more step that joins the invited address to the id, and an exception for the guardian.

### Accepted limits

- **An email address that passes to someone else still belongs to the same person in Rome.** It stays so until that person is removed. Case: a member leaves their company, and the company gives the address to a new employee. The new employee signs in to Rome as that member.
- **A new sign-in address belongs to nobody, also when a known person moved to it.** The guardian must invite the person again.
- **An account code proves only that the sender had the code.** Case: Mei gives her code to Lin, and Lin sends it from Lin's Telegram account. That account is then recorded as Mei's.
