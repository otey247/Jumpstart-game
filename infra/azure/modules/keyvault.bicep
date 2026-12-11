// Key Vault for the app's secrets: Azure RBAC only (no access policies), soft delete with purge protection.
//
// The app identity reads secrets through Key Vault references in the container app (Key Vault Secrets User).
// Secret values are written only when a value is passed, so routine deployments leave the stored secrets alone.
// Rotate with `az keyvault secret set` (docs/operations.md).

@description('Vault name: 3 to 24 characters, globally unique.')
param name string

@description('Region.')
param location string

@description('Tags for every resource.')
param tags { *: string }

@description('Principal that reads secrets (the app identity).')
param readerPrincipalId string

@description('Log Analytics workspace for Key Vault audit events.')
param workspaceId string

@description('PostgreSQL host name, for the database-url secret.')
param postgresFqdn string

@description('PostgreSQL administrator login, for the database-url secret.')
param postgresAdminLogin string

@description('PostgreSQL database name, for the database-url secret.')
param postgresDatabaseName string

@secure()
@description('PostgreSQL administrator password. When set, writes postgres-admin-password and database-url.')
param postgresAdminPassword string = ''

@secure()
@description('APP_SECRET. When set, writes app-secret.')
param appSecret string = ''

@secure()
@description('APP_SECRET_PREVIOUS. When set, writes app-secret-previous.')
param appSecretPrevious string = ''

@secure()
@description('OIDC client secret. When set, writes oidc-client-secret.')
param oidcClientSecret string = ''

// Built-in role: Key Vault Secrets User (read secret values).
var secretsUserRoleId = '4633458b-17de-408a-b874-0445c86b69e6'

resource vault 'Microsoft.KeyVault/vaults@2025-05-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
    enabledForDeployment: false
    enabledForDiskEncryption: false
    enabledForTemplateDeployment: false
    // Operators manage secrets from their own machines; access is decided by Azure RBAC. See docs/security.md for
    // moving the vault behind a private endpoint.
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      defaultAction: 'Allow'
      bypass: 'AzureServices'
    }
  }
}

resource secretsUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, readerPrincipalId, secretsUserRoleId)
  scope: vault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', secretsUserRoleId)
    principalId: readerPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource postgresAdminPasswordSecret 'Microsoft.KeyVault/vaults/secrets@2025-05-01' = if (!empty(postgresAdminPassword)) {
  parent: vault
  name: 'postgres-admin-password'
  properties: {
    value: postgresAdminPassword
    contentType: 'text/plain'
  }
}

// TLS is configured by DATABASE_SSL=require in the app, not in the URL, so the server certificate is verified.
resource databaseUrlSecret 'Microsoft.KeyVault/vaults/secrets@2025-05-01' = if (!empty(postgresAdminPassword)) {
  parent: vault
  name: 'database-url'
  properties: {
    value: 'postgres://${postgresAdminLogin}:${uriComponent(postgresAdminPassword)}@${postgresFqdn}:5432/${postgresDatabaseName}'
    contentType: 'text/plain'
  }
}

resource appSecretSecret 'Microsoft.KeyVault/vaults/secrets@2025-05-01' = if (!empty(appSecret)) {
  parent: vault
  name: 'app-secret'
  properties: {
    value: appSecret
    contentType: 'text/plain'
  }
}

resource appSecretPreviousSecret 'Microsoft.KeyVault/vaults/secrets@2025-05-01' = if (!empty(appSecretPrevious)) {
  parent: vault
  name: 'app-secret-previous'
  properties: {
    value: appSecretPrevious
    contentType: 'text/plain'
  }
}

resource oidcClientSecretSecret 'Microsoft.KeyVault/vaults/secrets@2025-05-01' = if (!empty(oidcClientSecret)) {
  parent: vault
  name: 'oidc-client-secret'
  properties: {
    value: oidcClientSecret
    contentType: 'text/plain'
  }
}

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'to-log-analytics'
  scope: vault
  properties: {
    workspaceId: workspaceId
    logs: [
      {
        categoryGroup: 'audit'
        enabled: true
      }
    ]
  }
}

output id string = vault.id
output name string = vault.name
output uri string = vault.properties.vaultUri
