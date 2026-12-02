#!/usr/bin/env bash
# Build the web and GPU worker images, then deploy the web service and the GPU job to Cloud Run.
set -euo pipefail
module="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$module/../.." && pwd)"
project="${PROJECT_ID:?Set PROJECT_ID to the Google Cloud project}"
region="${REGION:?Set REGION to the Cloud Run region}"
service="${SERVICE:?Set SERVICE to the name of the web service}"
repository="$region-docker.pkg.dev/$project/$service"
bucket="$project-$service-data"
build_bucket="$project-$service-build"
build_sa="projects/$project/serviceAccounts/$service-build@$project.iam.gserviceaccount.com"
web_sa="$service-web@$project.iam.gserviceaccount.com"
gpu_sa="$service-gpu@$project.iam.gserviceaccount.com"
tag="stage-$(date -u +%Y%m%d-%H%M%S)"
case "${1:-}" in
  --stage) ;;
  --deploy-built)
    tag="${2:?Supply the previously built release tag}"
    [[ "$tag" =~ ^stage-[0-9]{8}-[0-9]{6}$ ]] || { echo "Invalid release tag" >&2; exit 2; }
    ;;
  *) echo "Usage: $0 --stage | --deploy-built TAG" >&2; exit 2 ;;
esac
build_image() {
  local target="$1" accelerator image
  accelerator=cu124
  if [[ "$target" == web ]]; then accelerator=cpu; fi
  image="$repository/$service-$target:$tag"
  gcloud builds submit "$source_url" --project="$project" --config="$module/build.yaml" \
    --gcs-source-staging-dir="gs://$build_bucket/source/$service" --service-account="$build_sa" \
    --substitutions="_IMAGE=$image,_TARGET=$target,_APP_TORCH=$accelerator,_BUILD_BUCKET=$build_bucket"
}
if [[ "$1" == --stage ]]; then
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  python3 "$module/stage.py" --cloud-cache "$scratch/source"
  # Each model weight goes to the build bucket one time. Its SHA-256 digest is the object name.
  while read -r digest source destination; do
    gcloud storage cp --no-clobber "$root/$destination" "gs://$build_bucket/models/$source" --project="$project"
  done < "$scratch/source/remote-weights.txt"
  source_url="gs://$build_bucket/source/$service/$tag.tar.gz"
  COPYFILE_DISABLE=1 tar -C "$scratch/source" -czf - . | gcloud storage cp - "$source_url" --project="$project"
  build_image worker &
  worker_build=$!
  web_result=0
  build_image web || web_result=$?
  wait "$worker_build"
  if (( web_result )); then exit "$web_result"; fi
fi
gpu=(--project="$project" --region="$region" --service-account="$gpu_sa" --gpu=1 --gpu-type=nvidia-l4
     --no-gpu-zonal-redundancy --cpu=8 --memory=32Gi --tasks=1 --parallelism=1 --max-retries=0)
# A dedicated private bucket holds the uploads, the reports and the request status.
if ! gcloud storage buckets list --project="$project" --format='value(name)' | grep -Fx "$bucket" >/dev/null; then
  gcloud storage buckets create "gs://$bucket" --project="$project" --location="$region" \
    --uniform-bucket-level-access --public-access-prevention
fi
for account in "$web_sa" "$gpu_sa"; do
  gcloud storage buckets add-iam-policy-binding "gs://$bucket" \
    --member="serviceAccount:$account" --role=roles/storage.objectUser --project="$project" >/dev/null
done
job="$service-gpu"
mount=(--add-volume="name=data,type=cloud-storage,bucket=$bucket,mount-options=implicit-dirs;metadata-cache-ttl-secs=0"
       "--add-volume-mount=volume=data,mount-path=/data")
common="PI_DATA_DIR=/data,PI_GEMINI_VERTEX=1,PI_GCP_PROJECT=$project,PI_GCP_LOCATION=global,XCORE_TICKET_BUCKET=$bucket,XCORE_DATA_BUCKET=$bucket"
gcloud beta run jobs deploy "$job" "${gpu[@]}" --image="$repository/$service-worker:$tag" \
  --task-timeout=3h --set-env-vars="$common" "${mount[@]}"
gcloud run jobs add-iam-policy-binding "$job" --region="$region" --project="$project" \
  --member="serviceAccount:$web_sa" --role=roles/run.jobsExecutorWithOverrides >/dev/null
gcloud run jobs add-iam-policy-binding "$job" --region="$region" --project="$project" \
  --member="serviceAccount:$web_sa" --role=roles/run.viewer >/dev/null
gcloud run deploy "$service" --project="$project" --region="$region" --service-account="$web_sa" \
  --image="$repository/$service-web:$tag" --use-http2 --cpu=2 --memory=4Gi --concurrency=4 \
  --min=0 --max=2 --cpu-throttling --timeout=3600 --no-allow-unauthenticated \
  --set-env-vars="$common,XCORE_GPU_JOB=projects/$project/locations/$region/jobs/$job" "${mount[@]}"
