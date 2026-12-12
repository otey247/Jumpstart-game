// Ground Truth live on Azure: Container Apps, PostgreSQL Flexible Server, Key Vault, Container Registry, Log Analytics,
// and alerts, in one resource group.
//
// Deploy with main.bicepparam. docs/operations.md covers the first deployment, routine deployments, and rotation.
//
// First deployment: leave imageTag empty. Everything except the container app and its app alerts is created, so the
// registry exists before the first image is pushed. Every later deployment passes the image tag.

targetScope = 'resourceGroup'

metadata description = 'Ground Truth live: one container app on a private network with PostgreSQL, Key Vault secrets, and monitoring.'

// ---------------------------------------------------------------------------------------------------------------------
// Deployment
// ---------------------------------------------------------------------------------------------------------------------

@description('Short name for this deployment, used in resource names: 2 to 8 lowercase letters and digits, such as prod.')
@minLength(2)
@maxLength(8)
param environmentName string

@description('Region for every resource.')
param location string = resourceGroup().location

@description('Tags for every resource.')
param tags { *: string } = {
  application: 'ground-truth-live'
  environment: environmentName
}

@description('Image tag to run, normally the commit SHA. Empty on the first deployment, before any image exists.')
param imageTag string = ''

@description('Repository in the registry that holds the app image.')
param imageRepository string = 'ground-truth-live'

@description('Fingerprint of the infrastructure code and settings. The deploy workflow stores it as a tag on the container app to skip unchanged infrastructure.')
param infraFingerprint string = ''

// ---------------------------------------------------------------------------------------------------------------------
// App settings (docs/architecture.md, "Configuration")
// ---------------------------------------------------------------------------------------------------------------------

@description('Public host name, such as groundtruth.example.com. Create the DNS records first (docs/operations.md). Empty uses the default Container Apps host name.')
param customDomain string = ''

@description('How the managed certificate proves domain control: CNAME for a subdomain, HTTP for an apex domain.')
@allowed([
  'CNAME'
  'HTTP'
  'TXT'
])
param customDomainValidation string = 'CNAME'

@description('OpenID Connect issuer, such as https://login.microsoftonline.com/<tenant-id>/v2.0.')
@minLength(1)
param oidcIssuer string

@description('Application (client) ID of the Entra app registration.')
@minLength(1)
param oidcClientId string

@description('Comma list of email domains allowed to sign in as staff, such as example.com.')
@minLength(1)
param oidcAllowedEmailDomains string

@description('Comma list of Entra tenant IDs allowed to sign in (the tid claim). Empty turns the tenant check off.')
param oidcAllowedTenantIds string = ''

@description('OIDC scopes.')
param oidcScopes string = 'openid profile email'

@description('Comma list of administrator emails. Admins see every workshop; their actions are audited.')
param adminEmails string = ''

@description('Days after the workshop date before its data is deleted.')
@minValue(1)
@maxValue(365)
param retentionDays int = 90

@description('Default join-code lifetime in hours.')
@minValue(1)
@maxValue(8760)
param codeTtlHours int = 72

@description('Server log level.')
@allowed([
  'fatal'
  'error'
  'warn'
  'info'
  'debug'
  'trace'
])
param logLevel string = 'info'

@description('Pass APP_SECRET_PREVIOUS (from the app-secret-previous secret) to the app during an APP_SECRET rotation.')
param appSecretPreviousEnabled bool = false

@description('vCPU for the app container; memory is twice this in GiB, as the Consumption profile requires, and Node\'s heap limit is three quarters of the memory. Size from CPU and memory metrics under a full room (docs/operations.md, "Monitoring").')
@allowed([
  '0.5'
  '1.0'
  '1.5'
  '2.0'
])
param containerCpu string = '1.0'

// ---------------------------------------------------------------------------------------------------------------------
// Secrets. Pass them only on the first deployment or to change them; empty keeps the values stored in Key Vault.
// ---------------------------------------------------------------------------------------------------------------------

