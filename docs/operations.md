# Operations

Ground Truth live runs as one container on Azure Container Apps with a private PostgreSQL server. The contract for configuration and behavior is [architecture.md](architecture.md). Threats, controls, and residual risks are in [security.md](security.md).

## What runs where

```
Browsers: facilitators, scribes, participants
  │  HTTPS and WebSocket (wss) on port 443, to APP_ORIGIN
  ▼
Container Apps environment cae-groundtruth-<env>      subnet snet-apps, public ingress
  ingress: TLS termination, HTTP-to-HTTPS redirect, managed certificate for the custom domain
  │  port 8080, TLS inside the environment
  ▼
Container app ca-groundtruth-<env>                    one replica, 1 vCPU, 2 GiB, identity id-groundtruth-<env>
  node apps/server/dist/server.js                     user 1000, read-only application files
    /api/*      REST API, staff sign-in, join codes
    /collab     realtime documents (Hocuspocus over WebSocket)
    /           web app from /app/apps/web/dist
    /healthz    startup and liveness probes
    /servingz   readiness probe: the server takes requests; asks nothing of the database
    /readyz     database reachable, migrations current: for deployments and monitoring
    at start:   database migrations          every hour: retention job
  │                             │                                │
  │ TLS on 5432, private DNS    │ Key Vault references           │ stdout and stderr
  ▼                             ▼                                ▼
PostgreSQL 16 flexible server   Key Vault kv-gt-<env>-…          Log Analytics log-groundtruth-<env>
  psql-groundtruth-<env>-…        database-url                     console and system logs, 30 days
  subnet snet-postgres            app-secret                       HTTP logs, only when enabled
  no public endpoint              app-secret-previous              Key Vault and registry audit
  database groundtruth            oidc-client-secret               database metrics
  backups kept 14 days            postgres-admin-password

Outside the resource group
  Microsoft Entra ID     staff sign-in (OpenID Connect); the deploy workflow's identity
  GitHub Actions         CI on pull requests and main; Deploy on main: image to the registry
                         crgroundtruth<env>…, then a Bicep deployment or a revision update
  Azure Monitor alerts   action group ag-groundtruth-<env> emails GT_ALERT_EMAIL
```

The Key Vault, registry, and PostgreSQL names end in a hash of the resource group and environment name. Read them from the deployment outputs or with the commands below.

