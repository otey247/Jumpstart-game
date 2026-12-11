// Parameters for main.bicep, read from environment variables so the same file serves the deploy workflow and a
// first deployment from a workstation, and nothing secret is committed. The GT_ prefix keeps unrelated variables
// (such as a local .env) out. docs/operations.md lists where each value comes from.
//
//   az deployment group create --resource-group <rg> --parameters infra/azure/main.bicepparam
//
// Any other parameter of main.bicep (database size, backup retention, network ranges, log retention) keeps its
// default unless you add it here.

using './main.bicep'

param environmentName = readEnvironmentVariable('GT_ENVIRONMENT_NAME')

// Empty on the first deployment: creates everything except the container app.
param imageTag = readEnvironmentVariable('GT_IMAGE_TAG', '')
param infraFingerprint = readEnvironmentVariable('GT_INFRA_FINGERPRINT', '')

param customDomain = readEnvironmentVariable('GT_CUSTOM_DOMAIN', '')
param oidcIssuer = readEnvironmentVariable('GT_OIDC_ISSUER')
param oidcClientId = readEnvironmentVariable('GT_OIDC_CLIENT_ID')
param oidcAllowedEmailDomains = readEnvironmentVariable('GT_OIDC_ALLOWED_EMAIL_DOMAINS')
param oidcAllowedTenantIds = readEnvironmentVariable('GT_OIDC_ALLOWED_TENANT_IDS', '')
param adminEmails = readEnvironmentVariable('GT_ADMIN_EMAILS', '')
param appSecretPreviousEnabled = bool(readEnvironmentVariable('GT_APP_SECRET_PREVIOUS_ENABLED', 'false'))
param alertEmail = readEnvironmentVariable('GT_ALERT_EMAIL')

// The database's current storage in GiB, set by the deploy workflow. Storage autogrow can enlarge the disk and
// storage never shrinks, so a later deployment from a workstation must set it too:
// az postgres flexible-server show --resource-group <rg> --name <server> --query storage.storageSizeGb
param postgresCurrentStorageSizeGB = int(readEnvironmentVariable('GT_POSTGRES_CURRENT_STORAGE_GB', '0'))

// Secrets: set these only for the first deployment or to replace a value. Empty keeps what Key Vault holds.
// The deploy workflow never sets them.
param postgresAdminPassword = readEnvironmentVariable('GT_DEPLOY_POSTGRES_ADMIN_PASSWORD', '')
param appSecret = readEnvironmentVariable('GT_DEPLOY_APP_SECRET', '')
param appSecretPrevious = readEnvironmentVariable('GT_DEPLOY_APP_SECRET_PREVIOUS', '')
param oidcClientSecret = readEnvironmentVariable('GT_DEPLOY_OIDC_CLIENT_SECRET', '')
