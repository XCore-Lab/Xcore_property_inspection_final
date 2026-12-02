# Cloud Run package

This folder runs the inspection workspace from `app/` on Google Cloud Run. It adds no inspection feature.
The app, the interface and the fine-tuned PaliGemma 2 detector are the same as in the local installation.

## What the package holds

| Part | Files | Purpose |
|---|---|---|
| Web service (CPU) | `web.py`, `tickets.py`, `shared_store.py` | Serves the interface, the saved inspections and the reports. Starts one GPU job for each photo or walkthrough. |
| GPU job (NVIDIA L4) | `worker.py`, `llama-server.sh` | Runs one inspection request with the app's pipeline: the detector, the 3D reconstruction and the report. |
| Password sign-in | `standalone.py`, `login.html`, `password_secret.py`, `password_service.sh` | A second web service. It opens the same workspace with a shared username and password. |
| Build and deploy | `Dockerfile`, `stage.py`, `build.yaml`, `staging.sh` | Builds the two images from an allowlist of repository files and deploys them. |
| Tests | `test_standalone.py`, `test_transport.py` | Tests for the sign-in service and for the link between the web service and the GPU job. They need no cloud account. |

The web service uses request-based billing and zero minimum instances. A Cloud Storage bucket holds the
uploads, the reports and the status of each request. A generation check prevents a second run of the same
request.

## Before the first deployment

1. Install the model files as the main [README](../../README.md) describes: `app\models`, `app\weights`
   and `detector\hf_cache`. `stage.py` stops if a file is missing.
2. Set three variables. The scripts have no default for them.

   ```sh
   export PROJECT_ID=<your Google Cloud project>
   export REGION=<a Cloud Run region with L4 GPUs>
   export SERVICE=<a name for the web service>
   ```

3. Create these resources in the project. The scripts make each name from `SERVICE`.

   | Resource | Name |
   |---|---|
   | Artifact Registry Docker repository | `$SERVICE` |
   | Cloud Storage bucket for the build | `$PROJECT_ID-$SERVICE-build` |
   | Service accounts | `$SERVICE-build`, `$SERVICE-web`, `$SERVICE-gpu` |
   | Secret Manager secret (password sign-in only) | `$SERVICE-login` |

   The web service and the GPU job call Gemini through their service accounts. No API key goes into an image.

## Build and deploy

```sh
./deploy/cloudrun/staging.sh --stage
```

The script does these steps:

1. `stage.py` copies the allowlisted files into a new build context. The local `.env` file and the
   inspection data are not in the allowlist.
2. The script uploads each model weight to the build bucket one time. The SHA-256 digest of the file is
   its object name, and Cloud Build checks the digest after the fetch.
3. Cloud Build builds the `web` image and the `worker` image.
4. The script deploys the GPU job `$SERVICE-gpu` and the web service `$SERVICE`. The web service is
   private: it needs Google sign-in.

To deploy images that are already built, run `./deploy/cloudrun/staging.sh --deploy-built TAG`.

## Password sign-in

The sign-in service loads the password verifier and the cookie-signing key from a pinned version of the
`$SERVICE-login` secret. It protects the reports, the uploads, the static files and the API routes.

- The username is `assessment`.
- A correct sign-in sets a secure session cookie for eight hours.
- The service permits ten password checks in fifteen minutes, counted across all instances.
- Write requests must come from the HTTPS origin of the service.

Set or rotate the password:

1. Run this command in an interactive terminal. It asks for the new password two times.

   ```sh
   python3 deploy/cloudrun/password_secret.py | gcloud secrets versions add "$SERVICE-login" --data-file=- --project="$PROJECT_ID"
   ```

2. Deploy the sign-in service with the image digest of the `web` image and the new secret version.

   ```sh
   ./deploy/cloudrun/password_service.sh IMAGE_DIGEST SECRET_VERSION
   ```

3. Make sure that the new revision refuses a request without a session and accepts the new password.
4. Open the service to browsers.

   ```sh
   gcloud run services update "$SERVICE-login" --no-invoker-iam-check --project="$PROJECT_ID" --region="$REGION"
   ```

A new password also ends all current sessions.
