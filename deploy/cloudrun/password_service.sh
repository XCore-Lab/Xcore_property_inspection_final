#!/usr/bin/env bash
# Deploy the standalone entry point with application authentication and private Cloud Run IAM.
set -euo pipefail
image="${1:?Supply the web image digest containing standalone.py}"
version="${2:?Supply the numeric Secret Manager version}"
[[ "$version" =~ ^[1-9][0-9]*$ ]] && [[ "$image" =~ @sha256:[0-9a-f]{64}$ ]] || exit 2
project="${PROJECT_ID:?Set PROJECT_ID to the Google Cloud project}"
region="${REGION:?Set REGION to the Cloud Run region}"
service="${SERVICE:?Set SERVICE to the name of the web service}"
bucket="$project-$service-data"
job="projects/$project/locations/$region/jobs/$service-gpu"
# The "Continue with Google" link on the sign-in page opens the web service that uses Google sign-in.
google="$(gcloud run services describe "$service" --project="$project" --region="$region" --format='value(status.url)')"
gcloud run deploy "$service-login" --project="$project" --region="$region" \
  --image="$image" --service-account="$service-web@$project.iam.gserviceaccount.com" \
  --command=/opt/app/bin/hypercorn '--args=standalone:create_app(),--bind,0.0.0.0:8080' \
  --set-secrets="XCORE_LOGIN_SECRET=$service-login:$version" \
  --set-env-vars="PI_DATA_DIR=/data,PI_GEMINI_VERTEX=1,PI_GCP_PROJECT=$project,PI_GCP_LOCATION=global,XCORE_DATA_BUCKET=$bucket,XCORE_TICKET_BUCKET=$bucket,XCORE_GPU_JOB=$job,XCORE_GOOGLE_SIGN_IN_URL=$google" \
  --add-volume="name=data,type=cloud-storage,bucket=$bucket,mount-options=implicit-dirs;metadata-cache-ttl-secs=0" \
  --add-volume-mount=volume=data,mount-path=/data --use-http2 --cpu=2 --memory=4Gi --concurrency=4 \
  --min=0 --max=2 --cpu-throttling --timeout=3600 --invoker-iam-check --no-allow-unauthenticated