@secure()
@description('PostgreSQL administrator password. Required on the first deployment.')
param postgresAdminPassword string = ''

@secure()
@description('APP_SECRET: at least 32 random bytes, base64. Required on the first deployment.')
param appSecret string = ''

@secure()
@description('The previous APP_SECRET, during a rotation.')
param appSecretPrevious string = ''

@secure()
@description('Client secret of the Entra app registration. Required on the first deployment.')
param oidcClientSecret string = ''

// ---------------------------------------------------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------------------------------------------------

@description('PostgreSQL administrator login. It cannot be changed after the server exists.')
param postgresAdminLogin string = 'gtadmin${take(uniqueString(resourceGroup().id), 8)}'

@description('PostgreSQL compute size.')
param postgresSkuName string = 'Standard_B2s'

@description('PostgreSQL compute tier. High availability needs GeneralPurpose or MemoryOptimized.')
@allowed([
  'Burstable'
  'GeneralPurpose'
  'MemoryOptimized'
])
param postgresSkuTier string = 'Burstable'

@description('PostgreSQL storage in GiB. Storage grows automatically and never shrinks, so a deployment asks for the larger of this and postgresCurrentStorageSizeGB.')
@minValue(32)
param postgresStorageSizeGB int = 32

@description('Storage the server has now, in GiB; 0 before it exists. The deploy workflow reads it from the server so a deployment never asks for less than storage autogrow has added.')
@minValue(0)
param postgresCurrentStorageSizeGB int = 0

@description('Days of automated backups to keep: the point-in-time restore window.')
@minValue(7)
@maxValue(35)
param postgresBackupRetentionDays int = 14

@description('Keep backups in the paired region as well. Only takes effect when the server is created.')
param postgresGeoRedundantBackup bool = false

@description('PostgreSQL high availability. ZoneRedundant and SameZone need GeneralPurpose or MemoryOptimized.')
@allowed([
  'Disabled'
  'ZoneRedundant'
  'SameZone'
])
param postgresHighAvailability string = 'Disabled'

@description('PostgreSQL maintenance day, 0 (Sunday) to 6 (Saturday), UTC.')
@minValue(0)
@maxValue(6)
param postgresMaintenanceDayOfWeek int = 0

@description('PostgreSQL maintenance start hour, UTC.')
@minValue(0)
@maxValue(23)
param postgresMaintenanceStartHour int = 2

// ---------------------------------------------------------------------------------------------------------------------
// Network, registry, monitoring
// ---------------------------------------------------------------------------------------------------------------------

@description('Address space of the virtual network.')
param vnetAddressPrefix string = '10.40.0.0/22'

@description('Subnet for the Container Apps environment.')
param appsSubnetPrefix string = '10.40.0.0/24'

@description('Subnet for PostgreSQL. It cannot be resized once the server exists.')
param postgresSubnetPrefix string = '10.40.1.0/27'

@description('Container registry SKU.')
@allowed([
  'Basic'
  'Standard'
  'Premium'
])
param registrySku string = 'Basic'

@description('Days to keep logs in Log Analytics.')
@minValue(30)
@maxValue(730)
param logRetentionDays int = 30

@description('Send ingress HTTP request logs to Log Analytics. They record client IPs and full request paths, including the sign-in callback query string.')
param enableHttpLogs bool = false

@description('Email address that receives alerts.')
@minLength(3)
param alertEmail string

@description('5xx responses in 5 minutes above which the server-error alert fires.')
@minValue(1)
param alertServerErrorThreshold int = 10

@description('Database storage percentage above which the storage alert fires.')
@minValue(50)
@maxValue(95)
param alertDatabaseStoragePercent int = 80

@description('Percentage of the app container\'s memory above which the memory alert fires. The heap limit is 75 percent.')
@minValue(50)
@maxValue(95)
param alertMemoryPercent int = 80

