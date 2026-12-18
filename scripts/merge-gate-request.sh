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

read_gate() {
  local result
  # GraphQL variables must reach GitHub unchanged.
  # shellcheck disable=SC2016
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
            name conclusion
            checkSuite { databaseId workflowRun { databaseId file { repositoryName path } workflow { databaseId } } }
          }
        } }
      } } } }
    }
  }
}') || return 1

  # Ruleset runs have a different workflow ID from the ordinary workflow.
  # isRequired describes status checks and can be false for a ruleset workflow.
  jq -ce '
  .data | .repository as $repo | $repo.pullRequest as $pr |
  $pr.commits.nodes[0].commit as $commit | $commit.statusCheckRollup.contexts as $checks |
  select(.viewer.login == "zhangfand" and $pr.author.login == "zhangfand" and
  $pr.headRepository.nameWithOwner == "rome-os/rome" and $pr.baseRefName == "main" and
  $repo.autoMergeAllowed and $repo.squashMergeAllowed and $pr.viewerCanEnableAutoMerge and
  $pr.state == "OPEN" and $pr.isDraft == false and $pr.autoMergeRequest == null and
  $pr.timelineItems.nodes == [] and
  ($pr.headRefOid | type) == "string" and $pr.headRefOid == $commit.oid and
  ($checks == null or $checks.pageInfo.hasNextPage == false)) |
  [$checks.nodes[]? | select(.name == "merge-gate" and
    (.checkSuite.workflowRun.workflow.databaseId | type) == "number" and
    .checkSuite.workflowRun.workflow.databaseId != 457616143 and
    .checkSuite.workflowRun.file.repositoryName == "rome-os/rome" and
    .checkSuite.workflowRun.file.path == ".github/workflows/merge-gate.yml")] |
  if length == 0 then {pending:true,sha:$pr.headRefOid,id:$pr.id} else
  select(length == 1) | .[0] |
  select(.conclusion != "SKIPPED" and .conclusion != "NEUTRAL") |
  {id:$pr.id,sha:$pr.headRefOid, suite:.checkSuite.databaseId, run:.checkSuite.workflowRun.databaseId,
    workflow:.checkSuite.workflowRun.workflow.databaseId} end
' <<<"$result"
}

if ! gate=$(read_gate "$1"); then
  echo "No request. Check the trial author, repository settings and required merge-gate run."
  exit 0
fi

# The ordinary job can appear first. Only wait for an active rule, on this head.
initial=$(jq -c '[.id,.sha]' <<<"$gate")
for attempt in {1..13}; do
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

  if ! jq -e '.pending' <<<"$gate" >/dev/null; then break; fi
  if [[ $attempt == 13 ]]; then
    echo "No request. The ruleset gate did not appear. Check Actions and retry on the same head."
    exit 0
  fi
  sleep 5
  if ! gate=$(read_gate "$1") || [[ $(jq -c '[.id,.sha]' <<<"$gate") != "$initial" ]]; then
    echo "No request. The PR changed or is no longer eligible."
    exit 0
  fi
done

run_id=$(jq -er '.run | numbers' <<<"$gate")
run=$(gh api "repos/rome-os/rome/actions/runs/$run_id")
if ! jq -e --argjson gate "$gate" --argjson number "$1" '
  .event == "pull_request" and .head_sha == $gate.sha and .id == $gate.run and
  .workflow_id == $gate.workflow and .check_suite_id == $gate.suite and
  (.path == ".github/workflows/merge-gate.yml" or
   .path == ".github/workflows/merge-gate.yml@main" or
   .path == ".github/workflows/merge-gate.yml@refs/heads/main") and
  .display_title == "Merge gate #\($number)" and
  any(.pull_requests[]; .number == $number and .base.ref == "main")
' <<<"$run" >/dev/null; then
  echo "No request. The ruleset run does not match this PR and commit."
  exit 0
fi

# Recheck opt-outs and the exact gate after the REST lookups.
if ! latest=$(read_gate "$1") || [[ $latest != "$gate" ]]; then
  echo "No request. The PR or its gate changed."
  exit 0
fi

# gh pr merge --auto can merge immediately if no rule blocks the PR.
# shellcheck disable=SC2016
gh api graphql -f id="$(jq -er '.id' <<<"$gate")" \
  -f sha="$(jq -er '.sha' <<<"$gate")" -f query='
mutation($id:ID!, $sha:GitObjectID!) {
  enablePullRequestAutoMerge(input:{pullRequestId:$id,expectedHeadOid:$sha,mergeMethod:SQUASH}) {
    pullRequest { number autoMergeRequest { enabledAt } }
  }
}'
