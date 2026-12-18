#!/usr/bin/env bash
# Run from a trusted checkout after opening a PR. GitHub alone performs the merge.
set -euo pipefail
[[ $# == 1 && $1 =~ ^[1-9][0-9]*$ ]] || {
  echo "Usage: $0 PR_NUMBER" >&2
  exit 2
}

command -v jq >/dev/null || {
  echo "jq is required. Run nix develop." >&2
  exit 1
}

result=$(gh api graphql -F n="$1" -f query='
query($n:Int!) {
  viewer { login }
  repository(owner:"rome-os",name:"rome") {
    autoMergeAllowed squashMergeAllowed
    pullRequest(number:$n) {
      id state author { login } headRepository { nameWithOwner } baseRefName
      isDraft headRefOid viewerCanEnableAutoMerge autoMergeRequest { enabledAt }
      timelineItems(last:1,itemTypes:[AUTO_MERGE_DISABLED_EVENT]) { nodes { __typename } }
      commits(last:1) { nodes { commit { oid statusCheckRollup {
        contexts(first:100) { pageInfo { hasNextPage } nodes {
          ... on CheckRun {
            name conclusion isRequired(pullRequestNumber:$n)
            checkSuite { workflowRun { workflow { databaseId } } }
          }
        } }
      } } } }
    }
  }
}')

# A skipped check counts as green on GitHub. A teammate's skip must never
# stand in for this author's gate on a shared commit.
if ! jq -e '
  .data | .repository as $repo | $repo.pullRequest as $pr |
  $pr.commits.nodes[0].commit as $commit | $commit.statusCheckRollup.contexts as $checks |
  .viewer.login == "zhangfand" and $pr.author.login == "zhangfand" and
  $pr.headRepository.nameWithOwner == "rome-os/rome" and $pr.baseRefName == "main" and
  $repo.autoMergeAllowed and $repo.squashMergeAllowed and $pr.viewerCanEnableAutoMerge and
  $pr.state == "OPEN" and $pr.isDraft == false and $pr.autoMergeRequest == null and
  $pr.timelineItems.nodes == [] and
  $pr.headRefOid == $commit.oid and $checks.pageInfo.hasNextPage == false and
  ([$checks.nodes[] | select(.name == "merge-gate")] |
    length == 1 and .[0].isRequired and
    .[0].checkSuite.workflowRun.workflow.databaseId == 457616143 and
    .[0].conclusion != "SKIPPED" and .[0].conclusion != "NEUTRAL")
' <<<"$result" >/dev/null; then
  echo "No request. Check the trial author, repository settings and required merge-gate run."
  exit 0
fi

# A PR can change a workflow while keeping its name and ID. Only an active
# workflow rule pinned to the trusted branch selects the file outside the PR.
rules=$(gh api repos/rome-os/rome/rules/branches/main)
if ! jq -e '
  any(.[] | select(.type == "workflows") | .parameters.workflows[];
    .repository_id == 1343438200 and .path == ".github/workflows/merge-gate.yml" and
    .ref == "refs/heads/main" and .sha == null)
' <<<"$rules" >/dev/null; then
  echo "No request. The active rules must require merge-gate.yml from rome-os/rome main."
  exit 0
fi

# gh pr merge --auto can merge immediately if no rule blocks the PR.
gh api graphql -f id="$(jq -er '.data.repository.pullRequest.id' <<<"$result")" \
  -f sha="$(jq -er '.data.repository.pullRequest.headRefOid' <<<"$result")" -f query='
mutation($id:ID!, $sha:GitObjectID!) {
  enablePullRequestAutoMerge(input:{pullRequestId:$id,expectedHeadOid:$sha,mergeMethod:SQUASH}) {
    pullRequest { number autoMergeRequest { enabledAt } }
  }
}'
