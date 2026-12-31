#!/usr/bin/env bash
# Verify a public, previously attested standard image. No registry writes.
set -euo pipefail
test "$GITHUB_REPOSITORY" = takos-inc/takosumi
test "$GITHUB_EVENT_NAME" = workflow_dispatch
test "$GITHUB_REF_TYPE" = branch
[[ "$STAGING_TAG" =~ ^staging-native-([a-f0-9]{40})-([1-9][0-9]{0,18})$ ]]
commit=${BASH_REMATCH[1]}
run=${BASH_REMATCH[2]}
git merge-base --is-ancestor "$commit" "$GITHUB_SHA"
workflow=.github/workflows/runner-image-proof.yml
git diff --quiet "$commit" "$GITHUB_SHA" -- "$workflow" runner/
run_info=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run")
attempt=$(jq -er --arg repo "$GITHUB_REPOSITORY" --arg commit "$commit" --arg branch "$GITHUB_REF_NAME" \
  --arg workflow "$workflow" --arg run "$run" '
  select(.event == "workflow_dispatch" and .conclusion == "success" and .status == "completed" and
    .head_repository.full_name == $repo and .path == $workflow and .head_sha == $commit and
    .head_branch == $branch and (.id | tostring) == $run) | .run_attempt' <<<"$run_info")
[[ "$attempt" =~ ^[1-9][0-9]*$ ]]
artifact="runner-native-candidate-$commit-$run-$attempt"
proof="$RUNNER_TEMP/proof"
gh run download "$run" --repo "$GITHUB_REPOSITORY" --name "$artifact" --dir "$proof"
cd "$proof"
for subject in candidate.json runner-image.tar; do
  gh attestation verify "$subject" --repo "$GITHUB_REPOSITORY" --bundle attestation.jsonl \
    --signer-workflow "$GITHUB_REPOSITORY/$workflow" --signer-digest "$commit" \
    --source-digest "$commit" --deny-self-hosted-runners --format json > "$subject.verified"
  jq -ecS 'select(length == 1 and (.[0].verificationResult | type) == "object") |
    .[0].attestation | select(type == "object")' "$subject.verified" > "$subject.signature"
done
cmp candidate.json.signature runner-image.tar.signature
archive=$(sha256sum runner-image.tar | cut -d ' ' -f1)
image=$(jq -er --arg source "https://github.com/$GITHUB_REPOSITORY.git" --arg sha "$commit" \
  --arg archive "sha256:$archive" --argjson size "$(stat -c '%s' runner-image.tar)" '
  select(.kind == "takosumi.runner-image-native-candidate@v1" and (has("profile") | not) and
    .source.repository == $source and .source.commit == $sha and
    .image.tag == ("takosumi-runner-native-candidate:" + $sha) and
    .image.platform == {"os": "linux", "architecture": "amd64"} and
    .archive == {"name": "runner-image.tar", "size": $size, "sha256": $archive} and
    .nativeProof.kind == "takosumi.runner-image-native-proof@v1" and
    (.image.descriptorDigest | test("^sha256:[a-f0-9]{64}$")) and
    (.image.descriptorMediaType == "application/vnd.docker.distribution.manifest.v2+json" or
     .image.descriptorMediaType == "application/vnd.oci.image.manifest.v1+json") and
    .nativeProof.descriptorDigest == .image.descriptorDigest and
    .nativeProof.hardenedRuntimeInputPlan == "passed" and .nativeProof.fullHttpPlanApply == "passed")
    | .image.localImageId' candidate.json)
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
printf 'archive=%s\nimage=%s\nartifact=%s\nrun=%s\n' "$archive" "$image" "$artifact" "$run" >> "$GITHUB_OUTPUT"
