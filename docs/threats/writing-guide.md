# How to write a threat model

Read this before writing or changing a threat model in this folder. A reader of a threat model reads only "Words to know".

## Words to know

- **Attacker**: a person who tries to make the product do what its users do not want. "Safe" always means safe against a named attacker.
- **Asset**: something worth protecting, such as who a user is, or who controls an account.
- **Six kinds of harm (STRIDE)**: pretending to be someone else (spoofing), changing something (tampering), denying one did something (repudiation), seeing what one should not (information disclosure), making the product unusable (denial of service), doing what one has no right to do (elevation of privilege).
- **Trust boundary**: a place where something comes from a party the product does not trust. It is checked before use.
- **Authentication and authorization**: proving who someone is, and deciding what they may do. Two questions, which two parties may answer.
- **Trust assumption**: something the product relies on and does not check. Every defense that rests on it falls when it stops being true.
- **Response**: what we do about a threat: **mitigate** (make it hard or impossible), **eliminate** (remove what causes it), **transfer** (make another party responsible), or **accept** (let it stay, with a reason).

## What a threat model covers

**One threat model covers one thing an attacker sees as one**, such as signing in, or sharing a file. It is named after that thing.

**A reader can answer one question from it alone: can this bad thing still happen, and why?** Test it on someone who was not in the discussion.

## Attackers

**Write an attacker by what they can do, not by a category.**

> Prefer: "The admin of another workspace. Sees everything their workspace receives, and can post its link anywhere."
> Over: "External attacker."

**Say whom the product does not defend against.** A reader then knows the edge of every defense.

## Trust assumptions

**Write each one as a sentence that can turn false.** Where another system keeps the assumption, its own docs state it too.

## Threats

**Each threat is a short story: who, what they do, what happens, what is lost.** The expert term goes in brackets at the end, for searching.

> Prefer: "A member sends you the last link of their own sign-in. You open it, and you work under their name while they watch (login CSRF)."
> Over: "Login CSRF on the member callback."

**Each threat has one response, and says what the defense stops, not how.** How it is built is in the components and the code. Why this defense was chosen over another is in the design decisions.

**An accepted threat says who decided, on which date, why, and when to look again.**

**A defense the code does not have yet ends with "Not yet true".**

**A number is never used again.** A threat that stops applying is removed, and its number stays unused.

## Template

```markdown
# Threat model: <the thing attacked>

<One sentence: what this covers.>

## Attackers

- **A1. <Who>.** <What they can do.>

Not defended against: <whom, and why>.

## Trust assumptions

- **S1.** <A sentence that can turn false.>

## Threats

- **T1. <The harm, as a title>.** <The story.> **<Mitigate | Eliminate | Transfer | Accept>:** <what the defense stops; for accept: why, who decided on which date, when to look again>.
```