`docker-compose.yml` runs the same image on one machine, with its own PostgreSQL 16 and development sign-in on `http://localhost:8080`, reachable only from that machine. The app container runs with a read-only root file system, `/tmp` in memory, and every Linux capability dropped. The [README](../README.md#run-the-production-image-locally) has the commands.

### Shell variables

Commands for a running deployment use these variables. Set them once per shell session:

```bash
RG=<resource group>
ENV_NAME=<GT_ENVIRONMENT_NAME, such as prod>
APP="ca-groundtruth-$ENV_NAME"
KV=$(az keyvault list --resource-group "$RG" --query "[0].name" --output tsv)
ACR=$(az acr list --resource-group "$RG" --query "[0].name" --output tsv)
PG=$(az postgres flexible-server list --resource-group "$RG" --query "[0].name" --output tsv)
WORKSPACE=$(az monitor log-analytics workspace show --resource-group "$RG" \
  --workspace-name "log-groundtruth-$ENV_NAME" --query customerId --output tsv)
```

## Configuration

[architecture.md, "Configuration"](architecture.md#configuration) defines every variable, its validation, and its default. In Azure the values come from these places:

| Variable                                                                           | Set from                                                                                                                            | Change it with                                  |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `NODE_ENV`, `HOST`, `PORT`, `AUTH_MODE`, `DATABASE_SSL`, `TRUST_PROXY`, `WEB_DIST` | Fixed in `infra/azure/modules/containerapp.bicep`: `production`, `0.0.0.0`, `8080`, `oidc`, `require`, `true`, `/app/apps/web/dist` | A pull request to that module                   |
| `APP_ORIGIN`                                                                       | `https://` plus `GT_CUSTOM_DOMAIN`, or the default host name when it is empty                                                       | [DNS and custom domain](#dns-and-custom-domain) |
| `DATABASE_URL`                                                                     | Key Vault secret `database-url`                                                                                                     | [Secret rotation](#secret-rotation)             |
| `APP_SECRET`                                                                       | Key Vault secret `app-secret`                                                                                                       | [Secret rotation](#secret-rotation)             |
| `APP_SECRET_PREVIOUS`                                                              | Key Vault secret `app-secret-previous`, passed only while `GT_APP_SECRET_PREVIOUS_ENABLED` is `true`                                | [Secret rotation](#secret-rotation)             |
| `OIDC_CLIENT_SECRET`                                                               | Key Vault secret `oidc-client-secret`                                                                                               | [Secret rotation](#secret-rotation)             |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_ALLOWED_EMAIL_DOMAINS`                      | `GT_OIDC_ISSUER`, `GT_OIDC_CLIENT_ID`, `GT_OIDC_ALLOWED_EMAIL_DOMAINS`                                                              | GitHub variables                                |
| `OIDC_ALLOWED_TENANT_IDS`, `ADMIN_EMAILS`                                          | `GT_OIDC_ALLOWED_TENANT_IDS`, `GT_ADMIN_EMAILS`; left out of the container when empty                                               | GitHub variables                                |
| `OIDC_SCOPES`, `RETENTION_DAYS`, `CODE_TTL_HOURS`, `LOG_LEVEL`                     | Bicep parameters `oidcScopes`, `retentionDays` (90), `codeTtlHours` (72), `logLevel` (`info`)                                       | `infra/azure/main.bicepparam`                   |
| `NODE_OPTIONS`                                                                     | `--max-old-space-size`, three quarters of the container's memory in MiB: 1536 at the default `containerCpu` of `1.0`                | `containerCpu` in `infra/azure/main.bicepparam` |

How a change reaches the app:

- **GitHub variables** live on the `production` environment. The deploy workflow fingerprints them together with `infra/azure`. Any change makes the next run deploy the Bicep template, which starts a new revision.
- **Other `main.bicep` parameters** (sizes, retention, log settings, alert thresholds, network ranges) keep their defaults unless `infra/azure/main.bicepparam` sets them. Add a line such as `param retentionDays = 60` in a pull request; the merge deploys it.
- **Key Vault secrets** reach the app within 30 minutes: Container Apps fetches the new version and restarts the revision. [Apply a Key Vault change now](#apply-a-key-vault-change-now) to skip the wait.

The deploy workflow reads these variables from the `production` environment. None of them is secret; the workflow holds no secrets at all.

| Variable                         | Value                                                                                                                                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `AZURE_CLIENT_ID`                | Application (client) ID of the deploy app registration                                                                                    |
| `AZURE_TENANT_ID`                | Entra tenant ID                                                                                                                           |
| `AZURE_SUBSCRIPTION_ID`          | Subscription ID                                                                                                                           |
| `AZURE_RESOURCE_GROUP`           | Resource group name                                                                                                                       |
| `ACR_NAME`                       | `registryName` output                                                                                                                     |
| `CONTAINER_APP_NAME`             | `containerAppName` output                                                                                                                 |
| `GT_ENVIRONMENT_NAME`            | 2 to 8 lowercase letters and digits, such as `prod`. Part of every resource name. Deploy stops if it does not match `CONTAINER_APP_NAME`. |
| `GT_OIDC_ISSUER`                 | `https://login.microsoftonline.com/<tenant-id>/v2.0`                                                                                      |
| `GT_OIDC_CLIENT_ID`              | Application (client) ID of the sign-in app registration                                                                                   |
| `GT_OIDC_ALLOWED_EMAIL_DOMAINS`  | Comma list, such as `example.com`                                                                                                         |
| `GT_OIDC_ALLOWED_TENANT_IDS`     | Your tenant ID: a second check that only accounts from your tenant get in                                                                 |
| `GT_ADMIN_EMAILS`                | Optional comma list of administrators                                                                                                     |
| `GT_CUSTOM_DOMAIN`               | Optional host name, such as `groundtruth.example.com`                                                                                     |
| `GT_ALERT_EMAIL`                 | Mailbox that receives alerts                                                                                                              |
| `GT_APP_SECRET_PREVIOUS_ENABLED` | Unset or `false`. `true` only during an `APP_SECRET` rotation.                                                                            |

## First-time setup

You need a current Azure CLI signed in as an Owner of the subscription (the template creates role assignments) who may also create Entra app registrations, the GitHub CLI with admin rights on the repository, and `openssl`. Run the commands from the repository root, in one shell session. Generated secrets go to a private temporary directory, never into the repository.

### 1. Resource group

```bash
SUBSCRIPTION_ID=<subscription id>
LOCATION=<region, such as westeurope>
RG=rg-groundtruth-prod
ENV_NAME=prod
REPO=<owner>/<repository>
SECRETS_DIR=$(mktemp -d) && chmod 700 "$SECRETS_DIR"

az account set --subscription "$SUBSCRIPTION_ID"
TENANT_ID=$(az account show --query tenantId --output tsv)
for ns in Microsoft.App Microsoft.ContainerRegistry Microsoft.DBforPostgreSQL Microsoft.Insights \
  Microsoft.KeyVault Microsoft.ManagedIdentity Microsoft.Network Microsoft.OperationalInsights; do
  az provider register --namespace "$ns" --wait
done
az group create --name "$RG" --location "$LOCATION" --output none
```

Choose `ENV_NAME` once. It is part of every resource name, so changing it later means new resources and a data migration.

### 2. Sign-in app registration

Staff sign in through an Entra app registration in your tenant. Only users and groups assigned to it can sign in.

```bash
SIGNIN_APP_ID=$(az ad app create --display-name "Ground Truth live" \
  --sign-in-audience AzureADMyOrg --query appId --output tsv)
az ad sp create --id "$SIGNIN_APP_ID" --output none
az ad sp update --id "$SIGNIN_APP_ID" --set appRoleAssignmentRequired=true
(umask 077 && az ad app credential reset --id "$SIGNIN_APP_ID" --append \
  --display-name "ground-truth-live $(date -u +%Y-%m)" --years 1 \
  --query password --output tsv > "$SECRETS_DIR/oidc-client-secret")
```

Then, in the Entra admin center:

1. **App registrations > Ground Truth live > Token configuration > Add optional claim > ID > email.** The app takes the staff email from `email` and falls back to `preferred_username`.
2. **Enterprise applications > Ground Truth live > Users and groups:** assign the groups of staff who run workshops.
3. Note the client secret's expiry date in the team calendar. An expired secret stops all staff sign-in.

The redirect URI is added in step 6, once the host name exists. If you already know the custom domain, add `https://<custom domain>/api/auth/callback` now.

### 3. Deploy identity for GitHub Actions

GitHub Actions signs in to Azure with a federated credential: no Azure secret is stored in GitHub. The credential only accepts jobs that run in the repository's `production` environment.

```bash
DEPLOY_APP_ID=$(az ad app create --display-name "Ground Truth live deploy" --query appId --output tsv)
az ad sp create --id "$DEPLOY_APP_ID" --output none
DEPLOY_SP_ID=$(az ad sp show --id "$DEPLOY_APP_ID" --query id --output tsv)
cat > "$SECRETS_DIR/github-production.json" <<EOF
{
  "name": "github-production",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:${REPO}:environment:production",
  "audiences": ["api://AzureADTokenExchange"]
}
EOF
az ad app federated-credential create --id "$DEPLOY_APP_ID" \
  --parameters "$SECRETS_DIR/github-production.json" --output none

RG_ID=$(az group show --name "$RG" --query id --output tsv)
az role assignment create --assignee-object-id "$DEPLOY_SP_ID" --assignee-principal-type ServicePrincipal \
  --role Contributor --scope "$RG_ID" --output none
```

The template also creates two role assignments: AcrPull for the app identity on the registry, and Key Vault Secrets User on the vault. Contributor cannot create role assignments, so give the deploy identity Role Based Access Control Administrator, limited by a condition to exactly those two roles for service principals:

```bash
CONDITION=$(cat <<'EOF'
(
 (
  !(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})
 )
 OR
 (
  @Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {7f951dda-4ed3-4680-a7ca-43fe172d538d, 4633458b-17de-408a-b874-0445c86b69e6}
  AND
  @Request[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}
 )
)
AND
(
 (
  !(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})
 )
 OR
 (
  @Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {7f951dda-4ed3-4680-a7ca-43fe172d538d, 4633458b-17de-408a-b874-0445c86b69e6}
  AND
  @Resource[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}
 )
)
EOF
)
az role assignment create --assignee-object-id "$DEPLOY_SP_ID" --assignee-principal-type ServicePrincipal \
  --role "Role Based Access Control Administrator" --scope "$RG_ID" \
  --condition "$CONDITION" --condition-version "2.0" --output none
```

Contributor on the resource group is enough to read every secret and all workshop data indirectly, for example by starting a container with the app identity. Treat the deploy identity, and anyone who can change what it runs, as having that access ([security.md](security.md#residual-risks-and-recommended-hardening)).

### 4. GitHub environment and branch protection

1. **Settings > Environments > New environment:** `production`. Add required reviewers (the operations group). Under deployment branches and tags, allow `main` only.
2. **Settings > Rules (or Branches):** protect `main`. Require a pull request and these status checks: `Content, lint, types, and unit tests`, `Integration tests`, `Build and end-to-end tests`, `Container image and infrastructure`. Block force pushes. The Deploy workflow does not rerun CI; it relies on this rule.
3. **Settings > Code security:** turn on private vulnerability reporting ([SECURITY.md](../SECURITY.md)), Dependabot alerts, and secret scanning with push protection.

### 5. First infrastructure deployment

The first deployment runs from your workstation because it writes the secrets into Key Vault. With `GT_IMAGE_TAG` unset it creates everything except the container app: network, Log Analytics, identity, registry, Key Vault and its secrets, PostgreSQL, the Container Apps environment, the action group, and the database storage alert.

```bash
export GT_ENVIRONMENT_NAME="$ENV_NAME"
export GT_OIDC_ISSUER="https://login.microsoftonline.com/$TENANT_ID/v2.0"
export GT_OIDC_CLIENT_ID="$SIGNIN_APP_ID"
export GT_OIDC_ALLOWED_EMAIL_DOMAINS=<example.com>
export GT_OIDC_ALLOWED_TENANT_IDS="$TENANT_ID"
export GT_ALERT_EMAIL=<operations mailbox>
export GT_DEPLOY_POSTGRES_ADMIN_PASSWORD="$(openssl rand -base64 32)"
export GT_DEPLOY_APP_SECRET="$(openssl rand -base64 32)"
export GT_DEPLOY_OIDC_CLIENT_SECRET="$(cat "$SECRETS_DIR/oidc-client-secret")"

az deployment group create --resource-group "$RG" --name ground-truth-live-foundation \
  --parameters infra/azure/main.bicepparam --query properties.outputs --output json

unset GT_DEPLOY_POSTGRES_ADMIN_PASSWORD GT_DEPLOY_APP_SECRET GT_DEPLOY_OIDC_CLIENT_SECRET
```

Keep the outputs. You need `appDefaultHostName`, `containerAppName`, `registryName`, `keyVaultName`, `customDomainVerificationId`, and `environmentStaticIp` below. The secrets now live only in Key Vault.

If the deployment stops because the Key Vault name is taken, a vault from an earlier deployment of the same resource group and environment name is soft-deleted. Recover it with `az keyvault recover --name <name>` and run the deployment again, or choose another environment name. Purge protection keeps deleted vaults for 90 days.

Give the operations group the Key Vault data role it needs for rotation. Prefer an eligible assignment through Privileged Identity Management over a standing one.

```bash
KV=<keyVaultName output>
az role assignment create --assignee <operations group object id> --role "Key Vault Secrets Officer" \
  --scope "$(az keyvault show --name "$KV" --query id --output tsv)" --output none
```

### 6. Redirect URI and GitHub variables

```bash
APP_HOST=<appDefaultHostName output>
az ad app update --id "$SIGNIN_APP_ID" --web-redirect-uris "https://$APP_HOST/api/auth/callback"

set_var() { gh variable set "$1" --env production --repo "$REPO" --body "$2"; }
set_var AZURE_CLIENT_ID "$DEPLOY_APP_ID"
set_var AZURE_TENANT_ID "$TENANT_ID"
set_var AZURE_SUBSCRIPTION_ID "$SUBSCRIPTION_ID"
set_var AZURE_RESOURCE_GROUP "$RG"
set_var ACR_NAME <registryName output>
set_var CONTAINER_APP_NAME <containerAppName output>
set_var GT_ENVIRONMENT_NAME "$GT_ENVIRONMENT_NAME"
set_var GT_OIDC_ISSUER "$GT_OIDC_ISSUER"
set_var GT_OIDC_CLIENT_ID "$GT_OIDC_CLIENT_ID"
set_var GT_OIDC_ALLOWED_EMAIL_DOMAINS "$GT_OIDC_ALLOWED_EMAIL_DOMAINS"
set_var GT_OIDC_ALLOWED_TENANT_IDS "$GT_OIDC_ALLOWED_TENANT_IDS"
set_var GT_ALERT_EMAIL "$GT_ALERT_EMAIL"
rm -rf "$SECRETS_DIR"
```

`--web-redirect-uris` replaces the whole list. Leave `GT_ADMIN_EMAILS`, `GT_CUSTOM_DOMAIN`, and `GT_APP_SECRET_PREVIOUS_ENABLED` unset until you need them.

### 7. First app deployment

```bash
gh workflow run deploy.yml --repo "$REPO" --ref main
gh run list --repo "$REPO" --workflow deploy.yml --limit 1   # note the run ID
gh run watch --repo "$REPO" <run id>
```

Approve the run when the environment asks. It builds and pushes the image, finds no container app yet, and deploys the template with the image: the container app, its probes, and the restart and server-error alerts. It finishes when `/readyz` answers 200 through the public host.

Check the result end to end: open the app URL, sign in as an assigned staff member, create a test workshop and a room code, join from a phone, then delete the test workshop.

Then turn on deployment from `main`:

```bash
gh variable set GT_DEPLOY_ON_PUSH --repo "$REPO" --body true
```

It is a repository variable, not a `production` one, because the workflow reads it before it enters the environment. Until it is `true`, a push to `main` skips Deploy, and a run by hand still checks every setting above.

### DNS and custom domain

Use a subdomain, such as `groundtruth.example.com`, where you can.

1. Create the DNS records:

   | Record                           | Name                | Value                                                       |
   | -------------------------------- | ------------------- | ----------------------------------------------------------- |
   | CNAME                            | `groundtruth`       | `appDefaultHostName` output                                 |
   | TXT                              | `asuid.groundtruth` | `customDomainVerificationId` output                         |
   | CAA, if the zone has CAA records | `example.com`       | `0 issue "digicert.com"` (the managed certificate's issuer) |

   For an apex domain (`example.com` itself), use an A record to `environmentStaticIp` and a TXT record `asuid` with the verification ID, and add `param customDomainValidation = 'HTTP'` to `infra/azure/main.bicepparam`.

2. Add the new redirect URI to the sign-in registration, keeping the current one until the switch is done:

   ```bash
   az ad app update --id <sign-in client id> --web-redirect-uris \
     "https://$APP_HOST/api/auth/callback" "https://groundtruth.example.com/api/auth/callback"
   ```

3. Set `GT_CUSTOM_DOMAIN` to `groundtruth.example.com` and run Deploy. The deployment binds the host name and requests a managed certificate; the certificate is issued once the records resolve, and the platform renews it as long as the CNAME stays in place. The workflow warns if the new host does not answer yet. Check with `curl -sI https://groundtruth.example.com/readyz`.
4. Remove the old redirect URI.

`APP_ORIGIN` follows the custom domain, so switching hosts signs everyone out (cookies belong to one host) and makes join links and QR codes for the old host unusable: the old host still loads, but every join and change is refused by the Origin check. Switch before workshop materials go out, never during a session.

## Routine deployment

With `GT_DEPLOY_ON_PUSH` set to `true`, merging to `main` runs Deploy after approval on the `production` environment:

1. Builds the image and pushes it as `ground-truth-live:<commit sha>`, with an SBOM and provenance attestation.
2. Fingerprints `infra/azure` and the `GT_*` variables. If the fingerprint matches the tag on the container app, only the image changed and the workflow updates the revision's image. Otherwise it deploys the Bicep template with the new image, passing the database's current storage size so the template never asks for less than storage autogrow has added.
3. Waits up to 15 minutes for the new revision to be healthy and for `/readyz` to answer 200 through the public host. On failure it prints the revision list and recent system logs, and the previous revision keeps serving.

What people in a live session see: the new revision starts and migrates the database while the old one serves. Once its probes pass, traffic moves and the old revision gets SIGTERM, stores pending documents, and exits within 25 seconds. Devices reconnect on their own: the first try comes about a second after the connection drops, and the wait between tries grows to at most 15 seconds. Each reconnect syncs in both directions, so edits made while a device was disconnected reach everyone. Sessions survive because they live in PostgreSQL.

Rules that keep this safe:

- **Migrations must work with the previous release.** They run before the new revision takes traffic, while the old one is still serving, and a rollback runs old code against the new schema. Add columns as nullable or with defaults; drop or rename only in a later release, once no running version uses them.
- **Deploy between sessions.** To hold deployments during a workshop, leave the run waiting for approval. For a longer freeze, set `GT_DEPLOY_ON_PUSH` to `false`; afterward, set it back to `true` and run Deploy by hand, because merges made meanwhile did not start a run.
- **Force an infrastructure deployment** with `gh workflow run deploy.yml -f deploy_infra=true`, for example after changing something in the portal by hand.

## Rollback

### Activate the previous revision

The app runs in single revision mode: one revision is active, and up to 20 inactive ones are kept. Bringing back a previous revision means copying it into a new revision with the same image and settings. It takes traffic once its probes pass, with no downtime.

```bash
az containerapp revision list --name "$APP" --resource-group "$RG" --all --output table \
  --query '[].{revision:name, active:properties.active, created:properties.createdTime, image:properties.template.containers[0].image}'
az containerapp revision copy --name "$APP" --resource-group "$RG" --from-revision <previous revision name>
```

The copy references the same app secrets. If a later deployment removed one of them (for example `app-secret-previous`), the copy fails; roll back by image instead.

### Deploy an earlier image

```bash
az acr repository show-tags --name "$ACR" --repository ground-truth-live --orderby time_desc --top 10 --output table
gh workflow run deploy.yml --repo "$REPO" -f image_tag=<commit sha>
```

This runs the normal checks and waits for readiness.

### After a rollback

- Revert or fix the bad change on `main`. The next merge deploys `main` again, and with it the problem.
- Migrations do not roll back. If the bad release changed data or the schema in a way the previous release cannot read, restore the database ([Backups and point-in-time restore](#backups-and-point-in-time-restore)) and accept losing what changed since the restore point.
- Bicep deployments are incremental: reverting `infra/azure` does not delete resources the bad change added, and some changes are one way (PostgreSQL storage never shrinks; geo-redundant backup is set only at creation).

## Database access

PostgreSQL has no public endpoint. For SQL, run a short-lived toolbox container in the same environment, then delete it. It reads the administrator password from Key Vault with the app identity, so nobody copies the password.

```bash
IDENTITY_ID=$(az identity show --resource-group "$RG" --name "id-groundtruth-$ENV_NAME" --query id --output tsv)
KV_URI=$(az keyvault show --name "$KV" --query properties.vaultUri --output tsv)
ACR_SERVER=$(az acr show --name "$ACR" --query loginServer --output tsv)
PG_HOST=$(az postgres flexible-server show --resource-group "$RG" --name "$PG" --query fullyQualifiedDomainName --output tsv)
PG_USER=$(az postgres flexible-server show --resource-group "$RG" --name "$PG" --query administratorLogin --output tsv)

az acr import --name "$ACR" --source docker.io/library/postgres:16.16-bookworm --image tools/postgres:16.16-bookworm
az containerapp create --name gt-dbshell --resource-group "$RG" \
  --environment "cae-groundtruth-$ENV_NAME" --workload-profile-name Consumption \
  --image "$ACR_SERVER/tools/postgres:16.16-bookworm" \
  --registry-server "$ACR_SERVER" --registry-identity "$IDENTITY_ID" --user-assigned "$IDENTITY_ID" \
  --secrets "pg-password=keyvaultref:${KV_URI}secrets/postgres-admin-password,identityref:${IDENTITY_ID}" \
  --env-vars "PGHOST=$PG_HOST" "PGUSER=$PG_USER" PGDATABASE=groundtruth PGSSLMODE=require \
    "PGPASSWORD=secretref:pg-password" \
  --command sleep --args infinity --cpu 0.25 --memory 0.5Gi --min-replicas 1 --max-replicas 1

az containerapp exec --name gt-dbshell --resource-group "$RG" --command sh
#   inside the container:  psql
az containerapp delete --name gt-dbshell --resource-group "$RG" --yes
```

`PGSSLMODE=require` encrypts the connection without verifying the server certificate, because the PostgreSQL image carries no CA bundle; the connection never leaves the virtual network. The toolbox connects as the administrator and can read all client content: open it only for a ticketed task, and delete it when done.

## Secret rotation

| Secret                    | Rotate                                                         | Who is affected                                                               |
| ------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `app-secret` (APP_SECRET) | Yearly, when someone with access leaves, or at once if exposed | Join codes, realtime tokens, sign-ins in progress. Sessions are not affected. |
| `oidc-client-secret`      | Before it expires (12 months as created)                       | Staff sign-in                                                                 |
| PostgreSQL password       | Yearly, or at once if exposed                                  | Database access, for up to a minute                                           |

Run these with the Key Vault Secrets Officer role. Values go through files in a private temporary directory, not command-line arguments, except where noted.

### Apply a Key Vault change now

Container Apps picks up a new secret version within 30 minutes and restarts the revision by itself. To apply it at once, save the reference again so the platform reads the current version, then restart the revision. A restart reconnects every device: do it between sessions.

```bash
IDENTITY_ID=$(az identity show --resource-group "$RG" --name "id-groundtruth-$ENV_NAME" --query id --output tsv)
KV_URI=$(az keyvault show --name "$KV" --query properties.vaultUri --output tsv)
SECRET=app-secret   # or oidc-client-secret, database-url, app-secret-previous
az containerapp secret set --name "$APP" --resource-group "$RG" \
  --secrets "$SECRET=keyvaultref:${KV_URI}secrets/$SECRET,identityref:$IDENTITY_ID" --output none
az containerapp revision restart --name "$APP" --resource-group "$RG" \
  --revision "$(az containerapp show --name "$APP" --resource-group "$RG" --query properties.latestRevisionName --output tsv)"
```

### APP_SECRET

`APP_SECRET` derives the keys for join-code lookup and display, realtime tokens, and the sign-in state cookie. A planned rotation keeps the old secret readable until every code issued under it has expired, so nothing breaks.

1. Save the current value as the previous secret:

   ```bash
   DIR=$(mktemp -d) && chmod 700 "$DIR"
   printf '%s' "$(az keyvault secret show --vault-name "$KV" --name app-secret --query value --output tsv)" > "$DIR/previous"
   az keyvault secret set --vault-name "$KV" --name app-secret-previous --file "$DIR/previous" --output none
   ```

2. Set the GitHub variable `GT_APP_SECRET_PREVIOUS_ENABLED` to `true` and run Deploy. The new revision receives `APP_SECRET_PREVIOUS`.
3. Write the new secret and apply it:

   ```bash
   openssl rand -base64 32 | tr -d '\n' > "$DIR/current"
   az keyvault secret set --vault-name "$KV" --name app-secret --file "$DIR/current" --output none
   rm -rf "$DIR"
   ROTATED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
   ```

   Then [apply it now](#apply-a-key-vault-change-now) or wait up to 30 minutes. From then on, new codes and tokens use the new key; existing codes still work and still display.

4. Wait until no code created before `ROTATED_AT` can still be used. Codes last `CODE_TTL_HOURS` (72) by default, but facilitators can choose later expiries. Check with the [toolbox](#database-access):

   ```sql
   SELECT count(*) FROM join_codes
    WHERE created_at < '<ROTATED_AT>' AND revoked_at IS NULL AND expires_at > now();
   ```

   To finish sooner, facilitators revoke and reissue those codes.

5. Set `GT_APP_SECRET_PREVIOUS_ENABLED` to `false`, run Deploy, then disable the old value: `az keyvault secret set-attributes --vault-name "$KV" --name app-secret-previous --enabled false`.

If `APP_SECRET` is exposed, rotate at once and skip the previous secret: do step 3 and apply it now. Whoever holds the secret can mint realtime tokens, so speed matters more than convenience. Every existing join code stops working (it can no longer be found or shown) and facilitators issue new ones; sign-ins in progress fail once; sessions are unaffected.

### OIDC client secret

```bash
APP_ID=<sign-in client id>
DIR=$(mktemp -d) && chmod 700 "$DIR"
az ad app credential reset --id "$APP_ID" --append --display-name "ground-truth-live $(date -u +%Y-%m)" \
  --years 1 --query password --output tsv | tr -d '\n' > "$DIR/oidc"
az keyvault secret set --vault-name "$KV" --name oidc-client-secret --file "$DIR/oidc" --output none
rm -rf "$DIR"
```

Apply it now or wait 30 minutes, sign in as staff to confirm, then delete the old credential and record the new expiry date:

```bash
az ad app credential list --id "$APP_ID" --query "[].{keyId:keyId, name:displayName, expires:endDateTime}" --output table
az ad app credential delete --id "$APP_ID" --key-id <old keyId>
```

### PostgreSQL administrator password

Changing the password breaks new database connections until the app has the new `database-url`, so run these steps back to back, between sessions. Expect up to a minute of errors. The `--admin-password` argument is briefly visible in your machine's process list: run it from your own workstation or Cloud Shell.

```bash
DIR=$(mktemp -d) && chmod 700 "$DIR"
# 44 URL-safe characters, so the password needs no escaping in the connection string.
openssl rand -base64 33 | tr '+/' '-_' | tr -d '\n' > "$DIR/password"
PG_HOST=$(az postgres flexible-server show --resource-group "$RG" --name "$PG" --query fullyQualifiedDomainName --output tsv)
PG_USER=$(az postgres flexible-server show --resource-group "$RG" --name "$PG" --query administratorLogin --output tsv)
printf 'postgres://%s:%s@%s:5432/groundtruth' "$PG_USER" "$(cat "$DIR/password")" "$PG_HOST" > "$DIR/url"

az postgres flexible-server update --resource-group "$RG" --name "$PG" --admin-password "$(cat "$DIR/password")" --output none
az keyvault secret set --vault-name "$KV" --name postgres-admin-password --file "$DIR/password" --output none
az keyvault secret set --vault-name "$KV" --name database-url --file "$DIR/url" --output none
rm -rf "$DIR"
```

Then [apply `database-url` now](#apply-a-key-vault-change-now) and confirm `/readyz` answers 200.

## Backups and point-in-time restore

PostgreSQL takes automated backups: daily snapshots plus continuous write-ahead log archiving. You can restore to any point in time within the retention window, 14 days by default (`postgresBackupRetentionDays`, 7 to 35). Backups are locally redundant unless `postgresGeoRedundantBackup` was `true` when the server was created; it cannot be turned on later.

A restore always creates a new server. Restore into the same subnet and private DNS zone so the app and the toolbox can reach it:

```bash
RESTORED="$PG-r$(date -u +%m%d%H%M)"
SUBNET_ID=$(az network vnet subnet show --resource-group "$RG" --vnet-name "vnet-groundtruth-$ENV_NAME" \
  --name snet-postgres --query id --output tsv)
ZONE_ID=$(az network private-dns zone show --resource-group "$RG" \
  --name "$PG.private.postgres.database.azure.com" --query id --output tsv)
az postgres flexible-server restore --resource-group "$RG" --name "$RESTORED" --source-server "$PG" \
  --restore-time "2026-12-01T09:30:00+00:00" --subnet "$SUBNET_ID" --private-dns-zone "$ZONE_ID"
RESTORED_HOST=$(az postgres flexible-server show --resource-group "$RG" --name "$RESTORED" \
  --query fullyQualifiedDomainName --output tsv)
```

The restored server has the same administrator login and password as the source had at the restore time. A restore can take from minutes to hours, depending on the database size and how much log must be replayed.

**Recover one workshop** (deleted by mistake, or purged while the client still needed it). In the toolbox, copy its rows out of the restored server and into production, and move its purge date so the retention job does not delete it again:

```sql
-- psql -h <RESTORED_HOST>
\copy (SELECT * FROM workshops        WHERE id = 'ws_…')          TO '/tmp/workshops.csv' CSV
\copy (SELECT * FROM workshop_tables  WHERE workshop_id = 'ws_…') TO '/tmp/tables.csv' CSV
\copy (SELECT * FROM workshop_members WHERE workshop_id = 'ws_…') TO '/tmp/members.csv' CSV
\copy (SELECT * FROM documents        WHERE workshop_id = 'ws_…') TO '/tmp/documents.csv' CSV

-- psql (production)
BEGIN;
\copy workshops FROM '/tmp/workshops.csv' CSV
\copy workshop_tables FROM '/tmp/tables.csv' CSV
\copy workshop_members FROM '/tmp/members.csv' CSV
\copy documents FROM '/tmp/documents.csv' CSV
UPDATE workshops SET purge_after = now() + interval '30 days' WHERE id = 'ws_…';
COMMIT;
```

Both servers must be on the same schema version. Join codes and guest sessions are not copied: facilitators issue new codes. If a staff user that a row refers to (`created_by`, `added_by`, `user_id`) was deleted since, the copy fails on that reference; set the column to null on the restored server and export again.

**Replace the whole database** (corruption, or a bad migration): point the app at the restored server. Everything written after the restore time is lost.

```bash
DIR=$(mktemp -d) && chmod 700 "$DIR"
printf '%s' "$(az keyvault secret show --vault-name "$KV" --name database-url --query value --output tsv)" \
  | sed "s#@[^:/]*:5432/#@$RESTORED_HOST:5432/#" > "$DIR/url"
az keyvault secret set --vault-name "$KV" --name database-url --file "$DIR/url" --output none
rm -rf "$DIR"
```

Then [apply `database-url` now](#apply-a-key-vault-change-now). The template still manages the original server by name, and the storage alert still watches it; adopting the restored server into `infra/azure` is a code change to plan before you rely on it. Keep the original server until the restored one is verified, then delete it.

**When done**, delete restored servers you no longer need (`az postgres flexible-server delete --resource-group "$RG" --name "$RESTORED" --yes`). They hold client data and cost money.

Test a restore every quarter: restore to a new server, count rows in `workshops` and `documents` from the toolbox, and delete it.

## Data retention and deletion

| Data                                                                                                                      | Kept until                                                                                                                           | Removed by                                                       |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Workshop content: tables, notes, Spotlight, suggestions, members, codes, documents                                        | Its purge date: the workshop date plus `RETENTION_DAYS` (90), or a date the facilitator sets, up to 365 days after the workshop date | The hourly retention job, or a facilitator deleting the workshop |
| Guest sessions                                                                                                            | Their code expires or is revoked                                                                                                     | Revocation at once; the retention job                            |
| Staff sessions                                                                                                            | 12 hours after the last activity                                                                                                     | The retention job                                                |
| Expired and revoked join codes                                                                                            | 30 days after expiry or revocation, so facilitators can see what happened to them                                                    | The retention job                                                |
| Audit events: workshop ids, actions, staff emails (as actors and in member changes), guest code ids and roles; no content | Indefinitely                                                                                                                         | By hand: [Other deletion requests](#other-deletion-requests)     |
| Staff users: email, name, Entra issuer and subject                                                                        | Indefinitely                                                                                                                         | By hand: [Other deletion requests](#other-deletion-requests)     |
| Database backups                                                                                                          | 14 days (`postgresBackupRetentionDays`)                                                                                              | The platform                                                     |
| Logs: request paths, client IP addresses, errors; no note text, codes, or tokens                                          | 30 days (`logRetentionDays`)                                                                                                         | The platform                                                     |
| Exports people downloaded; offline copies on facilitator and scribe devices                                               | Outside the service                                                                                                                  | The people who hold them; signing out clears a device            |

`RETENTION_DAYS` sets a workshop's purge date when the workshop is created. When a facilitator changes the workshop date, the purge date moves with it, unless a facilitator chose the deletion date or the new purge date would already have passed. Changing the variable does not move the purge dates of existing workshops; facilitators change those one workshop at a time.

### Delete one workshop on request

1. A facilitator of the workshop, or an administrator listed in `GT_ADMIN_EMAILS`, deletes it in the app. The server deletes the workshop, its tables, members, codes, documents, and guest sessions in one transaction, closes live connections to it, and records `workshop.deleted` with who deleted it and the workshop id, no content. Administrator access to a workshop they are not a member of is audited as `admin.access`.
2. If nobody can use the app, delete it from the [toolbox](#database-access) while nobody is connected to it:

   ```sql
   SELECT id, title, date, status, purge_after FROM workshops WHERE title ILIKE '%<client name>%';
   BEGIN;
   DELETE FROM sessions WHERE workshop_id = 'ws_…';
   DELETE FROM workshops WHERE id = 'ws_…';   -- cascades to tables, members, codes, documents
   INSERT INTO audit_events (workshop_id, actor_kind, actor_id, actor_label, action, detail)
   VALUES ('ws_…', 'system', NULL, 'Ground Truth live', 'workshop.deleted', '{"via": "operations"}');
   COMMIT;
   ```

   If someone might still have it open, restart the revision afterward so the realtime server drops its copy. Its documents cannot be stored again, because their workshop row is gone.

3. Tell the requester what remains: the deleted data stays in database backups until they age out (14 days), audit events keep the workshop id, and exports or device copies are outside the service.

### Other deletion requests

Purge old audit events when your policy sets a limit:

```sql
DELETE FROM audit_events WHERE at < now() - interval '<days> days';
```

Remove a staff member's personal data. If they are the last facilitator of a workshop, add another facilitator in the app first.

```sql
BEGIN;
UPDATE audit_events SET actor_label = 'removed user' WHERE actor_kind = 'staff' AND actor_id = '<user id>';
UPDATE audit_events SET detail = jsonb_set(detail, '{email}', '"removed user"')
 WHERE lower(detail->>'email') = lower('<email>');
DELETE FROM workshop_members WHERE lower(email) = lower('<email>');
DELETE FROM users WHERE id = '<user id>';   -- their sessions go with it
COMMIT;
```

Block their sign-in in Entra (or remove their assignment) first, or the next sign-in creates the user again.

The logs can hold their email address too. A server built before December 12, 2026 logged each change or removal of a member with the member's address in the request path; later builds log `:email` in its place. Those lines leave Log Analytics 30 days after they were written (`logRetentionDays`). To see whether any remain, search for the address as a URL holds it, with `@` written `%40`:

```kusto
let app = "ca-groundtruth-prod";
ContainerAppConsoleLogs
| where TimeGenerated > ago(30d) and ContainerAppName == app
| where Log has "/members/" and Log contains "<name>%40<domain>"
| project TimeGenerated, Log
```

If the request cannot wait for them to age out, remove those rows with Azure Monitor's [Delete Data API](https://learn.microsoft.com/azure/azure-monitor/logs/delete-log-data). It filters on whole column values, not on text inside `Log`, so name the rows by the `TimeGenerated` values the query returned. Tell the requester which of the two you did.

## Scaling

### A bigger container or database

[capacity.md](capacity.md) has the measured load of one replica, where it tops out, and what to watch.

- **Container:** `containerCpu` (`0.5`, `1.0`, `1.5`, `2.0`; memory is twice the vCPU in GiB), set in `main.bicepparam`. Keep `1.0`. The server's work runs on one core, so a bigger container carries no more rooms, and the realtime cost budgets assume a whole core: `0.5` needs them lowered first ([Realtime cost budgets](#realtime-cost-budgets)). Read CPU as cores, or as `cpuPercent` (of one core) in `Realtime load` ([Queries](#queries)), not as the container's percentage. When it stays above 70 percent of one core during sessions, `1.5` gives garbage collection room beside the busy core; past that, scale out (below). Raise the size, too, when the app runs out of memory ([The app runs out of memory](#the-app-runs-out-of-memory)); the heap limit and the memory alert follow it.
- **Database:** `postgresSkuName` and `postgresSkuTier` (default `Standard_B2s`, Burstable). A Burstable server runs at full speed only while it has CPU credits; when `cpu_credits_remaining` reaches zero it is held to its baseline. The app's load stays far below `Standard_B2s`'s baseline, but Microsoft does not recommend Burstable sizes for production: move to General Purpose (for example `Standard_D2ds_v5` and `GeneralPurpose`) for workshops with clients. A compute change restarts the server: do it between sessions. Storage grows by itself, doubling the disk and its cost each time, and never shrinks, so a deployment must not ask for less than the server has: the deploy workflow passes the current size as `GT_POSTGRES_CURRENT_STORAGE_GB`, and a deployment from a workstation must set it too (`az postgres flexible-server show --resource-group "$RG" --name <server> --query storage.storageSizeGb`). To add storage ahead of need, set `postgresStorageSizeGB` to a larger allowed size (64, 128, 256, and so on).

### Scaling beyond one replica

The app runs as exactly one replica because realtime state lives in the process: each Yjs document held by Hocuspocus, awareness and presence, the 30-second session cache, and the rate-limit counters. A second replica would hold its own copy of a document, and people connected to different replicas would stop seeing each other's edits. The database merge under a row lock prevents lost writes, not split views.

To run more than one replica:

1. **Realtime fan-out (app change).** Add the Hocuspocus Redis extension so document updates and awareness reach every replica through Redis. Read the installed version's documentation in `node_modules` first; Hocuspocus 4 is newer than most examples.
2. **Session ends on every replica (app change).** Sign-out, a join or sign-in that replaces a session, revocation, member and table changes, archive and reactivation, deletion, and the retention job's purges and expiries call the realtime bridge (`RealtimeBridge` in `apps/server/src/realtime/bridge.ts`) only in the replica that handled them, which closes only its own connections. Publish those events through Redis so every replica closes the matching connections. A session's expiry needs nothing more: each replica reads the session again when its expiry comes.
3. **Presence across replicas (app change).** `GET /api/workshops/:wid/presence` counts connections from the server's own view; aggregate across replicas.
4. **Request budgets (app change).** `apps/server/src/http/rate-limits.ts` keeps its budgets and failed-lookup counts in process memory, so each replica multiplies every budget, and each replica's guard against code guessing sees only its own failures. Keep them in Redis, and count the realtime sockets per address there too.
5. **Redis (infrastructure).** Add Azure Managed Redis with a private endpoint in the virtual network, Entra authentication or a key in Key Vault, and a new variable such as `REDIS_URL` in the contract and `.env.example`.
6. **Sticky sessions (infrastructure).** Set `stickySessions: { affinity: 'sticky' }` on the ingress in `containerapp.bicep`. Affinity keeps a browser's requests and its WebSocket on one replica; it works in single revision mode with HTTP ingress, and a client moves when its replica goes away.
7. **Replica count (infrastructure).** Raise `minReplicas` and `maxReplicas` in `containerapp.bicep`. The HTTP concurrency scale rule does not count open WebSockets well: use a fixed count (two for availability) or a CPU rule.
8. **Background work.** The retention job runs in every replica. Runs that overlap are safe: each purge locks its workshop and checks that it is still due, so a workshop is purged and audited once, and the deletions of expired sessions and codes skip rows another run holds (`apps/server/test/integration/retention.test.ts`). They are wasteful, since every replica reads the same due workshops: run the job on one replica or behind an advisory lock.
9. **Database connections.** Each replica opens up to 10. Check `max_connections` for the database size.

Update [architecture.md](architecture.md) ("Realtime" and "Configuration") in the same change.

### Realtime cost budgets

Before Yjs does the work, the realtime server estimates how long an update would take to apply, how long a document would take to load, and how long answering a device's sync messages would take, in cost units (`apps/server/src/realtime/cost.ts`; [architecture.md, "Realtime"](architecture.md#realtime)). The weights were measured on one core of a 2.1 GHz Xeon virtual machine with Node 22, about the core a `containerCpu` of `1.0` gives the app. There, one unit is about 0.3 µs of the slowest work Yjs does.

- **An update:** at most 250,000 units (`UPDATE_COST_BUDGET`). The slowest update accepted near the budget took 60 ms to apply. A costlier one is refused (`Refused a realtime update`, `problem` `cost`).
- **A document:** at most 2,500,000 units to load from scratch (`DOC_COST_BUDGET`). The slowest documents at the budget loaded in 0.6 to 1.0 s. A costlier stored document is not loaded (`Refused to load a realtime document over its cost budget`), and an update that would take a loaded one past the budget is refused.
- **A session:** 120,000 units a second over all its sockets, in bursts of up to 500,000 (`sessionCost` in `apps/server/src/realtime/server.ts`), about 40 ms of work a second. Refused updates count too, and so does the server's own work: 60 units for every message (`COST_WEIGHTS.message` in `cost.ts`) and 600 more for every update that changes a document (`COST_WEIGHTS.applied`). A small accepted update took 150 to 220 µs of the server's time in all, against a few microseconds for Yjs. Past the budget, the socket closes with 4029.
- **Answers:** a second budget per session over all its sockets, 120,000 units a second in bursts of up to 500,000 (`answerCost` in `server.ts`), pays for answering sync step 1s and for comparing read-only devices' sync step 2s with the document. Past the burst, the work waits its turn without holding up the document's writers. A socket whose answers would wait more than 10 seconds (`maxAnswerWaitMs`) closes with 4029 (`Closed a realtime socket over its session's sync answer budget`). A sync step 1, or a read-only device's sync step 2, over 256 KiB is refused. Opening a document connection is paid from this budget too, before it opens: 1,000 units, and 8 for each awareness state of the document, which the device receives as it opens. An open that would wait more than 10 seconds is refused with `unavailable` (`Refused a realtime document over its session's sync answer budget`, at most once a minute per session), and the device tries again later.
- **Time:** an accepted update that takes more than 100 ms to apply is logged (`Applied a slow realtime update`); over 500 ms, its socket also closes with 4029 (`slowUpdateMs` and `maxUpdateMs` in `server.ts`).

Honest work stays far below. In a simulated long busy day (five devices, about 6,000 writes, three runs), the costliest update was about 11,000 units, applied in 4 ms or less, and the costliest document about 90,000 units, loaded from scratch in under 11 ms: more than 20 times under each budget. Answering a new device that opens the busiest of those documents costs under 10,000 units, so a facilitator opening every document of a workshop at once rarely waits; one opening the documents of 50 tables that each had such a day can wait a few seconds for the last ones, and three devices of one facilitator doing so together can pass the 10 seconds, which closes a socket that then reconnects. Each device's messages for opening a document cost about 180 units of the session budget. A device back from time away that sends more than about 650 small changes at once, or more than 300 to one document, closes once with 4029 and sends the rest in its sync after it reconnects. A table document grows by about 400 units a note, so it reaches the budget at about 6,000 notes. The narrowest margin is a device bringing a whole document back to a server that no longer has it, in one sync step 2: up to about 210,000 units in those runs. A larger document is refused that way, and the device keeps a recovery copy.

To check the budgets on the host's kind of machine, after a Yjs upgrade, or after a change to how the app writes documents, run this with nothing else running (about a minute):

```sh
GT_SLOW_TESTS=1 npx vitest run --project unit apps/server/test/unit/cost.test.ts
```

It runs the busy day and the crafted updates at full size against a copy of Yjs that counts its own work, and times sync answers for documents with thousands of devices, crafted state vectors and sync step 2s included. It fails if an estimate is below the work counted, if an answer takes longer than its charge, if a document of the busy day is less than 20 times under the budget, or if an accepted update takes 200 ms or a load 2 s (twice the targets, for a machine with other work). A Yjs upgrade that changes the code the copy counts fails it at once (`The installed Yjs changed`): the bounds follow Yjs 13.6, so check them against the new code before the upgrade ships. On a slower core, lower the budgets in proportion; more vCPUs do not make one update faster. A document stored above a lowered budget can no longer be opened ([A document cannot be opened](#a-document-cannot-be-opened)).

## Monitoring

### Logs

| Table                     | What                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ContainerAppConsoleLogs` | The app's stdout and stderr. One JSON object per line from pino: `level` (30 info, 40 warn, 50 error, 60 fatal), `time`, `msg`, `reqId`, `req` (method, path without the query string, client address), `res.statusCode`, `responseTime` in milliseconds, `err`. Configuration errors at startup are plain text on stderr. |
| `ContainerAppSystemLogs`  | Platform events: image pulls, probe failures, container exits, revision provisioning, secret fetches.                                                                                                                                                                                                                      |
| `ContainerAppHTTPLogs`    | Ingress request logs, only when `enableHttpLogs` is `true`. They record full paths, including the sign-in callback's single-use authorization code. Turn them on for an investigation and off afterward.                                                                                                                   |
| `AzureDiagnostics`        | Key Vault audit events (`ResourceProvider == "MICROSOFT.KEYVAULT"`).                                                                                                                                                                                                                                                       |
| `AzureMetrics`            | PostgreSQL metrics. Server logs stay off; turn them on only for an investigation, because they can contain statement values.                                                                                                                                                                                               |

Health probes are not logged. Note text, names typed into notes, join codes, tokens, and cookies are never logged. A request that changes or removes a member carries the member's email address in its path; its line holds `/api/workshops/<workshop id>/members/:email` instead.

Hocuspocus prints some realtime closes itself, as plain text on stderr, for example `closing connection <socket id> (while handling ws:<wid>:t:<tid>) because of exception { code: 4003, reason: 'update-refused' }`. Version 4.10 has no logger option, so these lines are not JSON and cannot go through the app's logger; they carry a document name and a close reason, never content. The errors query below shows them because it includes stderr. The app's own line for the same event ([Realtime warnings](#realtime-warnings)) says why.

Stream the app's output live with `az containerapp logs show --name "$APP" --resource-group "$RG" --follow --format text` (add `--type system` for platform events). Logs reach Log Analytics a few minutes late. Run the queries below in the workspace's Logs page, or from a shell:

```bash
az monitor log-analytics query --workspace "$WORKSPACE" --output table --analytics-query '<query>'
```

### Queries

Each query starts with the app name: replace `prod` with your environment name.

Errors in the last day:

```kusto
let app = "ca-groundtruth-prod";
ContainerAppConsoleLogs
| where TimeGenerated > ago(1d) and ContainerAppName == app
| extend entry = parse_json(Log)
| extend level = toint(entry.level)
| where level >= 50 or Stream == "stderr"
| project TimeGenerated, RevisionName, Replica = ContainerGroupName, level,
          msg = tostring(entry.msg), error = tostring(entry.err.message), reqId = tostring(entry.reqId), Log
| order by TimeGenerated desc
```

Response times, in 15-minute buckets:

```kusto
let app = "ca-groundtruth-prod";
ContainerAppConsoleLogs
| where TimeGenerated > ago(1d) and ContainerAppName == app
| extend entry = parse_json(Log)
| where tostring(entry.msg) == "request completed"
| extend ms = todouble(entry.responseTime)
| summarize requests = count(), p50 = percentile(ms, 50), p95 = percentile(ms, 95), p99 = percentile(ms, 99)
    by bin(TimeGenerated, 15m)
| order by TimeGenerated asc
```

The slowest requests, with method and path. `request completed` lines carry the status and time, `incoming request` lines carry the path, and `reqId` joins them within one process:

```kusto
let app = "ca-groundtruth-prod";
let lines = ContainerAppConsoleLogs
    | where TimeGenerated > ago(1d) and ContainerAppName == app
    | extend entry = parse_json(Log)
    | extend reqId = tostring(entry.reqId), Replica = ContainerGroupName;
lines
| where tostring(entry.msg) == "request completed" and todouble(entry.responseTime) > 1000
| project TimeGenerated, Replica, reqId, ms = todouble(entry.responseTime), status = toint(entry.res.statusCode)
| join kind=leftouter (
    lines
    | where tostring(entry.msg) == "incoming request"
    | project Replica, reqId, method = tostring(entry.req.method), path = tostring(entry.req.url)
  ) on Replica, reqId
| project TimeGenerated, method, path, status, ms
| order by ms desc
| take 50
```

Refused and rate-limited requests: 403 comes from the Origin and content-type checks, 429 from rate limits.

```kusto
let app = "ca-groundtruth-prod";
ContainerAppConsoleLogs
| where TimeGenerated > ago(1d) and ContainerAppName == app
| extend entry = parse_json(Log)
| where tostring(entry.msg) == "request completed" and toint(entry.res.statusCode) in (403, 429)
| summarize requests = count() by status = toint(entry.res.statusCode), bin(TimeGenerated, 15m)
| order by TimeGenerated asc
```

Restarts. Every process start logs `Server listening at …`, so more than one start for the same replica means the container restarted:

```kusto
let app = "ca-groundtruth-prod";
ContainerAppConsoleLogs
| where TimeGenerated > ago(7d) and ContainerAppName == app
| where tostring(parse_json(Log).msg) startswith "Server listening"
| summarize starts = count(), first = min(TimeGenerated), last = max(TimeGenerated) by RevisionName, Replica = ContainerGroupName
| order by last desc
```

The platform's side of restarts, probe failures, and image pulls:

```kusto
let app = "ca-groundtruth-prod";
ContainerAppSystemLogs
| where TimeGenerated > ago(7d) and ContainerAppName == app
| summarize events = count(), last = max(TimeGenerated), example = take_any(Log) by Reason, Type
| order by last desc
```

Staff sign-in problems by reason (the reasons are listed in [Users cannot sign in](#users-cannot-sign-in)):

```kusto
let app = "ca-groundtruth-prod";
ContainerAppConsoleLogs
| where TimeGenerated > ago(1d) and ContainerAppName == app
| extend entry = parse_json(Log)
| extend msg = tostring(entry.msg)
| where msg in ("Staff sign-in refused", "Staff sign-in failed", "Could not start staff sign-in")
| summarize attempts = count(), last = max(TimeGenerated) by msg, reason = tostring(entry.reason)
```

Realtime load, per replica. Once a minute, while it holds a socket or a document, the server logs `Realtime load`: open sockets (`sockets`, and `peakSockets`, the most open at once in that minute), sockets cut in that minute because their device stopped answering (`droppedSockets`; [architecture.md, "Realtime"](architecture.md#realtime)), what waits to be sent to devices, counted as what the server has written and they have not confirmed, so the operating system's send buffers are in it (`queuedBytes`, `peakQueuedBytes`, the most at once in that minute, and `queueBudgetBytes`, the budget for it) and the sockets cut in that minute to keep it within its budget (`shedSockets`), the most open from one address (`busiestAddressSockets`, refused past 600), loaded documents, documents whose last store failed (`failedStores`), its CPU as a percentage of one core, its memory, and the event loop's delay in milliseconds. [capacity.md, "What to watch"](capacity.md#what-to-watch) gives the levels that matter. For a live count per workshop, facilitators use the control room, which reads `GET /api/workshops/:wid/presence`.

```kusto
let app = "ca-groundtruth-prod";
ContainerAppConsoleLogs
| where TimeGenerated > ago(12h) and ContainerAppName == app
| extend entry = parse_json(Log)
| where tostring(entry.msg) == "Realtime load"
| project TimeGenerated, Replica = ContainerGroupName, sockets = toint(entry.sockets), peakSockets = toint(entry.peakSockets),
          droppedSockets = toint(entry.droppedSockets), shedSockets = toint(entry.shedSockets),
          peakQueuedMb = tolong(entry.peakQueuedBytes) / 1048576, busiestAddress = toint(entry.busiestAddressSockets),
          documents = toint(entry.documents), failedStores = toint(entry.failedStores), cpuPercent = toint(entry.cpuPercent),
          rssMb = toint(entry.rssMb), loopDelayP99 = todouble(entry.eventLoopDelayMs.p99),
          loopDelayMax = todouble(entry.eventLoopDelayMs.max)
| order by Replica asc, TimeGenerated asc
```

### Metrics and alerts

Alerts email `GT_ALERT_EMAIL` through the action group `ag-groundtruth-<env>`:

| Alert                                               | Fires when                                                                                      | Do this                                                                                                                                                                                                                                                                       |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alert-groundtruth-<env>-app-restarts` (severity 1) | A replica has restarted (`RestartCount` above 0)                                                | [The app will not start](#the-app-will-not-start). The count belongs to the replica, so the alert stays fired until the replica is replaced: after fixing the cause, restart the revision to clear it.                                                                        |
| `alert-groundtruth-<env>-app-5xx` (severity 2)      | More than 10 server errors in 5 minutes (`alertServerErrorThreshold`)                           | Run the error query. A 503 with the code `unavailable`: [The database is unreachable](#the-database-is-unreachable). A 503 from the ingress, without the app's JSON: the replica is starting, stopping, or not answering ([The app will not start](#the-app-will-not-start)). |
| `alert-groundtruth-<env>-app-memory` (severity 2)   | The container uses more than 80 percent of its memory (`WorkingSetBytes`, `alertMemoryPercent`) | [The app runs out of memory](#the-app-runs-out-of-memory). It catches memory that grows slowly. Memory that runs out within seconds restarts the replica before this alert is evaluated, and the restart alert reports it.                                                    |
| `alert-groundtruth-<env>-db-storage` (severity 2)   | Database storage above 80 percent (`alertDatabaseStoragePercent`)                               | [The database is full or slow](#the-database-is-full-or-slow).                                                                                                                                                                                                                |

Nothing watches the app from outside: the template creates no Application Insights resource, so it has no availability test. To hear about an outage before users report it, add one by hand. Create a workspace-based Application Insights resource on the `log-groundtruth-<env>` workspace, add a standard test of `https://<host>/readyz` from at least five locations that expects 200, and point the alert rule the test creates at the `ag-groundtruth-<env>` action group; until then that alert shows only in the portal. `/readyz` answers 503 when the database is unreachable or behind the build's migrations, so the test also catches a database outage.

Useful metrics: on the container app, `UsageNanoCores`, `WorkingSetBytes`, `Requests` (split by `statusCodeCategory`), and `RestartCount`; on PostgreSQL, `cpu_percent`, `memory_percent`, `storage_percent`, `active_connections`, `connections_failed`, `disk_queue_depth`, and on Burstable sizes `cpu_credits_remaining`.

```bash
az monitor metrics list --resource "$(az containerapp show --name "$APP" --resource-group "$RG" --query id --output tsv)" \
  --metric UsageNanoCores WorkingSetBytes --interval PT5M --aggregation Maximum --output table
```

## Runbooks

### The app will not start

Symptoms: Deploy fails at "Wait for the new revision" while the previous revision keeps serving; the restart alert fires; or, after a restart, the site answers 503 or not at all.

1. See which revision is failing and why:

   ```bash
   az containerapp revision list --name "$APP" --resource-group "$RG" --all --output table \
     --query '[].{revision:name, active:properties.active, health:properties.healthState, state:properties.runningState, provisioning:properties.provisioningState, image:properties.template.containers[0].image}'
   az containerapp logs show --name "$APP" --resource-group "$RG" --type system --tail 50 --format text
   az containerapp logs show --name "$APP" --resource-group "$RG" --type console --tail 100 --format text
   ```

2. Match what you see:

   | You see                                                                       | Cause and fix                                                                                                                                                                                                                                                                                                                                                               |
   | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `ErrImagePull` or an image pull error in system logs                          | The tag is not in the registry (`az acr repository show-tags`), or the app identity lost AcrPull on the registry. Redeploy an existing tag, or run an infrastructure deployment to restore the role assignment.                                                                                                                                                             |
   | A Key Vault reference error while provisioning                                | A referenced secret is missing, disabled, or empty, or the identity lost Key Vault Secrets User. `az keyvault secret list --vault-name "$KV" --output table`; set or enable the secret.                                                                                                                                                                                     |
   | `The server configuration is not valid:` on stderr, followed by a list        | A variable is missing or invalid. The list names each one. Fix the GitHub variable or the Key Vault secret and deploy again.                                                                                                                                                                                                                                                |
   | `The server could not start` with `ECONNREFUSED`, `ETIMEDOUT`, or `ENOTFOUND` | PostgreSQL is stopped, restarting for maintenance, or unreachable. `az postgres flexible-server show --resource-group "$RG" --name "$PG" --query state`. Start it, or wait for maintenance to finish.                                                                                                                                                                       |
   | `password authentication failed`                                              | `database-url` and the server password disagree. Rewrite both ([PostgreSQL administrator password](#postgresql-administrator-password)).                                                                                                                                                                                                                                    |
   | A certificate error such as `unable to get local issuer certificate`          | The server certificate chain is not one Node.js trusts. Check the server's TLS settings in the portal; do not turn verification off.                                                                                                                                                                                                                                        |
   | A migration error (an SQL error during startup)                               | The migration's transaction rolled back, so the schema is unchanged. Roll back by image, fix the migration, and deploy again.                                                                                                                                                                                                                                               |
   | Startup probe failures with no error, during a long migration                 | The server listens only after migrations finish, and the startup probe allows about 100 seconds. `failureThreshold` is already at the platform maximum of 10, so for a known long migration raise the startup probe's `periodSeconds` in `containerapp.bicep` for that release (30 gives about 5 minutes; the maximum is 240) and deploy with an infrastructure deployment. |
   | Exit code 134 and `JavaScript heap out of memory` on stderr, or exit code 137 | The server ran out of memory: [The app runs out of memory](#the-app-runs-out-of-memory).                                                                                                                                                                                                                                                                                    |
   | `/readyz` answers 503 with `"schema": "pending"` while the process runs       | The database is behind this build's migrations, for example after pointing the app at a restored server. The readiness probe does not see it. Restart the revision: startup applies the migrations.                                                                                                                                                                         |

3. When a running app stopped answering and the cause is unclear, roll back ([Activate the previous revision](#activate-the-previous-revision)), then investigate.

A stop that arrives before migrations begin ends the process at once. One that arrives during migrations lets them finish for up to 20 seconds, then exits with code 0 without listening. Migrations still running then, or still waiting for another process to finish migrating, end in the database: their transaction rolls back at once and lets go of its locks, the process exits with code 0, and the next start runs them again. The stop logs what it cut short: `Migrations stopped before they finished; they rolled back` (warn), with the versions that were `pending`, the `phase` (`running`, or `waiting for another process to finish migrating`), and how long that lasted in `ms`. Migrations that failed for another reason while the server was stopping log `Migrations failed while the server was stopping` (warn) with the error. A stop during a deployment's first start is the usual cause, and needs nothing; the same line at every start means the migration takes longer than the start allows (the row above). `npm run test:bundle` checks both.

### The app runs out of memory

Symptoms: the memory alert fires, when memory grew slowly; or, when it ran out within seconds, only the restart alert fires, and the replica's last lines on stderr end in `JavaScript heap out of memory` (exit code 134), or the system log shows exit code 137 or `OOMKilled` with nothing on stderr.

The container has twice its vCPU in GiB of memory, and `NODE_OPTIONS=--max-old-space-size` gives Node's heap three quarters of it: 1,536 MiB of 2 GiB at the default size. The rest is for what lives outside the heap, such as buffers, sockets, and the code. Large workshops are what fill it: one at its bounds takes about 600 MiB once open, and each export or merge of it takes more while it runs ([capacity.md, "Workshops at their bounds"](capacity.md#workshops-at-their-bounds)).

- **The alert:** the container has used more than 80 percent of its memory for a moment in the last 5 minutes, and the heap runs out at about 83 percent, so little is left; nothing has failed yet. It clears once memory falls back: exports and merges free theirs when they finish, and a workshop its documents once every device has left it.
- **Exit code 134:** the heap filled and the process stopped itself. Rooms reconnect once it starts again, and the facilitators' and scribes' devices send what it had not stored.
- **Exit code 137:** the container's memory limit stopped the process before its heap filled: memory outside the heap outgrew its quarter. What waits to be sent to devices lives there and in the operating system's send buffers, which count toward the container's memory too, and keeps within its own budget, half of that quarter ([architecture.md, "Realtime"](architecture.md#realtime)). In `Realtime load` before the restart ([Queries](#queries)), `peakQueuedBytes` near `queueBudgetBytes` and `shedSockets` above 0 mean devices stopped reading what they asked for; many from one place are a hostile client ([Realtime warnings](#realtime-warnings)). A heap limit that is missing or too high leaves less outside the heap than that, so check it too; an infrastructure deployment restores it.

  ```bash
  az containerapp show --name "$APP" --resource-group "$RG" \
    --query "properties.template.containers[0].{memory:resources.memory, nodeOptions:env[?name=='NODE_OPTIONS'].value}"
  ```

1. Find what filled it: `Realtime load` ([Queries](#queries)) has the loaded documents and `rssMb` minute by minute, and `workshop.imported` audit entries show which workshops arrived large. A default container holds two workshops at their bounds open while it exports, imports, or merges one: these take turns, one at a time for each GiB of heap, and one that waits 30 seconds is refused with 503 `busy` and logged as `Backup work waited too long` ([Backups are refused or cut off](#backups-are-refused-or-cut-off)). The files of finished exports wait outside the heap until devices have read them, 64 MiB at most.
2. If it happens again in sessions, raise `containerCpu` to `1.5` between sessions: 3 GiB and a heap of 2,304 MiB. The heap limit and the alert follow the size. Each 700 MiB of heap holds about one more workshop at its bounds.

### Users cannot sign in

**Staff.** Failed sign-ins land on `/signed-out?error=<reason>`. Ask for the reason, or find it with the sign-in query in [Monitoring](#queries).

| Reason                 | Meaning and fix                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `state_missing`        | The sign-in took more than 10 minutes, the browser dropped the state cookie, or it started on a host other than `APP_ORIGIN` (such as the default host after a custom domain switch). Start again from the `APP_ORIGIN` host.                                                                                                                                                        |
| `state_invalid`        | The state cookie was altered or sealed with an unknown key, for example across an emergency `APP_SECRET` rotation. Start again.                                                                                                                                                                                                                                                      |
| `provider_unavailable` | The server could not load the issuer's configuration. Check `GT_OIDC_ISSUER` (`https://login.microsoftonline.com/<tenant-id>/v2.0`) and that `<issuer>/.well-known/openid-configuration` answers.                                                                                                                                                                                    |
| `provider_error`       | The code exchange failed. Most often the client secret expired or is wrong: check `az ad app credential list` and rotate. The log entry carries the provider's error.                                                                                                                                                                                                                |
| `email_missing`        | The ID token has no usable email. Add the `email` optional claim and make sure the account has a mail address.                                                                                                                                                                                                                                                                       |
| `email_unverified`     | The provider marked the email unverified.                                                                                                                                                                                                                                                                                                                                            |
| `domain_not_allowed`   | The email's domain is not in `GT_OIDC_ALLOWED_EMAIL_DOMAINS`. Add it only if those people should be staff.                                                                                                                                                                                                                                                                           |
| `tenant_not_allowed`   | The token's tenant is not in `GT_OIDC_ALLOWED_TENANT_IDS`.                                                                                                                                                                                                                                                                                                                           |
| `account_conflict`     | A user record with this email belongs to another Entra account, usually because the person's account was recreated. Confirm it is the same person, then release the old binding in the [toolbox](#database-access): `UPDATE users SET oidc_issuer = NULL, oidc_subject = NULL WHERE lower(email) = lower('<email>');`. The next sign-in claims the record and keeps its memberships. |
| `signin_failed`        | An unexpected server error. Look for `Staff sign-in failed` in the error query.                                                                                                                                                                                                                                                                                                      |

Errors shown on the Microsoft sign-in page never reach the app: `AADSTS50011` means the redirect URI is missing (add `<APP_ORIGIN>/api/auth/callback`); `AADSTS50105` means the user is not assigned to the app; `AADSTS700016` means the client ID or tenant is wrong.

A staff member who signs in but sees no workshops is not a member yet: a facilitator adds them by email.

**Guests.** Participants and scribes join with a code:

- _We couldn't find that code_: a typo, a code from another environment, or a code issued before an `APP_SECRET` rotation whose previous secret is now retired. The facilitator issues a new code.
- _This code has expired_, _was turned off_, or is used up: the facilitator issues a new code, with a higher use limit if needed.
- _Too many requests from this network_ or _from this device_: request budgets count per client address, and a venue network often shows every device in the room as one address. They are sized for two full rooms behind one address, each with 3 facilitator devices, 6 scribes, and 120 participants, joining together, reconnecting together after a restart, and working all day ([architecture.md, "REST API"](architecture.md#rest-api)). The answer carries `Retry-After`, and a minute's wait clears it. Count refusals with the refused-requests query ([Queries](#queries)). Many at a venue with more than two rooms behind one address mean the budgets in `apps/server/src/http/rate-limits.ts` need raising for it. A refusal _from this device_ is one session sending far more than any page does.
- _Too many tries with codes that didn't work_: the address used up its failed code lookups for 15 minutes, because people mistyped codes or someone is guessing. Join with the QR code or the join link, which carry the code, or wait. If the log also has `Many failed code lookups across the server`, see the next paragraph.
- _This request must come from the Ground Truth live app_: the page was opened on a host other than `APP_ORIGIN`, such as an old host or QR code after a domain change. Use a current join link.

**Many failed code lookups.** The warning `Many failed code lookups across the server` (`failedLookups`) means 1,000 lookups of codes that do not exist in 15 minutes, far more than rooms mistype: someone is guessing codes from many addresses. Until the pace has stayed lower for 15 minutes, every address gets three failed lookups per 15 minutes instead of 50, plus one for each person who joined from it, so a room that has started arriving keeps room for its typos. A venue whose first arrivals mistype more than three times before anyone gets in waits up to 15 minutes: people can join from mobile data meanwhile. Guessing stays slow ([security.md, "Rate limits"](security.md#rate-limits)), so the codes need nothing. Do check whether one code is joined far more often than its room holds, which is how a guesser earns more tries with a valid code. In the [toolbox](#database-access):

```sql
SELECT actor_id AS code_id, workshop_id, count(*) AS joins
FROM audit_events
WHERE action = 'guest.joined' AND at > now() - interval '1 hour'
GROUP BY 1, 2 ORDER BY joins DESC LIMIT 10;
```

Revoke such a code and issue a new one to the room. An attack that lasts days calls for edge rate limiting ([security.md](security.md#residual-risks-and-recommended-hardening), residual risk 2).

### A table's notes are not syncing

Symptoms: one table's edits do not appear on other devices, or the control room shows stale counts for one table.

1. **One device or all?** If only one device is affected, reload it. Notes saved while it was offline stay on the device and sync on reconnect.
2. **Can the scribe still write?** A revoked or expired scribe code ends the session and closes its connection, and an archived workshop is read-only for everyone. Check the workshop's codes and status in the app, and the audit trail for `code.revoked`, `workshop.archived`, or `table.removed`. Fix by reissuing a scribe code or reactivating the workshop.
3. **Is it the network?** If every device on the venue network fails while phones on mobile data work, the network blocks WebSockets to `/collab`. Use another network.
4. **Is the server healthy?** Check `/readyz`, then run the error query for `Realtime hook failed` and database errors.
5. **Was an update refused?** The realtime server refuses an update over 256 KiB (a sync step 2 over 1 MiB), one the document kind does not allow, and one that would cost too much to integrate. Each refusal is logged as `Refused a realtime update` with the document name and the reason, and the device keeps a recovery copy before it loads the document again ([Realtime warnings](#realtime-warnings)). If nobody can open the document at all, see [A document cannot be opened](#a-document-cannot-be-opened).
6. **Recover the content.** A device whose changes the workshop refused (it was archived, the session ended, an update was refused, or the workshop is full) shows **Some changes on this device couldn't be saved to the workshop.**, and its **Download** saves exactly those changes. A device that still holds notes that never synced, because it is offline or its connection is blocked, saves everything it shows, those notes included, with **Download backup (JSON)** on **Harvest**. A facilitator merges either file into the workshop (**Import a backup**, then **Merge into this workshop**), which adds missing notes and skips existing ones.

If the server is at fault and a restart is needed, restart the revision between rounds: pending document stores flush on shutdown, and devices reconnect within seconds.

### Backups are refused or cut off

Symptoms: people report "The server is busy with other backups", "The backup arrived too slowly, so nothing was added", or an export whose download fails partway.

Exports, imports, and merges take turns, one at a time on a default container, and each has to keep moving ([architecture.md, "Backup format"](architecture.md#backup-format)). Find the lines below with the errors query, changing the level filter to `level >= 40`.

| Message (level)                                                                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Backup work waited too long` (warn): `running`, `waiting`                            | A backup waited 30 seconds for its turn and was refused with 503 `busy`. One or two after a session ends are people exporting together, and trying again works. Many in a row mean the line stays full: the audit trail's `workshop.exported` entries show which workshop and whose sessions; revoke the code they joined with if they are not the room's own people.                                                     |
| `A backup moved too slowly and was ended` (warn): `transfer`, `why`, `moved`, `total` | An upload (`transfer` `upload`, answered 408 `upload_too_slow`) or an export's download (`export`, cut off) moved less than 32 KiB a second over 10 seconds (`why` `stalled`) or took more than 240 seconds (`too_long`). `moved` and `total` are bytes. Nothing was written, and nobody else waited for it. A person this happens to needs a better connection for the file; the same backup works from another network. |

A backup's turn never outlasts the server's work on it, so nothing here needs a restart.

### Realtime warnings

The realtime server bounds what one device can make it do ([architecture.md, "Realtime"](architecture.md#realtime)). When a device reaches a bound, the server logs it with the document name and sizes, never content. Find these with the errors query, changing the level filter to `level >= 40`.

| Message (level)                                                                                                                                                          | Meaning                                                                                                                                                                                                                                                                                                                                                                                     | Do this                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Refused a realtime update` (warn): `doc`, `problem`, `bytes`                                                                                                            | A device sent an update the document does not allow, so the document's connection closed (`update-refused`). The document is unchanged; the device keeps a recovery copy and reloads it. `problem` says why: `cost` when it would cost too much to integrate; `notes`, `table-notes`, `note-bytes`, or `workshop-cost` when it would take the workshop past one of its bounds.              | Nothing for an occasional one. Many for one workshop, `cost` above all, mean crafted updates or a broken client: find who is connected in the control room, and revoke the code or remove the member. For a bound: [A workshop is full](#a-workshop-is-full).                                      |
| `Closed a realtime socket over its session's update cost budget` (warn): `doc`, `estimate`                                                                               | A session sent updates costlier than its budget allows, refused ones included, or more messages of any kind than it allows. Its socket closed with 4029 and the device reconnects after a pause.                                                                                                                                                                                            | Nothing for one after a device comes back with a lot of offline work. Repeated ones: as above.                                                                                                                                                                                                     |
| `Closed a realtime socket over its session's sync answer budget` (warn): `doc`, `estimate`                                                                               | A session asked for more sync answers than its budget lets it wait for, about 10 seconds: very many large documents opened at once, or crafted sync messages. Its socket closed with 4029 and the device reconnects after a pause.                                                                                                                                                          | Nothing for one when a facilitator opens or reloads a large workshop. Repeated ones for one session: as above.                                                                                                                                                                                     |
| `Refused a realtime document over its session's sync answer budget` (warn): `doc`, `estimate`                                                                            | A session opened more document connections than its budget lets it wait for, or opened one again and again: the device was told to try again later (`unavailable`). Logged at most once a minute per session.                                                                                                                                                                               | Nothing for one when several devices of one facilitator open a large workshop together. Repeated ones for one session: as above.                                                                                                                                                                   |
| `Refused a realtime sync step 1` (warn): `doc`, `bytes`                                                                                                                  | A device sent a state vector over 256 KiB, far larger than any document needs. That document's connection closed (`update-refused`).                                                                                                                                                                                                                                                        | A broken or hostile client: as above.                                                                                                                                                                                                                                                              |
| `Applied a slow realtime update` (warn): `doc`, `bytes`, `structs`, `estimate`, `ms`                                                                                     | An accepted update took more than 100 ms to apply. Over 500 ms its socket also closed with 4029.                                                                                                                                                                                                                                                                                            | Check the container's CPU (`UsageNanoCores`): on a busy or throttled container, raise `containerCpu`. On an idle one, the cost estimate is low for this kind of update: keep the log line (it holds no content) and calibrate the budgets again ([Realtime cost budgets](#realtime-cost-budgets)). |
| `Refused to load a realtime document over its cost budget` (error): `doc`, `bytes`, `cost`, `budget`                                                                     | The stored document would take the server more than about a second to load, so nobody can open it (`unavailable`). Logged at most once a minute per document.                                                                                                                                                                                                                               | [A document cannot be opened](#a-document-cannot-be-opened).                                                                                                                                                                                                                                       |
| `Merged a realtime document over its cost budget` (warn): `doc`, `cost`, `budget`                                                                                        | Two processes held the same document (during a deploy), and their changes together are over the budget. Where it is loaded it takes no change that adds cost; at its next load it is refused.                                                                                                                                                                                               | After the deploy, [A document cannot be opened](#a-document-cannot-be-opened).                                                                                                                                                                                                                     |
| `Realtime hook failed` (error): `hook` `onTablesChanged`, `err.code` `document_full`                                                                                     | The tables registry has no room left in its cost budget, so the server skipped writing a table change to it. The table change itself is saved.                                                                                                                                                                                                                                              | [A document cannot be opened](#a-document-cannot-be-opened): set the registry's row aside, and the server starts it again from the database.                                                                                                                                                       |
| `Realtime hook failed` (error): `hook` `onTablesChanged`, `err.code` `workshop_full`                                                                                     | The workshop's documents together are at its cost bound, reserve included, so the server skipped writing a table change to the registry. The table change itself is saved.                                                                                                                                                                                                                  | [A workshop is full](#a-workshop-is-full).                                                                                                                                                                                                                                                         |
| `Could not count a workshop's documents` (warn): `err`                                                                                                                   | The database did not answer when the server counted a workshop's stored documents against its bounds. Until a count works, only the documents loaded count; the server tries again after 1 second, then twice as long each time up to a minute.                                                                                                                                             | Check the database (`/readyz`); [The database is unreachable](#the-database-is-unreachable).                                                                                                                                                                                                       |
| `Could not count a document's notes` (warn): `doc`, `err`                                                                                                                | The note count could not read a change to a loaded document, so its workshop's count of notes may be off until the document loads again.                                                                                                                                                                                                                                                    | Nothing if rare. Report repeated ones as a bug, with the line.                                                                                                                                                                                                                                     |
| `Could not track a realtime document's cost` (warn): `doc`, `err`                                                                                                        | The cost count could not read a change. The document is counted again from its state before the next update is accepted.                                                                                                                                                                                                                                                                    | Nothing if rare. Report repeated ones as a bug, with the line.                                                                                                                                                                                                                                     |
| `Could not check a realtime session's expiry` (warn): `err`                                                                                                              | The database did not answer when a session's expiry came. The server keeps the session's connections and asks again every 30 seconds.                                                                                                                                                                                                                                                       | Check the database (`/readyz`).                                                                                                                                                                                                                                                                    |
| `Could not check realtime access with the database` (warn): `err`, `failures`                                                                                            | The database did not answer when a device opened a document, so the device was told to try again in a few seconds (`unavailable`). Logged at the first failure and then at most once a minute, with the number since the last line.                                                                                                                                                         | [The database is unreachable](#the-database-is-unreachable).                                                                                                                                                                                                                                       |
| `Closed a realtime socket that stopped reading` (warn): `waiting`, `heldMessages`                                                                                        | A device asked for documents and stopped reading what it was sent: its sync answers waited longer than what it holds takes at 128 kbit/s plus 10 seconds, or it sent more than 1,000 messages or 4 MiB behind answers that waited, or more than 16 MiB waited for it. Its socket closed with 4029.                                                                                          | Nothing for one; a device on a failing network does this. Many from one place: a hostile client, as above.                                                                                                                                                                                         |
| `Closed the realtime sockets with the most waiting to be sent` (warn): `sockets`, `freedBytes`, `queuedBytes`, `budgetBytes`                                             | What waited to be sent to all devices reached its budget (`queueBudgetBytes` in `Realtime load`), so the server cut the `sockets` holding the most until they held less than three quarters of it, those that had confirmed nothing for 2 seconds first. Devices that read hold far less, so these are devices that stopped reading. A cut device sees its socket end without a close code. | As above. Repeated ones keep the server within its memory, but a room that keeps reaching the budget with devices that read needs a bigger container ([The app runs out of memory](#the-app-runs-out-of-memory)).                                                                                  |
| `Could not finish moving notes` (warn): `workshopId`, `failures`, `err`                                                                                                  | The server could not finish the moves and deletes among a workshop's notes ([architecture.md, "Moves and deletes"](architecture.md#moves-and-deletes)), usually because the database did not answer. Every device still shows each note once. It tries again after 1 second, then twice as long each time up to a minute, and logs the first failure and then one a minute.                 | [The database is unreachable](#the-database-is-unreachable) if it repeats.                                                                                                                                                                                                                         |
| `Could not finish moving notes: the workshop is full` (warn): `workshopId`, `reason`                                                                                     | A document's budget or the workshop's bounds left no room for the server's own writes, so old copies of moved notes stay and keep counting as notes. Every device still shows each note once. Tried again with the workshop's next change; logged at most once a minute.                                                                                                                    | [A workshop is full](#a-workshop-is-full).                                                                                                                                                                                                                                                         |
| `A moved note did not settle; left as it is` (warn): `workshopId`, `rounds`                                                                                              | The server looked at one note eight times in a row and each pass left something to do, as when devices keep moving the same note. It leaves the note until someone changes it.                                                                                                                                                                                                              | Nothing for one. Many for one workshop: ask the room whether a note shows twice or in the wrong table, and have a facilitator move or delete it.                                                                                                                                                   |
| `Could not delete the old copy of a note moved to a removed table` (warn): `workshopId`, `err`; `Could not read the notes moved to a removed table` (warn): `doc`, `err` | A table was removed while a note moved into it was still being finished, and the server could not take the note's old copy out of the table it came from.                                                                                                                                                                                                                                   | The note may show again in its old table after a minute: a facilitator deletes it there.                                                                                                                                                                                                           |

### A document cannot be opened

Symptoms: every device fails to open one table or workshop document and keeps trying; the error log has `Refused to load a realtime document over its cost budget` with the document's name (`ws:<wid>:...`; [architecture.md, "Realtime documents"](architecture.md#realtime-documents) names the kinds).

The stored document is intact, but loading it would keep the server busy for seconds or longer, stalling every workshop. It got there through updates stored before the cost bounds existed, or through a merge of two processes' copies (the merge warning above). Server-side writes keep to the budget: a backup too large for one table is refused before anything is written (`table_too_large`, naming the table). While the document cannot be opened, exporting or merging into its workshop answers `document_too_large`, naming the table.

1. If the warnings point to crafted updates, end the sender's access first: revoke the code or remove the member.
2. If a merge warning came from a running process, restart the revision between sessions, so no process holds the document.
3. In the [toolbox](#database-access), set the row aside. It keeps the content for recovery and is still deleted with its workshop:

   ```sql
   UPDATE documents SET name = name || ':set-aside:' || version WHERE name = '<document name>';
   ```

4. The next device to open the document starts it again, as a new document starts. Devices that hold a copy send what it has. A copy that is over the budget too is refused: that device keeps a recovery copy (Download) and then loads the new document. A facilitator brings the notes back by merging a backup or recovery copy into the workshop, which adds missing notes and skips existing ones. The tables registry (`ws:<wid>:tables`) needs no copy: the server starts it again from the workshop's tables in the database.
5. Once the notes are back, delete the set-aside row: `DELETE FROM documents WHERE name LIKE '<document name>:set-aside:%';`. Deleting the document's table deletes the document but not the set-aside row; delete it then too.

### A workshop is full

Symptoms: notes stop saving at one table or across a workshop, and its devices keep recovery copies; the warnings have `Refused a realtime update` for its documents (`ws:<wid>:...`) with the `problem` `notes`, `table-notes`, `note-bytes`, or `workshop-cost`; a suggestion answers `workshop_full`; a merge answers `too_many_notes`, `notes_too_large`, `workshop_full`, or `table_too_large`.

The workshop reached one of its bounds ([architecture.md, "Workshop bounds"](architecture.md#workshop-bounds)): 15,000 notes, 2,000 in one table's notes or in its confidential notes, 25 MB of notes in its backup, or 10 million cost units over all its documents. Suggestions stop 2 million units short of that, so people who flood them never stop the notes. A heavy two-day workshop stays five times or more below each of them, and 2.3 times below the cost bound when every note answers a Spotlight card, so a full workshop has usually run for many days, taken in several merges, or met a broken or hostile writer. Deleting notes always goes through, and frees room under the bounds on notes and bytes at once.

1. If one table's documents have most of the refusals, the workshop filled within hours, or suggestions answer `workshop_full` while notes still save, look for a broken or hostile writer first: find who is connected in the control room, and revoke the code or remove the member.
2. `table-notes`: that table's notes, or its confidential notes, are full. Scribes move notes to another table before the workshop's other bounds are reached, or delete the ones nobody needs.
3. `workshop-cost` with notes well below their bounds: long play, Spotlight above all, grows the documents' cost while they stay loaded. It drops back to what the documents hold once they load again, after every device has left the workshop, overnight or between sessions. Restarting the revision between sessions does the same for every workshop.
4. To go on in a workshop that is truly full, a facilitator saves it with **Download backup (JSON)** and brings the file in with **Import a backup** on **Workshops**, as a new workshop: a workshop's backup always imports again, and the new workshop's documents start at the size of what they hold, without the history of edits and Spotlight play. Add the staff and create codes for the new workshop, and archive the old one.
5. Once there is room, the devices' recovery copies (**Download**) are merged into the workshop that goes on (**Merge into this workshop**), which adds the missing notes and skips the rest.

### The database is full or slow

**Full.** Storage grows automatically before the disk fills, doubling the disk and its cost, and never shrinks; the storage alert at 80 percent is the early warning. The next infrastructure deployment picks up the new size by itself. Find what grows, in the [toolbox](#database-access):

```sql
SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) AS size
  FROM pg_catalog.pg_statio_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 10;
SELECT count(*) AS overdue FROM workshops WHERE purge_after < now();
```

- `documents` grows with edit history. Expected; retention removes workshops past their purge dates.
- Overdue workshops mean the retention job is failing: look for `Retention run failed` in the error query.
- `audit_events` grows forever: purge by policy ([Other deletion requests](#other-deletion-requests)).

**Slow.**

1. Check `cpu_percent`, `memory_percent`, `disk_queue_depth`, and `active_connections`. On a Burstable size, `cpu_credits_remaining` at zero means the server is held to its baseline: move to General Purpose ([A bigger container or database](#a-bigger-container-or-database)).
2. Find long-running statements and lock waits. Statements use parameters, so `query` shows placeholders rather than content.

   ```sql
   SELECT pid, now() - query_start AS running, state, wait_event_type, left(query, 120) AS query
     FROM pg_stat_activity WHERE datname = 'groundtruth' AND state <> 'idle' ORDER BY running DESC;
   SELECT count(*) FROM pg_locks WHERE NOT granted;
   ```

3. For a deeper look, log slow statements for a limited time. Suppress parameter values, which can include session and code hashes, and send the server logs to the workspace for the same window:

   ```bash
   PG_ID=$(az postgres flexible-server show --resource-group "$RG" --name "$PG" --query id --output tsv)
   WORKSPACE_ID=$(az monitor log-analytics workspace show --resource-group "$RG" \
     --workspace-name "log-groundtruth-$ENV_NAME" --query id --output tsv)
   az postgres flexible-server parameter set --resource-group "$RG" --server-name "$PG" --name log_parameter_max_length --value 0
   az postgres flexible-server parameter set --resource-group "$RG" --server-name "$PG" --name log_min_duration_statement --value 500
   az monitor diagnostic-settings create --name pg-investigation --resource "$PG_ID" --workspace "$WORKSPACE_ID" \
     --logs '[{"category": "PostgreSQLLogs", "enabled": true}]'
   ```

   When done, set `log_min_duration_statement` back to `-1` and delete the setting: `az monitor diagnostic-settings delete --name pg-investigation --resource "$PG_ID"`.

4. Look at the app side too: the response-time query shows whether slowness follows the database or one route.

### The database is unreachable

Symptoms: `/readyz` answers 503 with `"database": "unreachable"`; the log has `A request could not reach the database`, `Could not check realtime access with the database`, and `Readiness check could not reach the database` (warnings, the last once a minute with `failedChecks` since the line before) and `Could not store a realtime document` (error, for each document's first failure and then once a minute, with `failures` in a row); `Realtime load` shows `failedStores` above 0; sign-in, joining, suggestions, and exports answer 503 `unavailable` ("This can't be done right now. Try again in a minute."), while tables that are already open keep syncing.

The replica stays in the ingress: its readiness probe asks `/servingz`, which needs no database, so the app still loads and each request gets the app's own answer. `/readyz` answers within 3 seconds whatever the database does. A connection that goes silent without closing, as after a failover or a dropped firewall state, fails its query after 17 seconds with `Query read timeout`: that request answers 503 `unavailable`, the pool discards the connection, and the next request opens a new one.

While the database is away, devices already connected keep working: notes, moves, the clock, broadcasts, and the Spotlight reach every device. Documents whose store failed stay in memory and are stored again every 30 seconds, so the first retry after the database is back saves them; nothing needs a restart. A replica that is stopped during the outage waits up to 20 seconds for its stores, logs `Realtime documents were not all stored before shutdown` with the number of documents, and exits; `Retention run still in progress at shutdown; going on without it` and `Database connections were still in use at shutdown; they end with the process` (warnings) mean the stop did not wait for work the database had not answered. It cannot start again until the database answers ([The app will not start](#the-app-will-not-start)). The changes it never stored are still on the facilitators' and scribes' devices, which send them to the next replica when they reconnect.

1. Check the server: `az postgres flexible-server show --resource-group "$RG" --name <server> --query state`, Azure Service Health for the region, and the `connections_failed` metric. If it is `Ready` and its metrics look normal, check `Realtime load` ([Queries](#queries)): a replica held near one full core, with an event-loop delay of seconds, waits more than 5 seconds for its own database connections and logs the same warnings. It has more rooms than one core carries ([capacity.md, "The knee"](capacity.md#the-knee)).
2. Do not restart or redeploy the app while the database is down: the running replica holds changes it has not stored yet, and a new one cannot start.
3. Once the database is back, check that `/readyz` answers 200 and that `failedStores` in `Realtime load` is back to 0 within a minute ([Queries](#queries)).

[capacity.md, "Resilience"](capacity.md#resilience) has the measured outage, with and without a restart during it.

## Maintenance

- **PostgreSQL maintenance** runs on Sundays at 02:00 UTC by default (`postgresMaintenanceDayOfWeek`, `postgresMaintenanceStartHour`) and restarts the server. Move it away from your workshop hours.
- **Registry cleanup.** Every deployment pushes an image. Remove old ones, keeping any tag you might roll back to:

  ```bash
  az acr run --registry "$ACR" --cmd "acr purge --filter 'ground-truth-live:.*' --ago 90d --keep 20 --untagged" /dev/null
  ```

- **Updates.** Dependabot opens weekly pull requests for the pinned GitHub Actions and the Node.js and PostgreSQL base images. Base images are pinned by digest, so security patches arrive only through those pull requests: merge them promptly.
- **Remove an administrator.** Remove the email from `GT_ADMIN_EMAILS` and deploy. The flag on the user changes at their next sign-in, so end it now in the [toolbox](#database-access):

  ```sql
  UPDATE users SET is_admin = false WHERE lower(email) = lower('<email>');
  DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE lower(email) = lower('<email>'));
  ```

  Sessions deleted in SQL keep their open realtime connections until the time the session would have ended: then the server reads the session again, finds it gone, and closes them with `session-ended`. New connections are refused within 30 seconds. To cut them off now, restart the revision between sessions.

- **Calendar.** Client secret expiry (12 months); `APP_SECRET` and PostgreSQL password rotation (yearly); a restore test (quarterly); an access review (quarterly): resource group Contributors, Key Vault roles, environment reviewers, `GT_ADMIN_EMAILS`, and the app's user assignments.
