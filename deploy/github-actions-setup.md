# One-time setup: deploy from GitHub Actions

Run these yourself in Google Cloud Shell, signed in as the project owner. Nothing here changes the running
service, its secrets or the Cloud Scheduler job. It only creates a place for images and an identity that GitHub
can use to push to it and deploy. The workflow is `.github/workflows/deploy.yml`.

**Cost:** Artifact Registry gives 0.5 GB free; after that it is about $0.10 per GB per month. One image is
roughly 200 to 300 MB, and the cleanup policy below keeps about 10, so expect $0 to $0.30 a month. Workload
Identity Federation, the service account and the GitHub Actions cache are free (this repo's Actions minutes
are free if it is public; private repos get 2,000 free minutes a month).

## 0. Variables

```bash
export PROJECT_ID=pricetide-123456        # your real project id
export REGION=us-central1
export SERVICE=pricetide
export GITHUB_REPO=asthapandey06/shopify-sale-scheduler
export PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')
export RUNTIME_SA=${PROJECT_NUMBER}-compute@developer.gserviceaccount.com   # the account the service runs as
gcloud config set project $PROJECT_ID
```

Check the runtime account is the one the service really uses (if it prints something else, use that value):

```bash
gcloud run services describe $SERVICE --region $REGION --format='value(spec.template.spec.serviceAccountName)'
```

## 1. Artifact Registry repository for the images

```bash
gcloud services enable artifactregistry.googleapis.com iamcredentials.googleapis.com sts.googleapis.com
gcloud artifacts repositories create saleahead --repository-format=docker --location=$REGION \
  --description="SaleAhead images built by GitHub Actions"
```

Keep only the 10 newest images (so storage stays tiny; the Cloud Run revisions you may roll back to are
recent ones):

```bash
cat > /tmp/cleanup.json <<'EOF'
[{"name":"keep-recent","action":{"type":"Keep"},"mostRecentVersions":{"keepCount":10}},
 {"name":"delete-rest","action":{"type":"Delete"},"condition":{"tagState":"any"}}]
EOF
gcloud artifacts repositories set-cleanup-policies saleahead --location=$REGION --policy=/tmp/cleanup.json
```

## 2. Deploy service account (no key file is ever created)

```bash
gcloud iam service-accounts create github-deployer --display-name="GitHub Actions deployer"
export DEPLOY_SA=github-deployer@${PROJECT_ID}.iam.gserviceaccount.com

# push images, only to the saleahead repository
gcloud artifacts repositories add-iam-policy-binding saleahead --location=$REGION \
  --member="serviceAccount:$DEPLOY_SA" --role=roles/artifactregistry.writer

# deploy new revisions of Cloud Run services
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:$DEPLOY_SA" --role=roles/run.developer

# allowed to make a revision run as the runtime account (and only that account)
gcloud iam service-accounts add-iam-policy-binding $RUNTIME_SA \
  --member="serviceAccount:$DEPLOY_SA" --role=roles/iam.serviceAccountUser
```

`roles/run.developer` covers `gcloud run deploy` and reading the service URL. It cannot read secret values or
change IAM.

## 3. Workload Identity Federation (GitHub proves who it is; only `main` of this repo is accepted)

```bash
gcloud iam workload-identity-pools create github --location=global --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc github-oidc \
  --location=global --workload-identity-pool=github \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository=='${GITHUB_REPO}' && assertion.ref=='refs/heads/main'"

gcloud iam service-accounts add-iam-policy-binding $DEPLOY_SA \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/attribute.repository/${GITHUB_REPO}"

# the value for GitHub (step 4)
gcloud iam workload-identity-pools providers describe github-oidc --location=global \
  --workload-identity-pool=github --format='value(name)'
echo $DEPLOY_SA
```

The attribute condition is what limits it to the `main` branch: a workflow run from any other branch or
fork is rejected by Google before it gets a token.

## 4. GitHub repository variables

Settings > Secrets and variables > Actions > **Variables** tab > New repository variable (these are not
secrets, so use Variables):

| Name | Value |
|---|---|
| `GCP_PROJECT_ID` | your project id |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | the `projects/…/providers/github-oidc` path printed in step 3 |
| `GCP_DEPLOY_SERVICE_ACCOUNT` | the `github-deployer@…` address |

Optional but recommended: Settings > Environments > `production` > Deployment branches: `main` only. (You can
also add yourself as a required reviewer if you want to click "Approve" before each deploy.)

## 5. First run

1. Merge to `main`. The Deploy workflow runs: checks and the image build run side by side, then the deploy.
   Or run it by hand: Actions > Deploy > Run workflow (branch `main`).
2. Watch for the green "Smoke test" step. Then check which commit is live:
   ```bash
   gcloud run services describe $SERVICE --region $REGION --format='value(metadata.labels.commit-sha)'
   ```
3. Open the app in the Shopify admin and click through Sales and Plan.

## Undo all of this

Delete the workflow file, or in GitHub disable the Deploy workflow. To remove the access completely:

```bash
gcloud iam workload-identity-pools delete github --location=global
gcloud iam service-accounts delete $DEPLOY_SA
gcloud artifacts repositories delete saleahead --location=$REGION
```

Deploys from Cloud Shell with `bash deploy/gcp-cloud-run.sh` keep working at all times; they do not use any
of the above.
