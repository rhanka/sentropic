Both JSON fixtures were captured with Buildx imagetools and retain the manifest
and image config shapes. The standalone Pages digest is the one recorded in
the runbook. The Alpine 3.22 index retains amd64, arm64 and their respective
attestations. Image configs keep only the fields used by the tests. The tests
overlay the local Git commits and joint command onto copies of those configs.