// ---------------------------------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------------------------------

var suffix = uniqueString(resourceGroup().id, environmentName)
var baseName = 'groundtruth-${environmentName}'
var names = {
  logAnalytics: 'log-${baseName}'
  vnet: 'vnet-${baseName}'
  appsNsg: 'nsg-${baseName}-apps'
  postgresNsg: 'nsg-${baseName}-postgres'
  identity: 'id-${baseName}'
  keyVault: take('kv-gt-${environmentName}-${suffix}', 24)
  registry: take('crgroundtruth${replace(environmentName, '-', '')}${suffix}', 50)
  // The deploy workflow finds the server by this name's prefix to read its storage size.
  postgres: 'psql-${baseName}-${suffix}'
  environment: 'cae-${baseName}'
  app: 'ca-${baseName}'
  actionGroup: 'ag-${baseName}'
}
var postgresDatabaseName = 'groundtruth'
var deployApp = !empty(imageTag)

// Consumption profile sizes: memory is twice the vCPU.
var containerMemoryMiBBySize = {
  '0.5': 1024
  '1.0': 2048
  '1.5': 3072
  '2.0': 4096
}
var containerMemoryMiB = containerMemoryMiBBySize[containerCpu]
// Node's heap limit: three quarters of the memory, which leaves the rest for memory outside the heap (buffers, sockets,
// the code). Left to itself, Node takes about half of the memory it can see (docs/operations.md, "The app runs out of
// memory").
var heapLimitMiB = containerMemoryMiB * 3 / 4

// ---------------------------------------------------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------------------------------------------------

module monitoring 'modules/monitoring.bicep' = {
  name: 'monitoring'
  params: {
    name: names.logAnalytics
    location: location
    tags: tags
    retentionInDays: logRetentionDays
  }
}

module network 'modules/network.bicep' = {
  name: 'network'
  params: {
    name: names.vnet
    location: location
    tags: tags
    addressPrefix: vnetAddressPrefix
    appsSubnetPrefix: appsSubnetPrefix
    postgresSubnetPrefix: postgresSubnetPrefix
    appsNsgName: names.appsNsg
    postgresNsgName: names.postgresNsg
  }
}

module identity 'modules/identity.bicep' = {
  name: 'identity'
  params: {
    name: names.identity
    location: location
    tags: tags
  }
}

module registry 'modules/registry.bicep' = {
  name: 'registry'
  params: {
    name: names.registry
    location: location
    tags: tags
    skuName: registrySku
    pullPrincipalId: identity.outputs.principalId
    workspaceId: monitoring.outputs.id
  }
}

module postgres 'modules/postgres.bicep' = {
  name: 'postgres'
  params: {
    serverName: names.postgres
    location: location
    tags: tags
    vnetId: network.outputs.vnetId
    subnetId: network.outputs.postgresSubnetId
    adminLogin: postgresAdminLogin
    adminPassword: postgresAdminPassword
    databaseName: postgresDatabaseName
    skuName: postgresSkuName
    skuTier: postgresSkuTier
    storageSizeGB: max(postgresStorageSizeGB, postgresCurrentStorageSizeGB)
    backupRetentionDays: postgresBackupRetentionDays
    geoRedundantBackup: postgresGeoRedundantBackup
    highAvailabilityMode: postgresHighAvailability
    maintenanceDayOfWeek: postgresMaintenanceDayOfWeek
    maintenanceStartHour: postgresMaintenanceStartHour
    workspaceId: monitoring.outputs.id
  }
}

module keyVault 'modules/keyvault.bicep' = {
  name: 'keyvault'
  params: {
    name: names.keyVault
    location: location
    tags: tags
    readerPrincipalId: identity.outputs.principalId
    workspaceId: monitoring.outputs.id
    postgresFqdn: postgres.outputs.fqdn
    postgresAdminLogin: postgresAdminLogin
    postgresDatabaseName: postgres.outputs.databaseName
    postgresAdminPassword: postgresAdminPassword
    appSecret: appSecret
    appSecretPrevious: appSecretPrevious
    oidcClientSecret: oidcClientSecret
  }
}

module environment 'modules/environment.bicep' = {
  name: 'environment'
  params: {
    name: names.environment
    location: location
    tags: tags
    subnetId: network.outputs.appsSubnetId
    workspaceId: monitoring.outputs.id
    enableHttpLogs: enableHttpLogs
  }
}

module app 'modules/containerapp.bicep' = if (deployApp) {
  name: 'containerapp'
  params: {
    name: names.app
    location: location
    tags: tags
    appTags: empty(infraFingerprint) ? {} : { 'gt-infra-fingerprint': infraFingerprint }
    environmentName: environment.outputs.name
    environmentDefaultDomain: environment.outputs.defaultDomain
    identityId: identity.outputs.id
    registryLoginServer: registry.outputs.loginServer
    imageRepository: imageRepository
    imageTag: imageTag
    keyVaultUri: keyVault.outputs.uri
    customDomain: customDomain
    customDomainValidation: customDomainValidation
    cpu: containerCpu
    memory: '${containerMemoryMiB / 1024}Gi'
    heapLimitMiB: heapLimitMiB
    oidcIssuer: oidcIssuer
    oidcClientId: oidcClientId
    oidcScopes: oidcScopes
    oidcAllowedEmailDomains: oidcAllowedEmailDomains
    oidcAllowedTenantIds: oidcAllowedTenantIds
    adminEmails: adminEmails
    retentionDays: retentionDays
    codeTtlHours: codeTtlHours
    logLevel: logLevel
    appSecretPreviousEnabled: appSecretPreviousEnabled
  }
}

module alerts 'modules/alerts.bicep' = {
  name: 'alerts'
  params: {
    namePrefix: baseName
    actionGroupName: names.actionGroup
    actionGroupShortName: take('gt-${environmentName}', 12)
    alertEmail: alertEmail
    tags: tags
    containerAppId: app.?outputs.id ?? ''
    serverErrorThreshold: alertServerErrorThreshold
    memoryThresholdPercent: alertMemoryPercent
    memoryThresholdBytes: containerMemoryMiB * 1048576 * alertMemoryPercent / 100
    postgresServerId: postgres.outputs.id
    postgresStorageThresholdPercent: alertDatabaseStoragePercent
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------------------------------------------------

var defaultHostName = '${names.app}.${environment.outputs.defaultDomain}'

@description('Public URL of the app (APP_ORIGIN). The OIDC redirect URI is this plus /api/auth/callback.')
output appUrl string = 'https://${empty(customDomain) ? defaultHostName : customDomain}'

@description('Default Container Apps host name: the CNAME target for a custom domain.')
output appDefaultHostName string = defaultHostName

@description('Container app name.')
output containerAppName string = names.app

@description('Registry login server for docker push.')
output registryLoginServer string = registry.outputs.loginServer

@description('Registry name.')
output registryName string = registry.outputs.name

@description('Client ID of the app identity.')
output identityClientId string = identity.outputs.clientId

@description('Key Vault name.')
output keyVaultName string = keyVault.outputs.name

@description('PostgreSQL server name.')
output postgresServerName string = postgres.outputs.name

@description('PostgreSQL host name (resolves only inside the virtual network).')
output postgresFqdn string = postgres.outputs.fqdn

@description('PostgreSQL administrator login.')
output postgresAdminLogin string = postgresAdminLogin

@description('Log Analytics workspace ID, for az monitor log-analytics query.')
output logAnalyticsWorkspaceId string = monitoring.outputs.customerId

@description('Value for the asuid TXT record that proves custom domain ownership.')
output customDomainVerificationId string = environment.outputs.customDomainVerificationId

@description('Static IP of the environment: the A record target for an apex custom domain.')
output environmentStaticIp string = environment.outputs.staticIp
